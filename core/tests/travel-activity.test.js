// 川蜀纪行：初始道具领取、放置食物+玩具出发、旅行中跳过、通行证 operate_type=76、返程领奖预留。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'travel-auto-'));
process.env.QQ_FARM_DATA_DIR = DATA_DIR;
process.env.FARM_ACCOUNT_ID = '7';

const dist = rel => require.resolve(path.join('..', 'dist', rel));
const mock = (rel, exports) => { const id = dist(rel); require.cache[id] = { id, filename: id, loaded: true, exports }; };

const logs = [];
const clock = { sec: 1797668000 };
const realUtils = require('../dist/utils/utils');
mock('utils/utils', {
    ...realUtils,
    getServerTimeSec: () => clock.sec,
    log: (t, m) => logs.push(`${t}|${m}`),
    logWarn: (t, m) => logs.push(`WARN|${t}|${m}`),
});
mock('services/status', { statusData: { level: 35 } });

const { loadProto, types } = require('../dist/utils/proto');

const BEGIN = 1796918400; // 2026-12-11 00:00 UTC+8
const END = 1799510399; // 2027-01-09 23:59:59 UTC+8

function battlePass(state = 2) {
    return {
        activity: {
            activity_id: 2026122501,
            group_id: 2026122500,
            type: 23,
            name: '川蜀纪行',
            extra: Buffer.from(JSON.stringify({ uid: 'TravelBattlePassUI' })),
            begin_time: BEGIN,
            end_time: END,
        },
        growth_fund: {
            unlocked: true,
            tiers: [{
                tier_id: 1,
                state,
                reward: [{ id: 1002, count: 10 }],
                free_reward: { id: 206012, count: 1 },
                free_claimed: state === 3,
            }],
        },
    };
}

function travelInfo(overrides = {}) {
    return {
        unlock: { unlocked: 1 },
        pets: {
            moods: [{ pet_id: 90003, value: 1 }],
            statuses: [{ pet_id: 90003, status: 0 }],
        },
        bag: [
            { item_id: 8010011, count: 3 },
            { item_id: 70110003, count: 3 },
        ],
        ...overrides,
    };
}

const net = {
    calls: [],
    passState: 2,
    info: travelInfo({ initial_items: { claimable: 1, items: [{ item_id: 8010011, count: 3 }, { item_id: 70110003, count: 3 }] } }),
    claimInitialError: 0,
    listOpen: true,
    mapCities: [],
    sentInvites: [],
};

mock('utils/network', {
    getUserState: () => ({ gid: 1 }),
    getWsErrorState: () => ({}),
    getWs: () => null,
    invalidateGameScene: () => {},
    sendMsgAsync: async (service, method, body, options = {}) => {
        net.calls.push({ service, method, body: Buffer.from(body), options });
        if (service === 'gamepb.activitypb.ActivityService' && method === 'List') {
            const child = battlePass(net.passState);
            if (!net.listOpen) child.activity.end_time = clock.sec - 10;
            const reply = {
                activities: [{
                    activity: { activity_id: 2026122500, type: 1, name: '川蜀纪行' },
                    children: [child],
                }],
            };
            return { body: types.ActivityListReply.encode(reply).finish() };
        }
        if (service === 'gamepb.activitypb.ActivityService' && method === 'Operate') {
            const req = types.QueryActivityRequest.decode(body);
            assert.equal(String(req.activity_id), '2026122501');
            assert.equal(Number(req.operate_type), 76);
            net.passState = 3;
            return {
                body: types.ActivityOperateReply.encode({
                    activity_id: 2026122501,
                    operate_type: 76,
                    data: battlePass(3),
                    growth_fund_claim: { claimed_tier_ids: [1], awards: [{ id: 206012, count: 1 }] },
                }).finish(),
            };
        }
        if (service === 'gamepb.travelpb.TravelService' && method === 'GetTravelInfo') {
            if (net.raw && net.raw.GetTravelInfo) return { body: net.raw.GetTravelInfo };
            return { body: types.GetTravelInfoReply.encode({ info: net.info }).finish() };
        }
        if (service === 'gamepb.travelpb.TravelService' && method === 'ClaimInitialItem') {
            if (net.claimInitialError) {
                const err = new Error('初始道具已领取');
                err.code = net.claimInitialError;
                throw err;
            }
            net.info = travelInfo();
            return { body: types.ClaimInitialItemReply.encode({ info: net.info }).finish() };
        }
        if (service === 'gamepb.travelpb.TravelService' && method === 'ClaimSettle') {
            if (net.raw && net.raw.ClaimSettle) {
                if (net.raw.afterClaim) net.raw.GetTravelInfo = net.raw.afterClaim;
                return { body: net.raw.ClaimSettle };
            }
            const settled = net.info.settle || { rewards: [{ reward_type: 5, payload: { item: { id: 1103, count: 240 } } }] };
            net.info = travelInfo({
                unlock: { unlocked: 2, exp: 40 },
                pets: { statuses: [{ pet_id: 90003, status: 0 }] },
                pending: { level_bonus_ids: Buffer.from([101]) },
                bag: net.info.bag || [{ item_id: 8010011, count: 2 }],
            });
            return { body: types.ClaimSettleReply.encode({ info: net.info, settle: settled }).finish() };
        }
        if (service === 'gamepb.travelpb.TravelService' && method === 'GetTravelLevelBonus') {
            return { body: types.GetTravelLevelBonusReply.encode({ bonus: { bonus: 500 } }).finish() };
        }
        if (service === 'gamepb.travelpb.TravelService' && method === 'MarkRedDot') {
            return { body: types.MarkRedDotReply.encode({}).finish() };
        }
        if (service === 'gamepb.travelpb.TravelService' && method === 'GetMap') {
            if (net.raw && net.raw.GetMap) return { body: net.raw.GetMap };
            return { body: types.GetMapReply.encode({ cities: net.mapCities || [] }).finish() };
        }
        if (service === 'gamepb.travelpb.TravelService' && method === 'GetDiaries') {
            if (net.diariesError) throw new Error('mock diaries error');
            if (net.raw && net.raw.GetDiaries) return { body: net.raw.GetDiaries };
            return { body: types.GetDiariesReply.encode({}).finish() };
        }
        if (service === 'gamepb.cardbookpb.CardBookService' && method === 'GetCardBook') {
            if (net.cardBookError) throw new Error('mock cardbook error');
            if (net.raw && net.raw.GetCardBook) return { body: net.raw.GetCardBook };
            return { body: types.GetCardBookReply.encode({}).finish() };
        }
        if (service === 'gamepb.cardbookpb.CardBookService' && method === 'ClearNewCards') {
            const req = types.ClearNewCardsRequest.decode(body);
            return { body: types.ClearNewCardsReply.encode({ card_ids: req.card_ids }).finish() };
        }
        if (service === 'gamepb.travelpb.TravelService' && method === 'BuyGoods') {
            const req = types.TravelBuyGoodsRequest.decode(body);
            const goodsId = Number(req.goods_id);
            const count = Number(req.count);
            (net.buyRequests = net.buyRequests || []).push({ goodsId, count });
            if (net.buyError) throw new Error(net.buyError);
            const itemId = ({ 30001: 8010011, 30005: 8010021, 30009: 8010031, 30013: 8010041, 30017: 8010051 })[goodsId];
            const bag = [...(net.info.bag || [])];
            const row = bag.find(b => Number(b.item_id) === itemId);
            if (row) row.count = Number(row.count) + count; else bag.push({ item_id: itemId, count });
            net.info = { ...net.info, bag };
            return { body: types.TravelBuyGoodsReply.encode({ info: net.info, bought: { item_id: itemId, count }, cost: { item_id: 1001, count: 10000 * count } }).finish() };
        }
        if (service === 'gamepb.travelpb.TravelService' && method === 'ListSentInvites') {
            // 与真实回包一致：条目 field 1 为好友资料 message（除非 net.rawSentInvitesBody 指定原始字节）
            if (net.rawSentInvitesBody) return { body: net.rawSentInvitesBody };
            const entries = (net.sentInvites || []).map(e => (e && e.friend) ? e : {
                friend: { gid: e.gid, name: e.name || `好友${e.gid}` },
                invited: e.invited || 0,
                status: e.status ?? e.can_invite ?? 0,
            });
            return { body: types.ListSentInvitesReply.encode({ entries, field_2: 1, total: entries.length }).finish() };
        }
        if (service === 'gamepb.travelpb.TravelService' && method === 'SendInvite') {
            const req = types.SendInviteRequest.decode(body);
            // 真实服务端：一次请求带多个 gid 返回 code=1049021「一次最多邀请1人」
            if ((req.gids || []).length > 1) {
                const err = new Error('gamepb.travelpb.TravelService.SendInvite 错误: code=1049021 一次最多邀请1人');
                err.code = 1049021;
                throw err;
            }
            if (net.inviteFailGids && net.inviteFailGids.includes(Number(req.gids[0]))) {
                throw new Error('mock invite rejected');
            }
            const invitedSet = new Set((req.gids || []).map(Number));
            net.sentInvites = (net.sentInvites || []).map(e => invitedSet.has(Number(e.gid)) ? { ...e, invited: 1 } : e);
            net.info = { ...net.info, travel_id: 'uuid-test-invite' };
            return { body: types.SendInviteReply.encode({ field_1: 1, field_2: 30, travel_id: 'uuid-test-invite' }).finish() };
        }
        if (service === 'gamepb.travelpb.TravelService' && method === 'PlaceItem') {
            const req = types.PlaceItemRequest.decode(body);
            net.info = travelInfo({
                busy: 1,
                pets: {
                    statuses: [{ pet_id: Number(req.pet_id), status: 1 }],
                    placed_at: clock.sec,
                    expected_depart_at: clock.sec + 2,
                },
                placed: {
                    food: { item_id: Number(req.food.item_id), count: 1 },
                    ...(req.gear && Number(req.gear.item_id) > 0 ? { gear: { item_id: Number(req.gear.item_id), count: 1 } } : {}),
                },
                bag: [
                    { item_id: 8010011, count: 2 },
                    { item_id: 70110003, count: 2 },
                ],
            });
            return { body: types.PlaceItemReply.encode({ info: net.info }).finish() };
        }
        if (service === 'gamepb.dogpb.DogService' && method === 'GetDogInfo') {
            if (!net.dogs) throw new Error('unexpected GetDogInfo');
            return { body: types.GetDogInfoReply.encode({ dogs: net.dogs, current_dog_id: net.currentDogId || 0 }).finish() };
        }
        if (service === 'gamepb.itempb.ItemService' && method === 'Bag') {
            if (!net.dogs) throw new Error('unexpected Bag');
            return { body: types.BagReply.encode({ item_bag: { items: net.bagItems || [] } }).finish() };
        }
        if (service === 'gamepb.dogpb.DogService' && method === 'ActivateDog') {
            const req = types.ActivateDogRequest.decode(body);
            const id = Number(req.dog_id);
            (net.activateRequests = net.activateRequests || []).push(id);
            if (net.activateError) throw new Error('mock activate failed');
            net.dogs = (net.dogs || []).map(d => Number(d.id) === id ? { ...d, owned: 1, field_6: 0 } : d);
            net.bagItems = (net.bagItems || []).filter(i => Number(i.id) !== id);
            if (net.travelPetsAfterActivate) net.info = { ...net.info, pets: net.travelPetsAfterActivate };
            return { body: types.ActivateDogReply.encode({ dog: { id, owned: 1 } }).finish() };
        }
        throw new Error(`unexpected ${service}.${method}`);
    },
});

const store = require('../dist/models/store');
const travel = require('../dist/services/travel-activity');
const status = require('../dist/services/status');

// 每次 SendInvite 请求里的 gid 列表（服务端要求每次只能 1 个）
const inviteRequests = () => net.calls.filter(c => c.method === 'SendInvite').map(c => types.SendInviteRequest.decode(c.body).gids.map(Number));
const invitedGids = () => inviteRequests().flat();

test.before(() => loadProto());
test.after(() => fs.rmSync(DATA_DIR, { recursive: true, force: true }));

function reset() {
    logs.length = 0;
    net.calls = [];
    net.passState = 2;
    net.claimInitialError = 0;
    net.listOpen = true;
    net.mapCities = [];
    net.sentInvites = [];
    net.rawSentInvitesBody = null;
    net.raw = null;
    net.info = travelInfo({ initial_items: { claimable: 1, items: [{ item_id: 8010011, count: 3 }, { item_id: 70110003, count: 3 }] } });
    clock.sec = 1797668000;
    status.statusData.level = 35;
    travel.resetTravelAutoRuntime();
    store.applyConfigSnapshot({ travelAuto: true }, { accountId: '7' });
}

test('旅行协议消息类型都已注册', async () => {
    await loadProto();
    for (const name of [
        'GetTravelInfoRequest', 'GetTravelInfoReply',
        'GetTravelRedDotRequest', 'GetTravelRedDotReply',
        'ClaimInitialItemRequest', 'ClaimInitialItemReply',
        'ClaimSettleRequest', 'ClaimSettleReply',
        'GetTravelLevelBonusRequest', 'GetTravelLevelBonusReply',
        'MarkRedDotRequest', 'MarkRedDotReply',
        'PlaceItemRequest', 'PlaceItemReply',
        'GetMapRequest', 'GetMapReply',
        'ListSentInvitesRequest', 'ListSentInvitesReply',
        'ListReceivedInvitesRequest', 'ListReceivedInvitesReply',
        'SendInviteRequest', 'SendInviteReply',
    ]) {
        assert.ok(types[name], `types.${name} 未注册`);
    }
});

test('默认开启；有初始道具时领取，再选食物和玩具 PlaceItem 出发', async () => {
    reset();
    assert.equal(store.getConfigSnapshot('7').travelAuto, true);
    const result = await travel.runTravelTick(1e12, { force: true });
    assert.equal(result.claimedPass, true);
    assert.equal(result.claimedInitial, true);
    assert.equal(result.placed, true);
    assert.deepEqual(net.calls.map(c => `${c.service}.${c.method}`), [
        'gamepb.activitypb.ActivityService.List',
        'gamepb.activitypb.ActivityService.Operate',
        'gamepb.dogpb.DogService.GetDogInfo',
        'gamepb.travelpb.TravelService.GetTravelInfo',
        'gamepb.travelpb.TravelService.ClaimInitialItem',
        'gamepb.travelpb.TravelService.PlaceItem',
    ]);
    const operate = types.QueryActivityRequest.decode(net.calls[1].body);
    assert.equal(Number(operate.operate_type), 76);
    const place = types.PlaceItemRequest.decode(net.calls.find(c => c.method === 'PlaceItem').body);
    assert.equal(Number(place.food.item_id), 8010011);
    assert.equal(Number(place.food.count), 1);
    assert.equal(Number(place.gear.item_id), 70110003);
    assert.equal(Number(place.gear.count), 1);
    assert.equal(Number(place.pet_id), 90003);
    assert.equal(Number(place.field_4), 0);
    assert.equal(Number(place.field_5), 0);
    assert.equal(String(place.field_6), '');
    assert.ok(logs.some(m => m.includes('初始道具已领取')), logs.join('\n'));
    assert.ok(logs.some(m => m.includes('出发旅行')), logs.join('\n'));
    assert.ok(logs.some(m => m.includes('通行证奖励已领取')), logs.join('\n'));
});

