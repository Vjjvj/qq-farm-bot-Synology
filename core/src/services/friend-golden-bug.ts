/**
 * 好友农场自动放黄金虫（item_id=301101）。
 * 黄金虫是「好友地块」道具：与手动互动道具一样走 ItemService.Use，target 带 host_gid 与 land_ids。
 * 目标好友直接复用「放兔子好友」名单（friendRabbitTargetGids）及黑名单、大小号规则。
 * 每次进入好友农场最多放 1 个；同一位好友当天只放一次。
 */

export {};

const { PlantPhase } = require('../config/config');
const { sendMsgAsync, getUserState } = require('../utils/network');
const { types } = require('../utils/proto');
const { toNum, getServerTimeSec, getSystemDateKey, log, logWarn } = require('../utils/utils');
const { isAutomationOn } = require('../models/store');
const { getBag, getBagItems } = require('./warehouse');
const {
    buildLandMap,
    buildLandDetail,
    getCurrentPhase,
    getDisplayLandContext,
} = require('./farm/land-analysis');
const friendRabbit = require('./friend-rabbit');

const GOLDEN_BUG_ITEM_ID = 301101;
const DAILY_USE_LIMIT = 100; // ItemUseConfig：黄金虫 visitor_count_id {key:1, value:100}

let dailyDateKey = '';
let dailyUsed = 0;
let dailyLimitReached = false;
const placedFriends = new Map<number, string>(); // friendGid -> 放置当天
const noTargetFriends = new Map<number, number>(); // friendGid -> 暂无可放地块的冷却截止（秒）
const NO_TARGET_COOLDOWN_SEC = 1800;

function resetDailyIfNeeded(): void {
    const key = getSystemDateKey(getServerTimeSec() * 1000);
    if (dailyDateKey === key) return;
    dailyDateKey = key;
    dailyUsed = 0;
    dailyLimitReached = false;
    placedFriends.clear();
    noTargetFriends.clear();
}

function isDailyLimitReached(): boolean {
    resetDailyIfNeeded();
    return dailyLimitReached || dailyUsed >= DAILY_USE_LIMIT;
}

function goldenBugInventoryCount(bagItems: any[]): number {
    return (Array.isArray(bagItems) ? bagItems : [])
        .filter((stack: any) => (
            toNum(stack?.id ?? stack?.item_id) === GOLDEN_BUG_ITEM_ID
            && toNum(stack?.uid) > 0
            && toNum(stack?.count) > 0
            && !stack?.locked
        ))
        .reduce((sum: number, stack: any) => sum + Math.max(0, toNum(stack?.count)), 0);
}

function findGoldenBugStack(bagItems: any[]): any | null {
    const stacks = (Array.isArray(bagItems) ? bagItems : [])
        .filter((stack: any) => (
            toNum(stack?.id ?? stack?.item_id) === GOLDEN_BUG_ITEM_ID
            && toNum(stack?.uid) > 0
            && toNum(stack?.count) > 0
            && !stack?.locked
        ))
        .sort((left: any, right: any) => {
            const leftExpire = toNum(left?.expire_time) || Number.MAX_SAFE_INTEGER;
            const rightExpire = toNum(right?.expire_time) || Number.MAX_SAFE_INTEGER;
            return leftExpire - rightExpire;
        });
    return stacks[0] || null;
}

function landHasGoldenBug(detail: any): boolean {
    return (Array.isArray(detail?.interactionEffects) ? detail.interactionEffects : [])
        .some((effect: any) => String(effect?.itemId || '') === String(GOLDEN_BUG_ITEM_ID));
}

