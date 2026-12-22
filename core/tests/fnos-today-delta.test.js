// 2026-12-22 今日农场 / 今日牧场：经验、资产、库存每日净增减
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createTodayDeltaTracker } = require('../dist/runtime/fnos-today-delta');
const { createOverviewWriter } = require('../dist/runtime/fnos-overview-writer');
const { createOverviewCache } = require('../dist/runtime/fnos-overview-cache');

function setup(date = '2026-12-22') {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fnos-delta-'));
    const day = { value: date };
    const tracker = createTodayDeltaTracker({ dir, dateKey: () => day.value });
    return { dir, day, tracker };
}
const farmStatus = (o = {}) => ({
    connection: { connected: o.connected !== false },
    status: { level: o.level ?? 12, gold: o.gold ?? 1000, coupon: o.coupon ?? 500, goldBean: o.goldBean ?? 3, exp: o.exp ?? 20000 },
});
const item = (view, space, group, key) => (view[space][group] || []).find(i => i.key === key);

test('第一次读到真实余额：基准 = 当前，增减为 0', () => {
    const { tracker } = setup();
    tracker.observeFarmStatus('a', farmStatus({ coupon: 500 }));
    const v = tracker.view('a');
    assert.equal(item(v, 'farm', 'assets', 'coupon').delta, 0);
    assert.equal(item(v, 'farm', 'assets', 'gold').delta, 0);
});

test('点券：领 100 → +100，花 20 → +80，再花 130 → -50；其它资产同理', () => {
    const { tracker } = setup();
    tracker.observeFarmStatus('a', farmStatus({ coupon: 500, gold: 1000 }));
    tracker.observeFarmStatus('a', farmStatus({ coupon: 600, gold: 1500 }));
    assert.equal(item(tracker.view('a'), 'farm', 'assets', 'coupon').delta, 100);
    tracker.observeFarmStatus('a', farmStatus({ coupon: 580, gold: 1500 }));
    assert.equal(item(tracker.view('a'), 'farm', 'assets', 'coupon').delta, 80);
    tracker.observeFarmStatus('a', farmStatus({ coupon: 450, gold: 900 }));
    const v = tracker.view('a');
    assert.equal(item(v, 'farm', 'assets', 'coupon').delta, -50);
    assert.equal(item(v, 'farm', 'assets', 'gold').delta, -100);
});

test('未加载 / 未连接 / 未登录的数值不会把基准写成 0，也不会覆盖', () => {
    const { tracker } = setup();
    // 未连接：忽略
    tracker.observeFarmStatus('a', farmStatus({ connected: false, coupon: 0, gold: 0 }));
    // 等级 0（登录数据未就绪）：忽略
    tracker.observeFarmStatus('a', farmStatus({ level: 0, coupon: 0 }));
    assert.equal(tracker.view('a').farm.assets.length, 0);
    tracker.observeFarmStatus('a', farmStatus({ coupon: 500 }));
    // 之后出现空值：不覆盖
    tracker.observe('a', { coupon: null, gold: undefined, goldBean: '', diamond: 'abc' });
    tracker.observeFarmStatus('a', farmStatus({ connected: false, coupon: 0 }));
    tracker.observeFarmStatus('a', farmStatus({ coupon: 600 }));
    const v = tracker.view('a');
    assert.equal(item(v, 'farm', 'assets', 'coupon').delta, 100);
    assert.equal(item(v, 'farm', 'assets', 'diamond'), undefined, '钻石没查到就不显示');
    // 钻石第一次真实读数
    tracker.observeDiamond('a', null);
    assert.equal(item(tracker.view('a'), 'farm', 'assets', 'diamond'), undefined);
    tracker.observeDiamond('a', 30);
    tracker.observeDiamond('a', 25);
    assert.equal(item(tracker.view('a'), 'farm', 'assets', 'diamond').delta, -5);
});

test('跨天：新的一天以当天第一次读数为基准，从 0 开始', () => {
    const { tracker, day } = setup();
    tracker.observeFarmStatus('a', farmStatus({ coupon: 500 }));
    tracker.observeFarmStatus('a', farmStatus({ coupon: 450 }));
    assert.equal(item(tracker.view('a'), 'farm', 'assets', 'coupon').delta, -50);
    day.value = '2026-12-23';
    // 跨天后还没读到：不显示昨天的增减
    assert.equal(tracker.view('a').farm.assets.length, 0);
    tracker.observeFarmStatus('a', farmStatus({ coupon: 450 }));
    assert.equal(item(tracker.view('a'), 'farm', 'assets', 'coupon').delta, 0);
    tracker.observeFarmStatus('a', farmStatus({ coupon: 470 }));
    assert.equal(item(tracker.view('a'), 'farm', 'assets', 'coupon').delta, 20);
});

test('重启 / 重新加载后保留当天基准和增减', () => {
    const { tracker, dir, day } = setup();
    tracker.observeFarmStatus('a', farmStatus({ coupon: 500 }));
    tracker.observeFarmStatus('a', farmStatus({ coupon: 580 }));
    const again = createTodayDeltaTracker({ dir, dateKey: () => day.value });
    assert.equal(item(again.view('a'), 'farm', 'assets', 'coupon').delta, 80);
    again.observeFarmStatus('a', farmStatus({ coupon: 450 }));
    assert.equal(item(again.view('a'), 'farm', 'assets', 'coupon').delta, -50);
    // 另一个账号互不影响
    assert.equal(again.view('b').farm.assets.length, 0);
});

