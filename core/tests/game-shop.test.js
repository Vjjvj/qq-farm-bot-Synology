const assert = require('node:assert/strict');
const test = require('node:test');
const path = require('node:path');
const protobuf = require('protobufjs');

const root = new protobuf.Root().loadSync(['shoppb.proto', 'corepb.proto'].map(f => path.resolve(__dirname, '../src/proto', f)), { keepCase: true });

// 2026-12 登录抓包中农场场景 ShopProfiles 回包：2 种子 / 3 宠物 / 4 道具 / 8 稀有
const FARM_PROFILES_HEX = '0a0f08021206e7a78de5ad9018022201010a0f08031206e5aea0e789a918032201010a0f08041206e98193e585b718042201010a1708081206e7a880e69c8918082201013a06208083b5d906';

const GOODS = {
    15: { id: 15, shop_id: 2, item_id: 20002, item_count: 1, price_id: 1001, price_count: 2, one_buy_count: 99, conds: '最低等级:1' },
    16: { id: 16, shop_id: 2, item_id: 20003, item_count: 1, price_id: 1001, price_count: 4, one_buy_count: 99, conds: '最低等级:2' },
    90011: { id: 90011, shop_id: 3, item_id: 90011, item_count: 1, price_id: 1005, price_count: 4800, one_buy_count: 1, conds: '最低等级:8' },
    10002: { id: 10002, shop_id: 5, item_id: 60001, item_count: 1, price_id: 1007, price_count: 2, one_buy_count: 99, conds: '最低大农场等级:1' },
};
const ITEMS = {
    1001: { name: '金币' }, 1004: { name: '钻石' }, 1005: { name: '金豆豆' }, 1007: { name: '金券' },
    20002: { name: '白萝卜种子', desc: '种植后收获白萝卜' }, 20003: { name: '胡萝卜种子' }, 90011: { name: '柯基' }, 60001: { name: '鸡' },
};

function harness(options = {}) {
    const calls = [];
    const mock = (name, exports) => { const id = require.resolve(name); require.cache[id] = { id, filename: id, loaded: true, exports }; };
    const farm = options.farmProfiles ?? [{ shop_id: 2, shop_name: '种子', shop_type: 2 }, { shop_id: 3, shop_name: '宠物', shop_type: 3 }, { shop_id: 4, shop_name: '道具', shop_type: 4 }, { shop_id: 8, shop_name: '稀有', shop_type: 8 }];
    const ranch = options.ranchProfiles ?? [{ shop_id: 5, shop_name: '幼崽', shop_type: 5 }, { shop_id: 6, shop_name: '饲料', shop_type: 6 }, { shop_id: 7, shop_name: '仓鼠驿站', shop_type: 7, is_rotation_shop: true }];
    const shelves = options.shelves ?? {
        2: [
            { id: 15, bought_num: 0, price: 2, limit_count: 0, unlocked: true, item_id: 20002, item_count: 1, conds: [{ type: 1, param: 1 }] },
            { id: 16, bought_num: 0, price: 4, limit_count: 0, unlocked: false, item_id: 20003, item_count: 1, conds: [{ type: 1, param: 2 }] },
        ],
        3: [{ id: 90011, bought_num: 0, price: 4800, limit_count: 1, unlocked: true, item_id: 90011, item_count: 1, conds: [{ type: 1, param: 8 }] }],
        5: [{ id: 10002, bought_num: 1, price: 2, limit_count: 1, unlocked: true, item_id: 60001, item_count: 1, conds: [{ type: 3, param: 1 }] }],
    };
    mock('../dist/config/gameConfig', {
        getItemById: id => ITEMS[id] || null,
        getItemImageById: id => `img/${id}.png`,
        getShopGoodsById: id => GOODS[id],
        getItemName: id => ITEMS[id]?.name || `物品${id}`,
    });
    mock('../dist/utils/utils', { toNum: v => Number(v) || 0, getServerTimeSec: () => 1790215551 });
    const types = {
        ShopProfilesRequest: { create: v => v, encode: () => ({ finish: () => new Uint8Array() }) },
        ShopProfilesReply: { decode: body => body },
        RefreshShopInfoRequest: { create: v => v, encode: () => ({ finish: () => new Uint8Array() }) },
        RefreshShopInfoReply: { decode: body => body },
    };
    mock('../dist/utils/proto', { types });
    mock('../dist/utils/network', {
        sendMsgAsync: async (service, method, _body, ) => {
            calls.push({ service, method });
            if (method === 'ShopProfiles') {
                const scene = calls.length && options.lastScene;
                return { body: scene };
            }
            if (method === 'RefreshShopInfo') return { body: options.rare ?? { refresh_version: 3, slots: [{ slot_id: 1, item_id: 20003, stock: 2, currency_id: 1001, price: 100, limit_count: 2, discount_text: '7.5' }], timer: { next_refresh_time: 1790220000 } } };
            throw new Error(`unexpected ${method}`);
        },
    });
    // encode scene into body by overriding request create
    let scene = 0;
    types.ShopProfilesRequest.create = v => { scene = v.global_scene_id; return v; };
    require.cache[require.resolve('../dist/utils/network')].exports.sendMsgAsync = async (service, method) => {
        calls.push({ service, method, scene });
        if (method === 'ShopProfiles') {
            if (options.profilesFail) throw new Error('profiles failed');
            return { body: { shop_profiles: scene === 2 ? ranch : farm } };
        }
        if (method === 'RefreshShopInfo') return { body: options.rare ?? { refresh_version: 3, slots: [{ slot_id: 1, item_id: 20003, stock: 2, currency_id: 1001, price: 100, limit_count: 2, discount_text: '7.5' }], timer: { next_refresh_time: 1790220000 } } };
        throw new Error(`unexpected ${method}`);
    };
    const bought = [];
    mock('../dist/services/farm/api', {
        getShopInfo: async (shopId) => { calls.push({ method: 'ShopInfo', shopId }); return { goods_list: shelves[shopId] || [] }; },
        buyGoods: async (goodsId, num, price) => {
            bought.push({ goodsId, num, price });
            if (options.buyError) throw options.buyError;
            const goods = Object.values(shelves).flat().find(g => g.id === goodsId);
            const cfg = GOODS[goodsId];
            return { get_items: [{ id: goods.item_id, count: goods.item_count * num }], cost_items: [{ id: cfg.price_id, count: price * num }] };
        },
    });
    const bag = options.bag ?? [{ id: 1001, count: 1000 }, { id: 1005, count: 5000 }, { id: 1007, count: 10 }, { id: 20002, count: 7 }];
    mock('../dist/services/warehouse', {
        getBag: async () => { if (options.bagFail) throw new Error('bag'); return bag; },
        getBagItems: v => v,
    });
    mock('../dist/services/pay', { getDiamondBalance: async () => 3 });
    const id = require.resolve('../dist/services/game-shop');
    delete require.cache[id];
    return { service: require(id), calls, bought };
}

