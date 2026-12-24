export {};
/**
 * 川蜀纪行：自动领取初始道具、放置食物和玩具出发旅行、领取通行证奖励。
 *
 * 协议来自 2026-12-19 抓包（proto/travelpb.proto）：
 * - TravelService.GetTravelInfo / ClaimInitialItem / PlaceItem
 * - ActivityService.List 识别 type=23 且 extra.uid=TravelBattlePassUI
 * - ActivityService.Operate(activity_id, operate_type=76) 一键领取通行证
 *
 * 返程领奖 RPC 本次未抓到。检测到返程待领时只写日志，不猜测方法名。
 */

const TRAVEL_SERVICE = 'gamepb.travelpb.TravelService';
const ACTIVITY_SERVICE = 'gamepb.activitypb.ActivityService';
const BATTLE_PASS_TYPE = 23;
const BATTLE_PASS_UID = 'TravelBattlePassUI';
const BATTLE_PASS_FALLBACK_ID = '2026122501';
const BATTLE_PASS_CLAIM_OPERATE = 76;
const INITIAL_ITEM_ALREADY_CLAIMED = 1049017;
const UNLOCK_LEVEL = 30;
const CHECK_INTERVAL_MS = 10 * 60 * 1000; // 每 10 分钟定期检测一次
const FIRST_TICK_DELAY_MS = 22 * 1000;
const RETURN_SLACK_MS = 15 * 1000;
const PLACE_SETTLE_MS = 2500;
const RETRY_MS = 10 * 60 * 1000;
const MISC_WAIT_RETRY_MS = 30 * 1000; // 撞上农忙（30 秒内有收获 / 偷菜等到点）时 30 秒后补跑，不丢整轮

const TRAVEL_FOOD_IDS = new Set([
    8010011, 8010014, 8010021, 8010024, 8010031, 8010034, 8010041, 8010044, 8010051, 8010054,
]);
const TRAVEL_TOY_IDS = new Set([
    70110000, 70110001, 70110003, 70110004, 70110008,
]);

/** 返程领奖 RPC（2026-12-20 抓包确认：TravelService.ClaimSettle）。 */
const TRAVEL_RETURN_CLAIM = {
    ready: true,
    service: TRAVEL_SERVICE,
    method: 'ClaimSettle',
};

const rt: {
    nextAt: number;
    travelNextAt: number;
    lastLog: string;
    activityOpen: boolean | null;
    departFailUntil: number;
    inviteFailUntil: number;
    lastInvitedDepartedAt: number;
    buyFoodFailUntil: number;
} = { nextAt: 0, travelNextAt: 0, lastLog: '', activityOpen: null, departFailUntil: 0, inviteFailUntil: 0, lastInvitedDepartedAt: 0, buyFoodFailUntil: 0 };
const INVITE_WINDOW_SEC = 60 * 60; // TravelBase.invite_minutes = 60
const INVITE_FAIL_COOLDOWN_MS = 10 * 60 * 1000;
const MAX_INVITE_COUNT_LIMIT = 20;
const INVITE_ONE_AT_A_TIME_CODE = 1049021; // SendInvite 一次请求带多个 gid 时服务端返回「一次最多邀请1人」

/**
 * 宠物旅行携带物品配置（账号级）：
 * - autoDepart：宠物空闲时是否自动放置物品出发（还需「川蜀纪行自动控制」开启），缺省 true（保持原有行为）。
 * - foodId：自动出发携带的食物；0 = 自动（背包里第一个旅行食物）。
 * - gearId：自动出发携带的玩具；-1 = 自动（背包里第一个玩具，没有就不带），0 = 不带玩具，>0 = 指定玩具。
 */
/**
 * - autoBuyFood：自动出发时背包没有可用食物，是否自动花金币购买 1 份金币食物（只买金币食物，默认 true）。
 * - autoBuyFoodGoodsId：自动购买的金币食物商品；0 = 已解锁最高档（默认），或指定 30001/30005/30009/30013/30017。
 */
const DEFAULT_TRAVEL_DEPART = { autoDepart: true, foodId: 0, gearId: -1, petId: 0, autoInvite: false, inviteMaxCount: 5, autoBuyFood: true, autoBuyFoodGoodsId: 0 };
const DEPART_FAIL_COOLDOWN_MS = 10 * 60 * 1000;

function num(value: any): number {
    if (value === null || value === undefined) return 0;
    if (typeof value === 'number') return value;
    if (typeof value.toNumber === 'function') return value.toNumber();
    return Number(value) || 0;
}

function nowSec(): number {
    try { return num(require('../utils/utils').getServerTimeSec()) || Math.floor(Date.now() / 1000); } catch { return Math.floor(Date.now() / 1000); }
}

function bytesToText(value: any): string {
    if (!value) return '';
    if (typeof value === 'string') return value;
    try { return Buffer.from(value).toString('utf8'); } catch { return ''; }
}

function parseExtra(value: any): any {
    const text = bytesToText(value).trim();
    if (!text) return null;
    try { return JSON.parse(text); } catch { return null; }
}

function extraUid(entry: any): string {
    const extra = parseExtra(entry?.activity?.extra ?? entry?.extra);
    if (extra && typeof extra === 'object' && extra.uid) return String(extra.uid);
    const nested = extra && typeof extra === 'object' ? extra.tips || extra.extra : null;
    if (nested && typeof nested === 'object' && nested.uid) return String(nested.uid);
    return '';
}

function flattenActivities(reply: any): any[] {
    const out: any[] = [];
    for (const group of reply?.activities || []) {
        out.push(group);
        for (const child of group?.children || []) out.push(child);
    }
    return out;
}

function isTravelFood(itemId: number): boolean {
    return TRAVEL_FOOD_IDS.has(itemId) || (itemId >= 8010000 && itemId < 8020000);
}

function isTravelToy(itemId: number): boolean {
    return TRAVEL_TOY_IDS.has(itemId) || (itemId >= 70110000 && itemId < 70120000);
}

function pickBagItem(bag: any[], pred: (id: number) => boolean): { item_id: number; count: number } | null {
    for (const item of Array.isArray(bag) ? bag : []) {
        const itemId = num(item?.item_id);
        const count = num(item?.count);
        if (itemId > 0 && count > 0 && pred(itemId)) return { item_id: itemId, count: 1 };
    }
    return null;
}

function petStatuses(info: any): Array<{ pet_id: number; status: number }> {
    return (info?.pets?.statuses || []).map((row: any) => ({ pet_id: num(row?.pet_id), status: num(row?.status) }));
}

function petRestEndMap(info: any): Map<number, number> {
    const map = new Map<number, number>();
    for (const row of Array.isArray(info?.pets?.moods) ? info.pets.moods : []) {
        const id = num(row?.pet_id);
        if (id > 0) map.set(id, num(row?.value));
    }
    return map;
}

function petRestEndAt(info: any, petId: number): number {
    return petRestEndMap(info).get(petId) || 0;
}

function formatRemainSec(sec: number): string {
    const s = Math.max(0, Math.floor(sec));
    if (s < 60) return `${s}秒`;
    const h = Math.floor(s / 3600);
    const m = Math.ceil((s % 3600) / 60);
    if (h <= 0) return `${m}分钟`;
    if (m === 60) return `${h + 1}小时`;
    return m > 0 ? `${h}小时${m}分钟` : `${h}小时`;
}

function idlePetIds(info: any, serverSec: number = nowSec()): number[] {
    const restMap = petRestEndMap(info);
    const seen = new Set<number>();
    const out: number[] = [];
    for (const row of petStatuses(info)) {
        if (row.pet_id <= 0 || row.status !== 0 || seen.has(row.pet_id)) continue;
        const restEnd = restMap.get(row.pet_id) || 0;
        if (restEnd <= serverSec) {
            seen.add(row.pet_id);
            out.push(row.pet_id);
        }
    }
    return out;
}

function idlePetId(info: any, serverSec: number = nowSec()): number {
    const list = idlePetIds(info, serverSec);
    return list.length > 0 ? list[0] : 0;
}

/**
 * 纯函数：川蜀纪行自动选狗逻辑。
 * - 配置了优先狗（preferredPetId > 0）且当前空闲未休息 → 首先派优先狗；
 * - 优先狗正在休息/不可派出（或未配置优先狗）→ 从当前其他所有空闲未休息的狗中随机选一只；
 * - 全部不可派出 → 返回 petId = 0。
 */
function pickAutoDepartPet(
    info: any,
    preferredPetId: number,
    serverSec: number = nowSec(),
    rand: () => number = Math.random,
): { petId: number; fallbackFromPreferred: boolean; preferredReason: string } {
    const pref = num(preferredPetId);
    const idle = idlePetIds(info, serverSec);
    const pickRandom = (list: number[]): number => {
        const r = Math.min(0.999999999, Math.max(0, Number(rand()) || 0));
        return list[Math.floor(r * list.length)];
    };
    if (pref > 0) {
        if (idle.includes(pref)) {
            return { petId: pref, fallbackFromPreferred: false, preferredReason: '' };
        }
        const preferredReason = petUnavailableReason(info, pref, serverSec);
        const others = idle.filter(id => id !== pref);
        if (others.length > 0) {
            return { petId: pickRandom(others), fallbackFromPreferred: true, preferredReason };
        }
        return { petId: 0, fallbackFromPreferred: false, preferredReason };
    }
    if (idle.length > 0) {
        return { petId: pickRandom(idle), fallbackFromPreferred: false, preferredReason: '' };
    }
    return { petId: 0, fallbackFromPreferred: false, preferredReason: '' };
}

function earliestRestingEndSec(info: any, serverSec: number = nowSec()): number {
    const restMap = petRestEndMap(info);
    let earliest = 0;
    for (const row of petStatuses(info)) {
        if (row.status !== 0) continue;
        const end = restMap.get(row.pet_id) || 0;
        if (end > serverSec && (earliest === 0 || end < earliest)) earliest = end;
    }
    return earliest;
}

function anyPetStatus(info: any, status: number): boolean {
    return petStatuses(info).some(row => row.status === status);
}

/**
 * 未知状态：抓包只确认了 0 空闲、1 准备出发、2 旅行中、3 返程待领。
 * 用户提到的「休息」在现有抓包与 wxapkg 配置里都没有对应的枚举值或结束时间字段，
 * 因此不把任何未知值认定为休息，只当作「不可出发的未知状态」安全兼容，也不据此触发领奖。
 */
function isUnknownPetStatus(status: number): boolean {
    return status !== 0 && status !== 1 && status !== 2 && status !== 3;
}

const PET_STATUS_TEXT: Record<number, string> = {
    0: '空闲',
    1: '已放好物品，准备出发',
    2: '旅行中',
    3: '已返程，待领奖',
};

function petStatusText(status: number): string {
    return PET_STATUS_TEXT[status] || `未知状态（${status}），暂不可出发`;
}

function petName(petId: number): string {
    try {
        const { getItemById, getItemName } = require('../config/gameConfig');
        const name = getItemById(petId)?.name || getItemName(petId);
        if (name && !String(name).startsWith('未知')) return String(name);
    } catch { /* ignore */ }
    return '宠物 #' + petId;
}

