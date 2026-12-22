export {};
/**
 * 游戏商店（ShopService）手动浏览与购买。
 *
 * - ShopProfiles({ global_scene_id: 1 }) 返回农场商店分类（抓包：2 种子 / 3 宠物 / 4 道具 / 8 稀有）
 * - ShopProfiles({ global_scene_id: 2 }) 返回牧场商店分类（抓包：5 幼崽 / 6 饲料 / 7 仓鼠驿站）
 * - ShopInfo({ shop_id }) 返回货架；币种由 Goods 配置 price_id 决定
 * - BuyGoods({ goods_id, num, price }) 购买
 * - 稀有商店（shop_id=8）走 RefreshShopInfo / RefreshShopBuy，这里只读展示，不提供购买
 * - 仓鼠驿站（shop_id=7）是轮换商店，走 RotationShopInfo，这里不展示
 *
 * 本模块只服务手动页面，不改动自动买种子 / 买化肥 / 牧场商店 / 稀有种子自动购买逻辑。
 */

const { getItemById, getItemImageById, getShopGoodsById, getItemName } = require('../config/gameConfig');
const { getServerTimeSec, toNum } = require('../utils/utils');

const SHOP_SERVICE = 'gamepb.shoppb.ShopService';
const GOLD_CURRENCY_ID = 1001;
const DIAMOND_CURRENCY_ID = 1004;
const RARE_SEED_SHOP_ID = 8;
const ROTATION_SHOP_ID = 7;
const PET_SHOP_ID = 3;
// 宠物商店出售的宠物（购买后得到同 ID 的宠物卡，需激活）
const PET_CARD_IDS = new Set([90001, 90002, 90003, 90011, 90021, 90031]);
const MAX_PURCHASE_COUNT = 9999;

const FALLBACK_PROFILES: Record<number, Array<{ shop_id: number; shop_name: string; shop_type: number }>> = {
    1: [
        { shop_id: 2, shop_name: '种子', shop_type: 2 },
        { shop_id: 3, shop_name: '宠物', shop_type: 3 },
        { shop_id: 4, shop_name: '道具', shop_type: 4 },
        { shop_id: 8, shop_name: '稀有', shop_type: 8 },
    ],
    2: [
        { shop_id: 5, shop_name: '幼崽', shop_type: 5 },
        { shop_id: 6, shop_name: '饲料', shop_type: 6 },
    ],
};

const CURRENCY_FALLBACK_NAMES: Record<number, string> = { 1001: '金币', 1002: '点券', 1004: '钻石', 1005: '金豆豆', 1007: '金券' };

const COND_LABELS: Record<number, string> = { 1: '农场等级', 2: '解锁卡', 3: '牧场等级', 4: '探险等级' };

let purchaseTail: Promise<void> = Promise.resolve();

function businessError(code: string, message: string): Error {
    const error: any = new Error(message);
    error.code = code;
    return error;
}

function positiveInteger(value: unknown, code: string, label: string): number {
    const text = String(value ?? '').trim();
    if (!/^[1-9]\d*$/.test(text)) throw businessError(code, `${label} 必须是正整数`);
    const result = Number(text);
    if (!Number.isSafeInteger(result)) throw businessError(code, `${label} 数值过大`);
    return result;
}

function currencyName(id: number): string {
    if (id <= 0) return '未知货币';
    const name = getItemById(id)?.name;
    return String(name || CURRENCY_FALLBACK_NAMES[id] || getItemName(id) || `货币${id}`);
}

function itemDto(idInput: any, countInput: any, fallbackName = ''): any {
    const id = Math.max(0, toNum(idInput));
    const metadata = id > 0 ? getItemById(id) : null;
    return {
        id,
        count: Math.max(0, toNum(countInput)),
        name: String(metadata?.name || fallbackName || (id > 0 ? getItemName(id) : '未知物品')),
        image: id > 0 ? getItemImageById(id) : '',
        rarity: Math.max(0, Number(metadata?.rarity) || 0),
        description: String(metadata?.desc || ''),
    };
}

async function sendShop(method: string, requestType: string, replyType: string, payload: any): Promise<any> {
    const { sendMsgAsync } = require('../utils/network');
    const { types } = require('../utils/proto');
    const body = Buffer.from(types[requestType].encode(types[requestType].create(payload)).finish());
    const { body: replyBody } = await sendMsgAsync(SHOP_SERVICE, method, body);
    return types[replyType].decode(replyBody);
}

