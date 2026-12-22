export {};
/**
 * 看门狗自动补充狗粮 & 不足时自动购买狗粮礼包。
 *
 * 协议来自 2026-12-20 真实抓包：
 * - DogService.GetDogInfo / DogService.AddFood({ item_id, count })
 * - MallService.GetMallListBySlotType(1) / MallService.Purchase({ goods_id: 1006, count: 1 })
 *   - 商城「狗粮礼包」(goods_id=1006)：33 点券 (currency_id=1002)，含 1天/3天/5天狗粮各 1（共 9 天）
 *   - 商城单买狗粮 (goods_id=1015/1016/1017)：钻石 (currency_id=1004) —— 严禁自动购买
 *   - 游戏内暂无金币结算狗粮；若未来出现金币狗粮，将优先选择金币商品
 */

const DOG_FOOD_PACK_GOODS_ID = 1006;
const GOLD_CURRENCY_ID = 1001;
const COUPON_CURRENCY_ID = 1002;
const DIAMOND_CURRENCY_ID = 1004;
const DOG_FOOD_ORDER = [90006, 90005, 90004]; // 5天 -> 3天 -> 1天
const DOG_FOOD_SET = new Set(DOG_FOOD_ORDER);
const DOG_FOOD_PACK_DURATION_SEC = 9 * 24 * 60 * 60; // 1+3+5 = 9 天
const FEED_THRESHOLD_SECONDS = 24 * 60 * 60; // 剩余不足 24 小时触发自动补充
const CHECK_INTERVAL_MS = 30 * 60 * 1000;
const FIRST_TICK_DELAY_MS = 32 * 1000;
const RETRY_MS = 10 * 60 * 1000;

const rt: {
    nextAt: number;
    lastLog: string;
} = { nextAt: 0, lastLog: '' };

let activeScheduler: any = null;
let activeTick: (() => Promise<any>) | null = null;

function num(value: any): number {
    if (value === null || value === undefined) return 0;
    if (typeof value === 'number') return value;
    if (typeof value.toNumber === 'function') return value.toNumber();
    return Number(value) || 0;
}

function readSwitches(): { autoFeed: boolean; autoBuy: boolean } {
    try {
        const accountId = process.env.FARM_ACCOUNT_ID || '';
        const snap = require('../models/store').getConfigSnapshot(accountId);
        const auto = snap?.automation || {};
        return {
            autoFeed: auto.dog_food_auto_feed !== false,
            autoBuy: !!auto.dog_food_auto_buy,
        };
    } catch {
        return { autoFeed: true, autoBuy: false };
    }
}

function log(message: string, meta: Record<string, any> = {}, warn = false): void {
    try {
        const u = require('../utils/utils');
        (warn ? u.logWarn : u.log)('宠物', message, { module: 'dog', event: '自动狗粮', ...meta });
    } catch { /* ignore */ }
}

function logOnce(message: string, meta: Record<string, any> = {}, warn = false): void {
    if (rt.lastLog === message) return;
    rt.lastLog = message;
    log(message, meta, warn);
}

function hasDogFoodReward(goods: any): boolean {
    const rewards = Array.isArray(goods?.reward_items) ? goods.reward_items : [];
    return rewards.some((r: any) => DOG_FOOD_SET.has(num(r?.id)));
}

function isWithinLimit(goods: any): boolean {
    const limit = goods?.purchase_limit;
    if (!limit || typeof limit !== 'object') return true;
    const maxCount = num(limit.limit_count);
    if (maxCount <= 0) return true;
    return num(limit.bought_count) < maxCount;
}

/**
 * 从商城商品列表中筛选可安全自动购买的狗粮商品：
 * - 优先金币(1001)结算的狗粮商品
 * - 否则仅允许点券(1002)结算的「狗粮礼包」(goods_id=1006)
 * - 严格禁止钻石(1004)或其他付费/未知货币
 */