/** 每只宠物：名称、状态、休息结束时间与剩余秒数、是否可派出、狗狗能力（速度与技能）。 */
function petListDto(info: any, serverSec: number = nowSec()): any[] {
    const { getPetAbility } = require('./travel-data');
    const restMap = petRestEndMap(info);
    const seen = new Set<number>();
    const out: any[] = [];
    for (const row of petStatuses(info)) {
        if (row.pet_id <= 0 || seen.has(row.pet_id)) continue;
        seen.add(row.pet_id);
        const restEndSec = restMap.get(row.pet_id) || 0;
        const resting = row.status === 0 && restEndSec > serverSec;
        const restRemainSec = resting ? restEndSec - serverSec : 0;
        const available = row.status === 0 && !resting;
        out.push({
            petId: row.pet_id,
            name: petName(row.pet_id),
            status: row.status,
            statusText: resting ? '休息中' : petStatusText(row.status),
            resting,
            restEndAt: restEndSec > 0 ? restEndSec * 1000 : null,
            restRemainSec,
            available,
            canDepart: available,
            unknownStatus: isUnknownPetStatus(row.status),
            ability: getPetAbility(row.pet_id),
        });
    }
    for (const [id, restEndSec] of restMap) {
        if (seen.has(id)) continue;
        const resting = restEndSec > serverSec;
        out.push({
            petId: id,
            name: petName(id),
            status: null,
            statusText: resting ? '休息中' : '状态未知，暂不可出发',
            resting,
            restEndAt: restEndSec > 0 ? restEndSec * 1000 : null,
            restRemainSec: resting ? restEndSec - serverSec : 0,
            available: false,
            canDepart: false,
            unknownStatus: !resting,
            ability: getPetAbility(id),
        });
    }
    return out;
}

function petUnavailableReason(info: any, petId: number, serverSec: number = nowSec()): string {
    const row = petStatuses(info).find(item => item.pet_id === petId);
    if (!row) return `没有找到宠物 ${petName(petId)}，请刷新后重新选择`;
    if (row.status === 0) {
        const restEnd = petRestEndAt(info, petId);
        if (restEnd > serverSec) {
            return `${petName(petId)} 正在休息中（约 ${formatRemainSec(restEnd - serverSec)}后可出发），暂时不能出发`;
        }
        return '';
    }
    return `${petName(petId)} 当前${petStatusText(row.status)}，不能出发`;
}

function hasPendingSettle(info: any): boolean {
    const settle = info?.settle;
    if (!settle || typeof settle !== 'object') return false;
    if (Array.isArray(settle.rewards) && settle.rewards.length > 0) return true;
    return false;
}

function hasLevelBonusRedDot(info: any): boolean {
    const raw = info?.pending?.level_bonus_ids;
    if (!raw) return false;
    if (Buffer.isBuffer(raw) || raw instanceof Uint8Array) return raw.length > 0;
    return String(raw).length > 0;
}

function isTraveling(info: any): boolean {
    return num(info?.busy) > 0 || anyPetStatus(info, 2) || anyPetStatus(info, 1);
}

function isAwaitingReturnClaim(info: any, serverSec: number): boolean {
    // 未知状态（可能是「休息」等尚未确认的状态）不再当作返程待领，避免误发 ClaimSettle
    if (anyPetStatus(info, 3) || hasPendingSettle(info)) return true;
    const returnAt = num(info?.pets?.return_at);
    if (anyPetStatus(info, 2) && returnAt > 0 && serverSec >= returnAt) return true;
    return false;
}

function hasClaimableInitialItems(info: any): boolean {
    return num(info?.initial_items?.claimable) === 1;
}

function claimableBattlePassTiers(entry: any): number[] {
    const tiers = entry?.growth_fund?.tiers || [];
    return tiers.filter((tier: any) => num(tier?.state) === 2).map((tier: any) => num(tier?.tier_id)).filter((id: number) => id > 0);
}

function activityWindowOpen(entry: any, serverSec: number): boolean {
    const activity = entry?.activity || entry || {};
    const begin = num(activity.begin_time);
    const end = num(activity.end_time);
    if (begin > 0 && serverSec < begin) return false;
    if (end > 0 && serverSec > end) return false;
    return true;
}

function findBattlePass(reply: any): any | null {
    const entries = flattenActivities(reply);
    const matched = entries.find((entry) => {
        const type = num(entry?.activity?.type);
        const uid = extraUid(entry);
        const id = String(entry?.activity?.activity_id || '');
        return (type === BATTLE_PASS_TYPE && uid === BATTLE_PASS_UID) || id === BATTLE_PASS_FALLBACK_ID;
    });
    return matched || null;
}

function playerLevel(): number {
    try { return num(require('./status').statusData?.level); } catch { return 0; }
}

function toItemId(value: unknown, fallback: number): number {
    if (value === undefined || value === null || value === '') return fallback;
    const n = Math.floor(Number(value));
    return Number.isFinite(n) ? n : fallback;
}

function normalizeTravelDepart(input: any, fallback: any = DEFAULT_TRAVEL_DEPART): { autoDepart: boolean; foodId: number; gearId: number; petId: number; autoInvite: boolean; inviteMaxCount: number; autoBuyFood: boolean; autoBuyFoodGoodsId: number } {
    const base = fallback && typeof fallback === 'object' ? fallback : DEFAULT_TRAVEL_DEPART;
    const src = input && typeof input === 'object' ? input : {};
    const foodId = toItemId(src.foodId, toItemId(base.foodId, 0));
    const gearId = toItemId(src.gearId, toItemId(base.gearId, -1));
    const rawPetId = src.petId !== undefined && src.petId !== null ? src.petId : src.preferredPetId;
    const petId = toItemId(rawPetId, toItemId(base.petId, 0));
    const rawMax = toItemId(src.inviteMaxCount, toItemId(base.inviteMaxCount, DEFAULT_TRAVEL_DEPART.inviteMaxCount));
    const inviteMaxCount = Math.max(1, Math.min(MAX_INVITE_COUNT_LIMIT, rawMax || DEFAULT_TRAVEL_DEPART.inviteMaxCount));
    return {
        petId: petId > 0 ? petId : 0,
        autoDepart: src.autoDepart === undefined || src.autoDepart === null ? base.autoDepart !== false : !!src.autoDepart,
        foodId: foodId > 0 && isTravelFood(foodId) ? foodId : 0,
        gearId: gearId > 0 ? (isTravelToy(gearId) ? gearId : -1) : (gearId === 0 ? 0 : -1),
        autoInvite: src.autoInvite === undefined || src.autoInvite === null ? !!base.autoInvite : !!src.autoInvite,
        inviteMaxCount,
        autoBuyFood: src.autoBuyFood === undefined || src.autoBuyFood === null ? base.autoBuyFood !== false : !!src.autoBuyFood,
        autoBuyFoodGoodsId: normalizeAutoBuyGoodsId(src.autoBuyFoodGoodsId, base.autoBuyFoodGoodsId),
    };
}

/** 金币食物商品白名单（2026-12-21 抓包）：价格 10000 金币。其余 30004/30008/30012/30016/30020 标价 20，为非金币商品。 */
const GOLD_FOOD_GOODS: Array<{ goodsId: number; itemId: number; unlockLevel: number }> = [
    { goodsId: 30001, itemId: 8010011, unlockLevel: 1 },  // 宠物香肠
    { goodsId: 30005, itemId: 8010021, unlockLevel: 6 },  // 红薯干
    { goodsId: 30009, itemId: 8010031, unlockLevel: 11 }, // 大鸡腿
    { goodsId: 30013, itemId: 8010041, unlockLevel: 16 }, // 奶酪
    { goodsId: 30017, itemId: 8010051, unlockLevel: 21 }, // 肉干
];
const GOLD_FOOD_GOODS_IDS = new Set(GOLD_FOOD_GOODS.map(g => g.goodsId));

let activeScheduler: any = null;
let activeTick: (() => Promise<any>) | null = null;
let activeFollowTick: (() => Promise<any>) | null = null;

function normalizeAutoBuyGoodsId(value: unknown, fallback: unknown): number {
    const pick = (v: unknown) => {
        if (v === undefined || v === null || v === '') return null;
        const n = Math.floor(Number(v));
        if (!Number.isFinite(n)) return null;
        return n === 0 || GOLD_FOOD_GOODS_IDS.has(n) ? n : null;
    };
    const a = pick(value);
    if (a !== null) return a;
    const b = pick(fallback);
    return b !== null ? b : 0;
}

function readDepartConfig(): { autoDepart: boolean; foodId: number; gearId: number; petId: number; autoInvite: boolean; inviteMaxCount: number; autoBuyFood: boolean; autoBuyFoodGoodsId: number } {
    try {
        const accountId = process.env.FARM_ACCOUNT_ID || '';
        return normalizeTravelDepart(require('../models/store').getConfigSnapshot(accountId)?.travelDepart);
    } catch {
        return { ...DEFAULT_TRAVEL_DEPART };
    }
}

function bagCount(bag: any[], itemId: number): number {
    let total = 0;
    for (const item of Array.isArray(bag) ? bag : []) {
        if (num(item?.item_id) === itemId) total += Math.max(0, num(item?.count));
    }
    return total;
}

function bagKind(itemId: number): string {
    if (isTravelFood(itemId)) return 'food';
    if (isTravelToy(itemId)) return 'toy';
    return 'other';
}

/** 按配置挑选自动出发要带的物品；指定物品不足时返回 missing 说明，不擅自换别的。 */
function chooseAutoItems(bag: any[], cfg: { foodId: number; gearId: number }): { foodId: number; gearId: number; missing: string } {
    let foodId = 0;
    let gearId = 0;
    if (cfg.foodId > 0) {
        if (bagCount(bag, cfg.foodId) <= 0) return { foodId: 0, gearId: 0, missing: `指定的食物 ${itemName(cfg.foodId)} 已用完` };
        foodId = cfg.foodId;
    } else {
        const food = pickBagItem(bag, isTravelFood);
        if (!food) return { foodId: 0, gearId: 0, missing: '旅行背包没有可用食物' };
        foodId = food.item_id;
    }
    if (cfg.gearId > 0) {
        if (bagCount(bag, cfg.gearId) <= 0) return { foodId, gearId: 0, missing: `指定的玩具 ${itemName(cfg.gearId)} 已用完` };
        gearId = cfg.gearId;
    } else if (cfg.gearId !== 0) {
        const toy = pickBagItem(bag, isTravelToy);
        gearId = toy ? toy.item_id : 0;
    }
    return { foodId, gearId, missing: '' };
}

function readEnabled(): boolean {
    try {
        const accountId = process.env.FARM_ACCOUNT_ID || '';
        const snap = require('../models/store').getConfigSnapshot(accountId);
        return snap?.travelAuto !== false;
    } catch {
        return true;
    }
}

function log(message: string, meta: Record<string, any> = {}, warn = false): void {
    try {
        const u = require('../utils/utils');
        (warn ? u.logWarn : u.log)('活动', message, { module: 'farm', event: '川蜀纪行', ...meta });
    } catch { /* ignore */ }
}

function logOnce(message: string, meta: Record<string, any> = {}, warn = false): void {
    if (rt.lastLog === message) return;
    rt.lastLog = message;
    log(message, meta, warn);
}

function itemText(items: any[]): string {
    try {
        const { getItemById, getItemName } = require('../config/gameConfig');
        return (Array.isArray(items) ? items : []).filter(v => num(v?.count) > 0).map((v) => {
            const id = num(v.id ?? v.item_id);
            return `${getItemById(id)?.name || getItemName(id)} ×${num(v.count)}`;
        }).join('、');
    } catch {
        return '';
    }
}

async function sendTravel(method: string, requestType: any, payload: any, expectedErrorCodes: number[] = [], replyTypeName?: string): Promise<any> {
    const { sendMsgAsync } = require('../utils/network');
    const { types } = require('../utils/proto');
    const body = Buffer.from(requestType.encode(requestType.create(payload || {})).finish());
    const { body: replyBody } = await sendMsgAsync(TRAVEL_SERVICE, method, body, { expectedErrorCodes });
    const replyName = replyTypeName || `${method}Reply`;
    return types[replyName] ? types[replyName].decode(replyBody) : {};
}