test('初始道具已领取错误码 1049017 时静默跳过并继续出发', async () => {
    reset();
    net.passState = 3;
    net.claimInitialError = 1049017;
    const result = await travel.runTravelTick(2e12, { force: true });
    assert.equal(result.claimedInitial, false);
    assert.equal(result.placed, true);
    assert.ok(net.calls.some(c => c.method === 'ClaimInitialItem'));
    assert.equal(net.calls.find(c => c.method === 'ClaimInitialItem').options.expectedErrorCodes.includes(1049017), true);
    assert.ok(!logs.some(m => m.includes('旅行检查失败')), logs.join('\n'));
});

test('旅行中跳过 PlaceItem，10 分钟内节流，满 10 分钟后再次检测', async () => {
    reset();
    net.passState = 3;
    net.info = travelInfo({
        busy: 1,
        pets: {
            statuses: [{ pet_id: 90003, status: 2 }],
            departed_at: clock.sec,
            return_at: clock.sec + 3600,
        },
        bag: [{ item_id: 8010011, count: 2 }, { item_id: 70110003, count: 2 }],
    });
    const firstAt = clock.sec * 1000;
    const first = await travel.runTravelTick(firstAt, { force: true });
    assert.equal(first.skippedTravel, true);
    assert.equal(first.placed, false);
    assert.ok(!net.calls.some(c => c.method === 'PlaceItem'));
    net.calls = [];
    const within10m = await travel.runTravelTick(firstAt + 5 * 60 * 1000);
    assert.equal(within10m.placed, false);
    assert.ok(!net.calls.some(c => c.method === 'GetTravelInfo'), '10 分钟内不重复查旅行状态');
    net.calls = [];
    const after10m = await travel.runTravelTick(firstAt + 10 * 60 * 1000);
    assert.equal(after10m.skippedTravel, true);
    assert.ok(net.calls.some(c => c.method === 'GetTravelInfo'), '满 10 分钟后再次检测旅行状态');
});

test('通行证有可领档位时 Operate operate_type=76 一键领取', async () => {
    reset();
    net.info = travelInfo({
        busy: 1,
        pets: { statuses: [{ pet_id: 90003, status: 2 }], return_at: clock.sec + 1000 },
    });
    const result = await travel.runTravelTick(4e12, { force: true });
    assert.equal(result.claimedPass, true);
    const operateCall = net.calls.find(c => c.method === 'Operate');
    assert.ok(operateCall);
    assert.equal(operateCall.service, 'gamepb.activitypb.ActivityService');
    const req = types.QueryActivityRequest.decode(operateCall.body);
    assert.equal(String(req.activity_id), '2026122501');
    assert.equal(Number(req.operate_type), 76);
});

test('返程待领(status=3)时自动 ClaimSettle 领奖、清等级红点并立即重新出发', async () => {
    reset();
    net.passState = 3;
    net.info = travelInfo({
        pets: {
            statuses: [{ pet_id: 90003, status: 3 }],
        },
        settle: {
            rewards: [{ reward_type: 5, payload: { item: { id: 1103, count: 240 } } }],
        },
        bag: [{ item_id: 8010011, count: 2 }],
    });
    const result = await travel.runTravelTick(5e12, { force: true });
    assert.equal(result.awaitingReturn, true);
    assert.equal(result.claimedReturn, true);
    assert.equal(result.placed, true);
    assert.equal(travel.TRAVEL_RETURN_CLAIM.ready, true);
    assert.equal(travel.TRAVEL_RETURN_CLAIM.method, 'ClaimSettle');
    assert.ok(net.calls.some(c => c.method === 'ClaimSettle'));
    assert.ok(net.calls.some(c => c.method === 'GetTravelLevelBonus'));
    assert.ok(net.calls.some(c => c.method === 'MarkRedDot'));
    const placeCall = net.calls.find(c => c.method === 'PlaceItem');
    assert.ok(placeCall);
    const placeReq = types.PlaceItemRequest.decode(placeCall.body);
    assert.equal(Number(placeReq.food.item_id), 8010011);
    assert.equal(placeReq.gear, null, '无玩具时省略 gear 字段仍可出发');
    assert.ok(logs.some(m => m.includes('返程结算奖励已领取')), logs.join('\n'));
});

test('未到 30 级或活动未开时静默，不发旅行请求', async () => {
    reset();
    status.statusData.level = 20;
    await travel.runTravelTick(6e12, { force: true });
    assert.deepEqual(net.calls, []);

    reset();
    net.listOpen = false;
    await travel.runTravelTick(7e12, { force: true });
    assert.deepEqual(net.calls.map(c => c.method), ['List']);
});

test('开关关闭时不发请求', async () => {
    reset();
    store.applyConfigSnapshot({ travelAuto: false }, { accountId: '7' });
    const result = await travel.runTravelTick(8e12, { force: true });
    assert.equal(result.placed, false);
    assert.deepEqual(net.calls, []);
});

test('川蜀纪行详情页只读状态：通行证档位与旅行状态，不发领取或放置请求', async () => {
    reset();
    store.applyConfigSnapshot({ travelAuto: false }, { accountId: '7' });
    const status = await travel.getTravelActivityStatus();
    assert.equal(status.activityId, '2026122501');
    assert.equal(status.active, true);
    assert.equal(status.autoEnabled, false);
    assert.equal(status.startTime, BEGIN * 1000);
    assert.equal(status.pass.tierCount, 1);
    assert.equal(status.pass.claimableCount, 1);
    assert.equal(status.travel.state, 'idle');
    assert.equal(status.travel.initialItemsClaimable, true);
    assert.deepEqual(net.calls.map(c => c.method).sort(), ['GetCardBook', 'GetDiaries', 'GetDogInfo', 'GetMap', 'GetTravelInfo', 'GetTravelLevelBonus', 'List']);
});

// ===== 宠物旅行：手动出发 / 自动出发开关 / 携带物品选择 =====

test('travelDepart 配置规范化：默认自动出发、食物自动、玩具自动、关闭自动邀请；非法物品回退', () => {
    assert.deepEqual(travel.normalizeTravelDepart(undefined), { autoDepart: true, foodId: 0, gearId: -1, petId: 0, autoInvite: false, inviteMaxCount: 5, autoBuyFood: true, autoBuyFoodGoodsId: 0 });
    assert.deepEqual(travel.normalizeTravelDepart({ autoDepart: false, foodId: 8010021, gearId: 0, petId: 0, autoInvite: true, inviteMaxCount: 99 }), { autoDepart: false, foodId: 8010021, gearId: 0, petId: 0, autoInvite: true, inviteMaxCount: 20, autoBuyFood: true, autoBuyFoodGoodsId: 0 });
    assert.deepEqual(travel.normalizeTravelDepart({ foodId: 70110003, gearId: 8010011 }), { autoDepart: true, foodId: 0, gearId: -1, petId: 0, autoInvite: false, inviteMaxCount: 5, autoBuyFood: true, autoBuyFoodGoodsId: 0 });
    store.applyConfigSnapshot({ travelDepart: { autoDepart: false, foodId: 8010031, gearId: 70110004, autoInvite: true, inviteMaxCount: 8 } }, { accountId: '7' });
    assert.deepEqual(store.getConfigSnapshot('7').travelDepart, { autoDepart: false, foodId: 8010031, gearId: 70110004, petId: 0, autoInvite: true, inviteMaxCount: 8, autoBuyFood: true, autoBuyFoodGoodsId: 0 });
    store.applyConfigSnapshot({ travelDepart: { autoDepart: true, foodId: 0, gearId: -1, petId: 0, autoInvite: false, inviteMaxCount: 5 } }, { accountId: '7' });
});

test('自动出发关闭时：仍领取奖励，但不放置出发', async () => {
    reset();
    net.info = travelInfo();
    store.applyConfigSnapshot({ travelDepart: { autoDepart: false } }, { accountId: '7' });
    const result = await travel.runTravelTick(20e12, { force: true });
    assert.equal(result.placed, false);
    assert.equal(result.skippedTravel, true);
    assert.ok(!net.calls.some(c => c.method === 'PlaceItem'));
    const detail = await travel.getTravelActivityStatus();
    assert.equal(detail.departConfig.autoDepart, false);
    store.applyConfigSnapshot({ travelDepart: { autoDepart: true } }, { accountId: '7' });
});

test('自动出发按配置携带指定食物和玩具；指定玩具不带时省略 gear', async () => {
    reset();
    net.info = travelInfo({ bag: [{ item_id: 8010011, count: 1 }, { item_id: 8010024, count: 2 }, { item_id: 70110003, count: 1 }, { item_id: 70110008, count: 1 }] });
    store.applyConfigSnapshot({ travelDepart: { autoDepart: true, foodId: 8010024, gearId: 70110008 } }, { accountId: '7' });
    let result = await travel.runTravelTick(21e12, { force: true });
    assert.equal(result.placed, true);
    let req = types.PlaceItemRequest.decode(net.calls.find(c => c.method === 'PlaceItem').body);
    assert.equal(Number(req.food.item_id), 8010024);
    assert.equal(Number(req.gear.item_id), 70110008);

    reset();
    net.info = travelInfo();
    store.applyConfigSnapshot({ travelDepart: { autoDepart: true, foodId: 0, gearId: 0 } }, { accountId: '7' });
    result = await travel.runTravelTick(22e12, { force: true });
    assert.equal(result.placed, true);
    req = types.PlaceItemRequest.decode(net.calls.find(c => c.method === 'PlaceItem').body);
    assert.equal(Number(req.food.item_id), 8010011);
    assert.equal(req.gear, null);
    store.applyConfigSnapshot({ travelDepart: { autoDepart: true, foodId: 0, gearId: -1, petId: 0 } }, { accountId: '7' });
});

test('自动出发指定物品用完时不换成别的，只记日志', async () => {
    reset();
    net.info = travelInfo();
    store.applyConfigSnapshot({ travelDepart: { autoDepart: true, foodId: 8010054, gearId: -1 } }, { accountId: '7' });
    const result = await travel.runTravelTick(23e12, { force: true });
    assert.equal(result.placed, false);
    assert.ok(!net.calls.some(c => c.method === 'PlaceItem'));
    assert.ok(logs.some(m => m.includes('已用完')), logs.join('\n'));
    store.applyConfigSnapshot({ travelDepart: { autoDepart: true, foodId: 0, gearId: -1, petId: 0 } }, { accountId: '7' });
});

test('手动出发：按所选食物和玩具 PlaceItem，返回成功提示与最新状态', async () => {
    reset();
    net.info = travelInfo();
    const result = await travel.departTravelManually({ foodId: 8010011, gearId: 70110003 });
    assert.equal(result.departed, true, result.message);
    const req = types.PlaceItemRequest.decode(net.calls.find(c => c.method === 'PlaceItem').body);
    assert.equal(Number(req.food.item_id), 8010011);
    assert.equal(Number(req.gear.item_id), 70110003);
    assert.equal(Number(req.pet_id), 90003);
    assert.match(result.message, /出发/);
    assert.ok(result.status && result.status.travel);
    assert.equal(result.status.travel.state, 'preparing');
    assert.ok(result.status.travel.bag.every(item => typeof item.kind === 'string'));
});

test('手动出发：未选食物、背包不足、非空闲时拒绝并给出提示', async () => {
    reset();
    net.info = travelInfo();
    let result = await travel.departTravelManually({ foodId: 0, gearId: 0 });
    assert.equal(result.departed, false);
    assert.match(result.message, /选择要携带的食物/);

    result = await travel.departTravelManually({ foodId: 8010054, gearId: 0 });
    assert.equal(result.departed, false);
    assert.match(result.message, /没有/);

    net.info = travelInfo({ busy: 1, pets: { statuses: [{ pet_id: 90003, status: 2 }] } });
    result = await travel.departTravelManually({ foodId: 8010011, gearId: 0 });
    assert.equal(result.departed, false);
    assert.match(result.message, /旅行中/);
    assert.ok(!net.calls.some(c => c.method === 'PlaceItem'));
});

test('手动出发不受自动出发开关影响，可不带玩具', async () => {
    reset();
    net.info = travelInfo();
    store.applyConfigSnapshot({ travelAuto: false, travelDepart: { autoDepart: false } }, { accountId: '7' });
    const result = await travel.departTravelManually({ foodId: 8010011, gearId: 0 });
    assert.equal(result.departed, true, result.message);
    const req = types.PlaceItemRequest.decode(net.calls.find(c => c.method === 'PlaceItem').body);
    assert.equal(req.gear, null);
    store.applyConfigSnapshot({ travelAuto: true, travelDepart: { autoDepart: true } }, { accountId: '7' });
});

// ===== 宠物旅行：选择宠物 / 未知状态（休息协议未确认）安全兼容 =====

test('travelDepart.petId：默认 0（自动），保存指定宠物后可读回', () => {
    assert.equal(travel.normalizeTravelDepart(undefined).petId, 0);
    assert.equal(travel.normalizeTravelDepart({ petId: 90011 }).petId, 90011);
    assert.equal(travel.normalizeTravelDepart({ petId: -3 }).petId, 0);
    store.applyConfigSnapshot({ travelDepart: { petId: 90002 } }, { accountId: '7' });
    assert.equal(store.getConfigSnapshot('7').travelDepart.petId, 90002);
    assert.equal(store.getConfigSnapshot('7').travelDepart.autoDepart, true);
    store.applyConfigSnapshot({ travelDepart: { petId: 0 } }, { accountId: '7' });
});