async function readProfiles(sceneId: number): Promise<{ profiles: any[]; fallback: boolean }> {
    try {
        const reply = await sendShop('ShopProfiles', 'ShopProfilesRequest', 'ShopProfilesReply', { global_scene_id: sceneId });
        const profiles = (Array.isArray(reply?.shop_profiles) ? reply.shop_profiles : [])
            .filter((profile: any) => toNum(profile?.shop_id) > 0);
        if (profiles.length) return { profiles, fallback: false };
    } catch {
        // 商店分类读取失败时使用抓包确认过的默认分类，货架仍以 ShopInfo 为准。
    }
    return { profiles: FALLBACK_PROFILES[sceneId] || [], fallback: true };
}

function shopKind(profile: any): 'normal' | 'rare' | 'rotation' {
    const id = toNum(profile?.shop_id);
    if (id === ROTATION_SHOP_ID || profile?.is_rotation_shop === true || toNum(profile?.shop_type) === 7) return 'rotation';
    if (id === RARE_SEED_SHOP_ID || toNum(profile?.shop_type) === 8) return 'rare';
    return 'normal';
}

/** 商店分类列表：农场（scene 1）+ 牧场（scene 2），轮换商店除外。 */
async function listGameShops(): Promise<any> {
    const [farm, ranch] = await Promise.all([readProfiles(1), readProfiles(2)]);
    const shops: any[] = [];
    const seen = new Set<number>();
    for (const [scene, result] of [[1, farm], [2, ranch]] as Array<[number, { profiles: any[]; fallback: boolean }]>) {
        for (const profile of result.profiles) {
            const id = toNum(profile.shop_id);
            const kind = shopKind(profile);
            if (kind === 'rotation' || seen.has(id)) continue;
            seen.add(id);
            const name = String(profile.shop_name || `商店${id}`);
            shops.push({
                id,
                name,
                label: scene === 2 ? `牧场·${name}` : `${name}商店`,
                type: toNum(profile.shop_type),
                scene,
                kind,
                purchasable: kind === 'normal',
            });
        }
    }
    return { shops, fallback: farm.fallback || ranch.fallback, serverTime: getServerTimeSec() * 1000 };
}

async function readBagCounts(): Promise<Map<number, number> | null> {
    try {
        const warehouse = require('./warehouse');
        const reply = await warehouse.getBag();
        const counts = new Map<number, number>();
        for (const item of warehouse.getBagItems(reply) || []) {
            const id = toNum(item?.id);
            if (id > 0) counts.set(id, (counts.get(id) || 0) + Math.max(0, toNum(item?.count)));
        }
        return counts;
    } catch {
        return null;
    }
}

async function currencyBalances(ids: number[], bag: Map<number, number> | null): Promise<Record<string, number | null>> {
    const balances: Record<string, number | null> = {};
    for (const id of new Set(ids.filter(id => id > 0))) {
        balances[String(id)] = bag ? (bag.get(id) || 0) : null;
    }
    if (ids.includes(DIAMOND_CURRENCY_ID)) {
        try {
            balances[String(DIAMOND_CURRENCY_ID)] = Math.max(0, toNum(await require('./pay').getDiamondBalance()));
        } catch {
            balances[String(DIAMOND_CURRENCY_ID)] = null;
        }
    }
    return balances;
}

function conditionList(goods: any, config: any): Array<{ type: number; param: number; label: string }> {
    const conds = Array.isArray(goods?.conds) ? goods.conds : [];
    const result = conds.map((cond: any) => {
        const type = toNum(cond?.type);
        const param = toNum(cond?.param);
        const base = COND_LABELS[type] || `条件${type}`;
        return { type, param, label: type === 2 ? `需要${base}` : `${base} ${param}` };
    });
    if (!result.length && config?.conds) {
        for (const part of String(config.conds).split(/[;；]/)) {
            const [label, value] = part.split(':');
            if (label && label.trim()) result.push({ type: 0, param: Number(value) || 0, label: value ? `${label.trim()} ${value.trim()}` : label.trim() });
        }
    }
    return result;
}