async function getTravelInfo(): Promise<any> {
    const { types } = require('../utils/proto');
    const reply = await sendTravel('GetTravelInfo', types.GetTravelInfoRequest, {});
    return reply?.info || {};
}

async function claimInitialItem(): Promise<any> {
    const { types } = require('../utils/proto');
    return sendTravel('ClaimInitialItem', types.ClaimInitialItemRequest, {}, [INITIAL_ITEM_ALREADY_CLAIMED]);
}

async function placeTravelItem(foodId: number, gearId: number, petId: number): Promise<any> {
    const { types } = require('../utils/proto');
    const payload: Record<string, any> = {
        food: { item_id: foodId, count: 1 },
        pet_id: petId,
        field_4: 0,
        field_5: 0,
        field_6: '',
    };
    if (gearId > 0) {
        payload.gear = { item_id: gearId, count: 1 };
    }
    return sendTravel('PlaceItem', types.PlaceItemRequest, payload);
}

async function listActivities(): Promise<any> {
    const { sendMsgAsync } = require('../utils/network');
    const { types } = require('../utils/proto');
    const body = types.ActivityListRequest.encode({ game_scene_id: 1 }).finish();
    const response = await sendMsgAsync(ACTIVITY_SERVICE, 'List', body);
    return types.ActivityListReply.decode(response.body);
}

async function claimBattlePass(activityId: string): Promise<any> {
    const { sendMsgAsync } = require('../utils/network');
    const { types } = require('../utils/proto');
    const body = types.QueryActivityRequest.encode({
        activity_id: Number(activityId),
        operate_type: BATTLE_PASS_CLAIM_OPERATE,
    }).finish();
    const response = await sendMsgAsync(ACTIVITY_SERVICE, 'Operate', body);
    return types.ActivityOperateReply.decode(response.body);
}

function settleRewardItems(settle: any): Array<{ itemId: number; name: string; count: number }> {
    const entries = Array.isArray(settle?.rewards) ? settle.rewards : [];
    return entries
        .map((entry: any) => entry?.payload?.item)
        .filter((item: any) => item && num(item.id) > 0 && num(item.count) > 0)
        .map((item: any) => {
            const id = num(item.id);
            return { itemId: id, name: itemName(id), count: num(item.count) };
        });
}

function settleRewardText(settle: any): string {
    const items = settleRewardItems(settle);
    return items.map(v => `${v.name} ×${v.count}`).join('、');
}

async function getTravelMap(): Promise<Array<{ cityId: number; name: string; desc: string; unlockedAt: number | null; visitCount: number }>> {
    const { types } = require('../utils/proto');
    const { getTravelCityInfo } = require('./travel-data');
    const reply = await sendTravel('GetMap', types.GetMapRequest, {});
    const cities = Array.isArray(reply?.cities) ? reply.cities : [];
    return cities
        .map((c: any) => {
            const cityId = num(c?.city_id);
            if (cityId <= 0) return null;
            const meta = getTravelCityInfo(cityId);
            const unlockedSec = num(c?.unlocked_at);
            return {
                cityId,
                name: meta.name,
                desc: meta.desc,
                unlockedAt: unlockedSec > 0 ? unlockedSec * 1000 : null,
                visitCount: num(c?.visit_count),
            };
        })
        .filter(Boolean);
}

/** 随机源：默认 Math.random；测试可用 setInviteRandom 替换为可控随机源。 */
let inviteRandom: () => number = () => Math.random();

function setInviteRandom(fn: (() => number) | null): void {
    inviteRandom = typeof fn === 'function' ? fn : () => Math.random();
}

/** 从「可邀请且未邀请」候选里随机抽取最多 count 个（Fisher-Yates 洗牌后取前 count 个）。 */
function pickRandomInviteTargets(candidates: number[], count: number): number[] {
    const pool = Array.from(new Set((Array.isArray(candidates) ? candidates : []).filter(v => Number(v) > 0)));
    const n = Math.max(0, Math.floor(Number(count) || 0));
    for (let i = pool.length - 1; i > 0; i--) {
        const r = Number(inviteRandom());
        const j = Math.min(i, Math.max(0, Math.floor((Number.isFinite(r) ? r : 0) * (i + 1))));
        [pool[i], pool[j]] = [pool[j], pool[i]];
    }
    return pool.slice(0, Math.min(n, pool.length));
}

async function listSentInvites(): Promise<{ sentCount: number; invitableGids: number[]; invitedGids: number[]; totalEntries: number }> {
    const { types } = require('../utils/proto');
    const reply = await sendTravel('ListSentInvites', types.ListSentInvitesRequest, {});
    const entries = Array.isArray(reply?.entries) ? reply.entries : [];
    const invitedGids: number[] = [];
    const invitableGids: number[] = [];
    const seen = new Set<number>();
    for (const entry of entries) {
        // 真实回包中条目 field 1 是好友资料 message（gid 在 friend.gid）；兼容旧的扁平 gid 写法。
        const gid = num(entry?.friend?.gid ?? entry?.gid);
        if (gid <= 0 || seen.has(gid)) continue;
        seen.add(gid);
        if (num(entry?.invited) === 1) {
            invitedGids.push(gid);
        } else if (num(entry?.status ?? entry?.can_invite) === 1) {
            invitableGids.push(gid);
        }
    }
    if (entries.length === 0) {
        try {
            const cached = require('./friend').getFriendsListCacheOnly() || [];
            for (const f of cached) {
                const gid = num(f?.gid);
                if (gid > 0 && !seen.has(gid)) {
                    seen.add(gid);
                    invitableGids.push(gid);
                }
            }
        } catch { /* ignore */ }
    }
    return { sentCount: invitedGids.length, invitableGids, invitedGids, totalEntries: entries.length };
}

/**
 * 发送同行邀请。
 * 真实抓包（2026-12-19 / 2026-12-20）：游戏客户端每次 SendInvite 只带 1 个 gid，邀请多位好友时逐个发送；
 * 一次请求带多个 gid 会被服务端拒绝：code=1049021「一次最多邀请1人」。
 * 因此这里始终逐个发送，每位好友一次请求；某一位失败不影响已成功的邀请，记录失败原因后继续。
 */
async function sendTravelInvitesOneByOne(gids: number[]): Promise<{ invited: number[]; failed: Array<{ gid: number; error: any }> }> {
    const { types } = require('../utils/proto');
    const clean = Array.from(new Set((Array.isArray(gids) ? gids : []).map(v => num(v)).filter(v => v > 0)));
    const invited: number[] = [];
    const failed: Array<{ gid: number; error: any }> = [];
    for (const gid of clean) {
        try {
            await sendTravel('SendInvite', types.SendInviteRequest, { gids: [gid] });
            invited.push(gid);
        } catch (e: any) {
            failed.push({ gid, error: e });
        }
    }
    return { invited, failed };
}

function inviteErrorText(e: any): string {
    const text = String(e?.message || e || '');
    if (num(e?.code) === INVITE_ONE_AT_A_TIME_CODE || /1049021|一次最多邀请\s*1\s*人/.test(text)) {
        return '服务端限制每次只能邀请 1 位好友（一次最多邀请1人）';
    }
    return text;
}

function inviteWindowRemainSec(info: any, serverSec: number): number {
    const departedAt = num(info?.pets?.departed_at);
    if (departedAt <= 0) return INVITE_WINDOW_SEC;
    return Math.max(0, departedAt + INVITE_WINDOW_SEC - serverSec);
}

async function maybeAutoInvite(info: any, serverSec: number, nowMs: number, departCfg: { autoInvite: boolean; inviteMaxCount: number }): Promise<number> {
    if (!departCfg.autoInvite) return 0;
    if (!anyPetStatus(info, 2)) return 0;
    if (nowMs < rt.inviteFailUntil) return 0;
    const departedAt = num(info?.pets?.departed_at);
    if (departedAt > 0 && rt.lastInvitedDepartedAt === departedAt) return 0;
    if (inviteWindowRemainSec(info, serverSec) <= 0) return 0;
    const maxCount = Math.max(1, Math.min(MAX_INVITE_COUNT_LIMIT, departCfg.inviteMaxCount || DEFAULT_TRAVEL_DEPART.inviteMaxCount));
    try {
        const sent = await listSentInvites();
        const remainingQuota = maxCount - sent.sentCount;
        if (remainingQuota <= 0 || sent.invitableGids.length === 0) {
            if (departedAt > 0 && sent.sentCount > 0) rt.lastInvitedDepartedAt = departedAt;
            return 0;
        }
        const targets = pickRandomInviteTargets(sent.invitableGids, remainingQuota);
        // 每次 SendInvite 只带 1 个 gid，逐个发送
        const outcome = await sendTravelInvitesOneByOne(targets);
        if (outcome.invited.length === 0 && outcome.failed.length > 0) throw outcome.failed[0].error;
        if (departedAt > 0) rt.lastInvitedDepartedAt = departedAt;
        rt.inviteFailUntil = 0;
        const accountId = process.env.FARM_ACCOUNT_ID || '';
        try { require('./travel-data').recordTravelInvite(accountId, outcome.invited.length); } catch { /* ignore */ }
        log(`川蜀纪行：已自动向 ${outcome.invited.length} 位好友发送同行邀请（逐个发送）`
            + (outcome.failed.length > 0 ? `，另有 ${outcome.failed.length} 位发送失败：${inviteErrorText(outcome.failed[0].error)}` : ''), { result: 'ok' });
        return outcome.invited.length;
    } catch (e: any) {
        rt.inviteFailUntil = nowMs + INVITE_FAIL_COOLDOWN_MS;
        logOnce(`川蜀纪行：自动发送同行邀请失败：${inviteErrorText(e)}，10 分钟后再试`, { result: 'error' }, true);
        return 0;
    }
}

/**
 * 返程结算领奖（TravelService.ClaimSettle）。
 */
async function claimTravelReturnReward(_info?: any): Promise<{ claimed: boolean; info: any; settle: any }> {
    if (!TRAVEL_RETURN_CLAIM.ready || !TRAVEL_RETURN_CLAIM.method) {
        return { claimed: false, info: null, settle: null };
    }
    const { types } = require('../utils/proto');
    const reply = await sendTravel('ClaimSettle', types.ClaimSettleRequest, {});
    return {
        claimed: true,
        info: reply?.info || null,
        settle: reply?.settle || null,
    };
}

async function checkTravelLevelBonus(info: any): Promise<boolean> {
    if (!hasLevelBonusRedDot(info)) return false;
    try {
        const { types } = require('../utils/proto');
        await sendTravel('GetTravelLevelBonus', types.GetTravelLevelBonusRequest, {});
        const raw = info?.pending?.level_bonus_ids;
        const firstId = (Buffer.isBuffer(raw) || raw instanceof Uint8Array) && raw.length > 0 ? raw[0] : 101;
        await sendTravel('MarkRedDot', types.MarkRedDotRequest, { target: { type: 1, id: firstId } }).catch(() => null);
        return true;
    } catch {
        return false;
    }
}

function scheduleTravelFollowUp(delayMs: number): void {
    if (!activeScheduler || delayMs <= 0) return;
    try {
        // 2026-12-22 提前唤醒走 followTick（force），否则会被 runTravelTick 的 rt.nextAt / rt.travelNextAt 节流吞掉
        activeScheduler.setTimeoutTask('travel_auto_follow', delayMs, () => (
            activeFollowTick ? activeFollowTick() : (activeTick ? activeTick() : Promise.resolve(null))
        ));
    } catch { /* ignore */ }
}