test('详情返回每只宠物的名称、休息状态、倒计时与狗狗能力', async () => {
    reset();
    net.info = travelInfo({
        pets: {
            moods: [
                { pet_id: 90001, value: clock.sec - 100 }, // 已过期的休息时间戳 -> 空闲
                { pet_id: 90003, value: clock.sec + 3600 }, // 未来时间戳 -> 休息中
            ],
            statuses: [
                { pet_id: 90001, status: 0 },
                { pet_id: 90003, status: 0 },
                { pet_id: 90021, status: 2 },
                { pet_id: 90011, status: 7 },
            ],
        },
        busy: 3,
    });
    const detail = await travel.getTravelActivityStatus();
    const pets = detail.travel.pets;
    assert.equal(pets.length, 4);
    assert.equal(pets[0].name, '田园犬');
    assert.equal(pets[0].resting, false);
    assert.equal(pets[0].available, true);
    assert.equal(pets[0].ability.speed, 100);
    assert.equal(pets[0].ability.skills[0].name, '导航仪');
    assert.equal(pets[1].name, '斑点狗');
    assert.equal(pets[1].resting, true);
    assert.equal(pets[1].restRemainSec, 3600);
    assert.equal(pets[1].statusText, '休息中');
    assert.equal(pets[1].available, false);
    assert.equal(pets[1].canDepart, false);
    assert.equal(pets[1].ability.speed, 200);
    assert.equal(pets[2].name, '护主犬');
    assert.equal(pets[2].statusText, '旅行中');
    assert.equal(pets[2].ability.speed, 500);
    assert.deepEqual(pets[2].ability.skills.map(s => s.name), ['导航仪', '不白来']);
    assert.equal(pets[3].name, '柯基');
    assert.equal(pets[3].unknownStatus, true);
    assert.match(pets[3].statusText, /未知状态（7）/);
});

test('手动出发：指定空闲宠物出发，PlaceItem 带该 pet_id', async () => {
    reset();
    net.info = travelInfo({ pets: { statuses: [{ pet_id: 90001, status: 0 }, { pet_id: 90003, status: 0 }, { pet_id: 90011, status: 0 }] } });
    const result = await travel.departTravelManually({ foodId: 8010011, gearId: 0, petId: 90011 });
    assert.equal(result.departed, true, result.message);
    const req = types.PlaceItemRequest.decode(net.calls.find(c => c.method === 'PlaceItem').body);
    assert.equal(Number(req.pet_id), 90011);
    assert.match(result.message, /柯基/);
});

test('手动出发：指定旅行中 / 未知状态 / 不存在的宠物被拒绝并给出中文原因', async () => {
    reset();
    net.info = travelInfo({ pets: { statuses: [{ pet_id: 90001, status: 0 }, { pet_id: 90003, status: 2 }, { pet_id: 90011, status: 7 }] } });
    let result = await travel.departTravelManually({ foodId: 8010011, gearId: 0, petId: 90003 });
    assert.equal(result.departed, false);
    assert.match(result.message, /斑点狗 当前旅行中/);

    result = await travel.departTravelManually({ foodId: 8010011, gearId: 0, petId: 90011 });
    assert.equal(result.departed, false);
    assert.match(result.message, /柯基 当前未知状态（7）/);

    result = await travel.departTravelManually({ foodId: 8010011, gearId: 0, petId: 90031 });
    assert.equal(result.departed, false);
    assert.match(result.message, /没有找到宠物 比熊犬/);
    assert.ok(!net.calls.some(c => c.method === 'PlaceItem'));
});

test('未知状态且没有结算奖励时不当作返程待领，不发 ClaimSettle；宠物不可派出', async () => {
    reset();
    net.info = travelInfo({ pets: { statuses: [{ pet_id: 90003, status: 7 }] } });
    const result = await travel.runTravelTick(30e12, { force: true });
    assert.equal(result.claimedReturn, false);
    assert.equal(result.placed, false);
    assert.ok(!net.calls.some(c => c.method === 'ClaimSettle'));
    assert.ok(!net.calls.some(c => c.method === 'PlaceItem'));
    assert.ok(logs.some(m => m.includes('未知状态（7）')), logs.join('\n'));
    const detail = await travel.getTravelActivityStatus();
    assert.notEqual(detail.travel.state, 'returned');
});

test('多只宠物：第一只未知状态时自动选后面的空闲宠物', async () => {
    reset();
    net.info = travelInfo({ pets: { statuses: [{ pet_id: 90001, status: 7 }, { pet_id: 90002, status: 0 }] } });
    const result = await travel.runTravelTick(31e12, { force: true });
    assert.equal(result.placed, true);
    const req = types.PlaceItemRequest.decode(net.calls.find(c => c.method === 'PlaceItem').body);
    assert.equal(Number(req.pet_id), 90002);
});

test('自动出发优先狗：空闲则首先派优先狗；不可用时随机改派其他空闲狗', async () => {
    reset();
    net.info = travelInfo({ pets: { statuses: [{ pet_id: 90001, status: 0 }, { pet_id: 90031, status: 0 }] } });
    store.applyConfigSnapshot({ travelDepart: { petId: 90031 } }, { accountId: '7' });
    let result = await travel.runTravelTick(32e12, { force: true });
    assert.equal(result.placed, true);
    let req = types.PlaceItemRequest.decode(net.calls.find(c => c.method === 'PlaceItem').body);
    assert.equal(Number(req.pet_id), 90031);

    reset();
    net.info = travelInfo({ pets: { statuses: [{ pet_id: 90001, status: 0 }, { pet_id: 90031, status: 7 }] } });
    store.applyConfigSnapshot({ travelDepart: { petId: 90031 } }, { accountId: '7' });
    result = await travel.runTravelTick(33e12, { force: true });
    assert.equal(result.placed, true);
    req = types.PlaceItemRequest.decode(net.calls.find(c => c.method === 'PlaceItem').body);
    assert.equal(Number(req.pet_id), 90001, '优先狗不可用时改派其他空闲狗');
    assert.ok(logs.some(m => m.includes('随机改派')), logs.join('\n'));
    store.applyConfigSnapshot({ travelDepart: { petId: 0 } }, { accountId: '7' });
});

// ===== 宠物休息 / 狗狗能力 / 旅游记录 / 自动与手动同行邀请 =====

test('狗狗能力静态表：6 只狗的速度与技能完整', () => {
    const travelData = require('../dist/services/travel-data');
    for (const [id, speed, skillNames] of [
        [90001, 100, ['导航仪']],
        [90002, 100, ['长见识']],
        [90003, 200, ['导航仪']],
        [90011, 200, ['长见识']],
        [90021, 500, ['导航仪', '不白来']],
        [90031, 500, ['长见识', '伴手礼']],
    ]) {
        const ability = travelData.getPetAbility(id);
        assert.ok(ability);
        assert.equal(ability.speed, speed);
        assert.deepEqual(ability.skills.map(x => x.name), skillNames);
    }
});

test('休息中宠物：自动出发跳过休息狗；优先狗休息时随机改派其他空闲狗；全休息不派；手动选休息狗给出剩余时间提示', async () => {
    reset();
    net.info = travelInfo({
        pets: {
            moods: [{ pet_id: 90003, value: clock.sec + 1800 }, { pet_id: 90031, value: 0 }],
            statuses: [{ pet_id: 90003, status: 0 }, { pet_id: 90031, status: 0 }],
        },
    });
    // 自动选择跳过休息中的 90003，派 90031
    let res = await travel.runTravelTick(40e12, { force: true });
    assert.equal(res.placed, true);
    let req = types.PlaceItemRequest.decode(net.calls.find(c => c.method === 'PlaceItem').body);
    assert.equal(Number(req.pet_id), 90031);

    // 优先狗 90003 休息中时随机改派其他空闲狗 90031
    reset();
    net.info = travelInfo({
        pets: {
            moods: [{ pet_id: 90003, value: clock.sec + 1800 }, { pet_id: 90031, value: 0 }],
            statuses: [{ pet_id: 90003, status: 0 }, { pet_id: 90031, status: 0 }],
        },
    });
    store.applyConfigSnapshot({ travelDepart: { petId: 90003 } }, { accountId: '7' });
    res = await travel.runTravelTick(41e12, { force: true });
    assert.equal(res.placed, true);
    req = types.PlaceItemRequest.decode(net.calls.find(c => c.method === 'PlaceItem').body);
    assert.equal(Number(req.pet_id), 90031);
    assert.ok(logs.some(m => m.includes('随机改派')), logs.join('\n'));

    // 全部宠物均在休息中时不派并记日志
    reset();
    net.info = travelInfo({
        pets: {
            moods: [{ pet_id: 90003, value: clock.sec + 1800 }, { pet_id: 90031, value: clock.sec + 1200 }],
            statuses: [{ pet_id: 90003, status: 0 }, { pet_id: 90031, status: 0 }],
        },
    });
    res = await travel.runTravelTick(41.5e12, { force: true });
    assert.equal(res.placed, false);
    assert.ok(!net.calls.some(c => c.method === 'PlaceItem'));
    assert.ok(logs.some(m => m.includes('所有宠物均在休息中')), logs.join('\n'));
    store.applyConfigSnapshot({ travelDepart: { petId: 0 } }, { accountId: '7' });

    // 手动选 90003（休息中）返回含剩余时间的中文提示
    const manual = await travel.departTravelManually({ foodId: 8010011, gearId: 0, petId: 90003 });
    assert.equal(manual.departed, false);
    assert.match(manual.message, /斑点狗 正在休息中.*30分钟/);
});

test('旅游记录持久化与 GetMap 景点解码：记录出发、邀请与返程结算', async () => {
    const travelData = require('../dist/services/travel-data');
    travelData.writeTravelHistory('7', []);
    reset();
    net.mapCities = [{ city_id: 4010101, unlocked_at: clock.sec - 500, visit_count: 2 }];
    net.info = travelInfo();

    // 自动出发写入记录
    await travel.runTravelTick(50e12, { force: true });
    let hist = travelData.readTravelHistory('7');
    assert.equal(hist.length, 1);
    assert.equal(hist[0].source, 'auto');
    assert.equal(hist[0].petId, 90003);
    assert.equal(hist[0].status, 'traveling');

    // 记录邀请人数
    travelData.recordTravelInvite('7', 3);
    hist = travelData.readTravelHistory('7');
    assert.equal(hist[0].invited, true);
    assert.equal(hist[0].inviteCount, 3);

    // 返程结算更新该条记录
    net.info = travelInfo({
        pets: { statuses: [{ pet_id: 90003, status: 3 }] },
        settle: { rewards: [{ reward_type: 5, payload: { item: { id: 1103, count: 240 } } }] },
    });
    store.applyConfigSnapshot({ travelDepart: { autoDepart: false } }, { accountId: '7' });
    await travel.runTravelTick(51e12, { force: true });
    hist = travelData.readTravelHistory('7');
    assert.equal(hist.length, 1);
    assert.equal(hist[0].status, 'settled');
    assert.equal(hist[0].rewards.length, 1);
    assert.equal(hist[0].rewards[0].count, 240);

    const detail = await travel.getTravelActivityStatus();
    assert.equal(detail.travel.visitedCities.length, 1);
    assert.equal(detail.travel.visitedCities[0].name, '成都');
    assert.equal(detail.travel.visitedCities[0].visitCount, 2);
    assert.equal(detail.travel.history.length, 1);
    store.applyConfigSnapshot({ travelDepart: { autoDepart: true } }, { accountId: '7' });
});

test('自动与手动同行邀请：只邀未邀且可邀好友，遵守人数上限与 1 小时窗口，同一趟不重复自动邀请', async () => {
    reset();
    net.info = travelInfo({
        busy: 2,
        pets: {
            statuses: [{ pet_id: 90003, status: 2 }],
            departed_at: clock.sec - 600,
            return_at: clock.sec + 7200,
        },
    });
    net.sentInvites = [
        { gid: 10001, invited: 1, can_invite: 1 },
        { gid: 10002, invited: 0, can_invite: 1 },
        { gid: 10003, invited: 0, can_invite: 1 },
        { gid: 10004, invited: 0, can_invite: 1 },
        { gid: 10005, invited: 0, can_invite: 0 },
    ];
    store.applyConfigSnapshot({ travelDepart: { autoInvite: true, inviteMaxCount: 3 } }, { accountId: '7' });
    // 已邀 1 人，上限 3 人，应再邀 2 人（10002, 10003）
    let tick = await travel.runTravelTick(60e12, { force: true });
    assert.equal(tick.invitedCount, 2);
    const inviteCall = net.calls.find(c => c.method === 'SendInvite');
    assert.ok(inviteRequests().every(g => g.length === 1), '每次 SendInvite 只能带 1 个 gid');
    assert.ok(inviteCall);
    const inviteReq = { gids: invitedGids() };
    const invitedNow = inviteReq.gids.map(Number);
    assert.equal(invitedNow.length, 2);
    assert.equal(new Set(invitedNow).size, 2);
    assert.ok(invitedNow.every(gid => [10002, 10003, 10004].includes(gid)), JSON.stringify(invitedNow));

    // 同一趟旅行再次巡检不再重复自动邀请
    net.calls = [];
    tick = await travel.runTravelTick(61e12, { force: true });
    assert.equal(tick.invitedCount, 0);
    assert.ok(!net.calls.some(c => c.method === 'SendInvite'));

    // 手动邀请仍可邀请剩余可邀好友（10004）
    const manualRes = await travel.inviteTravelManually({ maxCount: 5 });
    assert.equal(manualRes.invited, true, manualRes.message);
    assert.equal(manualRes.count, 1);

    // 超过 1 小时窗口时手动邀请被拒绝
    net.info = travelInfo({
        busy: 2,
        pets: {
            statuses: [{ pet_id: 90003, status: 2 }],
            departed_at: clock.sec - 4000,
            return_at: clock.sec + 3600,
        },
    });
    const expired = await travel.inviteTravelManually();
    assert.equal(expired.invited, false);
    assert.match(expired.message, /1 小时/);
    store.applyConfigSnapshot({ travelDepart: { autoInvite: false, inviteMaxCount: 5 } }, { accountId: '7' });
});


// ===== 同行邀请：随机抽取 =====

test('随机抽取：结果来自候选池、无重复、不超过上限；可控随机源下按洗牌顺序而非死取前 N 个', () => {
    const pool = [10001, 10002, 10003, 10004, 10005];
    for (let i = 0; i < 200; i++) {
        const picked = travel.pickRandomInviteTargets(pool, 2);
        assert.equal(picked.length, 2);
        assert.equal(new Set(picked).size, 2);
        assert.ok(picked.every(gid => pool.includes(gid)));
    }
    assert.equal(travel.pickRandomInviteTargets(pool, 99).length, 5);
    assert.deepEqual(travel.pickRandomInviteTargets([], 3), []);
    assert.deepEqual(travel.pickRandomInviteTargets([10001, 10001, 10002], 5).sort(), [10001, 10002]);

    // 随机源恒为 0：Fisher-Yates 每轮把当前位与第 0 位交换，结果为 [10002, 10003, 10004, 10005, 10001]
    travel.setInviteRandom(() => 0);
    try {
        assert.deepEqual(travel.pickRandomInviteTargets(pool, 2), [10002, 10003]);
        assert.deepEqual(travel.pickRandomInviteTargets(pool, 5), [10002, 10003, 10004, 10005, 10001]);
    } finally {
        travel.setInviteRandom(null);
    }
    // 多次随机抽取应出现不同的首个候选（死取前 N 个时首个恒为 10001）
    const firsts = new Set();
    for (let i = 0; i < 300; i++) firsts.add(travel.pickRandomInviteTargets(pool, 2)[0]);
    assert.ok(firsts.size > 1, [...firsts].join(','));
});