/** 选出好友农场里可以放黄金虫的地块：已解锁、有作物、处于种子～开花阶段、尚未放过黄金虫。 */
function findGoldenBugLandIds(landsInput: any[]): { landIds: string[]; alreadyPlaced: boolean } {
    const lands = Array.isArray(landsInput) ? landsInput : [];
    const landsMap = buildLandMap(lands);
    const landIds: string[] = [];
    let alreadyPlaced = false;
    const seen = new Set<string>();
    for (const land of lands) {
        if (!land?.unlocked) continue;
        const context = getDisplayLandContext(land, landsMap);
        if (context.occupiedByMaster) continue;
        const sourceLand = context.sourceLand || land;
        const landId = toNum(sourceLand?.id);
        if (landId <= 0 || seen.has(String(landId))) continue;
        seen.add(String(landId));
        const plant = sourceLand?.plant;
        if (!plant || !Array.isArray(plant.phases) || plant.phases.length === 0) continue;
        const detail = buildLandDetail(sourceLand, { friendMode: true, landsMap });
        if (landHasGoldenBug(detail)) {
            alreadyPlaced = true;
            continue;
        }
        const currentPhase = getCurrentPhase(plant.phases, false, '', toNum(plant.id));
        const phase = toNum(currentPhase?.phase);
        if (phase < PlantPhase.SEED || phase > PlantPhase.BLOOMING) continue;
        landIds.push(String(landId));
    }
    landIds.sort((a, b) => Number(a) - Number(b));
    return { landIds, alreadyPlaced };
}

/** 黄金虫目标好友 = 兔子目标好友（同一份名单、黑名单与大小号规则）。 */
function canAutoPlaceGoldenBugOnFriend(friendGid: number, options: { accountId?: string; myGid?: number } = {}): boolean {
    return friendRabbit.canAutoPlaceRabbitOnFriend(friendGid, options);
}

function friendDoneToday(friendGid: number): boolean {
    resetDailyIfNeeded();
    const gid = toNum(friendGid);
    if (placedFriends.get(gid) === dailyDateKey) return true;
    const until = noTargetFriends.get(gid) || 0;
    return until > getServerTimeSec();
}

async function sendGoldenBugUse(friendGid: number, stack: any, landId: string): Promise<any> {
    const request = types.UseRequest.create({
        item: { id: GOLDEN_BUG_ITEM_ID, count: 1, uid: stack.uid },
        target: { host_gid: friendGid, land_ids: [landId], use_config_id: 0 },
    });
    const body = Buffer.from(types.UseRequest.encode(request).finish());
    const { body: replyBody } = await sendMsgAsync('gamepb.itempb.ItemService', 'Use', body);
    return types.UseReply.decode(replyBody);
}

function skipResult(reason: string, message: string): any {
    return { placed: false, skipped: true, reason, message };
}

async function tryAutoPlaceGoldenBug(
    friend: any,
    enterReply: any,
    options: { accountId?: string; myGid?: number } = {},
): Promise<any> {
    if (!isAutomationOn('friend_golden_bug')) return skipResult('disabled', '未开启自动给好友放黄金虫');
    const friendGid = toNum(friend?.gid ?? friend);
    if (friendGid <= 0) return skipResult('invalid_gid', '好友 GID 无效');
    if (!canAutoPlaceGoldenBugOnFriend(friendGid, options)) {
        return skipResult('policy', '按放兔子好友名单、黑名单或大小号规则跳过放黄金虫');
    }
    if (isDailyLimitReached()) return skipResult('daily_limit', '今日黄金虫使用次数已用完');
    if (friendDoneToday(friendGid)) return skipResult('already_placed', '今天已给这位好友放过黄金虫或暂无可放地块');

    const { landIds, alreadyPlaced } = findGoldenBugLandIds(enterReply?.lands);
    if (alreadyPlaced) {
        placedFriends.set(friendGid, dailyDateKey);
        return skipResult('already_present', '这位好友农场已有黄金虫');
    }
    if (landIds.length === 0) {
        noTargetFriends.set(friendGid, getServerTimeSec() + NO_TARGET_COOLDOWN_SEC);
        return skipResult('no_land', '这位好友农场暂无可放黄金虫的地块');
    }

    let stack: any = null;
    try {
        const bagReply = await getBag();
        stack = findGoldenBugStack(getBagItems(bagReply));
    } catch (error: any) {
        return skipResult('bag_failed', error?.message || '读取背包失败');
    }
    if (!stack) return skipResult('no_inventory', '背包中没有可用的黄金虫');

    for (const landId of landIds) {
        try {
            await sendGoldenBugUse(friendGid, stack, landId);
            dailyUsed += 1;
            placedFriends.set(friendGid, dailyDateKey);
            log('好友', '已在一位好友农场的作物上放置黄金虫', {
                module: 'friend', event: '放黄金虫', result: 'ok',
            });
            return { placed: true, skipped: false, reason: '', message: '已放置黄金虫', landId };
        } catch (error: any) {
            const serverMessage = String(error?.errorMessage || error?.message || '');
            if (/上限|次数/.test(serverMessage)) {
                dailyLimitReached = true;
                log('好友', '黄金虫今日使用次数已达上限，今天不再自动放置', {
                    module: 'friend', event: '放黄金虫', result: 'skip', reason: 'daily_limit',
                });
                return skipResult('daily_limit', serverMessage);
            }
            if (/不足|没有|不存在该道具/.test(serverMessage)) {
                return skipResult('no_inventory', serverMessage);
            }
            // 该地块不可放置（已被占用、阶段变化等）：换下一块可放地块再试一次
            if (/地块|阶段|已有|已存在|不能|不可/.test(serverMessage)) continue;
            logWarn('好友', '在一位好友农场放黄金虫失败', {
                module: 'friend', event: '放黄金虫', result: 'error',
            });
            return skipResult('use_failed', serverMessage || '放黄金虫失败');
        }
    }
    noTargetFriends.set(friendGid, getServerTimeSec() + NO_TARGET_COOLDOWN_SEC);
    return skipResult('use_failed', '可放地块均被服务器拒绝');
}