async function runTravelTick(nowMs: number = Date.now(), options: { force?: boolean } = {}): Promise<{ claimedInitial: boolean; claimedReturn: boolean; placed: boolean; claimedPass: boolean; skippedTravel: boolean; awaitingReturn: boolean; invitedCount: number }> {
    const result = { claimedInitial: false, claimedReturn: false, placed: false, claimedPass: false, skippedTravel: false, awaitingReturn: false, invitedCount: 0 };
    if (!readEnabled()) return result;
    if (!options.force && nowMs < rt.nextAt) return result;

    const level = playerLevel();
    if (level > 0 && level < UNLOCK_LEVEL) {
        rt.nextAt = nowMs + CHECK_INTERVAL_MS;
        return result;
    }

    rt.nextAt = nowMs + CHECK_INTERVAL_MS;
    const serverSec = nowSec();

    let battlePass: any = null;
    try {
        const list = await listActivities();
        battlePass = findBattlePass(list);
        if (!battlePass || !activityWindowOpen(battlePass, serverSec)) {
            rt.activityOpen = false;
            return result;
        }
        rt.activityOpen = true;
        const activityId = String(battlePass.activity?.activity_id || BATTLE_PASS_FALLBACK_ID);
        if (claimableBattlePassTiers(battlePass).length > 0) {
            const reply = await claimBattlePass(activityId);
            result.claimedPass = true;
            const awards = reply?.growth_fund_claim?.awards || reply?.rewards || [];
            rt.lastLog = '';
            log(`川蜀纪行：通行证奖励已领取${itemText(awards) ? `：${itemText(awards)}` : ''}`, { result: 'ok' });
        }
    } catch (e: any) {
        rt.nextAt = nowMs + RETRY_MS;
        logOnce(`川蜀纪行：读取活动失败：${e?.message || e}，10 分钟后再试`, { result: 'error' }, true);
        return result;
    }

    if (!options.force && rt.travelNextAt > nowMs) {
        result.skippedTravel = true;
        return result;
    }

    try {
        await activatePendingPetCards();
        let info = await getTravelInfo();
        if (hasClaimableInitialItems(info)) {
            try {
                const claimed = await claimInitialItem();
                info = claimed?.info || await getTravelInfo();
                result.claimedInitial = true;
                rt.lastLog = '';
                log('川蜀纪行：初始道具已领取', { result: 'ok' });
            } catch (e: any) {
                if (num(e?.code) === INITIAL_ITEM_ALREADY_CLAIMED) {
                    info = await getTravelInfo();
                } else {
                    throw e;
                }
            }
        }

        if (isAwaitingReturnClaim(info, serverSec)) {
            result.awaitingReturn = true;
            const settled = await claimTravelReturnReward(info);
            if (settled.claimed) {
                result.claimedReturn = true;
                const settleObj = settled.settle || info?.settle;
                const rewardSummary = settleRewardText(settleObj);
                const accountId = process.env.FARM_ACCOUNT_ID || '';
                const returnedPet = petStatuses(info).find(row => row.status === 3 || row.status === 2);
                try {
                    require('./travel-data').recordTravelSettlement(accountId, {
                        settledAt: serverSec * 1000,
                        rewards: settleRewardItems(settleObj),
                        petId: returnedPet ? returnedPet.pet_id : 0,
                        petName: returnedPet ? petName(returnedPet.pet_id) : '宠物',
                    });
                } catch { /* ignore */ }
                rt.lastLog = '';
                log(`川蜀纪行：返程结算奖励已领取${rewardSummary ? `：${rewardSummary}` : ''}`, { result: 'ok' });
                info = settled.info || await getTravelInfo();
                await checkTravelLevelBonus(info);
            } else {
                rt.travelNextAt = nowMs + CHECK_INTERVAL_MS;
                return result;
            }
        } else {
            await checkTravelLevelBonus(info);
        }

        if (anyPetStatus(info, 2) || (num(info?.busy) > 0 && !anyPetStatus(info, 0) && !anyPetStatus(info, 1))) {
            const departCfg = readDepartConfig();
            if (departCfg.autoInvite && anyPetStatus(info, 2)) {
                result.invitedCount = await maybeAutoInvite(info, serverSec, nowMs, departCfg);
            }
            result.skippedTravel = true;
            const returnAt = num(info?.pets?.return_at);
            const remainMs = returnAt > serverSec ? (returnAt - serverSec) * 1000 + RETURN_SLACK_MS : CHECK_INTERVAL_MS;
            rt.travelNextAt = nowMs + Math.min(remainMs, CHECK_INTERVAL_MS);
            if (remainMs < CHECK_INTERVAL_MS) scheduleTravelFollowUp(remainMs);
            return result;
        }

        if (anyPetStatus(info, 1)) {
            result.skippedTravel = true;
            rt.travelNextAt = nowMs + PLACE_SETTLE_MS;
            scheduleTravelFollowUp(PLACE_SETTLE_MS);
            return result;
        }

        const departCfg = readDepartConfig();
        if (!departCfg.autoDepart) {
            result.skippedTravel = true;
            logOnce('川蜀纪行：宠物空闲，自动出发已关闭，可在活动中心「川蜀纪行 → 宠物旅行」手动出发', { result: 'skip' });
            return result;
        }
        if (nowMs < rt.departFailUntil) {
            result.skippedTravel = true;
            return result;
        }
        let choice = chooseAutoItems(info?.bag, departCfg);
        const foodMissing = !!choice.missing && choice.foodId === 0;
        if (choice.missing && !foodMissing) {
            logOnce(`川蜀纪行：${choice.missing}，暂不自动出发`, { result: 'skip' });
            return result;
        }
        const pickedPet = pickAutoDepartPet(info, departCfg.petId, serverSec);
        const petId = pickedPet.petId;
        if (!petId) {
            const earliestRest = earliestRestingEndSec(info, serverSec);
            if (earliestRest > serverSec) {
                logOnce(`川蜀纪行：所有宠物均在休息中（最快约 ${formatRemainSec(earliestRest - serverSec)}后可出发），暂不出发`, { result: 'skip' });
                const remainMs = (earliestRest - serverSec) * 1000 + RETURN_SLACK_MS;
                rt.travelNextAt = nowMs + Math.min(remainMs, CHECK_INTERVAL_MS);
                if (remainMs < CHECK_INTERVAL_MS) scheduleTravelFollowUp(remainMs);
                return result;
            }
            const unknown = petStatuses(info).filter(row => isUnknownPetStatus(row.status));
            logOnce(unknown.length > 0
                ? `川蜀纪行：没有空闲宠物（${unknown.map(row => `${petName(row.pet_id)} ${petStatusText(row.status)}`).join('、')}），暂不出发`
                : '川蜀纪行：没有空闲宠物，暂不出发', { result: 'skip' });
            return result;
        }

        if (foodMissing) {
            if (departCfg.gearId > 0 && bagCount(info?.bag, departCfg.gearId) <= 0) {
                logOnce(`川蜀纪行：指定的玩具 ${itemName(departCfg.gearId)} 已用完，暂不自动购买食物或出发`, { result: 'skip' });
                return result;
            }
            // 没有可用食物：确认有可出发的宠物且指定玩具未缺货后，再尝试自动购买金币食物（避免白花钱）
            const boughtInfo = await tryAutoBuyFood(info, departCfg, nowMs);
            const retry = boughtInfo ? chooseAutoItems(boughtInfo?.bag, departCfg) : null;
            if (!retry || retry.missing) {
                if (!boughtInfo || (retry && retry.missing && retry.foodId !== 0)) {
                    logOnce(`川蜀纪行：${(retry && retry.missing) || choice.missing}，暂不自动出发`, { result: 'skip' });
                }
                return result;
            }
            info = boughtInfo;
            choice = retry;
        }

        const food = { item_id: choice.foodId };
        const toyId = choice.gearId;
        let placed: any;
        try {
            placed = await placeTravelItem(food.item_id, toyId, petId);
            rt.departFailUntil = 0;
        } catch (e: any) {
            rt.departFailUntil = nowMs + DEPART_FAIL_COOLDOWN_MS;
            logOnce(`川蜀纪行：自动出发失败：${e?.message || e}，10 分钟后再试`, { result: 'error' }, true);
            return result;
        }
        result.placed = true;
        rt.lastLog = '';
        const fallbackNote = pickedPet.fallbackFromPreferred
            ? `（优先狗 ${petName(departCfg.petId)} 当前休息/不可派出，随机改派 ${petName(petId)}）`
            : (departCfg.petId > 0 && petId === departCfg.petId ? `（优先狗 ${petName(petId)}）` : '');
        log(
            toyId > 0
                ? `川蜀纪行：已放置食物 ${itemName(food.item_id)} 与玩具 ${itemName(toyId)}，宠物 ${petId} 出发旅行${fallbackNote}`
                : `川蜀纪行：已放置食物 ${itemName(food.item_id)}（无可用玩具），宠物 ${petId} 出发旅行${fallbackNote}`,
            { result: 'ok' },
        );
        info = placed?.info || info;
        const returnAt = num(info?.pets?.return_at);
        try {
            const accountId = process.env.FARM_ACCOUNT_ID || '';
            require('./travel-data').recordTravelDeparture(accountId, {
                departedAt: serverSec * 1000,
                source: 'auto',
                petId,
                petName: petName(petId),
                foodId: food.item_id,
                foodName: itemName(food.item_id),
                gearId: toyId,
                gearName: toyId > 0 ? itemName(toyId) : '',
                expectedReturnAt: returnAt > 0 ? returnAt * 1000 : null,
            });
        } catch { /* ignore */ }
        if (returnAt > serverSec) {
            const remainMs = (returnAt - serverSec) * 1000 + RETURN_SLACK_MS;
            rt.travelNextAt = nowMs + Math.min(remainMs, CHECK_INTERVAL_MS);
            if (remainMs < CHECK_INTERVAL_MS) scheduleTravelFollowUp(remainMs);
        } else {
            rt.travelNextAt = nowMs + PLACE_SETTLE_MS;
            scheduleTravelFollowUp(PLACE_SETTLE_MS);
        }
        return result;
    } catch (e: any) {
        rt.nextAt = nowMs + RETRY_MS;
        logOnce(`川蜀纪行：旅行检查失败：${e?.message || e}，10 分钟后再试`, { result: 'error' }, true);
        return result;
    }
}


function startTravelAuto(scheduler: any, runExclusive: (name: string, fn: () => Promise<any>) => Promise<any>): void {
    rt.lastLog = '';
    rt.nextAt = 0;
    rt.travelNextAt = 0;
    rt.activityOpen = null;
    rt.departFailUntil = 0;
    rt.inviteFailUntil = 0;
    rt.lastInvitedDepartedAt = 0;
    rt.buyFoodFailUntil = 0;
    const quietIdle = () => {
        try { return !!require('./fnos-quiet-priority').isFnosIdleActive(); } catch { return false; }
    };
    const miscWait = () => {
        try { return !!require('./fnos-timetable').miscShouldWait(); } catch { return false; }
    };
    // 空闲静默时本次跳过（保持原行为）；撞上农忙时不丢这一轮，30 秒后补跑（补跑再撞上农忙会继续 30 秒后重试）
    const gate = (run: () => Promise<any>) => {
        if (quietIdle()) return Promise.resolve(null);
        if (miscWait()) {
            scheduleTravelFollowUp(MISC_WAIT_RETRY_MS);
            return Promise.resolve(null);
        }
        return runExclusive('travel_auto', run);
    };
    const tick = () => gate(() => runTravelTick()).catch(() => null);
    // 返程 + 15 秒 / 休息结束 + 15 秒 / 放置后 2.5 秒 / 农忙 30 秒补跑：准点执行，不受定期间隔节流
    const followTick = () => gate(() => runTravelTick(Date.now(), { force: true })).catch(() => null);
    activeScheduler = scheduler;
    activeTick = tick;
    activeFollowTick = followTick;
    scheduler.setTimeoutTask('travel_auto_first', FIRST_TICK_DELAY_MS, tick);
    scheduler.setIntervalTask('travel_auto', CHECK_INTERVAL_MS, tick);
}