test('自动邀请按随机结果发送，而不是固定取列表前几位', async () => {
    reset();
    net.info = travelInfo({
        busy: 2,
        pets: {
            statuses: [{ pet_id: 90003, status: 2 }],
            departed_at: clock.sec - 600,
            return_at: clock.sec + 7200,
        },
    });
    net.sentInvites = [
        { gid: 10001, invited: 0, can_invite: 1 },
        { gid: 10002, invited: 0, can_invite: 1 },
        { gid: 10003, invited: 0, can_invite: 1 },
        { gid: 10004, invited: 0, can_invite: 1 },
    ];
    store.applyConfigSnapshot({ travelDepart: { autoInvite: true, inviteMaxCount: 2 } }, { accountId: '7' });
    // 随机源恒约 0.99：Fisher-Yates 基本不交换，顺序保持 [10001..10004]，取前 2 个
    travel.setInviteRandom(() => 0.999);
    let tick;
    try {
        tick = await travel.runTravelTick(70e12, { force: true });
    } finally {
        travel.setInviteRandom(null);
    }
    assert.equal(tick.invitedCount, 2);
    let req = { gids: invitedGids() };
    assert.deepEqual(req.gids.map(Number), [10001, 10002]);

    // 随机源恒为 0：洗牌后为 [10002, 10003, 10004, 10001]，取前 2 个即 [10002, 10003]
    reset();
    net.info = travelInfo({
        busy: 2,
        pets: {
            statuses: [{ pet_id: 90003, status: 2 }],
            departed_at: clock.sec - 600,
            return_at: clock.sec + 7200,
        },
    });
    net.sentInvites = [
        { gid: 10001, invited: 0, can_invite: 1 },
        { gid: 10002, invited: 0, can_invite: 1 },
        { gid: 10003, invited: 0, can_invite: 1 },
        { gid: 10004, invited: 0, can_invite: 1 },
    ];
    store.applyConfigSnapshot({ travelDepart: { autoInvite: true, inviteMaxCount: 2 } }, { accountId: '7' });
    travel.setInviteRandom(() => 0);
    try {
        tick = await travel.runTravelTick(71e12, { force: true });
    } finally {
        travel.setInviteRandom(null);
    }
    assert.equal(tick.invitedCount, 2);
    req = { gids: invitedGids() };
    assert.deepEqual(req.gids.map(Number), [10002, 10003]);

    // 手动邀请同样随机：随机源恒为 0 时取 [10002, 10003]
    reset();
    net.info = travelInfo({
        busy: 2,
        pets: {
            statuses: [{ pet_id: 90003, status: 2 }],
            departed_at: clock.sec - 600,
            return_at: clock.sec + 7200,
        },
    });
    net.sentInvites = [
        { gid: 10001, invited: 0, can_invite: 1 },
        { gid: 10002, invited: 0, can_invite: 1 },
        { gid: 10003, invited: 0, can_invite: 1 },
    ];
    travel.setInviteRandom(() => 0);
    let manual;
    try {
        manual = await travel.inviteTravelManually({ maxCount: 2 });
    } finally {
        travel.setInviteRandom(null);
    }
    assert.equal(manual.invited, true, manual.message);
    req = { gids: invitedGids() };
    assert.deepEqual(req.gids.map(Number), [10002, 10003]);
    store.applyConfigSnapshot({ travelDepart: { autoInvite: false, inviteMaxCount: 5 } }, { accountId: '7' });
});

// ===== 手动邀请：指定好友 / 随机 =====

function travelingInviteSetup() {
    reset();
    net.info = travelInfo({
        busy: 2,
        pets: {
            statuses: [{ pet_id: 90003, status: 2 }],
            departed_at: clock.sec - 600,
            return_at: clock.sec + 7200,
        },
    });
    net.sentInvites = [
        { gid: 10001, invited: 1, can_invite: 1 },
        { gid: 10002, invited: 0, can_invite: 1 },
        { gid: 10003, invited: 0, can_invite: 1 },
        { gid: 10004, invited: 0, can_invite: 1 },
        { gid: 10005, invited: 0, can_invite: 0 },
    ];
}

test('详情在旅行中且邀请窗口内返回 inviteCandidates（可邀 + 已邀），窗口外为空', async () => {
    travelingInviteSetup();
    let detail = await travel.getTravelActivityStatus();
    const list = detail.travel.invite.candidates;
    assert.deepEqual(list.map(x => [x.gid, x.invited]), [[10002, false], [10003, false], [10004, false], [10001, true]]);
    assert.ok(list.every(x => typeof x.name === 'string' && x.name.length > 0));
    assert.equal(list[0].name, '#0002');

    net.info = travelInfo({ pets: { statuses: [{ pet_id: 90003, status: 0 }] } });
    detail = await travel.getTravelActivityStatus();
    assert.deepEqual(detail.travel.invite.candidates, []);
});

test('手动指定 gids：只邀请勾选的可邀好友；含已邀 / 不可邀 / 不存在的好友时整体拒绝', async () => {
    travelingInviteSetup();
    let res = await travel.inviteTravelManually({ gids: [10004, 10002, 10004] });
    assert.equal(res.invited, true, res.message);
    assert.equal(res.mode, 'manual');
    assert.equal(res.count, 2);
    let req = { gids: invitedGids() };
    assert.deepEqual(req.gids.map(Number).sort(), [10002, 10004]);

    for (const bad of [[10001], [10005], [99999], [10003, 10001]]) {
        travelingInviteSetup();
        res = await travel.inviteTravelManually({ gids: bad });
        assert.equal(res.invited, false);
        assert.match(res.message, /不可邀请或已邀请/);
        assert.ok(!net.calls.some(c => c.method === 'SendInvite'));
        assert.ok(!logs.some(m => /1000\d|99999/.test(m)), logs.join('\n'));
    }

    travelingInviteSetup();
    res = await travel.inviteTravelManually({ gids: [] });
    assert.equal(res.invited, false);
    assert.match(res.message, /勾选/);
});

test('手动随机邀请：不传 gids 或 mode=random 时随机抽取最多 maxCount 位', async () => {
    travelingInviteSetup();
    travel.setInviteRandom(() => 0);
    let res;
    try {
        res = await travel.inviteTravelManually({ mode: 'random', maxCount: 2, gids: [10004] });
    } finally {
        travel.setInviteRandom(null);
    }
    assert.equal(res.invited, true, res.message);
    assert.equal(res.mode, 'random');
    const req = { gids: invitedGids() };
    // 候选 [10002,10003,10004]，随机源恒 0 洗牌后 [10003,10004,10002]
    assert.deepEqual(req.gids.map(Number), [10003, 10004]);
    assert.match(res.message, /随机/);
});

// ---- 同行邀请回包解码回归（2026-12-20 真实抓包结构，gid / 昵称均为虚构） ----
function pbVarint(n) {
    const out = [];
    n = BigInt(n);
    while (n > 127n) { out.push(Number(n & 127n) | 128); n >>= 7n; }
    out.push(Number(n));
    return Buffer.from(out);
}
function pbTag(field, wire) { return pbVarint((field << 3) | wire); }
function pbLen(field, buf) { buf = Buffer.from(buf); return Buffer.concat([pbTag(field, 2), pbVarint(buf.length), buf]); }
function pbInt(field, n) { return Buffer.concat([pbTag(field, 0), pbVarint(n)]); }
function pbStr(field, s) { return pbLen(field, Buffer.from(s, 'utf8')); }
/** 按真实 ListSentInvites 回包结构构造条目：1 = 好友资料 message，2 = 已邀请，3/4 = 时间戳，5 = 状态 */
function realInviteEntry({ gid, name = '测试好友', invited = 0, status = 1, traveling = false, extraFriendFields = true }) {
    const profile = [
        pbInt(1, gid),
        pbStr(2, 'oL61MvTESTOPENID0000000000ab'),
        pbStr(3, name),
        pbStr(4, 'https://example.invalid/avatar/' + '0'.repeat(120)),
        pbInt(6, 12),
        pbLen(8, Buffer.alloc(0)),
        pbInt(10, 2),
    ];
    if (extraFriendFields) profile.push(pbInt(14, 104), pbInt(19, 1), pbInt(25, 1));
    const entry = [pbLen(1, Buffer.concat(profile))];
    if (invited) entry.push(pbInt(2, invited));
    if (traveling) entry.push(pbInt(3, 1797761866), pbInt(4, 1797796426));
    entry.push(pbInt(5, status));
    return pbLen(1, Buffer.concat(entry));
}
function realSentInvitesBody(entries) {
    return Buffer.concat([...entries.map(realInviteEntry), pbInt(2, 1), pbInt(3, entries.length)]);
}

test('ListSentInvites 真实回包：条目 field 1 为好友资料 message，能正确解出 gid / 已邀 / 可邀状态', async () => {
    reset();
    const body = realSentInvitesBody([
        { gid: 1000000001, name: '甲', status: 1 },
        { gid: 1000000002, name: '乙', status: 3, traveling: true },
        { gid: 1000000003, name: '丙', status: 1, invited: 1 },
        { gid: 1000000004, name: '丁', status: 5 },
        { gid: 1000000005, name: '戊', status: 6 },
        { gid: 1000000006, name: '己', status: 1, extraFriendFields: false },
    ]);
    // 旧定义（条目 field 1 写成 int64）解这份真实结构会报 invalid wire type 7 at offset 15
    const reply = types.ListSentInvitesReply.decode(body);
    assert.equal(reply.entries.length, 6);
    assert.equal(Number(reply.entries[0].friend.gid), 1000000001);
    assert.equal(reply.entries[0].friend.name, '甲');
    assert.equal(Number(reply.total), 6);

    net.rawSentInvitesBody = body;
    const sent = await travel.listSentInvites();
    assert.deepEqual(sent.invitableGids, [1000000001, 1000000006]);
    assert.deepEqual(sent.invitedGids, [1000000003]);
    assert.equal(sent.sentCount, 1);
    assert.equal(sent.totalEntries, 6);
});

test('旧 proto 定义复现：把条目 field 1 当 int64 解码真实 ListSentInvites 回包会在 offset 15 报 invalid wire type 7', () => {
    const protobuf = require('protobufjs');
    const root = new protobuf.Root();
    root.define('legacy').add(protobuf.Type.fromJSON('TravelSentInviteEntry', {
        fields: { gid: { type: 'int64', id: 1 }, invited: { type: 'int64', id: 2 }, field_3: { type: 'int64', id: 3 }, field_4: { type: 'int64', id: 4 }, can_invite: { type: 'int64', id: 5 } },
    })).add(protobuf.Type.fromJSON('ListSentInvitesReply', {
        fields: { entries: { rule: 'repeated', type: 'TravelSentInviteEntry', id: 1 } },
    }));
    const Legacy = root.lookupType('legacy.ListSentInvitesReply');
    const body = realSentInvitesBody([{ gid: 1000000001, name: '甲', status: 1 }]);
    assert.throws(() => Legacy.decode(body), /invalid wire type 7 at offset 15/);
});

test('手动 / 自动同行邀请在真实结构的 ListSentInvites 回包下可以正常发出 SendInvite', async () => {
    reset();
    net.info = travelInfo({
        busy: 2,
        pets: { statuses: [{ pet_id: 90003, status: 2 }], departed_at: clock.sec - 600, return_at: clock.sec + 7200 },
    });
    net.rawSentInvitesBody = realSentInvitesBody([
        { gid: 1000000001, status: 1 },
        { gid: 1000000002, status: 3, traveling: true },
        { gid: 1000000003, status: 1, invited: 1 },
        { gid: 1000000006, status: 1 },
        { gid: 1000000004, status: 5 },
    ]);
    let res = await travel.inviteTravelManually({ gids: [1000000006] });
    assert.equal(res.invited, true, res.message);
    let req = { gids: invitedGids() };
    assert.deepEqual(req.gids.map(Number), [1000000006]);

    reset();
    net.info = travelInfo({
        busy: 2,
        pets: { statuses: [{ pet_id: 90003, status: 2 }], departed_at: clock.sec - 600, return_at: clock.sec + 7200 },
    });
    net.rawSentInvitesBody = realSentInvitesBody([
        { gid: 1000000001, status: 1 },
        { gid: 1000000006, status: 1 },
        { gid: 1000000004, status: 5 },
    ]);
    res = await travel.inviteTravelManually({ mode: 'random', maxCount: 5 });
    assert.equal(res.invited, true, res.message);
    req = { gids: invitedGids() };
    assert.deepEqual(req.gids.map(Number).sort(), [1000000001, 1000000006]);

    // 详情页候选列表同样能从真实结构回包中得到
    const detail = await travel.getTravelActivityStatus();
    assert.deepEqual(detail.travel.invite.candidates.map(x => x.gid).sort(), [1000000001, 1000000006]);
});

test('SendInvite 请求编码为 packed gid 列表，回包（field1 计数 / field2 30 / field3 travel_id）与空回包均可解码', async () => {
    const reqBody = Buffer.from(types.SendInviteRequest.encode({ gids: [1000000003] }).finish());
    assert.equal(reqBody.toString('hex'), '0a058394ebdc03'); // 与 2026-12-19 抓包请求体结构一致（gid 为虚构值）
    const replyBody = Buffer.concat([pbInt(1, 1), pbInt(2, 30), pbStr(3, 'b373ff94-eed8-464e-b1f1-dc8dd5137ebb')]);
    const reply = types.SendInviteReply.decode(replyBody);
    assert.equal(Number(reply.field_1), 1);
    assert.equal(Number(reply.field_2), 30);
    assert.equal(reply.travel_id, 'b373ff94-eed8-464e-b1f1-dc8dd5137ebb');
    // 回包附带未知字段、或回包为空时也不应抛错
    const withUnknown = Buffer.concat([replyBody, pbInt(4, 7), pbStr(5, 'extra')]);
    assert.equal(types.SendInviteReply.decode(withUnknown).travel_id, reply.travel_id);
    assert.equal(types.SendInviteReply.decode(Buffer.alloc(0)).travel_id, '');
    assert.deepEqual(types.ListReceivedInvitesReply.toObject(types.ListReceivedInvitesReply.decode(Buffer.alloc(0))), {});
});

// ===== 2026-12-21：旅行商店购买金币食物 / 探险等级 / 游历地图 / 旅游纪念 / 旅行日记 =====

