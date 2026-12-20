const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'rare-seed-'));
process.env.QQ_FARM_DATA_DIR = DATA_DIR;
process.env.FARM_ACCOUNT_ID = '11';

const dist = rel => require.resolve(path.join('..', 'dist', rel));
const mock = (rel, exports) => { const id = dist(rel); require.cache[id] = { id, filename: id, loaded: true, exports }; };

const logs = [];
const realUtils = require('../dist/utils/utils');
mock('utils/utils', {
    ...realUtils,
    getServerTimeSec: () => 1797743400,
    log: (t, m) => logs.push(`${t}|${m}`),
    logWarn: (t, m) => logs.push(`WARN|${t}|${m}`),
});

const { loadProto, types } = require('../dist/utils/proto');

const net = {
    gold: 500000,
    slots: [],
    calls: [],
};

mock('utils/network', {
    getUserState: () => ({ gid: 1, gold: net.gold, ticket: 100 }),
    sendMsgAsync: async (service, method, body) => {
        net.calls.push({ service, method, body: Buffer.from(body) });
        if (service === 'gamepb.shoppb.ShopService' && method === 'RefreshShopInfo') {
            const req = types.RefreshShopInfoRequest.decode(body);
            assert.equal(Number(req.shop_id), 8);
            return {
                body: types.RefreshShopInfoReply.encode({
                    refresh_version: 1,
                    slots: net.slots,
                    timer: { next_refresh_time: 1797782400 },
                    shop_config_id: 10002,
                }).finish(),
            };
        }
        if (service === 'gamepb.shoppb.ShopService' && method === 'RefreshShopBuy') {
            const req = types.RefreshShopBuyRequest.decode(body);
            const slot = net.slots.find(s => Number(s.slot_id) === Number(req.slot_id));
            return {
                body: types.RefreshShopBuyReply.encode({
                    slot: { ...slot, stock: Math.max(0, Number(slot.stock) - Number(req.count)) },
                    get_item: { id: slot.item_id, count: req.count },
                    cost_item: { id: slot.currency_id, count: Number(slot.price) * Number(req.count) },
                }).finish(),
            };
        }
        throw new Error(`unexpected ${service}.${method}`);
    },
});

const store = require('../dist/models/store');
const rareShop = require('../dist/services/rare-seed-shop');

test.before(() => loadProto());
test.after(() => fs.rmSync(DATA_DIR, { recursive: true, force: true }));

function reset() {
    logs.length = 0;
    net.calls = [];
    net.gold = 500000;
    net.slots = [
        { slot_id: 1, item_id: 20267, stock: 4, currency_id: 1001, price: 40000, limit_count: 4 },
        { slot_id: 2, item_id: 20528, stock: 10, currency_id: 1001, price: 10000, limit_count: 10, discount_text: '5' },
        { slot_id: 3, item_id: 20251, stock: 9, currency_id: 1001, price: 20000, limit_count: 9 },
        { slot_id: 4, item_id: 29004, stock: 1, currency_id: 1004, price: 12, limit_count: 1, discount_text: '7.5' },
    ];
    rareShop.resetRareSeedAutoRuntime();
    store.applyConfigSnapshot({ automation: { rare_seed_auto_buy: true } }, { accountId: '11' });
}

test('仅自动购买金币(1001)稀有种子，严格跳过钻石(1004)与点券(1002)', async () => {
    reset();
    net.slots.push({ slot_id: 5, item_id: 29005, stock: 2, currency_id: 1002, price: 10, limit_count: 2 });
    const res = await rareShop.runRareSeedAutoTick(1e12, { force: true });
    assert.equal(res.boughtSlots, 3);
    assert.equal(res.boughtCount, 4 + 10 + 9);
    assert.equal(res.goldSpent, 160000 + 100000 + 180000);
    assert.equal(res.skippedNonGold, 2);
    const buys = net.calls.filter(c => c.method === 'RefreshShopBuy').map(c => types.RefreshShopBuyRequest.decode(c.body));
    assert.deepEqual(buys.map(b => [Number(b.shop_id), Number(b.refresh_version), Number(b.slot_id), Number(b.count)]), [
        [8, 1, 1, 4],
        [8, 1, 2, 10],
        [8, 1, 3, 9],
    ]);
});

test('金币不足时按可买数量扣减并跳过买不起的槽位', async () => {
    reset();
    net.gold = 95000;
    const res = await rareShop.runRareSeedAutoTick(2e12, { force: true });
    // slot 1: floor(95000/40000)=2 (80000), left 15000 -> slot 2: floor(15000/10000)=1 (10000), left 5000 -> slot 3: 0
    assert.equal(res.boughtSlots, 2);
    assert.equal(res.boughtCount, 3);
    assert.equal(res.goldSpent, 90000);
});

test('开关关闭时不发请求', async () => {
    reset();
    store.applyConfigSnapshot({ automation: { rare_seed_auto_buy: false } }, { accountId: '11' });
    const res = await rareShop.runRareSeedAutoTick(3e12, { force: true });
    assert.equal(res.boughtSlots, 0);
    assert.deepEqual(net.calls, []);
});