function onTravelAutoConfigChanged(): void {
    rt.nextAt = 0;
    rt.travelNextAt = 0;
    rt.lastLog = '';
    if (activeScheduler && activeTick) {
        try { activeScheduler.setTimeoutTask('travel_auto_first', FIRST_TICK_DELAY_MS, activeTick); } catch { /* ignore */ }
    }
}

function resetTravelAutoRuntime(): void {
    rt.nextAt = 0;
    rt.travelNextAt = 0;
    rt.lastLog = '';
    rt.activityOpen = null;
    rt.departFailUntil = 0;
    rt.inviteFailUntil = 0;
    rt.lastInvitedDepartedAt = 0;
    rt.buyFoodFailUntil = 0;
}

function normalizeTravelAuto(input: unknown, fallback = true): boolean {
    if (input === undefined || input === null) return fallback !== false;
    return !!input;
}


function itemName(itemId: number): string {
    try {
        const { getItemById, getItemName } = require('../config/gameConfig');
        return String(getItemById(itemId)?.name || getItemName(itemId) || ('物品 #' + itemId));
    } catch {
        return '物品 #' + itemId;
    }
}

function stackDto(stack: any) {
    const itemId = num(stack?.item_id);
    if (itemId <= 0) return null;
    return { itemId, name: itemName(itemId), count: num(stack?.count) };
}


// ===== 已获得但尚未激活的宠物卡 =====
// 宠物商店买到的是「宠物卡」（与宠物同 ID 的背包道具），需要在宠物页激活（DogService.ActivateDog 消耗卡片）
// 后才算已获得；GetTravelInfo.pets 只列出已获得（已激活）的宠物。
// 因此买了新宠物但没激活时，川蜀纪行会认为没有这只宠物（甚至提示没有空闲宠物）。
// 这里在读取宠物旅行状态前，把背包里有卡、尚未激活的宠物自动激活（只激活背包里确实有卡的宠物，幂等）。

function bagPetCardIds(bagReply: any): Set<number> {
    const ids = new Set<number>();
    try {
        const items = bagReply?.item_bag?.items?.length ? bagReply.item_bag.items : (bagReply?.items || []);
        for (const item of items) {
            const id = num(item?.id);
            const locked = item?.locked === true || item?.locked === 1 || item?.locked === '1';
            if (id >= 90000 && id < 91000 && !locked && num(item?.count) > 0) ids.add(id);
        }
    } catch { /* ignore */ }
    return ids;
}

/**
 * 自动激活背包中尚未激活的宠物卡。
 * 返回 { activated: 本次激活成功的宠物 ID, pending: 仍未激活（激活失败）的宠物 ID }。
 * 任何读取失败都静默返回空结果，不影响川蜀纪行原有流程。
 */
async function activatePendingPetCards(): Promise<{ activated: number[]; pending: number[] }> {
    const result = { activated: [] as number[], pending: [] as number[] };
    try {
        const { types } = require('../utils/proto');
        const { sendMsgAsync } = require('../utils/network');
        // 直接请求自己的 DogService.GetDogInfo（空请求体），不经过好友宠物查询逻辑
        const { body: dogBody } = await sendMsgAsync('gamepb.dogpb.DogService', 'GetDogInfo', Buffer.alloc(0));
        const dogReply: any = types.GetDogInfoReply.decode(dogBody);
        const bagReply: any = await (async () => {
            try {
                const { body } = await sendMsgAsync('gamepb.itempb.ItemService', 'Bag', types.BagRequest.encode({}).finish());
                return types.BagReply.decode(body);
            } catch { return null; }
        })();
        const cards = bagPetCardIds(bagReply);
        const currentDogId = num(dogReply?.current_dog_id);
        const candidates: number[] = [];
        for (const dog of Array.isArray(dogReply?.dogs) ? dogReply.dogs : []) {
            const id = num(dog?.id);
            if (id <= 0 || candidates.includes(id)) continue;
            const owned = num(dog?.owned ?? dog?.field_7) === 1 || id === currentDogId;
            if (owned) continue;
            // 与宠物页一致：图鉴 field 6 = 1 或背包里有同 ID 宠物卡，视为可激活；但自动激活必须确认背包里确实有卡
            if (cards.has(id)) candidates.push(id);
        }
        for (const id of candidates) {
            try {
                const body = types.ActivateDogRequest.encode(types.ActivateDogRequest.create({ dog_id: id })).finish();
                await sendMsgAsync('gamepb.dogpb.DogService', 'ActivateDog', body);
                result.activated.push(id);
                log(`川蜀纪行：检测到背包中有未激活的宠物卡 ${petName(id)}，已自动激活`, { result: 'ok' });
            } catch (e: any) {
                result.pending.push(id);
                logOnce(`川蜀纪行：自动激活宠物 ${petName(id)} 失败：${e?.message || e}，可在宠物页手动激活`, { result: 'error' }, true);
            }
        }
    } catch { /* 宠物信息读取失败时不影响旅行状态 */ }
    return result;
}

/**
 * 活动中心「川蜀纪行」详情页的只读状态：通行证进度与可领档位、宠物旅行状态、旅行背包。
 * 只查询，不做任何领取或放置。
 */
async function getTravelActivityStatus(): Promise<any> {
    const serverSec = nowSec();
    const accountId = process.env.FARM_ACCOUNT_ID || '';
    let autoEnabled = true;
    try { autoEnabled = require('../models/store').getConfigSnapshot(accountId)?.travelAuto !== false; } catch { /* ignore */ }
    const result: any = {
        title: '川蜀纪行',
        activityId: BATTLE_PASS_FALLBACK_ID,
        groupId: '2026122500',
        startTime: null,
        endTime: null,
        active: false,
        autoEnabled,
        departConfig: readDepartConfig(),
        unlockLevel: UNLOCK_LEVEL,
        playerLevel: playerLevel(),
        pass: null,
        travel: null,
        travelError: '',
        returnClaimSupported: !!TRAVEL_RETURN_CLAIM.ready,
        serverTime: serverSec,
    };
    let battlePass: any = null;
    try {
        battlePass = findBattlePass(await listActivities());
    } catch (e: any) {
        throw new Error('读取川蜀纪行活动失败：' + (e?.message || e));
    }
    if (battlePass) {
        const activity = battlePass.activity || {};
        result.activityId = String(activity.activity_id || BATTLE_PASS_FALLBACK_ID);
        result.startTime = num(activity.begin_time) > 0 ? num(activity.begin_time) * 1000 : null;
        result.endTime = num(activity.end_time) > 0 ? num(activity.end_time) * 1000 : null;
        result.active = activityWindowOpen(battlePass, serverSec);
        const tiers = Array.isArray(battlePass?.growth_fund?.tiers) ? battlePass.growth_fund.tiers : [];
        const count = (state: number) => tiers.filter((tier: any) => num(tier?.state) === state).length;
        result.pass = {
            tierCount: tiers.length,
            claimedCount: count(3),
            claimableCount: claimableBattlePassTiers(battlePass).length,
            unlockedCount: tiers.filter((tier: any) => num(tier?.state) === 2 || num(tier?.state) === 3).length,
        };
    }
    let pendingPetCards: number[] = [];
    try {
        // 先激活背包里未激活的宠物卡，再读取旅行状态，保证新买的宠物能出现在宠物列表里
        const petCards = await activatePendingPetCards();
        pendingPetCards = petCards.pending;
        const info = await getTravelInfo();
        const statuses = petStatuses(info);
        let state = 'idle';
        if (isAwaitingReturnClaim(info, serverSec)) state = 'returned';
        else if (anyPetStatus(info, 2) || (num(info?.busy) > 0 && !anyPetStatus(info, 0) && !anyPetStatus(info, 1))) state = 'traveling';
        else if (anyPetStatus(info, 1)) state = 'preparing';
        const travelingPet = statuses.find(row => row.status === 2 || row.status === 1);
        const extras = await loadTravelExtras(info);
        // 已解锁景点沿用游历地图结果（只请求一次 GetMap）
        const visitedCities = (extras.map?.cities || []).filter((c: any) => c.unlocked).map((c: any) => ({ cityId: c.cityId, name: c.name, desc: c.desc, unlockedAt: c.unlockedAt, visitCount: c.visitCount }));
        const windowRemainSec = state === 'traveling' ? inviteWindowRemainSec(info, serverSec) : 0;
        const sentInfo = state === 'traveling' ? await listSentInvites().catch(() => null) : null;
        const history = (() => { try { return require('./travel-data').readTravelHistory(accountId); } catch { return []; } })();
        result.travel = {
            state,
            unlocked: num(info?.unlock?.unlocked) !== 0,
            petCount: statuses.length,
            petId: travelingPet ? travelingPet.pet_id : idlePetId(info, serverSec),
            departedAt: num(info?.pets?.departed_at) > 0 ? num(info?.pets?.departed_at) * 1000 : null,
            returnAt: num(info?.pets?.return_at) > 0 ? num(info?.pets?.return_at) * 1000 : null,
            initialItemsClaimable: hasClaimableInitialItems(info),
            returnClaimPending: state === 'returned',
            pendingSettleRewards: state === 'returned' ? pendingSettleRewards(info) : [],
            placedFood: stackDto(info?.placed?.food),
            placedGear: stackDto(info?.placed?.gear),
            bag: (Array.isArray(info?.bag) ? info.bag : []).map(stackDto).filter(Boolean).map((row: any) => ({ ...row, kind: bagKind(row.itemId) })),
            pets: petListDto(info, serverSec),
            busy: num(info?.busy) > 0,
            travelCount: num(info?.busy),
            travelId: String(info?.travel_id || ''),
            invite: {
                sentCount: sentInfo ? sentInfo.sentCount : 0,
                invitableCount: sentInfo ? sentInfo.invitableGids.length : 0,
                canInvite: state === 'traveling' && windowRemainSec > 0,
                windowRemainSec,
                candidates: state === 'traveling' && windowRemainSec > 0 ? inviteCandidatesDto(sentInfo) : [],
            },
            visitedCities,
            history,
            explorerLevel: extras.explorerLevel,
            shop: extras.shop,
            map: extras.map,
            cardBook: extras.cardBook,
            diaries: extras.diaries,
            diariesError: extras.diariesError,
            pendingPetCards: pendingPetCards.map(id => ({ petId: id, name: petName(id) })),
        };
    } catch (e: any) {
        result.travelError = '读取宠物旅行状态失败：' + (e?.message || e);
    }
    return result;
}

/** 返程待领奖励列表（含奖励类型：5 探险经验、1 物品/玩具、2 纪念卡）。 */
function pendingSettleRewards(info: any): Array<{ itemId: number; name: string; count: number; rewardType: number }> {
    if (!hasPendingSettle(info)) return [];
    const entries = Array.isArray(info?.settle?.rewards) ? info.settle.rewards : [];
    const out: Array<{ itemId: number; name: string; count: number; rewardType: number }> = [];
    for (const entry of entries) {
        const item = entry?.payload?.item;
        const id = num(item?.id);
        const count = num(item?.count);
        if (id > 0 && count > 0) out.push({ itemId: id, name: itemName(id), count, rewardType: num(entry?.reward_type) });
    }
    return out;
}