// 2026-12-21 真实抓包回包（原始字节）
const REAL = {
    travelInfo: Buffer.from('0a85060a05080210de0412580a0a08afbf0510e0d4a0d9060a060891bf0510000a060892bf0510000a0a0893bf0510afd79ed9060a06089bbf05100012060891bf05100012060892bf05100012060893bf0510001206089bbf051000120608afbf05100022040a0012003214120f08f6e0f40110c09ca0d906180120011a01033a0708b396b7211004424008b1ea0118904e2801309bf2e8033801420408041001608092b8c398feffffff01688092b8c398feffffff0172120a0ce69c80e4bd8ee7ad89e7baa712023330423f08b4ea0118142801309ef2e8033801420408041001608092b8c398feffffff01688092b8c398feffffff0172120a0ce69c80e4bd8ee7ad89e7baa712023330423e08b5ea0118904e30a5f2e8033801420408041006608092b8c398feffffff01688092b8c398feffffff0172120a0ce69c80e4bd8ee7ad89e7baa712023330423d08b8ea01181430a8f2e8033801420408041006608092b8c398feffffff01688092b8c398feffffff0172120a0ce69c80e4bd8ee7ad89e7baa712023330423e08b9ea0118904e30aff2e803380142040804100b608092b8c398feffffff01688092b8c398feffffff0172120a0ce69c80e4bd8ee7ad89e7baa712023330423d08bcea01181430b2f2e803380142040804100b608092b8c398feffffff01688092b8c398feffffff0172120a0ce69c80e4bd8ee7ad89e7baa712023330423e08bdea0118904e30b9f2e8033801420408041010608092b8c398feffffff01688092b8c398feffffff0172120a0ce69c80e4bd8ee7ad89e7baa712023330423d08c0ea01181430bcf2e8033801420408041010608092b8c398feffffff01688092b8c398feffffff0172120a0ce69c80e4bd8ee7ad89e7baa712023330423e08c1ea0118904e30c3f2e8033801420408041015608092b8c398feffffff01688092b8c398feffffff0172120a0ce69c80e4bd8ee7ad89e7baa712023330423d08c4ea01181430c6f2e8033801420408041015608092b8c398feffffff01688092b8c398feffffff0172120a0ce69c80e4bd8ee7ad89e7baa712023330', 'hex'),
    map: Buffer.from('0a1808f5e0f40110d6d199d90618032a09a3e167a2e167a1e1670a0f08f6e0f40110c09ca0d90618012001', 'hex'),
    cardBook: Buffer.from('0a1808a1e16710011801209fa6a0d906280130afbf054093bf050a1208a2e167100120f4a49ed90628013093bf050a1208a3e167100120e7c59dd90628013093bf05', 'hex'),
    diaries: Buffer.from('0ab202080310c09ca0d9061a93013c623ee68891e79c8b3c636f6c6f723d236666373431383ee38090e6b58be8af95e5908de380913c2f636f6c6f723ee79a84e69691e782b9e78b97e8bdbbe8bdbbe592ace79d80e4b880e6a0b9e88d89efbc8ce4bba5e4b8bae69c89e6bb8be591b3e38082e5b09de5b09de58fa6e4b880e5a4b4efbc8ce591b8efbc8ce4b99fe5b0b1e698afe6a0b9e88d89e380823c2f623e2206e68890e983bd3209e6af94e7868ae78aac3a0c080512080a0608cf0810ae023a0c080112080a0608cfe20110043a0e0802120a0a0608a1e167100110013a0d080612090a0708b396b721100140f5e0f40150afbf055a03e1dc2a621132303236e5b9b43132e69c883231e697a56a06e5b08fe99ba87209e983bde6b19fe5a0b08001f6e0f401920109e6b58be8af95e5908d0adb010802108f9f9ed9061a5b3c623ee982a3e5bca0e98791e884b8e4b880e997aae5b0b1e8bf87e58ebbe4ba86efbc8ce68891e69cace683b3e58fabe5ae83e59b9ee69da5efbc8ce5908ee5a4b4e982a3e5bca0e4b99fe68cbae6bc82e4baaee380823c2f623e2206e68890e983bd3209e69691e782b9e78b973a0c080512080a0608cf081088023a0d080112090a0708b396b72110013a0e0802120a0a0608a2e167100110013a0b080712070a0508ed07102840f5e0f4015093bf055a03e2dc2a621132303236e5b9b43132e69c883230e697a56a06e5b08fe99ba80ac501080110d6d199d9061a553c623ee5889ae588b0e697b6e68891e8a2abe9babbe5b086e5a3b0e59093e4ba86e4b880e8b7b3e38082e590ace4b985e4ba86efbc8ce7ab9fe69c89e782b9e5969ce6aca2e982a3e58aa8e99d99e380823c2f623e2206e68890e983bd3209e69691e782b9e78b973a0c080512080a0608cf0810f0013a0d080112090a0708b396b72110013a0e0802120a0a0608a3e1671001100140f5e0f4015093bf055a03e3dc2a621132303236e5b9b43132e69c883139e697a56a03e998b4', 'hex'),
    buyGoods: Buffer.from('0a8b060a05080210de0412580a0a08afbf0510e0d4a0d9060a060891bf0510000a060892bf0510000a0a0893bf0510afd79ed9060a06089bbf05100012060891bf05100012060892bf05100012060893bf0510001206089bbf051000120608afbf05100022040a0012003211120f08f6e0f40110c09ca0d906180120013a07089bf2e80310013a0708b396b7211004424008b1ea0118904e2801309bf2e8033801420408041001608092b8c398feffffff01688092b8c398feffffff0172120a0ce69c80e4bd8ee7ad89e7baa712023330423f08b4ea0118142801309ef2e8033801420408041001608092b8c398feffffff01688092b8c398feffffff0172120a0ce69c80e4bd8ee7ad89e7baa712023330423e08b5ea0118904e30a5f2e8033801420408041006608092b8c398feffffff01688092b8c398feffffff0172120a0ce69c80e4bd8ee7ad89e7baa712023330423d08b8ea01181430a8f2e8033801420408041006608092b8c398feffffff01688092b8c398feffffff0172120a0ce69c80e4bd8ee7ad89e7baa712023330423e08b9ea0118904e30aff2e803380142040804100b608092b8c398feffffff01688092b8c398feffffff0172120a0ce69c80e4bd8ee7ad89e7baa712023330423d08bcea01181430b2f2e803380142040804100b608092b8c398feffffff01688092b8c398feffffff0172120a0ce69c80e4bd8ee7ad89e7baa712023330423e08bdea0118904e30b9f2e8033801420408041010608092b8c398feffffff01688092b8c398feffffff0172120a0ce69c80e4bd8ee7ad89e7baa712023330423d08c0ea01181430bcf2e8033801420408041010608092b8c398feffffff01688092b8c398feffffff0172120a0ce69c80e4bd8ee7ad89e7baa712023330423e08c1ea0118904e30c3f2e8033801420408041015608092b8c398feffffff01688092b8c398feffffff0172120a0ce69c80e4bd8ee7ad89e7baa712023330423d08c4ea01181430c6f2e8033801420408041015608092b8c398feffffff01688092b8c398feffffff0172120a0ce69c80e4bd8ee7ad89e7baa7120233301212089bf2e8031001188092b8c398feffffff011a0608e90710904e', 'hex'),
    levelBonus: Buffer.from('0a0310f403', 'hex'),
    clearNewCards: Buffer.from('0a03a1e167', 'hex'),
};

function realInfo() {
    return types.GetTravelInfoReply.decode(REAL.travelInfo).info;
}

/** 商店：level 为探险等级；unlocked 为已解锁的商品 ID 列表 */
function shopFor(level, unlockedIds) {
    const rows = [
        [30001, 10000, 8010011, 1], [30004, 20, 8010014, 1],
        [30005, 10000, 8010021, 6], [30008, 20, 8010024, 6],
        [30009, 10000, 8010031, 11], [30012, 20, 8010034, 11],
        [30013, 10000, 8010041, 16], [30016, 20, 8010044, 16],
        [30017, 10000, 8010051, 21], [30020, 20, 8010054, 21],
    ];
    return {
        level,
        shop: rows.map(([goods_id, price, item_id, lv]) => ({ goods_id, price, item_id, currency_type: 1, unlocked: unlockedIds.includes(goods_id) ? 1 : 0, unlock: { field_1: 4, unlock_lv: lv } })),
    };
}

function noFoodInfo(level = 2, unlockedIds = [30001, 30004], extra = {}) {
    const s = shopFor(level, unlockedIds);
    return travelInfo({ unlock: { unlocked: s.level, exp: 10 }, bag: [{ item_id: 70110003, count: 2 }], shop: s.shop, ...extra });
}

function resetNew() {
    reset();
    net.raw = {};
    net.buyError = null;
    net.buyRequests = [];
    net.cardBookError = false;
    net.diariesError = false;
    store.applyConfigSnapshot({ travelDepart: { autoDepart: true, foodId: 0, gearId: -1, petId: 0, autoInvite: false, inviteMaxCount: 5, autoBuyFood: true, autoBuyFoodGoodsId: 0 } }, { accountId: '7' });
}

test('新增协议消息类型已注册：BuyGoods / GetDiaries / CardBookService', async () => {
    await loadProto();
    for (const name of ['TravelBuyGoodsRequest', 'TravelBuyGoodsReply', 'GetDiariesRequest', 'GetDiariesReply', 'GetCardBookRequest', 'GetCardBookReply', 'ClearNewCardsRequest', 'ClearNewCardsReply', 'GetDailyQuotaReply']) {
        assert.ok(types[name], 'types.' + name + ' 未注册');
    }
});

test('BuyGoods 请求编码与真实回包解码（info / bought / cost）', () => {
    const reqBody = Buffer.from(types.TravelBuyGoodsRequest.encode({ goods_id: 30001, count: 1 }).finish());
    assert.equal(reqBody.toString('hex'), '08b1ea011001'); // 抓包中的真实请求体：购买 30001 ×1
    const reply = types.TravelBuyGoodsReply.decode(REAL.buyGoods);
    assert.equal(Number(reply.bought.item_id), 8010011);
    assert.equal(Number(reply.bought.count), 1);
    assert.equal(Number(reply.cost.item_id), 1001);
    assert.equal(Number(reply.cost.count), 10000);
    const bag = (reply.info.bag || []).map(b => [Number(b.item_id), Number(b.count)]);
    assert.deepEqual(bag, [[8010011, 1], [70110003, 4]]);
    assert.equal(reply.info.shop.length, 10);
});

test('真实 GetTravelInfo 回包：商店 10 种商品解析，金币食物与标价 20 的非金币商品区分', () => {
    const info = realInfo();
    assert.equal(Number(info.unlock.unlocked), 2);
    assert.equal(Number(info.unlock.exp), 606);
    const shop = travel.shopGoodsDto(info);
    assert.equal(shop.length, 10);
    const sausage = shop.find(g => g.goodsId === 30001);
    assert.equal(sausage.name, '宠物香肠');
    assert.equal(sausage.price, 10000);
    assert.equal(sausage.goldFood, true);
    assert.equal(sausage.unlocked, true);
    assert.equal(sausage.canBuy, true);
    assert.equal(sausage.currencyText, '10000 金币');
    const premium = shop.find(g => g.goodsId === 30004);
    assert.equal(premium.goldFood, false);
    assert.equal(premium.canBuy, false);
    assert.match(premium.currencyText, /非金币商品/);
    const dried = shop.find(g => g.goodsId === 30005);
    assert.equal(dried.unlocked, false);
    assert.equal(dried.unlockLevel, 6);
    assert.deepEqual(shop.filter(g => g.goldFood).map(g => g.goodsId), [30001, 30005, 30009, 30013, 30017]);
});

test('自动购买选品：默认已解锁最高档；可指定香肠；指定商品未解锁退回最高档；绝不选标价 20 商品', () => {
    const low = noFoodInfo(2, [30001, 30004]);
    assert.equal(travel.chooseAutoBuyGoods(low, { foodId: 0, autoBuyFoodGoodsId: 0 }).goodsId, 30001);
    const high = noFoodInfo(12, [30001, 30004, 30005, 30008, 30009, 30012]);
    assert.equal(travel.chooseAutoBuyGoods(high, { foodId: 0, autoBuyFoodGoodsId: 0 }).goodsId, 30009);
    assert.equal(travel.chooseAutoBuyGoods(high, { foodId: 0, autoBuyFoodGoodsId: 30001 }).goodsId, 30001);
    assert.equal(travel.chooseAutoBuyGoods(high, { foodId: 0, autoBuyFoodGoodsId: 30005 }).goodsId, 30005);
    assert.equal(travel.chooseAutoBuyGoods(low, { foodId: 0, autoBuyFoodGoodsId: 30017 }).goodsId, 30001);
    // 自动出发指定了红薯干且已用完：买红薯干对应商品
    assert.equal(travel.chooseAutoBuyGoods(high, { foodId: 8010021, autoBuyFoodGoodsId: 0 }).goodsId, 30005);
    // 即使配置里写了非金币商品 ID，也不会选中
    assert.equal(travel.chooseAutoBuyGoods(high, { foodId: 0, autoBuyFoodGoodsId: 30004 }).goodsId, 30009);
    // 金币白名单商品价格异常（标价 20）时不视为金币食物
    const weird = noFoodInfo(2, [30001]);
    weird.shop = weird.shop.map(g => g.goods_id === 30001 ? { ...g, price: 20 } : g);
    assert.equal(travel.chooseAutoBuyGoods(weird, { foodId: 0, autoBuyFoodGoodsId: 0 }), null);
    // 没有任何已解锁金币食物
    assert.equal(travel.chooseAutoBuyGoods(noFoodInfo(0, []), { foodId: 0, autoBuyFoodGoodsId: 0 }), null);
});

test('travelDepart 新增 autoBuyFood / autoBuyFoodGoodsId：默认开启、最高档；非法商品回退', () => {
    const d = travel.normalizeTravelDepart(undefined);
    assert.equal(d.autoBuyFood, true);
    assert.equal(d.autoBuyFoodGoodsId, 0);
    assert.equal(travel.normalizeTravelDepart({ autoBuyFood: false, autoBuyFoodGoodsId: 30005 }).autoBuyFood, false);
    assert.equal(travel.normalizeTravelDepart({ autoBuyFoodGoodsId: 30005 }).autoBuyFoodGoodsId, 30005);
    assert.equal(travel.normalizeTravelDepart({ autoBuyFoodGoodsId: 30004 }).autoBuyFoodGoodsId, 0);
    assert.equal(travel.normalizeTravelDepart({ autoBuyFoodGoodsId: 123 }).autoBuyFoodGoodsId, 0);
    store.applyConfigSnapshot({ travelDepart: { autoBuyFood: false, autoBuyFoodGoodsId: 30001 } }, { accountId: '7' });
    let saved = store.getConfigSnapshot('7').travelDepart;
    assert.equal(saved.autoBuyFood, false);
    assert.equal(saved.autoBuyFoodGoodsId, 30001);
    // 局部保存不影响已保存的购粮设置
    store.applyConfigSnapshot({ travelDepart: { petId: 90001 } }, { accountId: '7' });
    saved = store.getConfigSnapshot('7').travelDepart;
    assert.equal(saved.autoBuyFood, false);
    assert.equal(saved.autoBuyFoodGoodsId, 30001);
    store.applyConfigSnapshot({ travelDepart: { autoDepart: true, foodId: 0, gearId: -1, petId: 0, autoBuyFood: true, autoBuyFoodGoodsId: 0 } }, { accountId: '7' });
});

