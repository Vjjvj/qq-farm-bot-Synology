const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const protobuf = require('protobufjs');

async function loadRoot() {
    const root = new protobuf.Root();
    await root.load([
        path.join(__dirname, '../src/proto/corepb.proto'),
        path.join(__dirname, '../src/proto/plantpb.proto'),
        path.join(__dirname, '../src/proto/itempb.proto'),
        path.join(__dirname, '../src/proto/userpb.proto'),
        path.join(__dirname, '../src/proto/weatherpb.proto'),
        path.join(__dirname, '../src/proto/visitpb.proto'),
    ], { keepCase: true });
    return root;
}

function mockDist(name, exports) {
    const id = require.resolve('../dist/' + name);
    require.cache[id] = { id, filename: id, loaded: true, exports };
}

function growingLand(id, itemId = 0, phase = 2, nextPhase = 6) {
    const now = Math.floor(Date.now() / 1000);
    return {
        id,
        unlocked: true,
        plant: {
            id: 100001,
            phases: [
                { phase, begin_time: now - 60 },
                { phase: nextPhase, begin_time: now + 3600 },
            ],
            interaction_uses: itemId > 0 ? [{ item_id: itemId }] : [],
            interaction_targets: itemId > 0 ? [{ item_id: itemId, land_id: id }] : [],
        },
    };
}

async function harness(options = {}) {
    const root = await loadRoot();
    const types = {
        UseRequest: root.lookupType('gamepb.itempb.UseRequest'),
        UseReply: root.lookupType('gamepb.itempb.UseReply'),
    };
    const calls = [];
    const logs = [];
    const bagItems = options.bagItems === undefined
        ? [{ id: 301101, count: 3, uid: 4595 }]
        : options.bagItems;
    const automation = options.automation || {};

    mockDist('utils/proto', { types });
    if (false) mockDist('utils/utils', {
        toNum: (value) => {
            if (value && typeof value === 'object' && typeof value.toNumber === 'function') return value.toNumber();
            return Number(value) || 0;
        },
        getServerTimeSec: () => Math.floor(Date.now() / 1000),
        getSystemDateKey: () => '2026-12-20',
        log: (...args) => logs.push(args),
        logWarn: (...args) => logs.push(args),
    });
    mockDist('utils/network', {
        getUserState: () => ({ gid: 1001, accountId: '5' }),
        networkEvents: { on: () => {} },
        sendMsgAsync: async (service, method, body) => {
            const req = types.UseRequest.decode(body);
            calls.push({ service, method, req });
            if (options.useError) throw options.useError;
            if (options.useErrors && options.useErrors.length) throw options.useErrors.shift();
            return { body: types.UseReply.encode(types.UseReply.create({})).finish() };
        },
    });
    mockDist('models/store', {
        isAutomationOn: (key) => (key in automation ? automation[key] : false),
        getFriendBlacklist: () => options.blacklist || [],
        getFriendRabbitTargetGids: () => options.targetGids || [],
    });
    mockDist('services/warehouse', {
        getBag: async () => ({ item_bag: { items: bagItems } }),
        getBagItems: (reply) => (reply && reply.item_bag && reply.item_bag.items) || [],
    });
    mockDist('services/friend/fnos-alt-coop', {
        getAltCoopSettings: () => options.altCoop || null,
    });

    for (const name of ['services/friend-rabbit', 'services/friend-golden-bug']) {
        delete require.cache[require.resolve('../dist/' + name)];
    }
    const service = require('../dist/services/friend-golden-bug');
    service.resetFriendGoldenBugRuntime();
    return { service, calls, logs, types };
}

const ON = { friend_golden_bug: true };

test('黄金虫 ItemService.Use 请求带背包 uid、host_gid 与目标地块', async () => {
    const root = await loadRoot();
    const Request = root.lookupType('gamepb.itempb.UseRequest');
    const decoded = Request.decode(Request.encode(Request.create({
        item: { id: 301101, count: 1, uid: 4595 },
        target: { host_gid: 2002, land_ids: [3], use_config_id: 0 },
    })).finish());
    assert.equal(Number(decoded.item.id), 301101);
    assert.equal(Number(decoded.item.uid), 4595);
    assert.equal(Number(decoded.target.host_gid), 2002);
    assert.deepEqual(Array.from(decoded.target.land_ids).map(Number), [3]);
});

test('开关关闭时不发任何请求', async () => {
    const h = await harness({ automation: { friend_golden_bug: false, friend_rabbit: true } });
    const result = await h.service.tryAutoPlaceGoldenBug({ gid: 2002 }, { lands: [growingLand(1)] });
    assert.equal(result.reason, 'disabled');
    assert.equal(h.calls.length, 0);
    assert.equal(await h.service.canStartGoldenBugRound(), false);
});

test('复用放兔子好友名单：不在名单内的好友不放', async () => {
    const h = await harness({ automation: ON, targetGids: [3003] });
    const skipped = await h.service.tryAutoPlaceGoldenBug({ gid: 2002 }, { lands: [growingLand(1)] });
    assert.equal(skipped.reason, 'policy');
    assert.equal(h.calls.length, 0);
    const placed = await h.service.tryAutoPlaceGoldenBug({ gid: 3003 }, { lands: [growingLand(1)] });
    assert.equal(placed.placed, true);
    assert.equal(h.calls.length, 1);
});

