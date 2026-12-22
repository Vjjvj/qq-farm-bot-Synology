export {};
/**
 * 稀有种子商店自动购买（仅购买金币结算的商品，绝不消耗点券/钻石）。
 *
 * 协议来自 2026-12-20 真实抓包（proto/shoppb.proto）：
 * - ShopService.RefreshShopInfo({ shop_id: 8 })
 * - ShopService.RefreshShopBuy({ shop_id: 8, refresh_version, slot_id, count })
 * - 币种严格校验 currency_id === 1001（金币）
 */

const SHOP_SERVICE = 'gamepb.shoppb.ShopService';
const RARE_SEED_SHOP_ID = 8;
const GOLD_CURRENCY_ID = 1001;
const CHECK_INTERVAL_MS = 30 * 60 * 1000;
const FIRST_TICK_DELAY_MS = 26 * 1000;
const RETRY_MS = 10 * 60 * 1000;
const REFRESH_SLACK_MS = 15 * 1000;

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

function nowSec(): number {
    try { return num(require('../utils/utils').getServerTimeSec()) || Math.floor(Date.now() / 1000); } catch { return Math.floor(Date.now() / 1000); }
}

function readEnabled(): boolean {
    try {
        const accountId = process.env.FARM_ACCOUNT_ID || '';
        const snap = require('../models/store').getConfigSnapshot(accountId);
        return snap?.automation?.rare_seed_auto_buy !== false;
    } catch {
        return true;
    }
}

function itemName(itemId: number): string {
    try {
        const { getItemById, getItemName } = require('../config/gameConfig');
        return String(getItemById(itemId)?.name || getItemName(itemId) || `物品 #${itemId}`);
    } catch {
        return `物品 #${itemId}`;
    }
}

function log(message: string, meta: Record<string, any> = {}, warn = false): void {
    try {
        const u = require('../utils/utils');
        (warn ? u.logWarn : u.log)('商店', message, { module: 'warehouse', event: '稀有种子商店', ...meta });
    } catch { /* ignore */ }
}

function logOnce(message: string, meta: Record<string, any> = {}, warn = false): void {
    if (rt.lastLog === message) return;
    rt.lastLog = message;
    log(message, meta, warn);
}

async function getRefreshShopInfo(shopId: number = RARE_SEED_SHOP_ID): Promise<any> {
    const { sendMsgAsync } = require('../utils/network');
    const { types } = require('../utils/proto');
    const body = Buffer.from(types.RefreshShopInfoRequest.encode(
        types.RefreshShopInfoRequest.create({ shop_id: shopId }),
    ).finish());
    const { body: replyBody } = await sendMsgAsync(SHOP_SERVICE, 'RefreshShopInfo', body);
    return types.RefreshShopInfoReply.decode(replyBody);
}

async function buyRefreshShopSlot(shopId: number, refreshVersion: number, slotId: number, count: number): Promise<any> {
    const { sendMsgAsync } = require('../utils/network');
    const { types } = require('../utils/proto');
    const body = Buffer.from(types.RefreshShopBuyRequest.encode(
        types.RefreshShopBuyRequest.create({
            shop_id: shopId,
            refresh_version: refreshVersion,
            slot_id: slotId,
            count,
        }),
    ).finish());
    const { body: replyBody } = await sendMsgAsync(SHOP_SERVICE, 'RefreshShopBuy', body);
    return types.RefreshShopBuyReply.decode(replyBody);
}

function scheduleFollowUp(delayMs: number): void {
    if (!activeScheduler || delayMs <= 0) return;
    try {
        activeScheduler.setTimeoutTask('rare_seed_auto_follow', delayMs, () => (
            activeTick ? activeTick() : Promise.resolve(null)
        ));
    } catch { /* ignore */ }
}