test('自动出发：背包无食物时自动购买已解锁最高档金币食物，然后放置出发', async () => {
    resetNew();
    net.info = noFoodInfo(12, [30001, 30004, 30005, 30008, 30009, 30012]);
    const result = await travel.runTravelTick(31e12, { force: true });
    assert.equal(result.placed, true, logs.join('\n'));
    assert.deepEqual(net.buyRequests, [{ goodsId: 30009, count: 1 }]);
    const place = types.PlaceItemRequest.decode(net.calls.find(c => c.method === 'PlaceItem').body);
    assert.equal(Number(place.food.item_id), 8010031);
    assert.ok(logs.some(m => m.includes('已自动花 10000 金币购买 1 个大鸡腿')), logs.join('\n'));
});

test('自动出发：指定购买香肠时买香肠；自动购买关闭时不买', async () => {
    resetNew();
    store.applyConfigSnapshot({ travelDepart: { autoBuyFoodGoodsId: 30001 } }, { accountId: '7' });
    net.info = noFoodInfo(12, [30001, 30005, 30009]);
    let result = await travel.runTravelTick(32e12, { force: true });
    assert.equal(result.placed, true, logs.join('\n'));
    assert.deepEqual(net.buyRequests, [{ goodsId: 30001, count: 1 }]);
    assert.ok(logs.some(m => m.includes('已自动花 10000 金币购买 1 个宠物香肠')), logs.join('\n'));

    resetNew();
    store.applyConfigSnapshot({ travelDepart: { autoBuyFood: false } }, { accountId: '7' });
    net.info = noFoodInfo();
    result = await travel.runTravelTick(33e12, { force: true });
    assert.equal(result.placed, false);
    assert.equal(net.buyRequests.length, 0);
    assert.ok(logs.some(m => m.includes('没有可用食物')), logs.join('\n'));
});

test('自动出发：指定的非金币食物（回锅肉）用完时不自动购买；指定金币食物用完时买对应商品', async () => {
    resetNew();
    store.applyConfigSnapshot({ travelDepart: { foodId: 8010054 } }, { accountId: '7' });
    net.info = noFoodInfo(22, [30001, 30005, 30009, 30013, 30017]);
    let result = await travel.runTravelTick(34e12, { force: true });
    assert.equal(result.placed, false);
    assert.equal(net.buyRequests.length, 0);

    resetNew();
    store.applyConfigSnapshot({ travelDepart: { foodId: 8010021, autoBuyFoodGoodsId: 30001 } }, { accountId: '7' });
    net.info = noFoodInfo(12, [30001, 30005, 30009]);
    result = await travel.runTravelTick(35e12, { force: true });
    assert.equal(result.placed, true, logs.join('\n'));
    assert.deepEqual(net.buyRequests, [{ goodsId: 30005, count: 1 }]);
    store.applyConfigSnapshot({ travelDepart: { foodId: 0 } }, { accountId: '7' });
});

test('自动购买失败（金币不足）进入 10 分钟冷却，冷却内不重复请求', async () => {
    resetNew();
    net.info = noFoodInfo();
    net.buyError = '金币不足';
    let result = await travel.runTravelTick(36e12, { force: true });
    assert.equal(result.placed, false);
    assert.equal(net.buyRequests.length, 1);
    assert.ok(logs.some(m => m.includes('自动购买金币食物') && m.includes('金币不足')), logs.join('\n'));
    result = await travel.runTravelTick(36e12 + 5 * 60 * 1000, { force: true });
    assert.equal(net.buyRequests.length, 1);
    net.buyError = null;
    result = await travel.runTravelTick(36e12 + 11 * 60 * 1000, { force: true });
    assert.equal(net.buyRequests.length, 2);
    assert.equal(result.placed, true, logs.join('\n'));
});

test('没有可出发宠物时不购买食物', async () => {
    resetNew();
    net.info = noFoodInfo(2, [30001], { pets: { statuses: [{ pet_id: 90003, status: 2 }] } });
    await travel.runTravelTick(37e12, { force: true });
    assert.equal(net.buyRequests.length, 0);
});

test('手动购买：只允许已解锁金币商品、数量 1–99；拒绝非金币 / 未解锁 / 非法数量', async () => {
    resetNew();
    net.info = noFoodInfo(7, [30001, 30004, 30005]);
    let res = await travel.buyTravelGoodsManually({ goodsId: 30004, count: 1 });
    assert.equal(res.bought, false);
    assert.match(res.message, /非金币|金币食物/);
    res = await travel.buyTravelGoodsManually({ goodsId: 30009, count: 1 });
    assert.equal(res.bought, false);
    assert.match(res.message, /探险等级 11/);
    for (const count of [0, 100, -1, 1.5e-1 * 0 + 'abc']) {
        res = await travel.buyTravelGoodsManually({ goodsId: 30001, count });
        assert.equal(res.bought, false, String(count));
    }
    assert.equal(net.buyRequests.length, 0);

    res = await travel.buyTravelGoodsManually({ goodsId: 30005, count: 3 });
    assert.equal(res.bought, true, res.message);
    assert.deepEqual(net.buyRequests, [{ goodsId: 30005, count: 3 }]);
    assert.equal(res.cost, 30000);
    assert.ok(res.status && Array.isArray(res.status.travel.shop));
});

test('GetTravelLevelBonus 解析：真实回包 500 = +5% 游历基础经验', async () => {
    const reply = types.GetTravelLevelBonusReply.decode(REAL.levelBonus);
    assert.equal(Number(reply.bonus.bonus), 500);
    resetNew();
    net.raw.GetTravelInfo = REAL.travelInfo;
    const status = await travel.getTravelActivityStatus();
    assert.equal(status.travel.explorerLevel.level, 2);
    assert.equal(status.travel.explorerLevel.exp, 606);
    assert.equal(status.travel.explorerLevel.bonus, 500);
    assert.equal(status.travel.explorerLevel.bonusText, '+5% 游历基础经验');
});

test('TravelMapCity field 4/5 解析：新解锁标记与已收集纪念卡；详情返回完整 11 座城市', async () => {
    const reply = types.GetMapReply.decode(REAL.map);
    assert.equal(reply.cities.length, 2);
    assert.deepEqual(reply.cities[0].card_ids.map(Number), [1700003, 1700002, 1700001]);
    assert.equal(Number(reply.cities[0].is_new), 0);
    assert.equal(Number(reply.cities[1].is_new), 1);
    resetNew();
    net.raw.GetMap = REAL.map;
    const map = await travel.getTravelMapDetailed();
    assert.equal(map.total, 11);
    assert.equal(map.unlockedCount, 2);
    assert.equal(map.newCount, 1);
    const chengdu = map.cities.find(c => c.cityId === 4010101);
    assert.equal(chengdu.name, '成都');
    assert.equal(chengdu.visitCount, 3);
    assert.deepEqual(chengdu.cards.map(c => c.name), ['火锅', '变脸', '茶馆']);
    const djy = map.cities.find(c => c.cityId === 4010102);
    assert.equal(djy.isNew, true);
    assert.equal(map.cities.find(c => c.cityId === 4010501).unlocked, false);
});

test('GetCardBook / ClearNewCards 真实回包解码；详情返回旅游纪念', async () => {
    const book = types.GetCardBookReply.decode(REAL.cardBook);
    assert.equal(book.cards.length, 3);
    assert.equal(Number(book.cards[0].card_id), 1700001);
    assert.equal(Number(book.cards[0].is_new), 1);
    assert.equal(Number(book.cards[0].companion_pet_id), 90003);
    assert.deepEqual(types.ClearNewCardsReply.decode(REAL.clearNewCards).card_ids.map(Number), [1700001]);
    assert.equal(Buffer.from(types.ClearNewCardsRequest.encode({ card_ids: [1700001] }).finish()).toString('hex'), '0a03a1e167');
    resetNew();
    net.raw.GetCardBook = REAL.cardBook;
    const status = await travel.getTravelActivityStatus();
    const cb = status.travel.cardBook;
    assert.equal(cb.collected, 3);
    assert.equal(cb.newCount, 1);
    assert.equal(cb.totalCards, 20);
    assert.deepEqual(cb.cards.map(c => c.name), ['茶馆', '变脸', '火锅']);
    assert.equal(cb.cards[0].isNew, true);
    assert.ok(cb.cards[0].petName);
    assert.ok(cb.cards[0].companionPetName);

    const cleared = await travel.clearTravelRedDot({ kind: 'cards' });
    assert.equal(cleared.cleared, true, cleared.message);
    const req = net.calls.find(c => c.method === 'ClearNewCards');
    assert.deepEqual(types.ClearNewCardsRequest.decode(req.body).card_ids.map(Number), [1700001]);
});

test('GetDiaries 真实回包解码与富文本去标签；详情日记按新到旧', async () => {
    const reply = types.GetDiariesReply.decode(REAL.diaries);
    assert.equal(reply.diaries.length, 3);
    assert.equal(Buffer.from(types.GetDiariesRequest.encode({ page: 0 }).finish()).toString('hex'), '0800');
    assert.equal(travel.stripRichText('<b>我看<color=#ff7418>【测试名】</color>的斑点狗</b>'), '我看【测试名】的斑点狗');
    assert.equal(travel.stripRichText('<size=20><i>a</i></size>'), 'a');
    resetNew();
    net.raw.GetDiaries = REAL.diaries;
    const status = await travel.getTravelActivityStatus();
    const list = status.travel.diaries;
    assert.deepEqual(list.map(d => d.id), [3, 2, 1]);
    const d3 = list[0];
    assert.equal(d3.content, '我看【测试名】的斑点狗轻轻咬着一根草，以为有滋味。尝尝另一头，呸，也就是根草。');
    assert.equal(d3.dateText, '2026年12月21日');
    assert.equal(d3.weather, '小雨');
    assert.equal(d3.areaName, '成都');
    assert.equal(d3.spotName, '都江堰');
    assert.equal(d3.petName, '比熊犬');
    assert.equal(d3.companionName, '测试名');
    assert.deepEqual(d3.rewards.map(r => [r.type, r.name, r.count]), [[5, '探险经验', 302], [1, '珙桐种子', 4], [2, '茶馆', 1], [6, '小铜锅', 1]]);
    assert.deepEqual(list[1].rewards.map(r => r.type), [5, 1, 2, 7]);
    assert.equal(list[1].rewards[3].name, '金豆豆');

    const cleared = await travel.clearTravelRedDot({ kind: 'diary' });
    assert.equal(cleared.cleared, true);
    const mark = types.MarkRedDotRequest.decode(net.calls.find(c => c.method === 'MarkRedDot').body);
    assert.equal(Number(mark.target.type), 3);
    assert.equal(Number(mark.target.id), 3);
});

test('清除地图红点：MarkRedDot {type:2, cityId}', async () => {
    resetNew();
    const res = await travel.clearTravelRedDot({ kind: 'map', id: 4010102 });
    assert.equal(res.cleared, true);
    const call = net.calls.find(c => c.method === 'MarkRedDot');
    assert.equal(call.body.toString('hex'), '0a07080210f6e0f401');
    const bad = await travel.clearTravelRedDot({ kind: 'unknown' });
    assert.equal(bad.cleared, false);
});

test('详情附加数据失败时降级为空，不影响主页面', async () => {
    resetNew();
    net.cardBookError = true;
    net.diariesError = true;
    const status = await travel.getTravelActivityStatus();
    assert.equal(status.travel.state, 'idle');
    assert.deepEqual(status.travel.cardBook.cards, []);
    assert.match(status.travel.cardBook.error, /旅游纪念/);
    assert.deepEqual(status.travel.diaries, []);
    assert.match(status.travel.diariesError, /旅行日记/);
});

// ===== QQ-65：同行邀请每次只能 1 人 =====

test('随机 / 指定多位好友邀请：每次 SendInvite 只带 1 个 gid，逐个发送，不再触发 1049021', async () => {
    travelingInviteSetup();
    travel.setInviteRandom(() => 0);
    let res;
    try {
        res = await travel.inviteTravelManually({ mode: 'random', maxCount: 3 });
    } finally {
        travel.setInviteRandom(null);
    }
    assert.equal(res.invited, true, res.message);
    assert.equal(res.count, 3);
    const reqs = inviteRequests();
    assert.equal(reqs.length, 3);
    assert.ok(reqs.every(g => g.length === 1), JSON.stringify(reqs));
    assert.deepEqual(reqs.flat().sort(), [10002, 10003, 10004]);

    travelingInviteSetup();
    res = await travel.inviteTravelManually({ gids: [10002, 10003] });
    assert.equal(res.invited, true, res.message);
    assert.equal(res.count, 2);
    assert.deepEqual(inviteRequests(), [[10002], [10003]]);
});

test('多位邀请中某一位失败：其余照常发出，返回部分成功并说明失败人数', async () => {
    travelingInviteSetup();
    net.inviteFailGids = [10003];
    try {
        const res = await travel.inviteTravelManually({ gids: [10002, 10003, 10004] });
        assert.equal(res.invited, true, res.message);
        assert.equal(res.count, 2);
        assert.equal(res.failedCount, 1);
        assert.match(res.message, /另有 1 位发送失败/);
        assert.deepEqual(inviteRequests(), [[10002], [10003], [10004]]);
    } finally {
        net.inviteFailGids = null;
    }

    travelingInviteSetup();
    net.inviteFailGids = [10002];
    try {
        const res = await travel.inviteTravelManually({ gids: [10002] });
        assert.equal(res.invited, false);
        assert.match(res.message, /发送同行邀请失败/);
    } finally {
        net.inviteFailGids = null;
    }
});

// ===== QQ-65：买到的新宠物是未激活的宠物卡，川蜀纪行只认已激活宠物 =====

function petCardSetup() {
    reset();
    net.activateRequests = [];
    net.activateError = false;
    net.travelPetsAfterActivate = null;
    // 已有斑点狗；新买的柯基还是背包里的宠物卡（未激活），旅行列表里没有它
    net.dogs = [
        { id: 90003, name: '斑点狗', owned: 1 },
        { id: 90011, name: '柯基', field_6: 1 },
        { id: 90021, name: '护主犬' },
    ];
    net.currentDogId = 90003;
    net.bagItems = [{ id: 90011, count: 1 }];
}

