// 2026-12-20 「最后 X 块地只种牧草」：这 X 块牧草保留地不自动施肥（普通肥、有机肥、催熟），其他地块照常；X=0 时行为不变。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'fnos-grass-fert-'));
process.env.QQ_FARM_DATA_DIR = DATA_DIR;
process.env.FARM_ACCOUNT_ID = '7';
const dist = rel => require.resolve(path.join('..', 'dist', rel));
const mock = (rel, exports) => { const id = dist(rel); require.cache[id] = { id, filename: id, loaded: true, exports }; };
const realUtils = require('../dist/utils/utils');
mock('utils/utils', { ...realUtils, log: () => {}, logWarn: () => {} });

let grassCount = 0;
let fertilizerMode = 'both';
const realStore = require('../dist/models/store');
mock('models/store', {
    ...realStore,
    getConfigSnapshot: () => ({ fnosGrassLands: { count: grassCount, autoBuy: true } }),
    getAutomation: () => ({ ...(realStore.getAutomation() || {}), fertilizer: fertilizerMode }),
});
mock('services/stats', { recordOperation() {} });

const now = realUtils.getServerTimeSec();
const { PlantPhase } = require('../dist/config/config');
function land(id, plantId = 1020001, extra = {}) {
    return {
        id, unlocked: true, level: 1, master_land_id: extra.masterId ?? 0,
        plant: { id: plantId, left_inorc_fert_times: 1, phases: [
            { phase: PlantPhase.GERMINATION, begin_time: now - 100 },
            { phase: PlantPhase.MATURE, begin_time: now + 120 },
        ] },
    };
}
// 6 块地：5、6 为最后 2 块（保留地），其中 6 号目前还长着别的作物（例如开启前种下的）
let lands = [];
const calls = [];
mock('services/farm/api', {
    getAllLands: async () => ({ lands }),
    fertilize: async (ids) => { calls.push(['normal', ...ids]); return ids.length; },
    fertilizeOrganicLoop: async (ids) => { calls.push(['organic', ...ids]); return ids.length; },
    fertilizeBatch: async (ids, fid) => { calls.push([fid, ...ids]); return { land: ids.map(id => ({ id })) }; },
});

const grass = require('../dist/services/farm/fnos-grass-lands');
const { runFertilizerByConfig } = require('../dist/services/farm/planting');
const { runRipeningFertilizer } = require('../dist/services/farm/ripening');
test.after(() => fs.rmSync(DATA_DIR, { recursive: true, force: true }));

function reset(count, mode) {
    grassCount = count; fertilizerMode = mode; calls.length = 0;
    lands = [land(1), land(2), land(3), land(4), land(5, 1020040), land(6)];
}

test('reservedGrassLandIds：最后 X 块；保留地是多格作物从属地块时连主地块一起算', () => {
    const ls = [1, 2, 3, 4, 5, 6].map(id => ({ id, unlocked: true }));
    assert.deepEqual(grass.reservedGrassLandIds(ls, 2), [5, 6]);
    assert.deepEqual(grass.reservedGrassLandIds(ls, 0), []);
    const multi = [...ls.slice(0, 4), { id: 5, unlocked: true, master_land_id: 3 }, { id: 6, unlocked: true }];
    assert.deepEqual(grass.reservedGrassLandIds(multi, 2), [3, 5, 6]);
});

for (const mode of ['normal', 'organic', 'both']) {
    test('施肥策略 ' + mode + '：开启最后 2 块种牧草时，5、6 号不施普通肥/有机肥，其余照常', async () => {
        reset(2, mode);
        await runFertilizerByConfig([1, 2, 3, 4, 5, 6]);
        assert.ok(calls.length > 0);
        for (const c of calls) { assert.ok(!c.includes(5) && !c.includes(6), JSON.stringify(calls)); }
        const all = new Set(calls.flatMap(c => c.slice(1)));
        for (const id of [1, 2, 3, 4]) assert.ok(all.has(id), id + ' 应正常施肥: ' + JSON.stringify(calls));
    });
    test('施肥策略 ' + mode + '：多季补肥同样跳过保留地', async () => {
        reset(2, mode);
        await runFertilizerByConfig([4, 5, 6], { reason: 'multi_season' });
        for (const c of calls) { assert.ok(!c.includes(5) && !c.includes(6), JSON.stringify(calls)); }
        assert.ok(calls.some(c => c.includes(4)), JSON.stringify(calls));
    });
    test('施肥策略 ' + mode + '：关闭（X=0）时所有地块照常施肥（含 6 号；5 号长着牧草仍按原规则跳过）', async () => {
        reset(0, mode);
        await runFertilizerByConfig([1, 2, 3, 4, 5, 6]);
        const all = new Set(calls.flatMap(c => c.slice(1)));
        for (const id of [1, 2, 3, 4, 6]) assert.ok(all.has(id), id + ' 应正常施肥: ' + JSON.stringify(calls));
        assert.ok(!all.has(5));
    });
}

test('smart（普通肥 + 临熟催熟）：保留地不施', async () => {
    reset(2, 'smart');
    await runFertilizerByConfig([1, 2, 3, 4, 5, 6]);
    assert.ok(calls.length > 0);
    for (const c of calls) { assert.ok(!c.includes(5) && !c.includes(6), JSON.stringify(calls)); }
    assert.ok(calls.some(c => c.includes(1)));
});

for (const mode of ['normal_ripen', 'organic_ripen', 'smart']) {
    test('催熟策略 ' + mode + '：保留地不催熟，其余照常；X=0 时 6 号照常', async () => {
        reset(2, mode);
        const automation = { fertilizer: mode, fertilizer_smart_seconds: 300 };
        await runRipeningFertilizer(automation, lands);
        assert.ok(calls.length > 0);
        for (const c of calls) { assert.ok(!c.includes(5) && !c.includes(6), JSON.stringify(calls)); }
        assert.ok(calls.some(c => c.includes(1)));
        reset(0, mode);
        await runRipeningFertilizer(automation, lands);
        assert.ok(calls.some(c => c.includes(6)), JSON.stringify(calls));
    });
}