test('黑名单好友与自己不放', async () => {
    const h = await harness({ automation: ON, blacklist: [2002] });
    assert.equal((await h.service.tryAutoPlaceGoldenBug({ gid: 2002 }, { lands: [growingLand(1)] })).reason, 'policy');
    assert.equal((await h.service.tryAutoPlaceGoldenBug({ gid: 1001 }, { lands: [growingLand(1)] })).reason, 'policy');
    assert.equal(h.calls.length, 0);
});

test('背包没有黄金虫时不发 Use', async () => {
    const h = await harness({ automation: ON, bagItems: [{ id: 6011, count: 5, uid: 1 }] });
    const result = await h.service.tryAutoPlaceGoldenBug({ gid: 2002 }, { lands: [growingLand(1)] });
    assert.equal(result.reason, 'no_inventory');
    assert.equal(h.calls.length, 0);
    assert.equal(await h.service.canStartGoldenBugRound(), false);
});

test('放置成功：每位好友每次只放 1 个，且当天不重复放', async () => {
    const h = await harness({ automation: ON });
    const lands = [growingLand(2), growingLand(1)];
    const result = await h.service.tryAutoPlaceGoldenBug({ gid: 2002, name: '好友甲' }, { lands });
    assert.equal(result.placed, true);
    assert.equal(result.landId, '1');
    assert.equal(h.calls.length, 1);
    const req = h.calls[0].req;
    assert.equal(h.calls[0].service, 'gamepb.itempb.ItemService');
    assert.equal(h.calls[0].method, 'Use');
    assert.equal(Number(req.item.id), 301101);
    assert.equal(Number(req.item.uid), 4595);
    assert.equal(Number(req.target.host_gid), 2002);
    assert.deepEqual(Array.from(req.target.land_ids).map(Number), [1]);
    const again = await h.service.tryAutoPlaceGoldenBug({ gid: 2002 }, { lands });
    assert.equal(again.reason, 'already_placed');
    assert.equal(h.calls.length, 1);
    const logged = JSON.stringify(h.logs);
    assert.equal(logged.includes('2002'), false);
    assert.equal(logged.includes('好友甲'), false);
});

test('已有黄金虫的地块跳过；好友农场已有黄金虫则不再放', async () => {
    const h = await harness({ automation: ON });
    const result = await h.service.tryAutoPlaceGoldenBug({ gid: 2002 }, { lands: [growingLand(1, 301101), growingLand(2)] });
    assert.equal(result.reason, 'already_present');
    assert.equal(h.calls.length, 0);
});

test('成熟或枯死作物、空地不放', async () => {
    const h = await harness({ automation: ON });
    const mature = growingLand(1, 0, 6, 7);
    mature.plant.phases = [{ phase: 6, begin_time: Math.floor(Date.now() / 1000) - 60 }];
    const empty = { id: 2, unlocked: true };
    const result = await h.service.tryAutoPlaceGoldenBug({ gid: 2002 }, { lands: [mature, empty] });
    assert.equal(result.reason, 'no_land');
    assert.equal(h.calls.length, 0);
});

test('服务器提示次数上限后当天停止', async () => {
    const err = new Error('今日使用次数已达上限');
    err.errorMessage = '今日使用次数已达上限';
    const h = await harness({ automation: ON, useError: err });
    const result = await h.service.tryAutoPlaceGoldenBug({ gid: 2002 }, { lands: [growingLand(1)] });
    assert.equal(result.reason, 'daily_limit');
    assert.equal(h.service.isDailyLimitReached(), true);
    const next = await h.service.tryAutoPlaceGoldenBug({ gid: 2003 }, { lands: [growingLand(1)] });
    assert.equal(next.reason, 'daily_limit');
    assert.equal(h.calls.length, 1);
});

test('某块地被服务器拒绝时换下一块可放地块', async () => {
    const err = new Error('该地块不能使用');
    err.errorMessage = '该地块不能使用';
    const h = await harness({ automation: ON, useErrors: [err] });
    const result = await h.service.tryAutoPlaceGoldenBug({ gid: 2002 }, { lands: [growingLand(1), growingLand(2)] });
    assert.equal(result.placed, true);
    assert.equal(result.landId, '2');
    assert.equal(h.calls.length, 2);
});

test('只放黄金虫时按兔子名单补访问计划', async () => {
    const h = await harness({ automation: ON, targetGids: [3003] });
    const plan = { visits: [{ gid: 2002 }] };
    h.service.appendGoldenBugOnlyVisits(plan, [{ gid: 2002 }, { gid: 3003 }, { gid: 4004 }], {
        myGid: 1001, blacklist: new Set(), accountId: '5',
    });
    assert.deepEqual(plan.visits.map(v => v.gid), [2002, 3003]);
    assert.equal(plan.visits[1].wantRabbit, true);
    assert.equal(plan.goldenBugOnlyCount, 1);
});
