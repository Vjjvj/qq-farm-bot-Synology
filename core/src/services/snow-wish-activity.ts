export {};
/**
 * 2026-12-24 雪乡围炉（装扮祈愿 + 兑换商店 + 有福同享）
 *
 * 协议来自客户端 1.18.3.27_20261223 (v98) game.js 与官方配置表：
 * - 活动组：2026122200（主活动 2026122201，及其子活动如兑换商店 catalog / 有福同享 share_reward）
 * - ActivityData.wish (field 133): ActivityBodyWish { total_wish_count, special_progress, owned_goods, skip_anim, settle_shown, daily_wish_count }
 * - ActivityData.share_reward (field 120): ActivityBodyShareReward（有福同享福气值与档位奖励）
 * - ActivityData.catalog (field 102): StarSandGoodsList（星尘兑换商店）
 * - 自动领取仅领取免费/已达标奖励（有福同享福气值档位 cmd=71、每日免费奖励 cmd=74），
 *   绝不自动花钻石购券、不自动祈愿抽奖、不自动消耗星尘兑换、不自动对外发分享链接。
 *
 * 开关：snowWishAuto（默认开，设置 → 活动设置），约 30 分钟巡检一次；
 * 活动结束后自动停止轮询，不再发无谓请求。
 */

const KNOWN_ACTIVITY_IDS = new Set(['2026122200', '2026122201', '2026122202', '2026122203', '2026122204', '2026122205']);
const DEFAULT_GROUP_ID = '2026122200';
const DEFAULT_WISH_ACTIVITY_ID = '2026122201';

// 关键物品 ID（来自 v98 ItemInfo / WishPoolItemConfig）
const ITEM_WISH_TICKET = 1056; // 祈愿券
const ITEM_STARDUST = 1055; // 星尘
const ITEM_SHARE_PACK = 1059; // 有福同享礼包
const ITEM_SEED_PACK = 101628; // 雪乡种子礼包

// 有福同享操作码（与 share-reward-activity.ts 一致）
const CMD_CLAIM_MILESTONES = 71;
const CMD_CLAIM_DAILY = 74;

// 活动时间兜底（2026-12-24 10:00 ~ 2027-01-10 23:59:59 北京时间）
const DEFAULT_END_SEC = 1799596799;
const EXCHANGE_EXTENSION_SEC = 72 * 3600;

const CHECK_INTERVAL_MS = 30 * 60 * 1000;
const FIRST_TICK_DELAY_MS = 25 * 1000;
const RETRY_MS = 10 * 60 * 1000;

// 静态奖池限定装扮/道具预览（来自 v98 WishPoolItemConfig.json）
const STATIC_WISH_POOL_ITEMS: ReadonlyArray<{ goodsId: number; itemId: number; rarity: number; fallbackName: string }> = [
    { goodsId: 1001, itemId: 200000, rarity: 5, fallbackName: '雪乡围炉限定套装' },
    { goodsId: 1002, itemId: 610314, rarity: 4, fallbackName: '雪落琉璃（展台装扮）' },
    { goodsId: 1003, itemId: 204014, rarity: 4, fallbackName: '雪乡盆栽' },
    { goodsId: 1004, itemId: 2170, rarity: 3, fallbackName: '雪乡头像框' },
    { goodsId: 1005, itemId: 401014, rarity: 3, fallbackName: '雪乡铭牌' },
    { goodsId: 1006, itemId: 501001, rarity: 3, fallbackName: '雪乡信纸' },
    { goodsId: 1007, itemId: 5013, rarity: 3, fallbackName: '雪乡限定道具' },
];

export interface SnowWishRewardItem {
    id: number;
    count: number;
    name: string;
    image: string;
}

export interface SnowWishMilestone {
    tierId: string;
    threshold: number;
    state: number;
    claimable: boolean;
    claimed: boolean;
    rewards: SnowWishRewardItem[];
}

export interface SnowWishShopGoods {
    goodsId: number;
    name: string;
    category: string;
    item: SnowWishRewardItem;
    cost: SnowWishRewardItem;
    owned: boolean;
    status: number;
}

export interface SnowWishPoolItem {
    goodsId: number;
    itemId: number;
    rarity: number;
    name: string;
    image: string;
    owned: boolean;
}