function pickDogFoodMallGoods(goodsList: any[]): { goodsId: number; name: string; currencyId: number; price: number } | null {
    const list = Array.isArray(goodsList) ? goodsList : [];
    const safeCandidates: Array<{ goodsId: number; name: string; currencyId: number; price: number }> = [];
    for (const g of list) {
        if (!g || g.ad_only || g.share?.share_only) continue;
        if (!isWithinLimit(g)) continue;
        if (!hasDogFoodReward(g)) continue;
        const goodsId = num(g.goods_id);
        const currencyId = num(g.price?.id);
        const price = num(g.price?.count);
        if (goodsId <= 0 || price <= 0) continue;
        if (currencyId === DIAMOND_CURRENCY_ID) continue;
        if (currencyId === GOLD_CURRENCY_ID) {
            safeCandidates.push({ goodsId, name: String(g.name || `商品#${goodsId}`), currencyId, price });
        } else if (currencyId === COUPON_CURRENCY_ID && goodsId === DOG_FOOD_PACK_GOODS_ID) {
            safeCandidates.push({ goodsId, name: String(g.name || '狗粮礼包'), currencyId, price });
        }
    }
    const goldPick = safeCandidates.find(c => c.currencyId === GOLD_CURRENCY_ID);
    if (goldPick) return goldPick;
    return safeCandidates.find(c => c.currencyId === COUPON_CURRENCY_ID && c.goodsId === DOG_FOOD_PACK_GOODS_ID) || null;
}

function totalUsableBagFood(snapshot: any, currentDuration: number, maxDuration: number): number {
    const foods = Array.isArray(snapshot?.foods) ? snapshot.foods : [];
    let count = 0;
    for (const f of foods) {
        const id = num(f?.id);
        const bagCount = num(f?.bagCount ?? f?.count);
        const duration = num(f?.duration);
        if (DOG_FOOD_SET.has(id) && bagCount > 0 && duration > 0 && currentDuration + duration <= maxDuration) {
            count += bagCount;
        }
    }
    return count;
}

async function feedFromBag(
    pets: any,
    snapshot: any,
    feedAllUpToCap: boolean,
): Promise<{ snapshot: any; fedCount: number; fedSeconds: number }> {
    let cur = snapshot;
    let fedCount = 0;
    let fedSeconds = 0;

    for (const itemId of DOG_FOOD_ORDER) {
        let guard = 0;
        while (guard < 10) {
            guard += 1;
            const currentDuration = num(cur?.protectDuration);
            const maxDuration = num(cur?.maxProtectDuration) || (30 * 24 * 60 * 60);
            if (!feedAllUpToCap && currentDuration >= FEED_THRESHOLD_SECONDS) {
                return { snapshot: cur, fedCount, fedSeconds };
            }
            const food = (Array.isArray(cur?.foods) ? cur.foods : []).find((f: any) => num(f?.id) === itemId);
            const bagCount = num(food?.bagCount ?? food?.count);
            const duration = num(food?.duration);
            if (bagCount <= 0 || duration <= 0) break;
            if (currentDuration + duration > maxDuration) break;

            cur = await pets.useDogFood(itemId, 1);
            fedCount += 1;
            fedSeconds += duration;
        }
    }
    return { snapshot: cur, fedCount, fedSeconds };
}