test('farm ShopProfiles capture decodes seed/pet/props/rare shops', () => {
    const reply = root.lookupType('gamepb.shoppb.ShopProfilesReply').decode(Buffer.from(FARM_PROFILES_HEX, 'hex'));
    assert.deepEqual(reply.shop_profiles.map(p => [Number(p.shop_id), p.shop_name]), [[2, '种子'], [3, '宠物'], [4, '道具'], [8, '稀有']]);
});

test('listGameShops merges farm and ranch profiles and drops rotation shop', async () => {
    const h = harness();
    const list = await h.service.listGameShops();
    assert.deepEqual(list.shops.map(s => [s.id, s.label, s.kind]), [
        [2, '种子商店', 'normal'], [3, '宠物商店', 'normal'], [4, '道具商店', 'normal'], [8, '稀有商店', 'rare'],
        [5, '牧场·幼崽', 'normal'], [6, '牧场·饲料', 'normal'],
    ]);
    assert.equal(list.fallback, false);
    assert.deepEqual(h.calls.filter(c => c.method === 'ShopProfiles').map(c => c.scene).sort(), [1, 2]);
});

test('listGameShops falls back to captured categories when ShopProfiles fails', async () => {
    const h = harness({ profilesFail: true });
    const list = await h.service.listGameShops();
    assert.equal(list.fallback, true);
    assert.deepEqual(list.shops.map(s => s.id), [2, 3, 4, 8, 5, 6]);
});

test('seed shop goods carry currency, unlock state, conditions and bag count', async () => {
    const h = harness();
    const catalog = await h.service.getGameShop('2');
    assert.equal(catalog.shop.id, 2);
    const [radish, carrot] = catalog.goods;
    assert.equal(radish.name, '白萝卜种子');
    assert.equal(radish.reward.description, '种植后收获白萝卜');
    assert.deepEqual([radish.price.id, radish.price.name, radish.price.count, radish.price.balance], [1001, '金币', 2, 1000]);
    assert.equal(radish.bagCount, 7);
    assert.equal(radish.purchasable, true);
    assert.equal(radish.premium, false);
    assert.equal(carrot.purchaseStatus, 'locked');
    assert.match(carrot.unavailableReason, /农场等级 2/);
    assert.equal(catalog.currencies.find(c => c.id === 1001).count, 1000);
});

test('non-gold currency goods are flagged premium and sold-out limits are reported', async () => {
    const h = harness();
    const pet = await h.service.getGameShop(3);
    assert.equal(pet.goods[0].premium, true);
    assert.equal(pet.goods[0].price.name, '金豆豆');
    assert.equal(pet.goods[0].maxCount, 1);
    const cub = await h.service.getGameShop(5);
    assert.equal(cub.goods[0].purchaseStatus, 'sold_out');
    assert.equal(cub.goods[0].conditions[0].label, '牧场等级 1');
});