test('详情页：背包里有未激活的宠物卡时先自动激活，再读取旅行状态，新宠物出现在宠物列表', async () => {
    petCardSetup();
    net.info = travelInfo({ pets: { statuses: [] } });
    net.travelPetsAfterActivate = { statuses: [{ pet_id: 90011, status: 0 }] };
    const detail = await travel.getTravelActivityStatus();
    assert.deepEqual(net.activateRequests, [90011]);
    assert.deepEqual(detail.travel.pets.map(p => p.petId), [90011]);
    assert.deepEqual(detail.travel.pendingPetCards, []);
    const activateAt = net.calls.findIndex(c => c.method === 'ActivateDog');
    const travelAt = net.calls.map((c, i) => [c.method, i]).filter(([m]) => m === 'GetTravelInfo').map(([, i]) => i)[0];
    assert.ok(activateAt >= 0 && activateAt < travelAt, '应先激活再读取旅行状态');
});

test('已获得的宠物、背包里没有卡的宠物不会被激活；激活失败时详情提示待激活宠物卡', async () => {
    petCardSetup();
    net.bagItems = [];
    let detail = await travel.getTravelActivityStatus();
    assert.deepEqual(net.activateRequests, []);

    petCardSetup();
    net.activateError = true;
    detail = await travel.getTravelActivityStatus();
    assert.deepEqual(net.activateRequests, [90011]);
    assert.deepEqual(detail.travel.pendingPetCards.map(c => c.petId), [90011]);
});

test('手动出发与自动出发前也会激活未激活的宠物卡', async () => {
    petCardSetup();
    net.info = travelInfo({ pets: { statuses: [] }, bag: [{ item_id: 8010011, count: 1 }] });
    net.travelPetsAfterActivate = { statuses: [{ pet_id: 90011, status: 0 }] };
    const res = await travel.departTravelManually({ foodId: 8010011, gearId: 0, petId: 0 });
    assert.deepEqual(net.activateRequests, [90011]);
    assert.equal(res.departed, true, res.message);
    const place = types.PlaceItemRequest.decode(net.calls.find(c => c.method === 'PlaceItem').body);
    assert.equal(Number(place.pet_id), 90011);

    petCardSetup();
    net.info = travelInfo({ pets: { statuses: [] } });
    net.travelPetsAfterActivate = { statuses: [{ pet_id: 90011, status: 0 }] };
    store.applyConfigSnapshot({ travelAuto: true, travelDepart: { autoDepart: true, foodId: 0, gearId: -1, petId: 0 } }, { accountId: '7' });
    const tick = await travel.runTravelTick(90e12, { force: true });
    assert.deepEqual(net.activateRequests, [90011]);
    assert.equal(tick.placed, true, logs.join('\n'));
});

// ===== 2026-12-21 抓包：领取川蜀纪行返程奖励 + 比熊犬返程后「休息中」 =====
// 原始回包字节已脱敏：去掉 TravelInfo field 11（同行好友资料：标识 / 昵称 / 头像）与 settle field 5（同行好友标识）。
// 其余只含宠物 ID、物品 ID、状态与时间戳。
const CAP_BEFORE_CLAIM = Buffer.from('0ad1060a05080210de0412580a0a08afbf051086dca3d9060a060891bf0510000a060892bf0510000a0a0893bf0510afd79ed9060a06089bbf0510001206089bbf051000120608afbf05100312060891bf05100012060892bf05100012060893bf051000180422040a0012002a461a03e2dc2a220c080512080a0608cf0810ae02220d080112090a0708b396b72110012218080212140a1208a2e16710015a0a1a0808afbf051093bf053208f5e0f401dae1f4013216120f08dae1f40110e6a3a3d906180120011a010428013a0708b396b7211004424008b1ea0118904e2801309bf2e8033801420408041001608092b8c398feffffff01688092b8c398feffffff0172120a0ce69c80e4bd8ee7ad89e7baa712023330423f08b4ea0118142801309ef2e8033801420408041001608092b8c398feffffff01688092b8c398feffffff0172120a0ce69c80e4bd8ee7ad89e7baa712023330423e08b5ea0118904e30a5f2e8033801420408041006608092b8c398feffffff01688092b8c398feffffff0172120a0ce69c80e4bd8ee7ad89e7baa712023330423d08b8ea01181430a8f2e8033801420408041006608092b8c398feffffff01688092b8c398feffffff0172120a0ce69c80e4bd8ee7ad89e7baa712023330423e08b9ea0118904e30aff2e803380142040804100b608092b8c398feffffff01688092b8c398feffffff0172120a0ce69c80e4bd8ee7ad89e7baa712023330423d08bcea01181430b2f2e803380142040804100b608092b8c398feffffff01688092b8c398feffffff0172120a0ce69c80e4bd8ee7ad89e7baa712023330423e08bdea0118904e30b9f2e8033801420408041010608092b8c398feffffff01688092b8c398feffffff0172120a0ce69c80e4bd8ee7ad89e7baa712023330423d08c0ea01181430bcf2e8033801420408041010608092b8c398feffffff01688092b8c398feffffff0172120a0ce69c80e4bd8ee7ad89e7baa712023330423e08c1ea0118904e30c3f2e8033801420408041015608092b8c398feffffff01688092b8c398feffffff0172120a0ce69c80e4bd8ee7ad89e7baa712023330423d08c4ea01181430c6f2e8033801420408041015608092b8c398feffffff01688092b8c398feffffff0172120a0ce69c80e4bd8ee7ad89e7baa712023330', 'hex'); // GetTravelInfo：比熊犬 status=3，settle 待领
const CAP_CLAIM_REPLY = Buffer.from('0a87060a050802108c0712580a06089bbf0510000a0a08afbf051086dca3d9060a060891bf0510000a060892bf0510000a0a0893bf0510afd79ed9061206089bbf051000120608afbf05100012060891bf05100012060892bf05100012060893bf05100022040a0012003216120f08dae1f40110e6a3a3d906180120011a010428013a0708b396b7211005424008b1ea0118904e2801309bf2e8033801420408041001608092b8c398feffffff01688092b8c398feffffff0172120a0ce69c80e4bd8ee7ad89e7baa712023330423f08b4ea0118142801309ef2e8033801420408041001608092b8c398feffffff01688092b8c398feffffff0172120a0ce69c80e4bd8ee7ad89e7baa712023330423e08b5ea0118904e30a5f2e8033801420408041006608092b8c398feffffff01688092b8c398feffffff0172120a0ce69c80e4bd8ee7ad89e7baa712023330423d08b8ea01181430a8f2e8033801420408041006608092b8c398feffffff01688092b8c398feffffff0172120a0ce69c80e4bd8ee7ad89e7baa712023330423e08b9ea0118904e30aff2e803380142040804100b608092b8c398feffffff01688092b8c398feffffff0172120a0ce69c80e4bd8ee7ad89e7baa712023330423d08bcea01181430b2f2e803380142040804100b608092b8c398feffffff01688092b8c398feffffff0172120a0ce69c80e4bd8ee7ad89e7baa712023330423e08bdea0118904e30b9f2e8033801420408041010608092b8c398feffffff01688092b8c398feffffff0172120a0ce69c80e4bd8ee7ad89e7baa712023330423d08c0ea01181430bcf2e8033801420408041010608092b8c398feffffff01688092b8c398feffffff0172120a0ce69c80e4bd8ee7ad89e7baa712023330423e08c1ea0118904e30c3f2e8033801420408041015608092b8c398feffffff01688092b8c398feffffff0172120a0ce69c80e4bd8ee7ad89e7baa712023330423d08c4ea01181430c6f2e8033801420408041015608092b8c398feffffff01688092b8c398feffffff0172120a0ce69c80e4bd8ee7ad89e7baa71202333012461a03e2dc2a220c080512080a0608cf0810ae02220d080112090a0708b396b72110012218080212140a1208a2e16710015a0a1a0808afbf051093bf053208f5e0f401dae1f401', 'hex'); // ClaimSettle 回包
const CAP_AFTER_CLAIM = Buffer.from('0a87060a050802108c0712580a060892bf0510000a0a0893bf0510afd79ed9060a06089bbf0510000a0a08afbf051086dca3d9060a060891bf051000120608afbf05100012060891bf05100012060892bf05100012060893bf0510001206089bbf05100022040a0012003216120f08dae1f40110e6a3a3d906180120011a010428013a0708b396b7211005424008b1ea0118904e2801309bf2e8033801420408041001608092b8c398feffffff01688092b8c398feffffff0172120a0ce69c80e4bd8ee7ad89e7baa712023330423f08b4ea0118142801309ef2e8033801420408041001608092b8c398feffffff01688092b8c398feffffff0172120a0ce69c80e4bd8ee7ad89e7baa712023330423e08b5ea0118904e30a5f2e8033801420408041006608092b8c398feffffff01688092b8c398feffffff0172120a0ce69c80e4bd8ee7ad89e7baa712023330423d08b8ea01181430a8f2e8033801420408041006608092b8c398feffffff01688092b8c398feffffff0172120a0ce69c80e4bd8ee7ad89e7baa712023330423e08b9ea0118904e30aff2e803380142040804100b608092b8c398feffffff01688092b8c398feffffff0172120a0ce69c80e4bd8ee7ad89e7baa712023330423d08bcea01181430b2f2e803380142040804100b608092b8c398feffffff01688092b8c398feffffff0172120a0ce69c80e4bd8ee7ad89e7baa712023330423e08bdea0118904e30b9f2e8033801420408041010608092b8c398feffffff01688092b8c398feffffff0172120a0ce69c80e4bd8ee7ad89e7baa712023330423d08c0ea01181430bcf2e8033801420408041010608092b8c398feffffff01688092b8c398feffffff0172120a0ce69c80e4bd8ee7ad89e7baa712023330423e08c1ea0118904e30c3f2e8033801420408041015608092b8c398feffffff01688092b8c398feffffff0172120a0ce69c80e4bd8ee7ad89e7baa712023330423d08c4ea01181430c6f2e8033801420408041015608092b8c398feffffff01688092b8c398feffffff0172120a0ce69c80e4bd8ee7ad89e7baa712023330', 'hex'); // 领奖后 GetTravelInfo：比熊犬 status=0，仍在休息
const CAP_CLAIM_AT = 1797833602; // 抓包领奖时刻附近（北京时间 2026-12-21 16:13）
const CAP_REST_END = 1797844486; // 比熊犬休息结束 2026-12-21 17:14:46（北京时间），秒级

function captureSetup() {
    reset();
    net.passState = 3;
    clock.sec = CAP_CLAIM_AT;
    net.raw = { GetTravelInfo: CAP_BEFORE_CLAIM, ClaimSettle: CAP_CLAIM_REPLY, afterClaim: CAP_AFTER_CLAIM };
}

test('真实抓包：领奖前 GetTravelInfo 比熊犬 status=3、settle 含 3 项奖励；休息结束时间在 moods.value（秒）', () => {
    const before = types.GetTravelInfoReply.decode(CAP_BEFORE_CLAIM).info;
    const st = Object.fromEntries(before.pets.statuses.map(r => [Number(r.pet_id), Number(r.status)]));
    assert.equal(st[90031], 3);
    assert.equal(st[90001], 0);
    const moods = Object.fromEntries(before.pets.moods.map(r => [Number(r.pet_id), Number(r.value)]));
    assert.equal(moods[90031], CAP_REST_END);
    assert.ok(moods[90031] < 1e11, '休息结束时间为秒级时间戳');
    assert.ok(moods[90003] < CAP_CLAIM_AT, '斑点狗的休息时间已过期');
    assert.equal(Number(before.busy), 4);
    assert.deepEqual(before.settle.rewards.map(r => [Number(r.reward_type), Number(r.payload.item.id), Number(r.payload.item.count)]), [
        [5, 1103, 302], [1, 70110003, 1], [2, 1700002, 1],
    ]);
    assert.equal(travel.isAwaitingReturnClaim(before, CAP_CLAIM_AT), true);
    const claim = types.ClaimSettleReply.decode(CAP_CLAIM_REPLY);
    assert.equal(claim.settle.rewards.length, 3);
    assert.equal(Number(claim.info.unlock.exp), 908);
    assert.equal(Number(before.unlock.exp), 606);
    for (const row of claim.info.pets.statuses) assert.equal(Number(row.status), 0);
    const afterMoods = Object.fromEntries(claim.info.pets.moods.map(r => [Number(r.pet_id), Number(r.value)]));
    assert.equal(afterMoods[90031], CAP_REST_END, '领奖后比熊犬的休息结束时间保持不变');
    assert.equal(types.ClaimSettleRequest.encode({}).finish().length, 0);
});

test('真实抓包：详情页领奖前显示返程待领与待领奖励；比熊犬标记已返程待领奖', async () => {
    captureSetup();
    const detail = await travel.getTravelActivityStatus();
    assert.equal(detail.travel.state, 'returned');
    assert.equal(detail.travel.returnClaimPending, true);
    assert.deepEqual(detail.travel.pendingSettleRewards.map(r => [r.itemId, r.count, r.rewardType]), [[1103, 302, 5], [70110003, 1, 1], [1700002, 1, 2]]);
    assert.equal(detail.travel.pendingSettleRewards[0].name, '探险经验');
    const bichon = detail.travel.pets.find(p => p.petId === 90031);
    assert.equal(bichon.name, '比熊犬');
    assert.equal(bichon.statusText, '已返程，待领奖');
    assert.equal(bichon.available, false);
    assert.ok(!net.calls.some(c => c.method === 'ClaimSettle'), '详情页只读，不领奖');
});

test('真实抓包：领奖后比熊犬 status=0 但 moods 未到期 → 休息中并给出剩余倒计时，其他宠物空闲', async () => {
    captureSetup();
    net.raw.GetTravelInfo = CAP_AFTER_CLAIM;
    const detail = await travel.getTravelActivityStatus();
    assert.equal(detail.travel.state, 'idle');
    assert.equal(detail.travel.returnClaimPending, false);
    assert.deepEqual(detail.travel.pendingSettleRewards, []);
    const bichon = detail.travel.pets.find(p => p.petId === 90031);
    assert.equal(bichon.resting, true);
    assert.equal(bichon.statusText, '休息中');
    assert.equal(bichon.restRemainSec, CAP_REST_END - CAP_CLAIM_AT);
    assert.equal(bichon.restEndAt, CAP_REST_END * 1000);
    assert.equal(bichon.available, false);
    assert.equal(bichon.unknownStatus, false);
    const spot = detail.travel.pets.find(p => p.petId === 90003);
    assert.equal(spot.resting, false, '已过期的休息时间不算休息中');
    assert.equal(spot.available, true);
    assert.equal(detail.travel.pets.filter(p => p.available).length, 4);
});