const STATE_TEXT: Record<string, string> = {
    idle: '空闲，等待出发',
    preparing: '已放好物品，准备出发',
    traveling: '旅行中',
    returned: '已返程，等待领取旅行奖励',
};

function travelStateOf(info: any, serverSec: number): string {
    if (isAwaitingReturnClaim(info, serverSec)) return 'returned';
    if (anyPetStatus(info, 2) || (num(info?.busy) > 0 && !anyPetStatus(info, 0) && !anyPetStatus(info, 1))) return 'traveling';
    if (anyPetStatus(info, 1)) return 'preparing';
    return 'idle';
}

/**
 * 手动出发：按用户选择的食物 / 玩具放置（PlaceItem），放置后游戏会自动出发。
 * 业务失败不抛错，返回 { departed: false, message }，并附带最新状态。
 */
async function departTravelManually(input: any): Promise<any> {
    const fail = async (message: string) => ({ departed: false, message, status: await getTravelActivityStatus().catch(() => null) });
    const foodId = toItemId(input?.foodId, 0);
    const gearId = toItemId(input?.gearId, 0);
    const wantedPetId = toItemId(input?.petId, 0);
    if (foodId <= 0) return fail('请先选择要携带的食物');
    if (!isTravelFood(foodId)) return fail('所选食物不是旅行食物');
    if (gearId < 0 || (gearId > 0 && !isTravelToy(gearId))) return fail('所选玩具不是旅行玩具');
    const level = playerLevel();
    if (level > 0 && level < UNLOCK_LEVEL) return fail(`${UNLOCK_LEVEL} 级解锁宠物旅行，当前 ${level} 级`);
    try {
        await activatePendingPetCards();
        let info = await getTravelInfo();
        if (hasClaimableInitialItems(info)) {
            try {
                const claimed = await claimInitialItem();
                info = claimed?.info || await getTravelInfo();
                log('川蜀纪行：初始道具已领取', { result: 'ok' });
            } catch (e: any) {
                if (num(e?.code) === INITIAL_ITEM_ALREADY_CLAIMED) info = await getTravelInfo();
                else throw e;
            }
        }
        const serverSec = nowSec();
        const state = travelStateOf(info, serverSec);
        let petId = 0;
        if (wantedPetId > 0) {
            const reason = petUnavailableReason(info, wantedPetId, serverSec);
            if (reason) return fail(reason);
            if (state !== 'idle') return fail(`${petName(wantedPetId)} 空闲，但当前旅行整体状态为「${STATE_TEXT[state] || state}」，暂时无法出发`);
            petId = wantedPetId;
        } else {
            if (state !== 'idle') return fail(`宠物当前不是空闲状态（${STATE_TEXT[state] || state}），无法出发`);
            petId = idlePetId(info, serverSec);
        }
        if (!petId) {
            const earliestRest = earliestRestingEndSec(info, serverSec);
            if (earliestRest > serverSec) return fail(`当前所有宠物都在休息中，最快约 ${formatRemainSec(earliestRest - serverSec)}后可出发`);
            return fail('当前没有空闲的宠物');
        }
        if (bagCount(info?.bag, foodId) <= 0) return fail(`旅行背包里没有 ${itemName(foodId)}，请重新选择`);
        if (gearId > 0 && bagCount(info?.bag, gearId) <= 0) return fail(`旅行背包里没有 ${itemName(gearId)}，请重新选择或不带玩具`);
        const placed = await placeTravelItem(foodId, gearId, petId);
        rt.lastLog = '';
        rt.departFailUntil = 0;
        const placedReturnAt = num(placed?.info?.pets?.return_at);
        try {
            const accountId = process.env.FARM_ACCOUNT_ID || '';
            require('./travel-data').recordTravelDeparture(accountId, {
                departedAt: serverSec * 1000,
                source: 'manual',
                petId,
                petName: petName(petId),
                foodId,
                foodName: itemName(foodId),
                gearId,
                gearName: gearId > 0 ? itemName(gearId) : '',
                expectedReturnAt: placedReturnAt > 0 ? placedReturnAt * 1000 : null,
            });
        } catch { /* ignore */ }
        log(
            gearId > 0
                ? `川蜀纪行：手动出发，已放置食物 ${itemName(foodId)} 与玩具 ${itemName(gearId)}，${petName(petId)} 出发旅行`
                : `川蜀纪行：手动出发，已放置食物 ${itemName(foodId)}（不带玩具），${petName(petId)} 出发旅行`,
            { result: 'ok' },
        );
        await new Promise(resolve => setTimeout(resolve, PLACE_SETTLE_MS));
        const status = await getTravelActivityStatus().catch(() => null);
        const after = status?.travel?.state;
        const suffix = after && after !== 'idle' ? `，当前状态：${STATE_TEXT[after] || after}` : '';
        return {
            departed: true,
            message: `已放置${itemName(foodId)}${gearId > 0 ? ' + ' + itemName(gearId) : ''}，${petName(petId)} 出发旅行${suffix}`,
            status,
        };
    } catch (e: any) {
        return fail('出发失败：' + (e?.message || e));
    }
}

async function departTravelManuallyExclusive(input: any): Promise<any> {
    try {
        return await require('./automation-lock').runExclusiveAutomationTask('travel_manual', () => departTravelManually(input));
    } catch {
        return departTravelManually(input);
    }
}

function friendNameMap(): Map<number, string> {
    const map = new Map<number, string>();
    try {
        const cached = require('./friend').getFriendsListCacheOnly() || [];
        for (const f of Array.isArray(cached) ? cached : []) {
            const gid = num(f?.gid);
            const name = String(f?.remark || f?.name || '').trim();
            if (gid > 0 && name) map.set(gid, name);
        }
    } catch { /* ignore */ }
    return map;
}

function friendDisplayName(gid: number, names: Map<number, string>): string {
    const name = names.get(gid);
    if (name) return name;
    const text = String(gid);
    return '#' + text.slice(-4);
}

/** 详情页用的同行邀请好友列表（仅返回给当前账号自己的界面，不写日志）。 */
function inviteCandidatesDto(sent: { invitableGids: number[]; invitedGids: number[] } | null): Array<{ gid: number; name: string; invited: boolean }> {
    if (!sent) return [];
    const names = friendNameMap();
    return [
        ...sent.invitableGids.map(gid => ({ gid, name: friendDisplayName(gid, names), invited: false })),
        ...sent.invitedGids.map(gid => ({ gid, name: friendDisplayName(gid, names), invited: true })),
    ];
}

/**
 * 手动邀请好友同行：宠物需处于旅行中且在出发 1 小时窗口内。
 * - 传 gids: number[]：只邀请勾选的好友（必须都在当前「可邀请且未邀请」集合内）。
 * - 不传 gids（或 mode: 'random'）：从可邀请且未邀请好友中随机抽取最多 maxCount 位。
 */
async function inviteTravelManually(input: any = {}): Promise<any> {
    const fail = async (message: string) => ({ invited: false, count: 0, message, status: await getTravelActivityStatus().catch(() => null) });
    const level = playerLevel();
    if (level > 0 && level < UNLOCK_LEVEL) return fail(`${UNLOCK_LEVEL} 级解锁宠物旅行，当前 ${level} 级`);
    try {
        const info = await getTravelInfo();
        const serverSec = nowSec();
        const state = travelStateOf(info, serverSec);
        if (state !== 'traveling') return fail(`宠物当前不在旅行中（${STATE_TEXT[state] || state}），无法发送同行邀请`);
        if (inviteWindowRemainSec(info, serverSec) <= 0) return fail('已超过出发后 1 小时同行邀请窗口，本次旅行无法再邀请');
        const cfg = readDepartConfig();
        const reqMax = toItemId(input?.maxCount, cfg.inviteMaxCount);
        const maxCount = Math.max(1, Math.min(MAX_INVITE_COUNT_LIMIT, reqMax > 0 ? reqMax : cfg.inviteMaxCount));
        const sent = await listSentInvites();
        if (sent.invitableGids.length === 0) {
            return fail(sent.sentCount > 0 ? `当前已邀请 ${sent.sentCount} 位好友，没有更多可邀请的好友` : '当前没有可邀请的好友');
        }
        const specified = Array.isArray(input?.gids) && String(input?.mode || '') !== 'random';
        let targets: number[];
        if (specified) {
            const wanted = Array.from(new Set((input.gids as any[]).map(v => num(v)).filter(v => v > 0)));
            if (wanted.length === 0) return fail('请先勾选要邀请的好友');
            if (wanted.length > MAX_INVITE_COUNT_LIMIT) return fail(`一次最多邀请 ${MAX_INVITE_COUNT_LIMIT} 位好友`);
            const pool = new Set(sent.invitableGids);
            const invalid = wanted.filter(gid => !pool.has(gid));
            if (invalid.length > 0) return fail(`所选好友中有 ${invalid.length} 位当前不可邀请或已邀请，请刷新后重新勾选`);
            targets = wanted;
        } else {
            targets = pickRandomInviteTargets(sent.invitableGids, maxCount);
        }
        // 服务端每次 SendInvite 只接受 1 个 gid（否则 code=1049021 一次最多邀请1人），多位好友逐个发送
        const outcome = await sendTravelInvitesOneByOne(targets);
        const okCount = outcome.invited.length;
        if (okCount === 0 && outcome.failed.length > 0) {
            return fail('发送同行邀请失败：' + inviteErrorText(outcome.failed[0].error));
        }
        const departedAt = num(info?.pets?.departed_at);
        if (departedAt > 0) rt.lastInvitedDepartedAt = departedAt;
        rt.inviteFailUntil = 0;
        const accountId = process.env.FARM_ACCOUNT_ID || '';
        try { require('./travel-data').recordTravelInvite(accountId, okCount); } catch { /* ignore */ }
        log(`川蜀纪行：手动${specified ? '指定' : '随机'}向 ${okCount} 位好友发送同行邀请`, { result: 'ok' });
        const status = await getTravelActivityStatus().catch(() => null);
        const failNote = outcome.failed.length > 0
            ? `，另有 ${outcome.failed.length} 位发送失败：${inviteErrorText(outcome.failed[0].error)}`
            : '';
        return {
            invited: okCount > 0,
            count: okCount,
            failedCount: outcome.failed.length,
            mode: specified ? 'manual' : 'random',
            message: `已${specified ? '' : '随机'}向 ${okCount} 位好友发送同行邀请${failNote}`,
            status,
        };
    } catch (e: any) {
        return fail('发送同行邀请失败：' + inviteErrorText(e));
    }
}

async function inviteTravelManuallyExclusive(input: any = {}): Promise<any> {
    try {
        return await require('./automation-lock').runExclusiveAutomationTask('travel_invite', () => inviteTravelManually(input));
    } catch {
        return inviteTravelManually(input);
    }
}

// ===== 2026-12-21：旅行商店（金币食物）、探险等级、游历地图、旅游纪念、旅行日记 =====

const CARDBOOK_SERVICE = 'gamepb.cardbookpb.CardBookService';
const SICHUAN_CARD_BOOK_ID = 1;
const GOLD_FOOD_MAX_PRICE = 100000; // 金币食物价格上限（抓包均为 10000），超出视为异常价格不自动购买
const MAX_BUY_COUNT = 99;
const BUY_FOOD_FAIL_COOLDOWN_MS = 10 * 60 * 1000;

function isGoldFoodGoodsId(goodsId: number): boolean {
    return GOLD_FOOD_GOODS_IDS.has(Number(goodsId));
}