test('rare shop is read-only and uses RefreshShopInfo', async () => {
    const h = harness();
    const rare = await h.service.getGameShop(8);
    assert.equal(rare.goods[0].purchaseStatus, 'read_only');
    assert.equal(rare.goods[0].discountText, '7.5折');
    assert.equal(rare.nextRefreshTime, 1790220000 * 1000);
    await assert.rejects(h.service.purchaseGameShopGoods({ shopId: 8, goodsId: 1, count: 1 }), e => e.code === 'SHOP_NOT_PURCHASABLE');
    assert.equal(h.bought.length, 0);
});

test('purchase validates parameters strictly', async () => {
    const h = harness();
    for (const input of [{ shopId: 'x', goodsId: 15, count: 1 }, { shopId: 2, goodsId: 0, count: 1 }, { shopId: 2, goodsId: 15, count: 1.5 }, { shopId: 2, goodsId: 15, count: -1 }, { shopId: 2, goodsId: 15, count: 10000 }]) {
        await assert.rejects(h.service.purchaseGameShopGoods(input), e => /^INVALID_/.test(e.code));
    }
    await assert.rejects(h.service.getGameShop('abc'), e => e.code === 'INVALID_SHOP_ID');
    await assert.rejects(h.service.getGameShop(7), e => e.code === 'SHOP_NOT_FOUND');
    assert.equal(h.bought.length, 0);
});

test('gold purchase sends BuyGoods with current unit price and returns refreshed catalog', async () => {
    const h = harness();
    const result = await h.service.purchaseGameShopGoods({ shopId: 2, goodsId: 15, count: 5, expectedPrice: { id: 1001, count: 2 } });
    assert.deepEqual(h.bought, [{ goodsId: 15, num: 5, price: 2 }]);
    assert.equal(result.purchase.rewards[0].name, '白萝卜种子');
    assert.equal(result.purchase.rewards[0].count, 5);
    assert.equal(result.purchase.costs[0].count, 10);
    assert.equal(result.catalog.shop.id, 2);
});

test('purchase rejects locked goods, price changes, insufficient balance and missing goods', async () => {
    const h = harness();
    await assert.rejects(h.service.purchaseGameShopGoods({ shopId: 2, goodsId: 16, count: 1 }), e => e.code === 'GOODS_UNAVAILABLE');
    await assert.rejects(h.service.purchaseGameShopGoods({ shopId: 2, goodsId: 15, count: 1, expectedPrice: { id: 1001, count: 3 } }), e => e.code === 'SHOP_OFFER_CHANGED');
    await assert.rejects(h.service.purchaseGameShopGoods({ shopId: 2, goodsId: 15, count: 600 }), e => e.code === 'INVALID_PURCHASE_COUNT');
    const poor = harness({ bag: [{ id: 1001, count: 5 }] });
    await assert.rejects(poor.service.purchaseGameShopGoods({ shopId: 2, goodsId: 15, count: 3 }), e => e.code === 'INSUFFICIENT_BALANCE');
    assert.equal(poor.bought.length, 0);
    await assert.rejects(h.service.purchaseGameShopGoods({ shopId: 2, goodsId: 999, count: 1 }), e => e.code === 'GOODS_NOT_FOUND');
    await assert.rejects(h.service.purchaseGameShopGoods({ shopId: 5, goodsId: 10002, count: 1, confirmPremium: true }), e => e.code === 'GOODS_SOLD_OUT');
    assert.equal(h.bought.length, 0);
});

test('premium currency purchase requires explicit confirmation', async () => {
    const h = harness();
    await assert.rejects(h.service.purchaseGameShopGoods({ shopId: 3, goodsId: 90011, count: 1 }), e => e.code === 'PREMIUM_CONFIRM_REQUIRED');
    assert.equal(h.bought.length, 0);
    await h.service.purchaseGameShopGoods({ shopId: 3, goodsId: 90011, count: 1, confirmPremium: true });
    assert.deepEqual(h.bought, [{ goodsId: 90011, num: 1, price: 4800 }]);
});

test('balance read failure blocks paid purchases instead of guessing', async () => {
    const h = harness({ bagFail: true });
    const catalog = await h.service.getGameShop(2);
    assert.equal(catalog.goods[0].price.balance, null);
    assert.equal(catalog.goods[0].bagCount, null);
    await assert.rejects(h.service.purchaseGameShopGoods({ shopId: 2, goodsId: 15, count: 1 }), e => e.code === 'SHOP_BALANCE_UNAVAILABLE');
    assert.equal(h.bought.length, 0);
});

test('server purchase errors propagate without fake success', async () => {
    const h = harness({ buyError: Object.assign(new Error('code=1001 金币不足'), { code: 1001 }) });
    await assert.rejects(h.service.purchaseGameShopGoods({ shopId: 2, goodsId: 15, count: 1 }), /金币不足/);
});