export interface SnowWishStatus {
    title: string;
    found: boolean;
    groupId: string;
    activityId: string;
    serverTime: number;
    startTime: number | null;
    endTime: number | null;
    exchangeEndTime: number | null;
    active: boolean;
    inExchangeExtension: boolean;
    autoEnabled: boolean;
    balances: {
        wishTickets: number;
        stardust: number;
        sharePacks: number;
        seedPacks: number;
    };
    wish: {
        activityId: string;
        totalWishCount: number;
        specialProgress: number;
        specialTarget: number;
        dailyWishCount: number;
        ownedGoods: number[];
        poolItems: SnowWishPoolItem[];
    } | null;
    shareReward: {
        activityId: string;
        score: number;
        scoreItemId: number;
        dailyReward: number;
        canClaimDaily: boolean;
        canClaimMilestones: boolean;
        claimedCount: number;
        claimLimit: number;
        poolClaimedCount: number;
        poolClaimLimit: number;
        milestones: SnowWishMilestone[];
    } | null;
    shop: SnowWishShopGoods[];
    rules: string[];
    claimableCount: number;
    lastAutoClaimAt: number | null;
    lastAutoClaimSummary: string;
}

const rt = {
    endSec: 0,
    nextAt: 0,
    lastLog: '',
    lastAutoClaimAt: null as number | null,
    lastAutoClaimSummary: '',
};

let mutationTail: Promise<any> = Promise.resolve();
let activeScheduler: any = null;
let activeTick: (() => Promise<any>) | null = null;

function num(value: any): number {
    if (value === null || value === undefined) return 0;
    if (typeof value === 'number') return Number.isFinite(value) ? value : 0;
    if (typeof value.toNumber === 'function') return value.toNumber();
    const n = Number(value);
    return Number.isFinite(n) ? n : 0;
}

function strId(value: any): string {
    if (value === null || value === undefined) return '';
    if (typeof value.toString === 'function') {
        const s = String(value.toString()).trim();
        return s === '0' ? '' : s;
    }
    const s = String(value).trim();
    return s === '0' ? '' : s;
}

function nowSec(): number {
    try {
        return num(require('../utils/utils').getServerTimeSec()) || Math.floor(Date.now() / 1000);
    } catch {
        return Math.floor(Date.now() / 1000);
    }
}

function bytesToText(value: any): string {
    if (!value) return '';
    if (typeof value === 'string') return value;
    try {
        return Buffer.from(value).toString('utf8');
    } catch {
        return '';
    }
}

function plainText(value: unknown): string {
    return String(value || '')
        .replace(/<br\s*\/?>/gi, '\n')
        .replace(/<[^>]+>/g, '')
        .trim();
}

function resolveItem(id: number, count: number, fallbackName = ''): SnowWishRewardItem {
    let name = fallbackName || `物品#${id}`;
    let image = '';
    try {
        const { getItemById, getItemImageById, getItemName } = require('../config/gameConfig');
        const info = getItemById(id);
        name = info?.name || getItemName(id) || name;
        image = getItemImageById(id) || '';
    } catch { /* ignore */ }
    return { id, count, name, image };
}

function formatRewardsText(items: SnowWishRewardItem[]): string {
    return items
        .filter(item => item.count > 0)
        .map(item => `${item.name} ×${item.count}`)
        .join('、');
}

function flattenEntries(root: any): any[] {
    if (!root) return [];
    const list: any[] = [];
    const stack = [root];
    while (stack.length) {
        const node = stack.shift();
        if (!node) continue;
        list.push(node);
        if (Array.isArray(node.children)) {
            for (const child of node.children) stack.push(child);
        }
    }
    return list;
}

function matchesSnowEntry(entry: any): boolean {
    const id = strId(entry?.activity?.activity_id);
    const gid = strId(entry?.activity?.group_id);
    const name = String(entry?.activity?.name || '');
    if (KNOWN_ACTIVITY_IDS.has(id) || KNOWN_ACTIVITY_IDS.has(gid)) return true;
    if (entry?.wish) return true;
    if (name.includes('雪乡') || name.includes('围炉')) return true;
    return false;
}

function extractRules(entries: any[]): string[] {
    for (const entry of entries) {
        const raw = bytesToText(entry?.activity?.extra).trim();
        if (!raw) continue;
        try {
            const parsed = JSON.parse(raw);
            const txt = parsed?.tips?.txt;
            if (Array.isArray(txt) && txt.length > 0) {
                return txt.filter((v: any) => typeof v === 'string').map(plainText).filter(Boolean);
            }
        } catch { /* ignore */ }
    }
    return [];
}