async function runDogFoodAutoTick(nowMs: number = Date.now(), options: { force?: boolean } = {}): Promise<{
    boughtPacks: number;
    fedCount: number;
    fedSeconds: number;
    skipped: string;
}> {
    const result = { boughtPacks: 0, fedCount: 0, fedSeconds: 0, skipped: '' };
    const { autoFeed, autoBuy } = readSwitches();
    if (!autoFeed && !autoBuy) {
        result.skipped = 'disabled';
        return result;
    }
    if (!options.force && nowMs < rt.nextAt) {
        result.skipped = 'cooldown';
        return result;
    }
    rt.nextAt = nowMs + CHECK_INTERVAL_MS;

    try {
        const pets = require('./pets');
        let snapshot = await pets.getPetInfo();
        if (!num(snapshot?.activeDogId)) {
            result.skipped = 'no_active_dog';
            return result;
        }

        let currentDuration = num(snapshot?.protectDuration);
        const maxDuration = num(snapshot?.maxProtectDuration) || (30 * 24 * 60 * 60);
        if (currentDuration >= FEED_THRESHOLD_SECONDS) {
            result.skipped = 'sufficient';
            return result;
        }

        if (autoFeed) {
            const fed = await feedFromBag(pets, snapshot, false);
            snapshot = fed.snapshot;
            result.fedCount += fed.fedCount;
            result.fedSeconds += fed.fedSeconds;
            currentDuration = num(snapshot?.protectDuration);
            if (fed.fedCount > 0) {
                rt.lastLog = '';
                log(`看门狗：已自动补充背包狗粮 ×${fed.fedCount}（+${Math.round(fed.fedSeconds / 3600)} 小时）`, {
                    result: 'ok',
                    fedCount: fed.fedCount,
                    fedSeconds: fed.fedSeconds,
                });
            }
        }

        if (autoBuy && currentDuration < FEED_THRESHOLD_SECONDS && totalUsableBagFood(snapshot, currentDuration, maxDuration) === 0) {
            if (currentDuration + DOG_FOOD_PACK_DURATION_SEC > maxDuration) {
                result.skipped = 'cap_reached';
                return result;
            }
            const mall = require('./mall');
            const goodsList = await mall.getMallGoodsList(1);
            const target = pickDogFoodMallGoods(goodsList);
            if (!target) {
                logOnce('看门狗：商城未找到可用狗粮商品（已跳过钻石商品）', { result: 'skip' });
                result.skipped = 'no_safe_goods';
                return result;
            }

            const { getUserState } = require('../utils/network');
            const state = getUserState() || {};
            const balance = target.currencyId === GOLD_CURRENCY_ID ? num(state.gold) : num(state.ticket);
            const currencyLabel = target.currencyId === GOLD_CURRENCY_ID ? '金币' : '点券';
            if (balance < target.price) {
                logOnce(`看门狗：${currencyLabel}不足，暂不购买${target.name}（需 ${target.price}，当前 ${balance}）`, {
                    result: 'skip',
                    currencyId: target.currencyId,
                    price: target.price,
                    balance,
                });
                result.skipped = 'insufficient_balance';
                return result;
            }

            await mall.purchaseMallGoods(target.goodsId, 1);
            result.boughtPacks += 1;
            rt.lastLog = '';
            log(`看门狗：已自动购买 ${target.name} ×1（消耗 ${target.price} ${currencyLabel}）`, {
                result: 'ok',
                goodsId: target.goodsId,
                currencyId: target.currencyId,
                price: target.price,
            });

            if (autoFeed) {
                snapshot = await pets.getPetInfo();
                const fedAfterBuy = await feedFromBag(pets, snapshot, true);
                result.fedCount += fedAfterBuy.fedCount;
                result.fedSeconds += fedAfterBuy.fedSeconds;
                if (fedAfterBuy.fedCount > 0) {
                    log(`看门狗：购买后已自动补充狗粮 ×${fedAfterBuy.fedCount}（+${Math.round(fedAfterBuy.fedSeconds / 3600)} 小时）`, {
                        result: 'ok',
                        fedCount: fedAfterBuy.fedCount,
                        fedSeconds: fedAfterBuy.fedSeconds,
                    });
                }
            }
        }

        return result;
    } catch (e: any) {
        rt.nextAt = nowMs + RETRY_MS;
        logOnce(`看门狗：自动狗粮处理失败：${e?.message || e}，10 分钟后再试`, { result: 'error' }, true);
        return result;
    }
}

function startDogFoodAuto(scheduler: any, runExclusive: (name: string, fn: () => Promise<any>) => Promise<any>): void {
    rt.lastLog = '';
    rt.nextAt = 0;
    const quietIdle = () => {
        try { return !!require('./fnos-quiet-priority').isFnosIdleActive(); } catch { return false; }
    };
    const miscWait = () => {
        try { return !!require('./fnos-timetable').miscShouldWait(); } catch { return false; }
    };
    const tick = () => {
        if (quietIdle()) return Promise.resolve(null);
        if (miscWait()) {
            scheduler.setTimeoutTask('dog_food_auto_misc_retry', 30_000, tick);
            return Promise.resolve(null);
        }
        return runExclusive('dog_food_auto', () => runDogFoodAutoTick()).catch(() => null);
    };
    activeScheduler = scheduler;
    activeTick = tick;
    scheduler.setTimeoutTask('dog_food_auto_first', FIRST_TICK_DELAY_MS, tick);
    scheduler.setIntervalTask('dog_food_auto', CHECK_INTERVAL_MS, tick);
}

function onDogFoodAutoConfigChanged(): void {
    rt.nextAt = 0;
    rt.lastLog = '';
    if (activeScheduler && activeTick) {
        try { activeScheduler.setTimeoutTask('dog_food_auto_first', FIRST_TICK_DELAY_MS, activeTick); } catch { /* ignore */ }
    }
}

function resetDogFoodAutoRuntime(): void {
    rt.nextAt = 0;
    rt.lastLog = '';
}

module.exports = {
    DOG_FOOD_PACK_GOODS_ID,
    GOLD_CURRENCY_ID,
    COUPON_CURRENCY_ID,
    DIAMOND_CURRENCY_ID,
    FEED_THRESHOLD_SECONDS,
    pickDogFoodMallGoods,
    runDogFoodAutoTick,
    startDogFoodAuto,
    onDogFoodAutoConfigChanged,
    resetDogFoodAutoRuntime,
    readSwitches,
};