function goodsCurrency(goods: any, shopId: number): { currencyId: number; config: any } {
    const config = getShopGoodsById(toNum(goods?.id));
    const currencyId = config && toNum(config.shop_id) === shopId && toNum(config.item_id) === toNum(goods?.item_id)
        ? Math.max(0, toNum(config.price_id)) : 0;
    return { currencyId, config: config || null };
}

function normalGoodsDto(goods: any, shopId: number, balances: Record<string, number | null>, bag: Map<number, number> | null, now: number): any {
    const { currencyId, config } = goodsCurrency(goods, shopId);
    const start = toNum(goods.discount_start_time);
    const end = toNum(goods.discount_end_time);
    const promotionActive = start > 0 && end > start && start <= now && now < end;
    const basePrice = Math.max(0, toNum(goods.price));
    const price = promotionActive ? Math.max(0, toNum(goods.discount_price)) : basePrice;
    const reward = itemDto(goods.item_id, goods.item_count);
    const limitMax = Math.max(0, toNum(goods.limit_count));
    const bought = Math.max(0, toNum(goods.bought_num));
    const limit = limitMax > 0 ? { bought, max: limitMax, remaining: Math.max(0, limitMax - bought) } : null;
    const conditions = conditionList(goods, config);
    const expired = toNum(goods.end_time) > 0 && now >= toNum(goods.end_time);
    const valid = currencyId > 0 && reward.id > 0 && reward.count > 0;
    const status = goods.owned ? 'owned'
        : limit?.remaining === 0 ? 'sold_out'
            : goods.unlocked !== true ? 'locked'
                : expired ? 'expired'
                    : !valid ? 'unavailable' : 'available';
    const reason = status === 'owned' ? '已拥有'
        : status === 'sold_out' ? '已达限购上限'
            : status === 'locked' ? (conditions.length ? `未解锁：需${conditions.map(c => c.label).join('、')}` : '尚未解锁')
                : status === 'expired' ? '商品已下架'
                    : currencyId <= 0 ? '商品币种未确认，请更新游戏资源' : !valid ? '商品内容未确认' : '';
    const balance = currencyId > 0 && Object.hasOwn(balances, String(currencyId)) ? balances[String(currencyId)] : null;
    const oneBuy = Math.max(0, toNum(config?.one_buy_count));
    return {
        id: toNum(goods.id),
        goodsId: toNum(goods.id),
        slotId: 0,
        name: reward.name,
        reward,
        itemId: reward.id,
        price: { id: currencyId, count: price, name: currencyName(currencyId), image: currencyId > 0 ? getItemImageById(currencyId) : '', balance },
        originalPrice: promotionActive && basePrice > price ? basePrice : null,
        isFree: valid && price === 0,
        premium: currencyId > 0 && currencyId !== GOLD_CURRENCY_ID,
        limit,
        conditions,
        requiredLevel: conditions.find(c => c.type === 1 || c.type === 3 || c.type === 4)?.param ?? null,
        unlocked: goods.unlocked === true,
        owned: goods.owned === true,
        bagCount: bag ? (bag.get(reward.id) || 0) : null,
        oneBuyCount: oneBuy > 0 ? oneBuy : null,
        maxCount: oneBuy > 0 ? oneBuy : MAX_PURCHASE_COUNT,
        endTime: Math.max(0, toNum(goods.end_time)) * 1000,
        discountText: '',
        purchaseStatus: status,
        unavailableReason: reason,
        purchasable: status === 'available',
    };
}