function explorerLevelOf(info: any): number {
    return Math.max(0, num(info?.unlock?.unlocked));
}

interface TravelShopGoodsDto {
    goodsId: number;
    itemId: number;
    name: string;
    price: number;
    goldFood: boolean;
    currencyText: string;
    unlocked: boolean;
    unlockLevel: number;
    bagCount: number;
    canBuy: boolean;
}

/** 旅行商店商品列表（来自 GetTravelInfo field 8）。 */
function shopGoodsDto(info: any): TravelShopGoodsDto[] {
    const shop = Array.isArray(info?.shop) ? info.shop : [];
    const level = explorerLevelOf(info);
    const seen = new Set<number>();
    const out: TravelShopGoodsDto[] = [];
    for (const g of shop) {
        const goodsId = num(g?.goods_id);
        if (goodsId <= 0 || seen.has(goodsId)) continue;
        seen.add(goodsId);
        const known = GOLD_FOOD_GOODS.find(x => x.goodsId === goodsId);
        const itemId = num(g?.item_id) || known?.itemId || 0;
        const price = num(g?.price);
        const unlockLevel = num(g?.unlock?.unlock_lv) || known?.unlockLevel || 0;
        const unlocked = num(g?.unlocked) === 1 || (unlockLevel > 0 && level >= unlockLevel);
        // 金币食物：必须在白名单内，且价格为正、不是标价 20 的非金币档、不超过合理上限
        const goldFood = isGoldFoodGoodsId(goodsId) && price > 0 && price !== 20 && price <= GOLD_FOOD_MAX_PRICE;
        out.push({
            goodsId,
            itemId,
            name: itemId > 0 ? itemName(itemId) : `商品 #${goodsId}`,
            price,
            goldFood,
            currencyText: goldFood ? `${price} 金币` : '非金币商品（需游戏内购买）',
            unlocked,
            unlockLevel,
            bagCount: itemId > 0 ? bagCount(info?.bag, itemId) : 0,
            canBuy: goldFood && unlocked,
        });
    }
    return out;
}

function goldGoodsForFoodItem(itemId: number): number {
    return GOLD_FOOD_GOODS.find(g => g.itemId === Number(itemId))?.goodsId || 0;
}

/**
 * 选择自动购买的金币食物商品。严格限制：必须在金币食物白名单内、已解锁、价格合理。
 * - 自动出发指定了某款金币食物且已用完：优先买该食物对应的商品；
 * - 否则按 autoBuyFoodGoodsId：0 = 已解锁最高档；指定商品未解锁时退回已解锁最高档。
 */
function chooseAutoBuyGoods(info: any, cfg: { foodId: number; autoBuyFoodGoodsId: number }): TravelShopGoodsDto | null {
    const goods = shopGoodsDto(info).filter(g => g.goldFood && g.unlocked);
    if (goods.length === 0) return null;
    const byLevelDesc = [...goods].sort((a, b) => (b.unlockLevel - a.unlockLevel) || (b.goodsId - a.goodsId));
    const highest = byLevelDesc[0] || goods.find(g => g.goodsId === 30001) || null;
    if (cfg.foodId > 0) {
        const wanted = goldGoodsForFoodItem(cfg.foodId);
        return wanted > 0 ? (goods.find(g => g.goodsId === wanted) || null) : null;
    }
    if (cfg.autoBuyFoodGoodsId > 0) {
        const hit = goods.find(g => g.goodsId === cfg.autoBuyFoodGoodsId);
        if (hit) return hit;
    }
    return highest;
}

async function buyTravelGoods(goodsId: number, count: number): Promise<any> {
    const { types } = require('../utils/proto');
    return sendTravel('BuyGoods', types.TravelBuyGoodsRequest, { goods_id: goodsId, count }, [], 'TravelBuyGoodsReply');
}

/**
 * 自动出发前没有可用食物时自动购买 1 份金币食物。
 * 返回购买后的最新 info；未购买 / 失败返回 null（失败进入 10 分钟冷却）。
 */
async function tryAutoBuyFood(info: any, cfg: any, nowMs: number): Promise<any | null> {
    if (!cfg?.autoBuyFood) return null;
    if (nowMs < rt.buyFoodFailUntil) return null;
    // 指定的食物若不是金币商店能买到的食物（如高级货币档食物），不擅自改买别的
    if (cfg.foodId > 0 && goldGoodsForFoodItem(cfg.foodId) === 0) {
        logOnce(`川蜀纪行：指定的食物 ${itemName(cfg.foodId)} 已用完，且它不是金币商店可购买的食物，暂不自动购买`, { result: 'skip' });
        return null;
    }
    const goods = chooseAutoBuyGoods(info, cfg);
    if (!goods) {
        logOnce(
            cfg.foodId > 0
                ? `川蜀纪行：指定的食物 ${itemName(cfg.foodId)} 尚未在旅行商店解锁，暂不自动购买`
                : '川蜀纪行：背包无可用食物，且旅行商店没有已解锁的金币食物可购买，暂不自动出发',
            { result: 'skip' },
        );
        return null;
    }
    if (!isGoldFoodGoodsId(goods.goodsId) || !goods.goldFood || !goods.unlocked) return null;
    try {
        const reply = await buyTravelGoods(goods.goodsId, 1);
        const next = reply?.info && typeof reply.info === 'object' && Object.keys(reply.info).length > 0 ? reply.info : await getTravelInfo();
        if (bagCount(next?.bag, goods.itemId) <= 0) throw new Error('购买后背包中仍没有该食物');
        rt.buyFoodFailUntil = 0;
        rt.lastLog = '';
        const cost = num(reply?.cost?.count) || goods.price;
        log(`川蜀纪行：背包无可用食物，已自动花 ${cost} 金币购买 1 个${goods.name}`, { result: 'ok' });
        return next;
    } catch (e: any) {
        rt.buyFoodFailUntil = nowMs + BUY_FOOD_FAIL_COOLDOWN_MS;
        log(`川蜀纪行：自动购买金币食物 ${goods.name} 失败：${e?.message || e}，10 分钟后再试`, { result: 'error' }, true);
        return null;
    }
}

/** 手动购买金币食物（旅行商店）。只允许已解锁的金币商品，数量 1–99。 */
async function buyTravelGoodsManually(input: any = {}): Promise<any> {
    const fail = async (message: string) => ({ bought: false, message, status: await getTravelActivityStatus().catch(() => null) });
    const goodsId = toItemId(input?.goodsId, 0);
    const count = input?.count === undefined || input?.count === null || input?.count === '' ? 1 : Math.floor(Number(input.count));
    if (!Number.isFinite(count) || count < 1 || count > MAX_BUY_COUNT) return fail(`购买数量需在 1–${MAX_BUY_COUNT} 之间`);
    if (!isGoldFoodGoodsId(goodsId)) return fail('只能购买金币食物；非金币商品请在游戏内购买');
    try {
        const info = await getTravelInfo();
        const goods = shopGoodsDto(info).find(g => g.goodsId === goodsId);
        if (!goods) return fail('旅行商店里没有找到该商品');
        if (!goods.goldFood) return fail('该商品不是金币商品，请在游戏内购买');
        if (!goods.unlocked) return fail(`${goods.name} 需探险等级 ${goods.unlockLevel} 解锁，当前探险等级 ${explorerLevelOf(info)}`);
        const reply = await buyTravelGoods(goodsId, count);
        const boughtCount = num(reply?.bought?.count) || count;
        const cost = num(reply?.cost?.count) || goods.price * count;
        log(`川蜀纪行：手动购买 ${boughtCount} 个${goods.name}，花费 ${cost} 金币`, { result: 'ok' });
        const status = await getTravelActivityStatus().catch(() => null);
        return { bought: true, goodsId, count: boughtCount, cost, message: `已购买 ${boughtCount} 个${goods.name}，花费 ${cost} 金币`, status };
    } catch (e: any) {
        return fail('购买失败：' + (e?.message || e));
    }
}

async function buyTravelGoodsManuallyExclusive(input: any = {}): Promise<any> {
    try {
        return await require('./automation-lock').runExclusiveAutomationTask('travel_buy_goods', () => buyTravelGoodsManually(input));
    } catch {
        return buyTravelGoodsManually(input);
    }
}

async function sendCardBook(method: string, requestType: any, payload: any): Promise<any> {
    const { sendMsgAsync } = require('../utils/network');
    const { types } = require('../utils/proto');
    const body = Buffer.from(requestType.encode(requestType.create(payload || {})).finish());
    const { body: replyBody } = await sendMsgAsync(CARDBOOK_SERVICE, method, body);
    const replyName = `${method}Reply`;
    return types[replyName] ? types[replyName].decode(replyBody) : {};
}

function cardName(cardId: number): string {
    try {
        const { getItemById } = require('../config/gameConfig');
        const name = getItemById(cardId)?.name;
        if (name) return String(name);
    } catch { /* ignore */ }
    return `纪念卡 #${cardId}`;
}

/** 去掉 Unity 富文本标签（<b>、<color=...>、<size=..> 等），返回纯文本。 */
function stripRichText(text: any): string {
    return String(text ?? '')
        .replace(/<\/?[a-zA-Z][^<>]*>/g, '')
        .replace(/&nbsp;/g, ' ')
        .trim();
}

async function getExplorerLevel(info: any): Promise<any> {
    const level = explorerLevelOf(info);
    const exp = Math.max(0, num(info?.unlock?.exp));
    let bonus = 0;
    let bonusKnown = false;
    try {
        const { types } = require('../utils/proto');
        const reply = await sendTravel('GetTravelLevelBonus', types.GetTravelLevelBonusRequest, {});
        bonus = Math.max(0, num(reply?.bonus?.bonus));
        bonusKnown = true;
    } catch { /* 加成读取失败不影响主页面 */ }
    const percent = bonus / 100;
    const percentText = Number.isInteger(percent) ? String(percent) : percent.toFixed(2).replace(/0+$/, '').replace(/\.$/, '');
    return {
        level,
        exp,
        bonus,
        bonusKnown,
        bonusPercent: percent,
        bonusText: bonusKnown ? (bonus > 0 ? `+${percentText}% 游历基础经验` : '暂无加成') : '加成未知',
    };
}

async function getTravelMapDetailed(): Promise<any> {
    const { types } = require('../utils/proto');
    const { TRAVEL_CITIES, getTravelCityInfo } = require('./travel-data');
    const reply = await sendTravel('GetMap', types.GetMapRequest, {});
    const rows = new Map<number, any>();
    for (const c of Array.isArray(reply?.cities) ? reply.cities : []) {
        const cityId = num(c?.city_id);
        if (cityId > 0) rows.set(cityId, c);
    }
    const ids = Array.from(new Set([...Object.keys(TRAVEL_CITIES || {}).map(Number), ...rows.keys()]));
    const cities = ids.map((cityId) => {
        const meta = getTravelCityInfo(cityId);
        const c = rows.get(cityId);
        const unlockedSec = num(c?.unlocked_at);
        const unlocked = !!c && (unlockedSec > 0 || num(c?.visit_count) > 0);
        const cardIds: number[] = Array.isArray(c?.card_ids) ? c.card_ids.map((v: any) => num(v)).filter((v: number) => v > 0) : [];
        return {
            cityId,
            name: meta.name,
            desc: meta.desc,
            unlocked,
            unlockedAt: unlockedSec > 0 ? unlockedSec * 1000 : null,
            visitCount: num(c?.visit_count),
            isNew: num(c?.is_new) === 1,
            cards: cardIds.map((cardId: number) => ({ cardId, name: cardName(cardId) })),
        };
    });
    return {
        cities,
        total: cities.length,
        unlockedCount: cities.filter(c => c.unlocked).length,
        newCount: cities.filter(c => c.isNew).length,
        error: '',
    };
}