function readAutoEnabled(accountId?: string): boolean {
    try {
        const store = require('../models/store');
        const snap = store.getConfigSnapshot(accountId) || {};
        return snap.snowWishAuto !== false;
    } catch {
        return true;
    }
}

async function readSnowBalances(): Promise<SnowWishStatus['balances']> {
    const balances = { wishTickets: 0, stardust: 0, sharePacks: 0, seedPacks: 0 };
    try {
        const { getBag, getBagItems } = require('./warehouse');
        const bagReply = await getBag();
        const items = getBagItems(bagReply) || [];
        for (const item of items) {
            const id = num(item?.id ?? item?.item_id);
            const count = Math.max(0, num(item?.count));
            if (id === ITEM_WISH_TICKET) balances.wishTickets += count;
            else if (id === ITEM_STARDUST) balances.stardust += count;
            else if (id === ITEM_SHARE_PACK) balances.sharePacks += count;
            else if (id === ITEM_SEED_PACK) balances.seedPacks += count;
        }
    } catch { /* ignore */ }
    return balances;
}

async function fetchSnowGroupTree(): Promise<{ group: any | null; windowFallback: any | null }> {
    const { sendMsgAsync } = require('../utils/network');
    const { types } = require('../utils/proto');

    let listSucceeded = false;
    let matchedGroup: any = null;
    let candidateGroupId = '';
    let windowFallback: any = null;

    try {
        const listBody = types.ActivityListRequest.encode({ game_scene_id: 1 }).finish();
        const listRes = await sendMsgAsync('gamepb.activitypb.ActivityService', 'List', listBody, 6000);
        const listReply = types.ActivityListReply.decode(listRes.body);
        listSucceeded = true;
        const activities = Array.isArray(listReply.activities) ? listReply.activities : [];
        for (const group of activities) {
            const nodes = flattenEntries(group);
            if (nodes.some(matchesSnowEntry)) {
                matchedGroup = group;
                candidateGroupId = strId(group?.activity?.group_id) || strId(group?.activity?.activity_id);
                break;
            }
        }
        if (!matchedGroup && Array.isArray(listReply.activity_windows)) {
            for (const win of listReply.activity_windows) {
                const wid = strId(win?.id);
                const wname = String(win?.name || '');
                if (KNOWN_ACTIVITY_IDS.has(wid) || wname.includes('雪乡') || wname.includes('围炉')) {
                    windowFallback = win;
                    candidateGroupId = wid.endsWith('00') ? wid : DEFAULT_GROUP_ID;
                    break;
                }
            }
        }
    } catch { /* ignore list failure, try known group id below */ }

    // 仅在必要时补查 GetGroup（超时限制 3.5s，避免网关无回包导致前端 10s 超时）：
    // 1. List 成功且已包含完整子节点（wish + share_reward/catalog）时直接复用，不再多发一次 RPC；
    // 2. List 成功但未匹配到雪乡活动时，不盲目用硬编码 group_id 探测；
    // 3. 仅当匹配到活动但缺少子节点，或 List 自身失败时，才用短超时补查 GetGroup。
    const matchedNodes = flattenEntries(matchedGroup);
    const alreadyComplete = matchedGroup
        && matchedNodes.some(e => e?.wish)
        && (matchedNodes.some(e => e?.share_reward?.summary) || matchedNodes.some(e => Array.isArray(e?.catalog?.goods) && e.catalog.goods.length > 0));
    const shouldQueryGroup = !alreadyComplete && (!!candidateGroupId || !listSucceeded);

    if (shouldQueryGroup) {
        const groupIdToQuery = candidateGroupId || DEFAULT_GROUP_ID;
        try {
            const groupBody = types.GetGroupRequest.encode({ group_id: Number(groupIdToQuery) }).finish();
            const groupRes = await sendMsgAsync('gamepb.activitypb.ActivityService', 'GetGroup', groupBody, 3500);
            const groupReply = types.GetGroupReply.decode(groupRes.body);
            if (groupReply?.group && flattenEntries(groupReply.group).some(matchesSnowEntry)) {
                return { group: groupReply.group, windowFallback };
            }
        } catch { /* fall back to matchedGroup from List */ }
    }

    return { group: matchedGroup, windowFallback };
}