async function rareShopDto(shop: any, bag: Map<number, number> | null): Promise<any> {
    const reply = await sendShop('RefreshShopInfo', 'RefreshShopInfoRequest', 'RefreshShopInfoReply', { shop_id: RARE_SEED_SHOP_ID });
    const slots = Array.isArray(reply?.slots) ? reply.slots : [];
    const currencyIds: number[] = slots.map((slot: any) => toNum(slot.currency_id));
    const balances = await currencyBalances(currencyIds, bag);
    const goods = slots.map((slot: any) => {
        const currencyId = Math.max(0, toNum(slot.currency_id));
        const reward = itemDto(slot.item_id, 1);
        const stock = Math.max(0, toNum(slot.stock));
        const limitMax = Math.max(0, toNum(slot.limit_count));
        return {
            id: toNum(slot.slot_id),
            goodsId: 0,
            slotId: toNum(slot.slot_id),
            name: reward.name,
            reward,
            itemId: reward.id,
            price: { id: currencyId, count: Math.max(0, toNum(slot.price)), name: currencyName(currencyId), image: currencyId > 0 ? getItemImageById(currencyId) : '', balance: balances[String(currencyId)] ?? null },
            originalPrice: null,
            isFree: false,
            premium: currencyId > 0 && currencyId !== GOLD_CURRENCY_ID,
            limit: { bought: Math.max(0, limitMax - stock), max: limitMax, remaining: stock },
            conditions: [],
            requiredLevel: null,
            unlocked: true,
            owned: false,
            bagCount: bag ? (bag.get(reward.id) || 0) : null,
            oneBuyCount: null,
            maxCount: stock,
            endTime: 0,
            discountText: slot.discount_text ? `${slot.discount_text}折` : '',
            purchaseStatus: stock > 0 ? 'read_only' : 'sold_out',
            unavailableReason: stock > 0 ? '稀有商店仅展示，请在游戏内购买' : '已售罄',
            purchasable: false,
        };
    });
    return {
        shop,
        nextRefreshTime: Math.max(0, toNum(reply?.timer?.next_refresh_time)) * 1000,
        currencies: currencyIds,
        balances,
        goods,
    };
}

/** 某个商店的货架（含余额、背包持有数、解锁/限购状态）。 */
async function getGameShop(shopIdInput: unknown): Promise<any> {
    const shopId = positiveInteger(shopIdInput, 'INVALID_SHOP_ID', 'shopId');
    const list = await listGameShops();
    const shop = list.shops.find((entry: any) => entry.id === shopId);
    if (!shop) throw businessError('SHOP_NOT_FOUND', '商店不存在或不支持查看');
    const bag = await readBagCounts();
    const now = getServerTimeSec();

    if (shop.kind === 'rare') {
        const rare = await rareShopDto(shop, bag);
        const ids = Array.from(new Set<number>(rare.currencies.filter((id: number) => id > 0)));
        return {
            shop,
            shops: list.shops,
            serverTime: now * 1000,
            nextRefreshTime: rare.nextRefreshTime,
            currencies: ids.map(id => ({ id, name: currencyName(id), image: getItemImageById(id), count: rare.balances[String(id)] ?? 0, balanceKnown: rare.balances[String(id)] !== null && rare.balances[String(id)] !== undefined })),
            goods: rare.goods,
        };
    }

    const reply = await require('./farm/api').getShopInfo(shopId);
    const rows = Array.isArray(reply?.goods_list) ? reply.goods_list : [];
    const currencyIds: number[] = rows.map((goods: any) => goodsCurrency(goods, shopId).currencyId);
    const balances = await currencyBalances(currencyIds, bag);
    const ids = Array.from(new Set<number>(currencyIds.filter((id: number) => id > 0)));
    // 始终展示金币余额，便于对照。
    if (!ids.includes(GOLD_CURRENCY_ID)) {
        ids.unshift(GOLD_CURRENCY_ID);
        Object.assign(balances, await currencyBalances([GOLD_CURRENCY_ID], bag));
    }
    return {
        shop,
        shops: list.shops,
        serverTime: now * 1000,
        nextRefreshTime: 0,
        currencies: ids.map(id => ({ id, name: currencyName(id), image: getItemImageById(id), count: balances[String(id)] ?? 0, balanceKnown: balances[String(id)] !== null && balances[String(id)] !== undefined })),
        goods: rows.map((goods: any) => normalGoodsDto(goods, shopId, balances, bag, now)),
    };
}

function serializePurchase<T>(operation: () => Promise<T>): Promise<T> {
    const result = purchaseTail.then(operation, operation);
    purchaseTail = result.then(() => undefined, () => undefined);
    return result;
}

/**
 * 手动购买商店商品。
 * input: { shopId, goodsId, count, expectedPrice?: { id, count }, confirmPremium?: boolean }
 */