async function runRareSeedAutoTick(nowMs: number = Date.now(), options: { force?: boolean } = {}): Promise<{
    boughtCount: number;
    boughtSlots: number;
    goldSpent: number;
    skippedNonGold: number;
}> {
    const result = { boughtCount: 0, boughtSlots: 0, goldSpent: 0, skippedNonGold: 0 };
    if (!readEnabled()) return result;
    if (!options.force && nowMs < rt.nextAt) return result;
    rt.nextAt = nowMs + CHECK_INTERVAL_MS;

    try {
        const reply = await getRefreshShopInfo(RARE_SEED_SHOP_ID);
        const refreshVersion = num(reply?.refresh_version);
        const slots = Array.isArray(reply?.slots) ? reply.slots : [];
        const { getUserState } = require('../utils/network');
        let gold = Math.max(0, num(getUserState()?.gold));

        for (const slot of slots) {
            const slotId = num(slot?.slot_id);
            const itemId = num(slot?.item_id);
            const stock = num(slot?.stock);
            const currencyId = num(slot?.currency_id);
            const price = num(slot?.price);

            if (slotId <= 0 || stock <= 0) continue;
            // 严格校验币种为金币 (1001)，绝不自动花费点券(1002)/钻石(1004)/其他货币
            if (currencyId !== GOLD_CURRENCY_ID) {
                result.skippedNonGold += 1;
                continue;
            }
            if (price < 0) continue;

            const affordable = price === 0 ? stock : Math.floor(gold / price);
            const buyCount = Math.min(stock, affordable);
            if (buyCount <= 0) {
                logOnce(`稀有种子商店：金币不足，跳过 ${itemName(itemId)}（单价 ${price} 金币，当前金币 ${gold}）`, { result: 'skip', itemId, price, gold });
                continue;
            }

            await buyRefreshShopSlot(RARE_SEED_SHOP_ID, refreshVersion, slotId, buyCount);
            const cost = price * buyCount;
            gold = Math.max(0, gold - cost);
            result.boughtCount += buyCount;
            result.boughtSlots += 1;
            result.goldSpent += cost;
            rt.lastLog = '';
            log(`稀有种子商店：自动购买 ${itemName(itemId)} ×${buyCount}（花费金币 ${cost}）`, {
                result: 'ok',
                shopId: RARE_SEED_SHOP_ID,
                slotId,
                itemId,
                count: buyCount,
                cost,
            });
        }

        const nextRefreshSec = num(reply?.timer?.next_refresh_time);
        const serverSec = nowSec();
        if (nextRefreshSec > serverSec) {
            const remainMs = (nextRefreshSec - serverSec) * 1000 + REFRESH_SLACK_MS;
            if (remainMs > 0 && remainMs <= 24 * 60 * 60 * 1000) {
                scheduleFollowUp(remainMs);
            }
        }
        return result;
    } catch (e: any) {
        rt.nextAt = nowMs + RETRY_MS;
        logOnce(`稀有种子商店：自动购买失败：${e?.message || e}，10 分钟后再试`, { result: 'error' }, true);
        return result;
    }
}

function startRareSeedAuto(scheduler: any, runExclusive: (name: string, fn: () => Promise<any>) => Promise<any>): void {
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
            scheduler.setTimeoutTask('rare_seed_auto_misc_retry', 30_000, tick);
            return Promise.resolve(null);
        }
        return runExclusive('rare_seed_auto', () => runRareSeedAutoTick()).catch(() => null);
    };
    activeScheduler = scheduler;
    activeTick = tick;
    scheduler.setTimeoutTask('rare_seed_auto_first', FIRST_TICK_DELAY_MS, tick);
    scheduler.setIntervalTask('rare_seed_auto', CHECK_INTERVAL_MS, tick);
}

function onRareSeedAutoConfigChanged(): void {
    rt.nextAt = 0;
    rt.lastLog = '';
    if (activeScheduler && activeTick) {
        try { activeScheduler.setTimeoutTask('rare_seed_auto_first', FIRST_TICK_DELAY_MS, activeTick); } catch { /* ignore */ }
    }
}

function resetRareSeedAutoRuntime(): void {
    rt.nextAt = 0;
    rt.lastLog = '';
}

module.exports = {
    SHOP_SERVICE,
    RARE_SEED_SHOP_ID,
    GOLD_CURRENCY_ID,
    getRefreshShopInfo,
    buyRefreshShopSlot,
    runRareSeedAutoTick,
    startRareSeedAuto,
    onRareSeedAutoConfigChanged,
    resetRareSeedAutoRuntime,
    readEnabled,
};