function buildStatusFromGroup(
    group: any | null,
    windowFallback: any | null,
    balances: SnowWishStatus['balances'],
    serverSec: number,
    autoEnabled: boolean,
): SnowWishStatus {
    const entries = flattenEntries(group);
    const wishEntry = entries.find(e => e?.wish) || entries.find(e => strId(e?.activity?.activity_id) === DEFAULT_WISH_ACTIVITY_ID) || null;
    const shareEntry = entries.find(e => e?.share_reward?.summary) || null;
    const shopEntry = entries.find(e => Array.isArray(e?.catalog?.goods) && e.catalog.goods.length > 0) || null;
    const primaryHead = wishEntry?.activity || group?.activity || null;

    const found = !!(group || windowFallback);
    const title = String(primaryHead?.name || windowFallback?.name || '雪乡围炉').trim() || '雪乡围炉';
    const groupId = strId(group?.activity?.group_id) || strId(group?.activity?.activity_id) || DEFAULT_GROUP_ID;
    const activityId = strId(primaryHead?.activity_id) || strId(windowFallback?.id) || DEFAULT_WISH_ACTIVITY_ID;

    const startSec = num(primaryHead?.begin_time) || num(windowFallback?.begin_time);
    const rawEndSec = num(primaryHead?.end_time) || num(windowFallback?.end_time);
    const settleSec = num(primaryHead?.settle_start_time);
    // 实机抓包：2026122201 的 settle_start_time=1799596799（主活动结束），end_time=1799855999（72h 兑换延期结束）
    const activeEndSec = settleSec > startSec && (rawEndSec <= 0 || settleSec < rawEndSec) ? settleSec : rawEndSec;
    const exchangeEndSec = settleSec > startSec && rawEndSec > settleSec
        ? rawEndSec
        : (activeEndSec > 0 ? activeEndSec + EXCHANGE_EXTENSION_SEC : 0);

    if (activeEndSec > 0) rt.endSec = activeEndSec;

    const active = found && (startSec <= 0 || serverSec >= startSec) && (activeEndSec <= 0 || serverSec < activeEndSec);
    const inExchangeExtension = found && !active && activeEndSec > 0 && serverSec >= activeEndSec && serverSec < exchangeEndSec;

    // 祈愿进度与奖池装扮拥有情况
    const wishRaw = wishEntry?.wish || null;
    const ownedGoods = Array.isArray(wishRaw?.owned_goods)
        ? wishRaw.owned_goods.map((v: any) => num(v)).filter((v: number) => v > 0)
        : [];
    const ownedSet = new Set(ownedGoods);
    const wish = wishEntry || found
        ? {
            activityId: strId(wishEntry?.activity?.activity_id) || activityId,
            totalWishCount: num(wishRaw?.total_wish_count),
            specialProgress: num(wishRaw?.special_progress),
            specialTarget: 10,
            dailyWishCount: num(wishRaw?.daily_wish_count),
            ownedGoods,
            poolItems: STATIC_WISH_POOL_ITEMS.map((entry) => {
                const resolved = resolveItem(entry.itemId, 1, entry.fallbackName);
                return {
                    goodsId: entry.goodsId,
                    itemId: entry.itemId,
                    rarity: entry.rarity,
                    name: resolved.name,
                    image: resolved.image,
                    owned: ownedSet.has(entry.goodsId),
                };
            }),
        }
        : null;

    // 有福同享（福气值与档位奖励）
    let shareReward: SnowWishStatus['shareReward'] = null;
    if (shareEntry?.share_reward?.summary) {
        const summary = shareEntry.share_reward.summary;
        const milestones: SnowWishMilestone[] = (Array.isArray(summary.milestones) ? summary.milestones : []).map((m: any) => {
            const state = num(m?.state);
            const rewards = (Array.isArray(m?.rewards) ? m.rewards : []).map((item: any) =>
                resolveItem(num(item?.id ?? item?.item_id), num(item?.count)),
            );
            return {
                tierId: strId(m?.tier_id) || String(num(m?.threshold)),
                threshold: num(m?.threshold),
                state,
                claimable: state === 2,
                claimed: state === 3,
                rewards,
            };
        });
        const dailyReward = num(summary.daily_reward);
        const canClaimDaily = active && !!summary.daily && !summary.daily.daily_reward_claimed && dailyReward > 0;
        const canClaimMilestones = active && milestones.some(m => m.claimable);
        shareReward = {
            activityId: strId(shareEntry?.activity?.activity_id) || activityId,
            score: num(summary.current_score),
            scoreItemId: num(summary.score_item_id),
            dailyReward,
            canClaimDaily,
            canClaimMilestones,
            claimedCount: num(summary.daily?.claimed_count),
            claimLimit: num(summary.daily?.claim_limit),
            poolClaimedCount: num(summary.my_pool?.claimed_count),
            poolClaimLimit: num(summary.my_pool?.claim_limit),
            milestones,
        };
    }

    // 星尘兑换商店预览
    const shop: SnowWishShopGoods[] = [];
    if (shopEntry?.catalog?.goods) {
        for (const g of shopEntry.catalog.goods) {
            const itemId = num(g?.item?.item_id);
            const itemCount = num(g?.item?.count) || 1;
            const costId = num(g?.cost?.item_id);
            const costCount = num(g?.cost?.count);
            const rawName = bytesToText(g?.name).trim();
            const item = resolveItem(itemId, itemCount, rawName);
            const cost = resolveItem(costId, costCount);
            shop.push({
                goodsId: num(g?.goods_id),
                name: rawName || item.name,
                category: bytesToText(g?.category).trim(),
                item,
                cost,
                owned: !!g?.owned,
                status: num(g?.status),
            });
        }
    }

    const claimableMilestones = shareReward ? shareReward.milestones.filter(m => m.claimable).length : 0;
    const claimableCount = claimableMilestones + (shareReward?.canClaimDaily ? 1 : 0);

    return {
        title,
        found,
        groupId,
        activityId,
        serverTime: serverSec * 1000,
        startTime: startSec > 0 ? startSec * 1000 : null,
        endTime: activeEndSec > 0 ? activeEndSec * 1000 : null,
        exchangeEndTime: exchangeEndSec > 0 ? exchangeEndSec * 1000 : null,
        active,
        inExchangeExtension,
        autoEnabled,
        balances,
        wish,
        shareReward,
        shop,
        rules: extractRules(entries),
        claimableCount,
        lastAutoClaimAt: rt.lastAutoClaimAt,
        lastAutoClaimSummary: rt.lastAutoClaimSummary,
    };
}