async function purchaseGameShopGoods(input: any): Promise<any> {
    const shopId = positiveInteger(input?.shopId, 'INVALID_SHOP_ID', 'shopId');
    const goodsId = positiveInteger(input?.goodsId, 'INVALID_GOODS_ID', 'goodsId');
    const count = positiveInteger(input?.count ?? 1, 'INVALID_PURCHASE_COUNT', 'count');
    if (count > MAX_PURCHASE_COUNT) throw businessError('INVALID_PURCHASE_COUNT', '购买数量超过上限');
    if (shopId === RARE_SEED_SHOP_ID || shopId === ROTATION_SHOP_ID) {
        throw businessError('SHOP_NOT_PURCHASABLE', '该商店不支持在游戏商店页面购买');
    }

    return serializePurchase(async () => {
        const before = await getGameShop(shopId);
        const goods = before.goods.find((entry: any) => entry.id === goodsId);
        if (!goods) throw businessError('GOODS_NOT_FOUND', '商品已不在当前商店中，请刷新后重试');
        if (!goods.purchasable) throw businessError(goods.purchaseStatus === 'sold_out' ? 'GOODS_SOLD_OUT' : 'GOODS_UNAVAILABLE', goods.unavailableReason || '商品当前不可购买');
        const expected = input?.expectedPrice;
        if (expected && (Number(expected.id) !== goods.price.id || Number(expected.count) !== goods.price.count)) {
            throw businessError('SHOP_OFFER_CHANGED', '商品价格已变化，请刷新后重新确认');
        }
        if (goods.premium && input?.confirmPremium !== true) {
            throw businessError('PREMIUM_CONFIRM_REQUIRED', `该商品使用${goods.price.name}购买，请确认后再购买`);
        }
        if (count > goods.maxCount) throw businessError('INVALID_PURCHASE_COUNT', `单次最多购买 ${goods.maxCount} 份`);
        if (goods.limit && goods.limit.remaining < count) throw businessError('PURCHASE_LIMIT_EXCEEDED', '购买数量超过剩余限购数量');
        const amount = goods.price.count * count;
        const rewardAmount = goods.reward.count * count;
        if (!Number.isSafeInteger(amount) || !Number.isSafeInteger(rewardAmount)) throw businessError('INVALID_PURCHASE_COUNT', '购买数量无效');
        if (amount > 0 && (goods.price.balance === null || goods.price.balance < amount)) {
            throw businessError(goods.price.balance === null ? 'SHOP_BALANCE_UNAVAILABLE' : 'INSUFFICIENT_BALANCE',
                goods.price.balance === null ? `${goods.price.name}余额未确认，请刷新后重试` : `${goods.price.name}余额不足`);
        }

        const reply = await require('./farm/api').buyGoods(goodsId, count, goods.price.count);
        // 宠物商店买到的是宠物卡，需要激活后才算已获得（川蜀纪行宠物旅行只认已激活的宠物）。
        // 购买成功后顺手激活；失败不影响购买结果，川蜀纪行读取状态时还会再尝试激活。
        if (shopId === PET_SHOP_ID && PET_CARD_IDS.has(Number(goods.itemId))) {
            try {
                const { types } = require('../../utils/proto');
                const { sendMsgAsync } = require('../../utils/network');
                const body = types.ActivateDogRequest.encode(types.ActivateDogRequest.create({ dog_id: Number(goods.itemId) })).finish();
                await sendMsgAsync('gamepb.dogpb.DogService', 'ActivateDog', body);
            } catch { /* 已激活或激活失败都不影响购买结果 */ }
        }
        const rewards = (reply?.get_items || []).map((item: any) => itemDto(item?.id, item?.count)).filter((item: any) => item.count > 0);
        const costs = (reply?.cost_items || []).map((item: any) => itemDto(item?.id, item?.count)).filter((item: any) => item.count > 0);
        let catalog = null;
        try { catalog = await getGameShop(shopId); } catch {}
        return {
            purchase: {
                shopId,
                goodsId,
                count,
                name: goods.name,
                rewards: rewards.length ? rewards : [{ ...goods.reward, count: rewardAmount }],
                costs: costs.length ? costs : (amount > 0 ? [{ id: goods.price.id, count: amount, name: goods.price.name, image: goods.price.image }] : []),
            },
            catalog,
            refreshRequired: !catalog,
        };
    });
}

module.exports = {
    listGameShops,
    getGameShop,
    purchaseGameShopGoods,
    GOLD_CURRENCY_ID,
};