test('真实抓包：手动领取返程奖励发送空 ClaimSettle，返回奖励并提示比熊犬进入休息中，不自动出发', async () => {
    captureSetup();
    store.applyConfigSnapshot({ travelAuto: false }, { accountId: '7' });
    const res = await travel.claimTravelReturnManually();
    assert.equal(res.claimed, true, res.message);
    const claimCalls = net.calls.filter(c => c.method === 'ClaimSettle');
    assert.equal(claimCalls.length, 1);
    assert.equal(claimCalls[0].body.length, 0);
    assert.deepEqual(res.rewards.map(r => [r.itemId, r.count]), [[1103, 302], [70110003, 1], [1700002, 1]]);
    assert.match(res.message, /已领取返程旅行奖励/);
    assert.match(res.message, /比熊犬 进入休息中/);
    assert.equal(res.status.travel.state, 'idle');
    const bichon = res.status.travel.pets.find(p => p.petId === 90031);
    assert.equal(bichon.resting, true);
    assert.ok(!net.calls.some(c => c.method === 'PlaceItem'), '手动领奖不自动出发');

    const again = await travel.claimTravelReturnManually();
    assert.equal(again.claimed, false);
    assert.match(again.message, /没有待领取/);
    assert.equal(net.calls.filter(c => c.method === 'ClaimSettle').length, 1);
});

test('真实抓包：自动巡检领奖后立即派出，比熊犬休息中作为优先狗时会随机改派其他空闲狗', async () => {
    captureSetup();
    store.applyConfigSnapshot({ travelAuto: true, travelDepart: { autoDepart: true, foodId: 0, gearId: -1, petId: 0 } }, { accountId: '7' });
    let tick = await travel.runTravelTick(95e12, { force: true });
    assert.equal(tick.claimedReturn, true);
    assert.equal(tick.placed, true, logs.join('\n'));
    let place = types.PlaceItemRequest.decode(net.calls.find(c => c.method === 'PlaceItem').body);
    assert.notEqual(Number(place.pet_id), 90031, '休息中的比熊犬不会被自动派出');

    captureSetup();
    store.applyConfigSnapshot({ travelAuto: true, travelDepart: { autoDepart: true, foodId: 0, gearId: -1, petId: 90031 } }, { accountId: '7' });
    tick = await travel.runTravelTick(96e12, { force: true });
    assert.equal(tick.claimedReturn, true);
    assert.equal(tick.placed, true, '优先狗比熊犬休息时应领奖后立即随机改派其他空闲狗');
    place = types.PlaceItemRequest.decode(net.calls.find(c => c.method === 'PlaceItem').body);
    assert.notEqual(Number(place.pet_id), 90031, '不会派出休息中的比熊犬');
    assert.ok(logs.some(m => m.includes('随机改派')), logs.join('\n'));

    const manual = await travel.departTravelManually({ foodId: 8010011, gearId: 0, petId: 90031 });
    assert.equal(manual.departed, false);
    assert.match(manual.message, /比熊犬 正在休息中/);
});

test('真实抓包：休息结束后比熊犬恢复空闲可派出', async () => {
    captureSetup();
    net.raw.GetTravelInfo = CAP_AFTER_CLAIM;
    clock.sec = CAP_REST_END + 1;
    const detail = await travel.getTravelActivityStatus();
    const bichon = detail.travel.pets.find(p => p.petId === 90031);
    assert.equal(bichon.resting, false);
    assert.equal(bichon.available, true);
    assert.equal(bichon.statusText, '空闲');
});

// ---- 2026-12-22 调度修复：5 分钟定期检查、提前唤醒不被节流吞掉、农忙 30 秒补跑 ----
const schedFlags = { idle: false, misc: false };
mock('services/fnos-quiet-priority', { isFnosIdleActive: () => schedFlags.idle });
mock('services/fnos-timetable', { miscShouldWait: () => schedFlags.misc });

function fakeScheduler() {
    const tasks = new Map();
    return {
        tasks,
        setTimeoutTask(name, delay, fn) { tasks.set(name, { kind: 'timeout', delay, fn }); },
        setIntervalTask(name, delay, fn) { tasks.set(name, { kind: 'interval', delay, fn }); },
        clear(name) { tasks.delete(name); },
    };
}
async function fireTask(sched, name) {
    const t = sched.tasks.get(name);
    assert.ok(t, `没有定时任务 ${name}`);
    if (t.kind === 'timeout') sched.tasks.delete(name);
    await t.fn();
}
const runExcl = async (_name, fn) => fn();
const methods = () => net.calls.map(c => c.method);

function travelingInfo(returnInSec) {
    return travelInfo({
        busy: 1,
        pets: { statuses: [{ pet_id: 90003, status: 2 }], departed_at: clock.sec, return_at: clock.sec + returnInSec },
        bag: [{ item_id: 70110003, count: 2 }],
    });
}
function returnedNoFoodInfo() {
    return noFoodInfo(12, [30001, 30004, 30005, 30008, 30009, 30012], {
        pets: { statuses: [{ pet_id: 90003, status: 3 }] },
        settle: { rewards: [{ reward_type: 5, payload: { item: { id: 1103, count: 240 } } }] },
        bag: [{ item_id: 70110003, count: 2 }],
    });
}
function claimToIdleNoFood() {
    const after = noFoodInfo(12, [30001, 30004, 30005, 30008, 30009, 30012], {
        pets: { moods: [{ pet_id: 90003, value: 1 }], statuses: [{ pet_id: 90003, status: 0 }] },
        bag: [{ item_id: 70110003, count: 2 }],
    });
    net.raw = {
        ClaimSettle: Buffer.from(types.ClaimSettleReply.encode({
            info: after,
            settle: { rewards: [{ reward_type: 5, payload: { item: { id: 1103, count: 240 } } }] },
        }).finish()),
        afterClaim: Buffer.from(types.GetTravelInfoReply.encode({ info: after }).finish()),
    };
}

test('调度：定期检查间隔为 10 分钟', () => {
    resetNew();
    schedFlags.idle = false; schedFlags.misc = false;
    const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'services', 'travel-activity.ts'), 'utf8');
    assert.match(src, /const CHECK_INTERVAL_MS = 10 \* 60 \* 1000/);
    const sched = fakeScheduler();
    travel.startTravelAuto(sched, runExcl);
    assert.equal(sched.tasks.get('travel_auto').delay, 10 * 60 * 1000);
});

test('调度：返程提前唤醒在 5 分钟节流内也会执行，领返程奖励 → 自动买金币食物 → 出发', async () => {
    resetNew();
    schedFlags.idle = false; schedFlags.misc = false;
    net.passState = 3;
    const sched = fakeScheduler();
    travel.startTravelAuto(sched, runExcl);
    net.info = travelingInfo(60);
    await fireTask(sched, 'travel_auto_first');
    assert.ok(methods().includes('GetTravelInfo'));
    const follow = sched.tasks.get('travel_auto_follow');
    assert.ok(follow, '旅行中应安排返程后的提前唤醒');
    assert.equal(follow.delay, 60 * 1000 + 15 * 1000);

    // 宠物已返程待领，背包没有食物；此时距上次检查远不到 5 分钟
    clock.sec += 75;
    net.info = returnedNoFoodInfo();
    claimToIdleNoFood();
    net.calls = [];
    // 对照：普通（非 force）调用在节流期内会被丢弃
    const throttled = await travel.runTravelTick(Date.now());
    assert.equal(throttled.claimedReturn, false);
    assert.equal(net.calls.length, 0);

    await fireTask(sched, 'travel_auto_follow');
    assert.ok(methods().includes('ClaimSettle'), methods().join(','));
    assert.deepEqual(net.buyRequests, [{ goodsId: 30009, count: 1 }]);
    assert.ok(methods().includes('PlaceItem'), methods().join(','));
    assert.ok(methods().indexOf('ClaimSettle') < methods().indexOf('BuyGoods'));
    assert.ok(methods().indexOf('BuyGoods') < methods().indexOf('PlaceItem'));
});

test('调度：返程领奖后宠物在休息，休息结束的提前唤醒会准点出发', async () => {
    resetNew();
    schedFlags.idle = false; schedFlags.misc = false;
    net.passState = 3;
    const sched = fakeScheduler();
    travel.startTravelAuto(sched, runExcl);
    net.info = returnedNoFoodInfo();
    const restEnd = clock.sec + 120;
    const after = travelInfo({
        pets: { moods: [{ pet_id: 90003, value: restEnd }], statuses: [{ pet_id: 90003, status: 0 }] },
        bag: [{ item_id: 8010011, count: 2 }, { item_id: 70110003, count: 2 }],
    });
    net.raw = {
        ClaimSettle: Buffer.from(types.ClaimSettleReply.encode({ info: after, settle: { rewards: [] } }).finish()),
        afterClaim: Buffer.from(types.GetTravelInfoReply.encode({ info: after }).finish()),
    };
    await fireTask(sched, 'travel_auto_first');
    assert.ok(methods().includes('ClaimSettle'));
    assert.ok(!methods().includes('PlaceItem'));
    const follow = sched.tasks.get('travel_auto_follow');
    assert.ok(follow, '休息中应安排休息结束后的提前唤醒');
    assert.equal(follow.delay, 120 * 1000 + 15 * 1000);

    clock.sec = restEnd + 15;
    net.raw = null;
    net.info = travelInfo({ bag: [{ item_id: 8010011, count: 2 }, { item_id: 70110003, count: 2 }] });
    net.calls = [];
    await fireTask(sched, 'travel_auto_follow');
    assert.ok(methods().includes('PlaceItem'), methods().join(','));
});

test('调度：撞上农忙时不丢整轮，30 秒后补跑；补跑仍农忙则继续 30 秒后重试', async () => {
    resetNew();
    schedFlags.idle = false; schedFlags.misc = true;
    net.passState = 3;
    net.info = travelInfo();
    const sched = fakeScheduler();
    travel.startTravelAuto(sched, runExcl);
    await fireTask(sched, 'travel_auto_first');
    assert.equal(net.calls.length, 0);
    assert.equal(sched.tasks.get('travel_auto_follow')?.delay, 30 * 1000);

    await fireTask(sched, 'travel_auto_follow');
    assert.equal(net.calls.length, 0);
    assert.equal(sched.tasks.get('travel_auto_follow')?.delay, 30 * 1000, '补跑再撞农忙继续 30 秒后重试');

    schedFlags.misc = false;
    await fireTask(sched, 'travel_auto_follow');
    assert.ok(methods().includes('PlaceItem'), methods().join(','));
});

test('调度：返程提前唤醒撞上农忙时 30 秒后补跑并领奖出发', async () => {
    resetNew();
    schedFlags.idle = false; schedFlags.misc = false;
    net.passState = 3;
    const sched = fakeScheduler();
    travel.startTravelAuto(sched, runExcl);
    net.info = travelingInfo(60);
    await fireTask(sched, 'travel_auto_first');
    clock.sec += 75;
    net.info = returnedNoFoodInfo();
    claimToIdleNoFood();
    net.calls = [];
    schedFlags.misc = true;
    await fireTask(sched, 'travel_auto_follow');
    assert.equal(net.calls.length, 0);
    assert.equal(sched.tasks.get('travel_auto_follow')?.delay, 30 * 1000);
    schedFlags.misc = false;
    await fireTask(sched, 'travel_auto_follow');
    assert.ok(methods().includes('ClaimSettle'), methods().join(','));
    assert.ok(methods().includes('PlaceItem'), methods().join(','));
});

test('调度：空闲静默时跳过且不安排补跑', async () => {
    resetNew();
    schedFlags.idle = true; schedFlags.misc = false;
    const sched = fakeScheduler();
    travel.startTravelAuto(sched, runExcl);
    await fireTask(sched, 'travel_auto_first');
    assert.equal(net.calls.length, 0);
    assert.equal(sched.tasks.has('travel_auto_follow'), false);
    schedFlags.idle = false;
});


test('pickAutoDepartPet：优先狗空闲必选；休息随机选其他；无优先狗随机；全休息返回 0', () => {
    const nowS = 1_800_000_000;
    const infoAllIdle = {
        pets: {
            moods: [{ pet_id: 90001, value: 0 }, { pet_id: 90002, value: 0 }, { pet_id: 90031, value: 0 }],
            statuses: [{ pet_id: 90001, status: 0 }, { pet_id: 90002, status: 0 }, { pet_id: 90031, status: 0 }],
        },
    };
    // 优先狗空闲 → 无论 rand 返回什么都必选优先狗
    assert.deepEqual(travel.pickAutoDepartPet(infoAllIdle, 90031, nowS, () => 0), { petId: 90031, fallbackFromPreferred: false, preferredReason: '' });
    assert.deepEqual(travel.pickAutoDepartPet(infoAllIdle, 90031, nowS, () => 0.99), { petId: 90031, fallbackFromPreferred: false, preferredReason: '' });

    // 优先狗休息 → 从其他空闲狗中随机选
    const infoPrefResting = {
        pets: {
            moods: [{ pet_id: 90001, value: 0 }, { pet_id: 90002, value: 0 }, { pet_id: 90031, value: nowS + 600 }],
            statuses: [{ pet_id: 90001, status: 0 }, { pet_id: 90002, status: 0 }, { pet_id: 90031, status: 0 }],
        },
    };
    const fb0 = travel.pickAutoDepartPet(infoPrefResting, 90031, nowS, () => 0);
    const fb1 = travel.pickAutoDepartPet(infoPrefResting, 90031, nowS, () => 0.9);
    assert.equal(fb0.petId, 90001);
    assert.equal(fb0.fallbackFromPreferred, true);
    assert.equal(fb1.petId, 90002);
    assert.equal(fb1.fallbackFromPreferred, true);

    // 未指定优先狗 → 从所有空闲狗中随机选
    assert.equal(travel.pickAutoDepartPet(infoAllIdle, 0, nowS, () => 0).petId, 90001);
    assert.equal(travel.pickAutoDepartPet(infoAllIdle, 0, nowS, () => 0.5).petId, 90002);
    assert.equal(travel.pickAutoDepartPet(infoAllIdle, 0, nowS, () => 0.9).petId, 90031);

    // 全部休息 → 返回 0
    const infoAllResting = {
        pets: {
            moods: [{ pet_id: 90001, value: nowS + 300 }, { pet_id: 90031, value: nowS + 600 }],
            statuses: [{ pet_id: 90001, status: 0 }, { pet_id: 90031, status: 0 }],
        },
    };
    assert.equal(travel.pickAutoDepartPet(infoAllResting, 90031, nowS, () => 0).petId, 0);

    // normalizeTravelDepart 兼容 preferredPetId 别名
    assert.equal(travel.normalizeTravelDepart({ preferredPetId: 90021 }).petId, 90021);
});