async function getSnowWishStatus(): Promise<SnowWishStatus> {
    // 网关请求必须串行，避免并发发出 List 与 Bag 导致连接假死超时
    const { group, windowFallback } = await fetchSnowGroupTree();
    const balances = await readSnowBalances();
    return buildStatusFromGroup(group, windowFallback, balances, nowSec(), readAutoEnabled());
}

async function sendShareRewardOperate(activityId: string, cmd: number, field: 'share_reward_claim_milestones' | 'share_reward_claim_daily'): Promise<SnowWishRewardItem[]> {
    const { sendMsgAsync } = require('../utils/network');
    const { types } = require('../utils/proto');
    const body = types.AutumnOperateRequest.encode({
        activity_id: activityId,
        operate_type: cmd,
        [field]: {},
    }).finish();
    const response = await sendMsgAsync('gamepb.activitypb.ActivityService', 'Operate', body);
    const reply = types.ActivityOperateReply.decode(response.body);
    if (strId(reply.activity_id) !== activityId || num(reply.operate_type) !== cmd || !reply[field]) {
        throw Object.assign(new Error('领取回包不完整，请刷新确认结果'), { code: 'SNOW_WISH_RESPONSE_INVALID' });
    }
    const rawRewards = reply[field].awards || reply[field].rewards || [];
    return (Array.isArray(rawRewards) ? rawRewards : []).map((item: any) =>
        resolveItem(num(item?.id ?? item?.item_id), num(item?.count)),
    );
}

async function performClaimSnowWishRewards(source: 'manual' | 'auto'): Promise<{
    claimed: boolean;
    actions: string[];
    rewards: SnowWishRewardItem[];
    message: string;
    status: SnowWishStatus | null;
}> {
    const current = await getSnowWishStatus();
    if (!current.found) {
        return { claimed: false, actions: [], rewards: [], message: '当前未检测到「雪乡围炉」活动', status: current };
    }
    if (!current.active) {
        return {
            claimed: false,
            actions: [],
            rewards: [],
            message: current.inExchangeExtension ? '活动已进入兑换延期阶段，领奖入口已关闭' : '「雪乡围炉」活动尚未开启或已结束',
            status: current,
        };
    }

    const sr = current.shareReward;
    if (!sr || (!sr.canClaimMilestones && !sr.canClaimDaily)) {
        return { claimed: false, actions: [], rewards: [], message: '当前没有可领取的免费/福气值奖励', status: current };
    }

    const actions: string[] = [];
    const rewards: SnowWishRewardItem[] = [];

    if (sr.canClaimMilestones) {
        const items = await sendShareRewardOperate(sr.activityId, CMD_CLAIM_MILESTONES, 'share_reward_claim_milestones');
        actions.push('有福同享福气值档位奖励');
        rewards.push(...items);
    }

    if (sr.canClaimDaily) {
        const items = await sendShareRewardOperate(sr.activityId, CMD_CLAIM_DAILY, 'share_reward_claim_daily');
        actions.push('有福同享每日奖励');
        rewards.push(...items);
    }

    const rewardText = formatRewardsText(rewards);
    const summary = `${actions.join('、')}${rewardText ? `（获得：${rewardText}）` : ''}`;
    if (source === 'auto') {
        rt.lastAutoClaimAt = Date.now();
        rt.lastAutoClaimSummary = summary;
    }

    const refreshed = await getSnowWishStatus().catch(() => null);
    return {
        claimed: actions.length > 0,
        actions,
        rewards,
        message: `已领取${summary}`,
        status: refreshed,
    };
}