test('经验：农场累计经验升级后不会变成负数；牧场用累计经验', () => {
    const { tracker } = setup();
    tracker.observeFarmStatus('a', farmStatus({ exp: 20000 }));
    tracker.observeFarmStatus('a', farmStatus({ exp: 20300, level: 13 }));
    assert.equal(item(tracker.view('a'), 'farm', 'exp', 'farmExp').delta, 300);
    const ranch = (exp, extra = {}) => ({ unlocked: true, level: 3, exp, grass: '10', currencies: [
        { id: 1007, name: '金券', count: '5' }, { id: 1002, name: '点券', count: '500' }, { id: 1005, name: '金豆豆', count: '3' }, { id: 1008, name: '松果', count: '40' }, { id: 7002, name: '便便', count: '7' },
    ], buckets: [{ id: 7003, seconds: 3600 }, { id: 7004, seconds: 0 }], ...extra });
    tracker.observeRanchState('a', ranch(800));
    tracker.observeRanchState('a', ranch(950));
    const v = tracker.view('a');
    assert.equal(item(v, 'ranch', 'exp', 'ranchExp').delta, 150);
    assert.deepEqual(v.ranch.assets.map(i => i.label), ['金券', '点券', '金豆豆', '松果']);
    assert.deepEqual(v.ranch.stock.map(i => [i.label, i.unit]), [['牧草', 'count'], ['便便', 'count'], ['普通罐头', 'hours'], ['有机罐头', 'hours']]);
    // 点券两边共用：牧场读到的点券也更新同一个指标
    tracker.observeFarmStatus('a', farmStatus({ coupon: 500 }));
    tracker.observeRanchState('a', ranch(950, { currencies: [{ id: 1002, count: '450' }] }));
    assert.equal(item(tracker.view('a'), 'farm', 'assets', 'coupon').delta, -50);
});

test('库存：化肥桶按秒记（小时显示），背包 / 牧场未读取时不记基准', () => {
    const { tracker } = setup();
    tracker.observeFarmBag('a', null);
    tracker.observeRanchState('a', { unlocked: false });
    tracker.observeRanchState('a', null);
    let v = tracker.view('a');
    assert.equal(v.farm.stock.length, 0);
    assert.equal(v.ranch.stock.length, 0);
    // 数量为 0 的项不在列表里，按 0 记
    tracker.observeFarmBag('a', [{ id: 1011, count: 3600 * 2 }]);
    tracker.observeFarmBag('a', [{ id: 1011, count: 3600 * 3.5 }, { id: 3001, count: 12 }]);
    tracker.observeFarmBag('a', [{ id: 1011, count: 3600 * 3 }, { id: 3001, count: 10 }]);
    v = tracker.view('a');
    assert.equal(item(v, 'farm', 'stock', 'f1011').delta, 3600); // +1.0h
    assert.equal(item(v, 'farm', 'stock', 'f1012').delta, 0);
    assert.equal(item(v, "farm", "stock", "f3001").delta, 10); // 首次读取时为 0 → 12 → 10
    tracker.observeRanchState('a', { unlocked: true, level: 2, exp: 1, grass: '100', currencies: [], buckets: [{ id: 7003, seconds: 7200 }] });
    tracker.observeRanchState('a', { unlocked: true, level: 2, exp: 1, grass: '80', currencies: [], buckets: [{ id: 7003, seconds: 5400 }] });
    v = tracker.view('a');
    assert.equal(item(v, 'ranch', 'stock', 'r7001').delta, -20);
    assert.equal(item(v, 'ranch', 'stock', 'r7003').delta, -1800); // -0.5h
});

test('概览写入器收到状态 / 背包 / 钻石 / 牧场数据时同步记录今日增减', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fnos-delta-w-'));
    const prev = process.env.FARM_DATA_DIR;
    process.env.FARM_DATA_DIR = dir;
    try {
        const cache = createOverviewCache({ dir: path.join(dir, 'ov') });
        const writer = createOverviewWriter({ cache });
        writer.onStatus('w1', farmStatus({ coupon: 500 }));
        writer.onStatus('w1', farmStatus({ coupon: 600 }));
        writer.onBag('w1', [{ id: 1012, count: 7200 }]);
        writer.onDiamond('w1', 10);
        const { getTodayDeltaTracker } = require('../dist/runtime/fnos-today-delta');
        const v = getTodayDeltaTracker().view('w1');
        assert.equal(item(v, 'farm', 'assets', 'coupon').delta, 100);
        assert.equal(item(v, 'farm', 'assets', 'diamond').delta, 0);
        assert.equal(item(v, 'farm', 'stock', 'f1012').delta, 0);
        assert.ok(fs.existsSync(path.join(dir, 'fnos-today-delta', 'w1.json')));
    } finally {
        if (prev === undefined) delete process.env.FARM_DATA_DIR; else process.env.FARM_DATA_DIR = prev;
    }
});
