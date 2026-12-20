const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'dog-food-'));
process.env.QQ_FARM_DATA_DIR = DATA_DIR;
process.env.FARM_ACCOUNT_ID = '12';

const dist = rel => require.resolve(path.join('..', 'dist', rel));
const mock = (rel, exports) => { const id = dist(rel); require.cache[id] = { id, filename: id, loaded: true, exports }; };

const logs = [];
const realUtils = require('../dist/utils/utils');
mock('utils/utils', {
    ...realUtils,
    log: (t, m) => logs.push(`${t}|${m}`),
    logWarn: (t, m) => logs.push(`WARN|${t}|${m}`),
});

const state = {
    gold: 100000,
    ticket: 100,
    activeDogId: 90031,
    protectDuration: 0,
    maxProtectDuration: 30 * 86400,
    bag: { 90004: 0, 90005: 0, 90006: 0 },
    mallGoods: [],
    usedCalls: [],
    boughtCalls: [],
};

const DUR = { 90004: 86400, 90005: 259200, 90006: 432000 };

function makeSnapshot() {
    return {
        activeDogId: state.activeDogId,
        protectDuration: state.protectDuration,
        maxProtectDuration: state.maxProtectDuration,
        foods: [90004, 90005, 90006].map(id => ({ id, duration: DUR[id], bagCount: state.bag[id] || 0 })),
    };
}

mock('utils/network', {
    getUserState: () => ({ gid: 1, gold: state.gold, ticket: state.ticket }),
});

mock('services/pets', {
    getPetInfo: async () => makeSnapshot(),
    useDogFood: async (itemId, count) => {
        state.usedCalls.push({ itemId, count });
        state.bag[itemId] = Math.max(0, (state.bag[itemId] || 0) - count);
        state.protectDuration += DUR[itemId] * count;
        return makeSnapshot();
    },
});

mock('services/mall', {
    getMallGoodsList: async () => state.mallGoods,
    purchaseMallGoods: async (goodsId, count) => {
        state.boughtCalls.push({ goodsId, count });
        if (goodsId === 1006) {
            state.ticket -= 33 * count;
            state.bag[90004] += count;
            state.bag[90005] += count;
            state.bag[90006] += count;
        }
        return { success: true };
    },
});

const store = require('../dist/models/store');
const dogAuto = require('../dist/services/dog-food-auto');

test.after(() => fs.rmSync(DATA_DIR, { recursive: true, force: true }));

function reset() {
    logs.length = 0;
    state.gold = 100000;
    state.ticket = 100;
    state.activeDogId = 90031;
    state.protectDuration = 0;
    state.bag = { 90004: 0, 90005: 0, 90006: 0 };
    state.usedCalls = [];
    state.boughtCalls = [];
    state.mallGoods = [
        { goods_id: 1006, name: '狗粮礼包', price: { id: 1002, count: 33 }, reward_items: [{ id: 90004, count: 1 }, { id: 90005, count: 1 }, { id: 90006, count: 1 }] },
        { goods_id: 1015, name: '1天狗粮', price: { id: 1004, count: 4 }, reward_items: [{ id: 90004, count: 1 }] },
        { goods_id: 1016, name: '3天狗粮', price: { id: 1004, count: 11 }, reward_items: [{ id: 90005, count: 1 }] },
        { goods_id: 1017, name: '5天狗粮', price: { id: 1004, count: 18 }, reward_items: [{ id: 90006, count: 1 }] },
    ];
    dogAuto.resetDogFoodAutoRuntime();
    store.applyConfigSnapshot({ automation: { dog_food_auto_feed: true, dog_food_auto_buy: false } }, { accountId: '12' });
}

test('默认只自动补充背包狗粮（优先 5天->3天->1天），不自动购买', async () => {
    reset();
    state.bag = { 90004: 1, 90005: 1, 90006: 1 };
    const res = await dogAuto.runDogFoodAutoTick(1e12, { force: true });
    assert.equal(res.boughtPacks, 0);
    assert.equal(res.fedCount, 1);
    assert.deepEqual(state.usedCalls, [{ itemId: 90006, count: 1 }]);
    assert.deepEqual(state.boughtCalls, []);
});

test('开启自动购买且背包无狗粮时购买 1006 狗粮礼包(33点券)并立即全部补充', async () => {
    reset();
    store.applyConfigSnapshot({ automation: { dog_food_auto_feed: true, dog_food_auto_buy: true } }, { accountId: '12' });
    const res = await dogAuto.runDogFoodAutoTick(2e12, { force: true });
    assert.equal(res.boughtPacks, 1);
    assert.equal(res.fedCount, 3);
    assert.equal(res.fedSeconds, 777600);
    assert.deepEqual(state.boughtCalls, [{ goodsId: 1006, count: 1 }]);
    assert.deepEqual(state.usedCalls.map(c => c.itemId), [90006, 90005, 90004]);
});

test('绝不购买钻石(1004)狗粮商品；点券不足时跳过', async () => {
    reset();
    store.applyConfigSnapshot({ automation: { dog_food_auto_feed: true, dog_food_auto_buy: true } }, { accountId: '12' });
    state.mallGoods = state.mallGoods.filter(g => g.goods_id !== 1006);
    const res1 = await dogAuto.runDogFoodAutoTick(3e12, { force: true });
    assert.equal(res1.boughtPacks, 0);
    assert.equal(res1.skipped, 'no_safe_goods');
    assert.deepEqual(state.boughtCalls, []);

    reset();
    store.applyConfigSnapshot({ automation: { dog_food_auto_feed: true, dog_food_auto_buy: true } }, { accountId: '12' });
    state.ticket = 20;
    const res2 = await dogAuto.runDogFoodAutoTick(4e12, { force: true });
    assert.equal(res2.boughtPacks, 0);
    assert.equal(res2.skipped, 'insufficient_balance');
});