function claimSnowWishRewards(source: 'manual' | 'auto' = 'manual') {
    const result = mutationTail.then(() => performClaimSnowWishRewards(source));
    mutationTail = result.catch(() => {});
    return result;
}

function log(message: string, meta: Record<string, any>, warn = false): void {
    try {
        const u = require('../utils/utils');
        (warn ? u.logWarn : u.log)('活动', message, { module: 'farm', event: '雪乡围炉', ...meta });
    } catch { /* ignore */ }
}

function logOnce(message: string, meta: Record<string, any>, warn = false): void {
    if (rt.lastLog === message) return;
    rt.lastLog = message;
    log(message, meta, warn);
}

async function runSnowWishTick(nowMs: number = Date.now(), options: { force?: boolean } = {}): Promise<boolean> {
    if (!readAutoEnabled()) return false;
    const sec = nowSec();
    const knownEnd = rt.endSec > 0 ? rt.endSec : DEFAULT_END_SEC;
    if (knownEnd > 0 && sec > knownEnd) return false;
    if (!options.force && nowMs < rt.nextAt) return false;
    rt.nextAt = nowMs + CHECK_INTERVAL_MS;
    try {
        const status = await getSnowWishStatus();
        if (!status.found || !status.active || status.claimableCount <= 0) return false;
        const done = await claimSnowWishRewards('auto');
        if (done.claimed) {
            rt.lastLog = '';
            log(`雪乡围炉：自动领取成功，${done.message}`, { result: 'ok', actions: done.actions });
            return true;
        }
        return false;
    } catch (e: any) {
        rt.nextAt = nowMs + RETRY_MS;
        logOnce(`雪乡围炉：自动领取失败：${e?.message || e}，10 分钟后再试`, { result: 'error' }, true);
        return false;
    }
}

function startSnowWish(scheduler: any, runExclusive: (name: string, fn: () => Promise<any>) => Promise<any>): void {
    rt.lastLog = '';
    rt.nextAt = 0;
    const quietIdle = () => {
        try { return !!require('./fnos-quiet-priority').isFnosIdleActive(); } catch { return false; }
    };
    const miscWait = () => {
        try { return !!require('./fnos-timetable').miscShouldWait(); } catch { return false; }
    };
    const tick = () => {
        if (quietIdle()) return Promise.resolve(null);
        if (miscWait()) {
            scheduler.setTimeoutTask('snow_wish_misc_retry', 30_000, tick);
            return Promise.resolve(null);
        }
        return runExclusive('snow_wish', () => runSnowWishTick()).catch(() => null);
    };
    activeScheduler = scheduler;
    activeTick = tick;
    scheduler.setTimeoutTask('snow_wish_first', FIRST_TICK_DELAY_MS, tick);
    scheduler.setIntervalTask('snow_wish', CHECK_INTERVAL_MS, tick);
}

function onSnowWishConfigChanged(): void {
    rt.nextAt = 0;
    rt.lastLog = '';
    if (activeScheduler && activeTick) {
        try { activeScheduler.setTimeoutTask('snow_wish_first', FIRST_TICK_DELAY_MS, activeTick); } catch { /* ignore */ }
    }
}

module.exports = {
    getSnowWishStatus,
    claimSnowWishRewards,
    runSnowWishTick,
    startSnowWish,
    onSnowWishConfigChanged,
    // 仅供单元测试
    _internal: {
        buildStatusFromGroup,
        matchesSnowEntry,
        rt,
        STATIC_WISH_POOL_ITEMS,
    },
};