async function canStartGoldenBugRound(): Promise<boolean> {
    if (!isAutomationOn('friend_golden_bug')) return false;
    if (isDailyLimitReached()) return false;
    try {
        const bagReply = await getBag();
        return goldenBugInventoryCount(getBagItems(bagReply)) > 0;
    } catch {
        return false;
    }
}

/** 把只为放黄金虫而需要访问的目标好友（兔子名单）补进访问计划。 */
function appendGoldenBugOnlyVisits(plan: any, friends: any[], options: {
    myGid: number;
    blacklist: Set<number>;
    accountId?: string;
}): any {
    if (!plan || !Array.isArray(plan.visits)) return plan;
    const seen = new Set(plan.visits.map((visit: any) => toNum(visit.gid)));
    const extra: any[] = [];
    for (const friend of Array.isArray(friends) ? friends : []) {
        const gid = toNum(friend?.gid);
        if (gid <= 0 || seen.has(gid)) continue;
        if (options.blacklist?.has(gid)) continue;
        if (!canAutoPlaceGoldenBugOnFriend(gid, { accountId: options.accountId, myGid: options.myGid })) continue;
        if (friendDoneToday(gid)) continue;
        seen.add(gid);
        extra.push({
            gid,
            name: (friend && (friend.remark || friend.name)) || '好友',
            level: toNum(friend?.level),
            stealNum: 0, helpNum: 0, dryNum: 0, weedNum: 0, insectNum: 0,
            wantSteal: false, wantHelp: false, wantBad: false,
            wantRabbit: true,
            wantGoldenBug: true,
        });
    }
    plan.visits = [...plan.visits, ...extra];
    plan.goldenBugOnlyCount = extra.length;
    return plan;
}

function resetFriendGoldenBugRuntime(): void {
    dailyDateKey = '';
    dailyUsed = 0;
    dailyLimitReached = false;
    placedFriends.clear();
    noTargetFriends.clear();
}

module.exports = {
    GOLDEN_BUG_ITEM_ID,
    DAILY_USE_LIMIT,
    goldenBugInventoryCount,
    findGoldenBugStack,
    findGoldenBugLandIds,
    canAutoPlaceGoldenBugOnFriend,
    isDailyLimitReached,
    tryAutoPlaceGoldenBug,
    canStartGoldenBugRound,
    appendGoldenBugOnlyVisits,
    resetFriendGoldenBugRuntime,
    sendGoldenBugUse,
};