async function getCardBookDto(): Promise<any> {
    const { types } = require('../utils/proto');
    const reply = await sendCardBook('GetCardBook', types.GetCardBookRequest, { book_id: SICHUAN_CARD_BOOK_ID, field_2: 0 });
    const cards = (Array.isArray(reply?.cards) ? reply.cards : [])
        .map((c: any) => {
            const cardId = num(c?.card_id);
            if (cardId <= 0) return null;
            const petId = num(c?.pet_id);
            const companionPetId = num(c?.companion_pet_id);
            const obtained = num(c?.obtained_at);
            return {
                cardId,
                name: cardName(cardId),
                count: Math.max(1, num(c?.count)),
                isNew: num(c?.is_new) === 1,
                obtainedAt: obtained > 0 ? obtained * 1000 : null,
                petId,
                petName: petId > 0 ? petName(petId) : '',
                companionPetId,
                companionPetName: companionPetId > 0 ? petName(companionPetId) : '',
            };
        })
        .filter(Boolean)
        .sort((a: any, b: any) => a.cardId - b.cardId);
    let totalCards = 0;
    try {
        const items = require('../config/gameConfig');
        for (let id = 1700001; id <= 1700100; id++) if (items.getItemById(id)) totalCards++;
    } catch { /* ignore */ }
    return {
        bookId: SICHUAN_CARD_BOOK_ID,
        cards,
        collected: cards.length,
        totalCards: totalCards || null,
        newCount: cards.filter((c: any) => c.isNew).length,
        error: '',
    };
}

const DIARY_REWARD_KIND: Record<number, string> = { 5: 'exp', 1: 'item', 2: 'card', 6: 'toy', 7: 'bean' };

async function getDiariesDto(): Promise<any[]> {
    const { types } = require('../utils/proto');
    const { getTravelCityInfo } = require('./travel-data');
    const reply = await sendTravel('GetDiaries', types.GetDiariesRequest, { page: 0 });
    const list = (Array.isArray(reply?.diaries) ? reply.diaries : []).map((d: any) => {
        const ts = num(d?.timestamp);
        const petId = num(d?.pet_id);
        const spotCityId = num(d?.spot_city_id);
        const startCityId = num(d?.start_city_id);
        return {
            id: num(d?.id),
            time: ts > 0 ? ts * 1000 : null,
            dateText: String(d?.date_text || ''),
            weather: String(d?.weather || ''),
            content: stripRichText(d?.content),
            areaName: String(d?.area_name || ''),
            spotName: String(d?.spot_name || '') || (spotCityId > 0 ? getTravelCityInfo(spotCityId).name : ''),
            startCityId,
            spotCityId,
            petId,
            petName: String(d?.pet_type_name || '') || (petId > 0 ? petName(petId) : ''),
            companionName: String(d?.companion_name || ''),
            rewards: (Array.isArray(d?.rewards) ? d.rewards : []).map((r: any) => {
                const itemId = num(r?.detail?.item?.item_id);
                const type = num(r?.type);
                if (itemId <= 0) return null;
                return {
                    type,
                    kind: DIARY_REWARD_KIND[type] || 'item',
                    itemId,
                    name: type === 2 ? cardName(itemId) : itemName(itemId),
                    count: num(r?.detail?.item?.count),
                };
            }).filter(Boolean),
        };
    });
    return list.sort((a: any, b: any) => (b.id - a.id) || ((b.time || 0) - (a.time || 0)));
}

async function markTravelRedDot(type: number, id: number): Promise<any> {
    const { types } = require('../utils/proto');
    return sendTravel('MarkRedDot', types.MarkRedDotRequest, { target: { type, id } });
}

/**
 * 清除红点：kind = 'map'（游历地图，id = 城市 ID）/ 'diary'（旅行日记，id = 日记序号，省略时取最新一篇）/ 'cards'（旅游纪念新卡）。
 */
async function clearTravelRedDot(input: any = {}): Promise<any> {
    const fail = async (message: string) => ({ cleared: false, message, status: await getTravelActivityStatus().catch(() => null) });
    const kind = String(input?.kind || '');
    try {
        if (kind === 'map') {
            const cityId = toItemId(input?.id, 0);
            if (cityId <= 0) return fail('缺少城市 ID');
            await markTravelRedDot(2, cityId);
        } else if (kind === 'diary') {
            let diaryId = toItemId(input?.id, 0);
            if (diaryId <= 0) {
                const diaries = await getDiariesDto().catch(() => []);
                diaryId = diaries[0]?.id || 0;
            }
            if (diaryId <= 0) return fail('暂无旅行日记');
            await markTravelRedDot(3, diaryId);
        } else if (kind === 'cards') {
            const { types } = require('../utils/proto');
            let ids: number[] = Array.isArray(input?.cardIds) ? input.cardIds.map((v: any) => num(v)).filter((v: number) => v > 0) : [];
            if (ids.length === 0) {
                const book = await getCardBookDto();
                ids = book.cards.filter((c: any) => c.isNew).map((c: any) => c.cardId);
            }
            if (ids.length === 0) {
                const status = await getTravelActivityStatus().catch(() => null);
                return { cleared: true, count: 0, message: '没有新的纪念卡', status };
            }
            await sendCardBook('ClearNewCards', types.ClearNewCardsRequest, { card_ids: ids });
            const status = await getTravelActivityStatus().catch(() => null);
            return { cleared: true, count: ids.length, message: `已清除 ${ids.length} 张新纪念卡标记`, status };
        } else {
            return fail('未知的红点类型');
        }
        const status = await getTravelActivityStatus().catch(() => null);
        return { cleared: true, message: '已清除红点', status };
    } catch (e: any) {
        return fail('清除红点失败：' + (e?.message || e));
    }
}

/** 详情页附加数据：探险等级、商店、游历地图、旅游纪念、旅行日记。任一部分失败都降级，不影响主页面。 */
async function loadTravelExtras(info: any): Promise<any> {
    const [explorerLevel, map, cardBook, diaries] = await Promise.all([
        getExplorerLevel(info).catch(() => null),
        getTravelMapDetailed().catch((e: any) => ({ cities: [], total: 0, unlockedCount: 0, newCount: 0, error: '读取游历地图失败：' + (e?.message || e) })),
        getCardBookDto().catch((e: any) => ({ bookId: SICHUAN_CARD_BOOK_ID, cards: [], collected: 0, totalCards: null, newCount: 0, error: '读取旅游纪念失败：' + (e?.message || e) })),
        getDiariesDto().then(list => ({ list, error: '' })).catch((e: any) => ({ list: [], error: '读取旅行日记失败：' + (e?.message || e) })),
    ]);
    return {
        explorerLevel,
        shop: shopGoodsDto(info),
        map,
        cardBook,
        diaries: diaries.list,
        diariesError: diaries.error,
    };
}

/**
 * 手动领取返程结算奖励（TravelService.ClaimSettle，空请求体）。
 * 2026-12-21 抓包：领奖前比熊犬 statuses.status = 3 且 info.settle.rewards 非空；
 * 领奖后 status 变 0，但 moods.value 仍是休息结束的秒级时间戳，因此领奖后该宠物进入「休息中」。
 * 只领奖，不自动出发；不受「川蜀纪行自动控制」开关影响。
 */
async function claimTravelReturnManually(): Promise<any> {
    const fail = async (message: string) => ({ claimed: false, message, status: await getTravelActivityStatus().catch(() => null) });
    try {
        const serverSec = nowSec();
        const info = await getTravelInfo();
        if (!isAwaitingReturnClaim(info, serverSec)) return fail('当前没有待领取的返程旅行奖励');
        const returnedPet = petStatuses(info).find(row => row.status === 3) || petStatuses(info).find(row => row.status === 2);
        const settled = await claimTravelReturnReward(info);
        if (!settled.claimed) return fail('返程领奖协议不可用');
        const settleObj = settled.settle || info?.settle;
        const rewards = settleRewardItems(settleObj);
        const accountId = process.env.FARM_ACCOUNT_ID || '';
        try {
            require('./travel-data').recordTravelSettlement(accountId, {
                settledAt: serverSec * 1000,
                rewards,
                petId: returnedPet ? returnedPet.pet_id : 0,
                petName: returnedPet ? petName(returnedPet.pet_id) : '宠物',
            });
        } catch { /* ignore */ }
        rt.lastLog = '';
        rt.travelNextAt = 0;
        const rewardSummary = settleRewardText(settleObj);
        log(`川蜀纪行：手动领取返程结算奖励${rewardSummary ? `：${rewardSummary}` : ''}`, { result: 'ok' });
        const after = settled.info || await getTravelInfo().catch(() => null);
        if (after) await checkTravelLevelBonus(after);
        const status = await getTravelActivityStatus().catch(() => null);
        const restingPet = returnedPet ? (status?.travel?.pets || []).find((p: any) => p.petId === returnedPet.pet_id && p.resting) : null;
        const restNote = restingPet
            ? `；${restingPet.name} 进入休息中${restingPet.restRemainSec > 0 ? `（约 ${formatRemainSec(restingPet.restRemainSec)}后可出发）` : ''}`
            : '';
        return {
            claimed: true,
            rewards,
            message: `已领取返程旅行奖励${rewardSummary ? `：${rewardSummary}` : ''}${restNote}`,
            status,
        };
    } catch (e: any) {
        return fail('领取返程旅行奖励失败：' + (e?.message || e));
    }
}

async function claimTravelReturnManuallyExclusive(): Promise<any> {
    try {
        return await require('./automation-lock').runExclusiveAutomationTask('travel_claim_return', () => claimTravelReturnManually());
    } catch {
        return claimTravelReturnManually();
    }
}

module.exports = {
    DEFAULT_TRAVEL_DEPART,
    normalizeTravelDepart,
    chooseAutoItems,
    petListDto,
    petStatusText,
    departTravelManually: departTravelManuallyExclusive,
    inviteTravelManually: inviteTravelManuallyExclusive,
    getTravelMap,
    listSentInvites,
    sendTravelInvitesOneByOne,
    formatRemainSec,
    pickRandomInviteTargets,
    setInviteRandom,
    CHECK_INTERVAL_MS,
    idlePetIds,
    pickAutoDepartPet,
    TRAVEL_SERVICE,
    BATTLE_PASS_FALLBACK_ID,
    BATTLE_PASS_CLAIM_OPERATE,
    INITIAL_ITEM_ALREADY_CLAIMED,
    TRAVEL_RETURN_CLAIM,
    TRAVEL_FOOD_IDS,
    TRAVEL_TOY_IDS,
    findBattlePass,
    pickBagItem,
    isTravelFood,
    isTravelToy,
    isAwaitingReturnClaim,
    hasClaimableInitialItems,
    claimableBattlePassTiers,
    getTravelInfo,
    claimInitialItem,
    placeTravelItem,
    claimBattlePass,
    claimTravelReturnReward,
    claimTravelReturnManually: claimTravelReturnManuallyExclusive,
    runTravelTick,
    startTravelAuto,
    onTravelAutoConfigChanged,
    resetTravelAutoRuntime,
    normalizeTravelAuto,
    readEnabled,
    getTravelActivityStatus,
    buyTravelGoodsManually: buyTravelGoodsManuallyExclusive,
    clearTravelRedDot,
    GOLD_FOOD_GOODS,
    isGoldFoodGoodsId,
    shopGoodsDto,
    chooseAutoBuyGoods,
    stripRichText,
    getTravelMapDetailed,
    getCardBookDto,
    getDiariesDto,
};
