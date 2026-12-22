export {};
/**
 * 在线手动加好友：在已登录的账号上直接触发，不需要重启或重新登录。
 *
 * 真实客户端点击分享卡片加好友的抓包链路（不调用 ReportArkClick）：
 *   1. VisitService.Enter：host_gid=uid、reason=5、host_type=0、share_key=链接里的 share_key；
 *   2. EnterReply 返回 apply_key（field 10，形如 <64hex>:<uid>）；
 *   3. FriendService.ApplyFriend：friend_gid=uid、apply_key=上一步原样、source=0；
 *   4. 之后再 VisitService.Leave（放在 finally 里，Leave 失败不影响结果）。
 *
 * 两种方式：
 * - share_link：分享链接，按上面的链路带 share_key 以 reason=5 进入。微信 / QQ 账号都可用。
 * - gid：按 GID 申请。VisitService.Enter（默认 reason=2）进入对方农场，读取 EnterReply.apply_key，
 *   再用 friend_gid + apply_key 调 FriendService.ApplyFriend，最后 Leave。
 *   Enter 失败或没有凭证时返回服务器原始错误，不拼造凭证，也不发送 ApplyFriend。
 * - auto（默认）：分享链接（有 uid 且带 share_key 或 openid）走 share_link，
 *   否则只要有正整数 GID / uid 就走 gid。
 *
 * 隐私：share_key、openid 只在请求里使用，不写日志、不回显、不写入已申请记录。
 */

const { CONFIG } = require('../../config/config');
const { sendMsgAsync } = require('../../utils/network');
const { types } = require('../../utils/proto');
const { toLong, log, sleep } = require('../../utils/utils');
const { enterFriendFarm, leaveFriendFarm, getAllFriends } = require('./api');
const appliedStore = require('./manual-friend-applied');

type ManualAddMode = 'auto' | 'share_link' | 'gid';
type ItemMethod = 'ApplyFriend' | '';
type InputType = 'share_link' | 'gid' | 'unknown';

interface ParsedLine {
    line: string;
    uid: string;
    openid: string;
    shareKey: string;
    shareSource: string;
    hasQuery: boolean;
    pureGid: string;
}

interface ManualAddItemResult {
    ok: boolean;
    input: string;
    inputType: InputType;
    method: ItemMethod;
    gid: number;
    enterOk?: boolean;
    applyKeyPrefix?: string;
    applySent?: boolean;
    error?: string;
    errorCode?: number;
    errorMessage?: string;
    skipped?: boolean;
    skipReason?: 'already_friend' | 'already_applied' | 'level_below_min' | 'steal_ratio_above_max';
    /** 被等级 / 收偷比过滤跳过时的原因说明 */
    reason?: string;
    /** 过滤相关的非敏感数据：对方等级、生涯收获 / 偷菜数、收偷比（%） */
    level?: number;
    harvestCount?: number;
    stealCount?: number;
    stealRatioPercent?: number;
    /** 过滤开启但数据缺失、已忽略该项限制时的说明 */
    filterNote?: string;
    /** 该条 ApplyFriend 返回今日申请上限（1005027） */
    dailyLimitReached?: boolean;
    /**
     * 仅失败条目（!ok && !skipped）：用户输入的原始行，只放在内存任务结果里回给当前用户自己的前端，
     * 绝不写日志、绝不写入已申请记录等落盘文件。
     */
    rawInput?: string;
    /** 仅 Enter 成功但回包没有 apply_key 时：回包中的非敏感状态摘要（不含昵称、openid、share_key、apply_key） */
    enterInfo?: string;
}

interface InvalidItem {
    maskedInput: string;
    error: string;
    /** 无效原始行，只回给当前用户前端展示，不写日志 */
    rawInput?: string;
}

interface PendingItem {
    raw: string;
    maskedInput: string;
    gid: number;
    inputType: InputType;
    method: ItemMethod;
}

interface ExistingFriendsResult {
    checked: boolean;
    gids: Set<number>;
    count: number;
    partial: boolean;
    error?: string;
}

interface ManualAddOptions {
    platform?: string;
    sleepFn?: (ms: number) => Promise<void>;
    /** 仅供内部 / 单测覆盖；默认 false = 总是先比对当前好友列表 */
    skipExistingCheck?: boolean;
    getAllFriendsFn?: () => Promise<any>;
    /** 是否忽略（跳过）之前已成功申请过的 GID，默认 true */
    ignoreApplied?: boolean;
    /** 账号标识，默认取工作进程环境变量 FARM_ACCOUNT_ID（单测可覆盖） */
    accountId?: string;
    /** 已申请记录存放目录（单测隔离用） */
    storeDir?: string;
    /** 收偷比过滤读取对方生涯数据用；默认调用 career.getCareerInfo（单测可覆盖） */
    getCareerInfoFn?: (gid: number) => Promise<any>;
}

/** 申请前过滤条件（默认全部关闭，向后兼容）。 */
interface ManualAddFilter {
    filterMinLevelEnabled: boolean;
    minLevel: number;
    filterMaxStealRatioEnabled: boolean;
    maxStealRatioPercent: number;
}

const MAX_LINES_PER_REQUEST = 50;
const MAX_PREVIEW_LINES = 5000;
const ITEM_DELAY_MS = 2000;

function isWxPlatform(platform: unknown = CONFIG.platform): boolean {
    return ['wx', 'wechat'].includes(String(platform || '').toLowerCase());
}

function normalizeMode(mode: unknown): ManualAddMode {
    const m = String(mode || 'auto').trim().toLowerCase();
    if (m === 'share_link' || m === 'share' || m === 'reportarkclick') return 'share_link';
    if (m === 'gid' || m === 'apply_friend' || m === 'applyfriend') return 'gid';
    return 'auto';
}

function splitInputLines(input: unknown): string[] {
    const raw: string[] = Array.isArray(input)
        ? input.map(v => String(v ?? ''))
        : (typeof input === 'object' && input !== null ? [] : String(input ?? '').split(/\r?\n/));
    return raw
        .flatMap(line => line.split(/\r?\n/))
        .map(line => line.trim())
        .filter(line => line.length > 0);
}

/** 从一行文本里取出 query 部分：支持纯 query、?query、完整 URL、XML/文本中夹带的参数。 */
function extractQuery(line: string): string {
    let text = line.replace(/&amp;/gi, '&').replace(/<!\[CDATA\[|\]\]>/g, '');
    const qIndex = text.indexOf('?');
    if (qIndex >= 0) {
        text = text.slice(qIndex + 1);
    } else {
        const m = text.match(/(^|[^\w])uid=/i);
        if (m && m.index !== undefined) text = text.slice(m.index + m[1].length);
    }
    const end = text.search(/[\s<>"'#]/);
    if (end >= 0) text = text.slice(0, end);
    return text;
}

function parseLine(line: string): ParsedLine {
    const trimmed = line.trim();
    const isPure = /^\d{1,18}$/.test(trimmed);
    const query = isPure ? '' : extractQuery(trimmed);
    const params = new URLSearchParams(query);
    const uidRaw = String(params.get('uid') || '').trim();
    return {
        line: trimmed,
        uid: /^\d{1,18}$/.test(uidRaw) && Number(uidRaw) > 0 ? String(Number(uidRaw)) : '',
        openid: String(params.get('openid') || '').trim(),
        shareKey: String(params.get('share_key') || '').trim(),
        shareSource: String(params.get('share_source') || '').trim(),
        hasQuery: !isPure && /(^|&)(uid|openid)=/i.test(query),
        pureGid: isPure && Number(trimmed) > 0 ? String(Number(trimmed)) : '',
    };
}

function dedupeKey(parsed: ParsedLine): string {
    const id = parsed.pureGid || parsed.uid;
    if (id) return `id:${id}`;
    return `raw:${parsed.line}`;
}

/** 解析并按 uid/gid 去重，保留首次出现的顺序。 */
function parseAndDedupe(input: unknown): ParsedLine[] {
    const seen = new Set<string>();
    const out: ParsedLine[] = [];
    for (const line of splitInputLines(input)) {
        const parsed = parseLine(line);
        const key = dedupeKey(parsed);
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(parsed);
    }
    return out;
}

function chooseMethod(parsed: ParsedLine, mode: ManualAddMode, _wx: boolean): { method: ItemMethod; inputType: InputType; error?: string } {
    // 分享链接：有 uid，且带 share_key 或 openid（导出的群分享链接两者都有）
    const isShare = !!parsed.uid && (!!parsed.shareKey || !!parsed.openid);
    const inputType: InputType = parsed.hasQuery ? 'share_link' : (parsed.pureGid ? 'gid' : 'unknown');
    if (mode === 'share_link') {
        if (!parsed.uid) return { method: '', inputType, error: '该行不是有效的分享链接（需要包含 uid）' };
        if (!isShare) return { method: '', inputType, error: '该行不是有效的分享链接（需要包含 uid 以及 share_key 或 openid）' };
        return { method: 'ApplyFriend', inputType: 'share_link' };
    }
    if (mode === 'gid') {
        if (!parsed.pureGid && !parsed.uid) return { method: '', inputType, error: '未找到有效的 GID / uid' };
        return { method: 'ApplyFriend', inputType };
    }
    if (isShare) return { method: 'ApplyFriend', inputType: 'share_link' };
    if (parsed.pureGid || parsed.uid) return { method: 'ApplyFriend', inputType };
    return { method: '', inputType, error: '无法识别：请粘贴纯数字 GID 或 ?uid=...&share_key=... 分享参数' };
}

function describeError(error: any): { error: string; errorCode?: number; errorMessage?: string } {
    const errorCode = Number(error?.code);

    const raw = String(error?.errorMessage || error?.error_message || '').trim();
    const fallback = String(error?.message || error || '未知错误').trim() || '未知错误';
    return {
        error: raw || fallback,
        // 完整保留服务器原始错误码与原始错误消息（没有单独的 errorMessage 时用异常消息兜底，不吞掉原文）
        ...(Number.isFinite(errorCode) && errorCode !== 0 ? { errorCode } : {}),
        errorMessage: raw || fallback,
    };
}

/** 失败条目（!ok && !skipped）附上用户原始输入行；成功与跳过条目不带，减少内存占用。 */
function withRawInput(result: ManualAddItemResult, parsed: ParsedLine): ManualAddItemResult {
    if (result && result.ok !== true && !result.skipped && parsed && parsed.line) {
        return { ...result, rawInput: parsed.line };
    }
    return result;
}

/** Enter 成功但没有 apply_key 时，提取回包中的非敏感状态：is_tourist、是否返回 basic、lands 数量。 */
function describeEnterReply(reply: any): string {
    const touristRaw = reply?.is_tourist ?? reply?.isTourist;
    const isTourist = touristRaw === true || Number(touristRaw) === 1;
    const hasBasic = !!(reply && typeof reply === 'object' && reply.basic);
    const lands = reply?.lands;
    const landsText = Array.isArray(lands) ? String(lands.length) : '未返回';
    return 'Enter 回包：is_tourist=' + (isTourist ? 'true' : 'false') + '，basic=' + (hasBasic ? '有' : '无') + '，lands=' + landsText;
}

/** 回显给前端的输入：只保留 GID/uid，分享链接里的 openid、share_key 一律打码。 */
function sanitizeInput(parsed: ParsedLine): string {
    if (parsed.pureGid) return parsed.pureGid;
    if (parsed.hasQuery) {
        const parts = [`uid=${parsed.uid || '?'}`];
        if (parsed.openid) parts.push('openid=***');
        if (parsed.shareSource) parts.push(`share_source=${parsed.shareSource}`);
        return `?${parts.join('&')}`;
    }
    return parsed.line.slice(0, 40).replace(/(openid|share_key)=[^&\s]*/gi, '$1=***');
}

function gidOf(friend: any): number {
    const raw = friend?.gid;
    if (raw === undefined || raw === null) return 0;
    const n = typeof raw === 'object' && typeof raw.toNumber === 'function' ? raw.toNumber() : Number(raw);
    return Number.isFinite(n) && n > 0 ? n : 0;
}

/**
 * 读取当前账号的好友 GID 集合。失败或 QQ 好友列表不完整（partial）时 checked=false，
 * 调用方必须明确报错，不能当作「没有已有好友」继续发送。
 */
async function loadExistingFriendGids(getAllFriendsFn?: () => Promise<any>): Promise<ExistingFriendsResult> {
    const fetcher = getAllFriendsFn || (() => getAllFriends());
    try {
        const reply: any = await fetcher();
        if (!reply || typeof reply !== 'object') {
            return { checked: false, gids: new Set(), count: 0, partial: false, error: '获取当前账号好友列表失败：回包为空' };
        }
        const list: any[] | null = Array.isArray(reply.game_friends)
            ? reply.game_friends
            : (Array.isArray(reply.gameFriends) ? reply.gameFriends : (Array.isArray(reply) ? reply : null));
        if (!list) {
            return { checked: false, gids: new Set(), count: 0, partial: false, error: '获取当前账号好友列表失败：回包中没有好友列表' };
        }
        const gids = new Set<number>();
        for (const f of list) {
            const gid = gidOf(f);
            if (gid > 0) gids.add(gid);
        }
        const partial = reply.partial === true;
        return {
            checked: !partial,
            gids,
            count: gids.size,
            partial,
            ...(partial ? { error: '当前账号好友列表只获取到一部分（partial），无法确认哪些已是好友，请稍后重试' } : {}),
        };
    } catch (error: any) {
        const msg = String(error?.errorMessage || error?.message || error || '未知错误');
        return { checked: false, gids: new Set(), count: 0, partial: false, error: `获取当前账号好友列表失败：${msg}` };
    }
}

/**
 * 导入预览：解析、按 GID 去重、比对当前账号好友列表，返回待发送列表（含原始行，供前端分批提交）。
 * 不发送任何好友申请。日志只记录数量，不记录原始行。
 * @param payload { text?: string, lines?: string[], mode?: 'auto'|'share_link'|'gid' }，最多 5000 行
 */
/** 解析 ignoreApplied：payload 优先，其次 options；缺省 / 无法识别时默认 true。 */
function resolveIgnoreApplied(payload: any, options: ManualAddOptions = {}): boolean {
    const raw = payload && typeof payload === 'object' && payload.ignoreApplied !== undefined ? payload.ignoreApplied : options.ignoreApplied;
    if (raw === undefined || raw === null || raw === '') return true;
    if (raw === false || raw === 0) return false;
    const t = String(raw).trim().toLowerCase();
    return !(t === 'false' || t === '0' || t === 'off' || t === 'no');
}

function storeOptions(options: ManualAddOptions = {}): { accountId?: string; storeDir?: string } {
    return { accountId: options.accountId, storeDir: options.storeDir };
}

function currentAppliedRecordCount(options: ManualAddOptions = {}): number {
    try {
        return appliedStore.getAppliedGidCount(undefined, storeOptions(options));
    } catch {
        return 0;
    }
}

/** 成功发出申请后立即记录该 GID（只记 gid、时间、方式），失败不影响发送结果。 */
function rememberApplied(result: ManualAddItemResult, options: ManualAddOptions = {}): void {
    if (!result || result.ok !== true || result.skipped || !(result.gid > 0)) return;
    try {
        appliedStore.recordAppliedGid(undefined, result.gid, result.method, storeOptions(options));
    } catch {
        // 记录失败不影响加好友结果
    }
}

async function previewManualAddFriends(payload: any = {}, options: ManualAddOptions = {}): Promise<any> {
    const mode = normalizeMode(payload?.mode);
    const wx = isWxPlatform(options.platform ?? CONFIG.platform);
    const ignoreApplied = resolveIgnoreApplied(payload, options);
    const rawLines = splitInputLines(payload?.lines ?? payload?.text ?? payload);
    const base = {
        mode,
        platform: wx ? 'wx' : 'qq',
        ignoreApplied,
        appliedBeforeCount: 0,
        skippedAppliedGids: [] as number[],
        appliedRecordCount: currentAppliedRecordCount(options),
        inputLines: rawLines.length,
        validLines: 0,
        invalidLines: 0,
        duplicatesRemoved: 0,
        existingFriendCount: 0,
        pendingCount: 0,
        friendListCount: 0,
        friendListChecked: false,
        pendingItems: [] as PendingItem[],
        skippedExistingGids: [] as number[],
        invalidItems: [] as InvalidItem[],
    };
    if (rawLines.length === 0) {
        return { ok: false, error: '请输入或导入至少一行 GID 或分享链接', ...base };
    }
    if (rawLines.length > MAX_PREVIEW_LINES) {
        return { ok: false, error: `一次最多预览 ${MAX_PREVIEW_LINES} 行（本次 ${rawLines.length} 行）`, ...base };
    }

    const items = parseAndDedupe(rawLines);
    const existing = await loadExistingFriendGids(options.getAllFriendsFn);
    const appliedGids: Set<number> = ignoreApplied ? appliedStore.loadAppliedGids(undefined, storeOptions(options)) : new Set<number>();
    const pendingItems: PendingItem[] = [];
    const skippedExistingGids: number[] = [];
    const skippedAppliedGids: number[] = [];
    const invalidItems: InvalidItem[] = [];
    let validLines = 0;
    for (const parsed of items) {
        const choice = chooseMethod(parsed, mode, wx);
        const gidText = parsed.pureGid || parsed.uid;
        const gid = gidText ? Number(gidText) : 0;
        if (choice.error || gid <= 0) {
            invalidItems.push({ maskedInput: sanitizeInput(parsed), error: choice.error || '未找到有效的 GID / uid', rawInput: parsed.line });
            continue;
        }
        validLines++;
        if (existing.gids.has(gid)) {
            skippedExistingGids.push(gid);
            continue;
        }
        if (ignoreApplied && appliedGids.has(gid)) {
            skippedAppliedGids.push(gid);
            continue;
        }
        pendingItems.push({
            raw: parsed.line,
            maskedInput: sanitizeInput(parsed),
            gid,
            inputType: choice.inputType,
            method: choice.method,
        });
    }
    const result = {
        ok: existing.checked,
        ...(existing.checked ? {} : { error: existing.error || '未能确认当前账号好友列表，已停止过滤' }),
        ...base,
        validLines,
        invalidLines: invalidItems.length,
        duplicatesRemoved: rawLines.length - items.length,
        existingFriendCount: skippedExistingGids.length,
        appliedBeforeCount: skippedAppliedGids.length,
        skippedAppliedGids,
        appliedRecordCount: currentAppliedRecordCount(options),
        pendingCount: pendingItems.length,
        friendListCount: existing.count,
        friendListChecked: existing.checked,
        friendListPartial: existing.partial,
        // 好友列表没确认时不给出待发送列表，避免前端拿去直接发送
        pendingItems: existing.checked ? pendingItems : [],
        skippedExistingGids,
        invalidItems: invalidItems.slice(0, 50),
    };
    log('好友', `手动加好友预览（${mode}）：共 ${result.inputLines} 行，去重 ${result.duplicatesRemoved} 条，有效 ${validLines} 条，无效 ${invalidItems.length} 条，已是好友 ${skippedExistingGids.length} 条，已申请过 ${skippedAppliedGids.length} 条${ignoreApplied ? '' : '（未开启忽略）'}，待发送 ${result.pendingItems.length} 条，好友列表${existing.checked ? `已核对（${existing.count} 位）` : '未能核对'}`, {
        module: 'friend',
        event: '手动加好友预览',
        result: existing.checked ? 'ok' : 'error',
    });
    return result;
}

async function sendApplyFriend(gid: number, applyKey: string): Promise<void> {
    if (!types.ApplyFriendRequest || !types.ApplyFriendReply) {
        throw new Error('ApplyFriend 接口类型未加载');
    }
    const body: Uint8Array = types.ApplyFriendRequest.encode(types.ApplyFriendRequest.create({
        friend_gid: toLong(gid),
        apply_key: applyKey,
        source: toLong(0),
    })).finish();
    const { body: replyBody } = await sendMsgAsync('gamepb.friendpb.FriendService', 'ApplyFriend', body);
    types.ApplyFriendReply.decode(replyBody && replyBody.length ? replyBody : Buffer.alloc(0));
}

/** 分享卡片进入对方农场时抓包确认的 reason / host_type。 */
const ENTER_REASON_SHARE = 5;
const SHARE_HOST_TYPE = 0;

const DAILY_APPLY_LIMIT_CODE = 1005027;
const DAILY_APPLY_LIMIT_TEXT = '今日发出的好友申请已达上限';
const DAILY_APPLY_LIMIT_STOP_REASON = '今日发出的好友申请已达上限（错误码 1005027），已自动停止剩余任务';
const DEFAULT_MIN_LEVEL = 40;
const DEFAULT_MAX_STEAL_RATIO_PERCENT = 50;

function parseBoolFlag(raw: unknown, fallback: boolean): boolean {
    if (raw === undefined || raw === null || raw === '') return fallback;
    if (raw === true || raw === 1) return true;
    if (raw === false || raw === 0) return false;
    const t = String(raw).trim().toLowerCase();
    if (t === 'true' || t === '1' || t === 'on' || t === 'yes') return true;
    if (t === 'false' || t === '0' || t === 'off' || t === 'no') return false;
    return fallback;
}

function parseFilterNumber(raw: unknown, fallback: number): number {
    if (raw === undefined || raw === null || raw === '') return fallback;
    const n = Number(raw);
    return Number.isFinite(n) && n >= 0 ? n : fallback;
}

/** 从请求体解析过滤条件：两个开关默认关闭；数值非法时回落到默认 40 / 50。 */
function resolveManualAddFilter(payload: any): ManualAddFilter {
    const p = payload && typeof payload === 'object' ? payload : {};
    return {
        filterMinLevelEnabled: parseBoolFlag(p.filterMinLevelEnabled, false),
        minLevel: parseFilterNumber(p.minLevel, DEFAULT_MIN_LEVEL),
        filterMaxStealRatioEnabled: parseBoolFlag(p.filterMaxStealRatioEnabled, false),
        maxStealRatioPercent: parseFilterNumber(p.maxStealRatioPercent, DEFAULT_MAX_STEAL_RATIO_PERCENT),
    };
}

function levelFilterActive(filter?: ManualAddFilter | null): boolean {
    return !!filter && filter.filterMinLevelEnabled && filter.minLevel > 0;
}

function ratioFilterActive(filter?: ManualAddFilter | null): boolean {
    return !!filter && filter.filterMaxStealRatioEnabled && filter.maxStealRatioPercent >= 0;
}

function toFiniteNumber(v: any): number {
    if (v === undefined || v === null) return NaN;
    const n = typeof v === 'object' && typeof v.toNumber === 'function' ? v.toNumber() : Number(v);
    return Number.isFinite(n) ? n : NaN;
}

/** 收偷比 = 偷菜 ÷ 收获 × 100%；偷菜为 0 记 0%，收获为 0 且偷菜 > 0 记 Infinity。 */
function computeStealRatioPercent(harvestCount: number, stealCount: number): number {
    const harvest = Math.max(0, Number(harvestCount) || 0);
    const steal = Math.max(0, Number(stealCount) || 0);
    if (steal <= 0) return 0;
    if (harvest <= 0) return Infinity;
    return (steal / harvest) * 100;
}

function formatPercent(v: number): string {
    if (!Number.isFinite(v)) return '∞';
    return String(Math.round(v * 10) / 10);
}

function formatCareerCount(v: number): string {
    const n = Math.max(0, Number(v) || 0);
    if (n >= 10000) return String(Math.round(n / 100) / 100) + '万';
    return String(n);
}

/** ApplyFriend 失败是否为「今日发出的好友申请已达上限」。 */
function isDailyApplyLimitResult(result: ManualAddItemResult): boolean {
    if (!result || result.ok || result.skipped) return false;
    if (Number(result.errorCode) === DAILY_APPLY_LIMIT_CODE) return true;
    const msg = String(result.errorMessage || '') + ' ' + String(result.error || '');
    return msg.includes(DAILY_APPLY_LIMIT_TEXT);
}

async function loadCareerForFilter(gid: number, options: ManualAddOptions): Promise<{ harvest: number; steal: number } | null> {
    try {
        const fn = options.getCareerInfoFn || ((g: number) => require('../career').getCareerInfo(g));
        const career = await fn(gid);
        if (!career || typeof career !== 'object') return null;
        const harvest = toFiniteNumber(career.harvest ?? career.total_harvest_count ?? career.totalHarvestCount);
        const steal = toFiniteNumber(career.steal ?? career.total_steal_count ?? career.totalStealCount);
        if (!Number.isFinite(harvest) || !Number.isFinite(steal)) return null;
        return { harvest, steal };
    } catch {
        return null;
    }
}

/**
 * Enter 进入对方农场 → 取 EnterReply.apply_key → ApplyFriend → finally 里 Leave。
 * 顺序与真实客户端一致：ApplyFriend 在 Leave 之前。
 */
async function enterAndApply(
    gid: number,
    base: ManualAddItemResult,
    enter: () => Promise<any>,
    missingKeyError: string,
    filter?: ManualAddFilter | null,
    options: ManualAddOptions = {},
): Promise<ManualAddItemResult> {
    let enterOk = false;
    try {
        let applyKey = '';
        let enterReply: any = null;
        try {
            const reply = await enter();
            enterReply = reply;
            enterOk = true;
            applyKey = String(reply?.apply_key || reply?.applyKey || '').trim();
        } catch (error: any) {
            return { ...base, ok: false, enterOk: false, applyKeyPrefix: '', applySent: false, ...describeError(error) };
        }

        if (!applyKey) {
            return {
                ...base,
                ok: false,
                enterOk: true,
                applyKeyPrefix: '',
                applySent: false,
                error: missingKeyError,
                enterInfo: describeEnterReply(enterReply),
            };
        }

        const applyKeyPrefix = applyKey.slice(0, 8);
        const notes: string[] = [];
        const info: Partial<ManualAddItemResult> = {};

        // 等级过滤：直接读 EnterReply.basic.level，不额外发请求
        if (levelFilterActive(filter)) {
            const level = toFiniteNumber(enterReply?.basic?.level);
            if (Number.isFinite(level)) {
                info.level = level;
                if (level < filter!.minLevel) {
                    return {
                        ...base,
                        ok: true,
                        skipped: true,
                        skipReason: 'level_below_min',
                        reason: `等级 ${level} < ${filter!.minLevel}`,
                        ...info,
                        enterOk: true,
                        applyKeyPrefix,
                        applySent: false,
                    };
                }
            } else {
                notes.push('未获取到对方等级，已忽略等级限制');
            }
        }

        // 收偷比过滤：等级过滤通过且有凭证后才查生涯，避免无谓请求
        if (ratioFilterActive(filter)) {
            const career = await loadCareerForFilter(gid, options);
            if (!career) {
                notes.push('未获取到生涯数据，已忽略收偷比限制');
            } else {
                const ratio = computeStealRatioPercent(career.harvest, career.steal);
                info.harvestCount = career.harvest;
                info.stealCount = career.steal;
                if (Number.isFinite(ratio)) info.stealRatioPercent = Math.round(ratio * 10) / 10;
                if (ratio > filter!.maxStealRatioPercent) {
                    return {
                        ...base,
                        ok: true,
                        skipped: true,
                        skipReason: 'steal_ratio_above_max',
                        reason: `收偷比 ${formatPercent(ratio)}% > ${formatPercent(filter!.maxStealRatioPercent)}%（收获 ${formatCareerCount(career.harvest)} / 偷菜 ${formatCareerCount(career.steal)}）`,
                        ...info,
                        ...(notes.length ? { filterNote: notes.join('；') } : {}),
                        enterOk: true,
                        applyKeyPrefix,
                        applySent: false,
                    };
                }
            }
        }
        const extra: Partial<ManualAddItemResult> = { ...info, ...(notes.length ? { filterNote: notes.join('；') } : {}) };
        try {
            await sendApplyFriend(gid, applyKey);
            return { ...base, ...extra, ok: true, enterOk: true, applyKeyPrefix, applySent: true };
        } catch (error: any) {
            const failed: ManualAddItemResult = { ...base, ...extra, ok: false, enterOk: true, applyKeyPrefix, applySent: true, ...describeError(error) };
            if (isDailyApplyLimitResult(failed)) failed.dailyLimitReached = true;
            return failed;
        }
    } finally {
        if (enterOk) {
            try {
                await leaveFriendFarm(gid);
            } catch {
                // Leave 失败不影响申请结果。
            }
        }
    }
}

async function applyByGid(gid: number, base: ManualAddItemResult, filter?: ManualAddFilter | null, options: ManualAddOptions = {}): Promise<ManualAddItemResult> {
    return enterAndApply(
        gid,
        base,
        () => enterFriendFarm(gid),
        'Enter 成功但回包没有加好友凭证（apply_key），未发送申请',
        filter,
        options,
    );
}

/** 分享链接：Enter(reason=5, host_type=0, share_key) 取凭证 → ApplyFriend → Leave。不调用 ReportArkClick。 */
async function applyByShareLink(parsed: ParsedLine, base: ManualAddItemResult, filter?: ManualAddFilter | null, options: ManualAddOptions = {}): Promise<ManualAddItemResult> {
    const gid = base.gid;
    return enterAndApply(
        gid,
        base,
        () => enterFriendFarm(gid, {
            reason: ENTER_REASON_SHARE,
            hostType: SHARE_HOST_TYPE,
            ...(parsed.shareKey ? { shareKey: parsed.shareKey } : {}),
        }),
        parsed.shareKey
            ? '通过分享链接进入成功，但回包没有加好友凭证（apply_key），未发送申请'
            : '该分享链接没有 share_key，进入后回包没有加好友凭证（apply_key），未发送申请',
        filter,
        options,
    );
}

async function processItem(parsed: ParsedLine, mode: ManualAddMode, wx: boolean, filter?: ManualAddFilter | null, options: ManualAddOptions = {}): Promise<ManualAddItemResult> {
    const choice = chooseMethod(parsed, mode, wx);
    const gidText = parsed.pureGid || parsed.uid;
    const base: ManualAddItemResult = {
        ok: false,
        input: sanitizeInput(parsed),
        inputType: choice.inputType,
        method: choice.method,
        gid: gidText ? Number(gidText) : 0,
    };
    if (choice.error) return { ...base, error: choice.error };
    if (choice.inputType === 'share_link' && mode !== 'gid') return applyByShareLink(parsed, base, filter, options);
    return applyByGid(base.gid, base, filter, options);
}

function logSummary(mode: ManualAddMode, summary: { total: number; okCount: number; failCount: number; skippedCount: number; results: ManualAddItemResult[] }): void {
    const detail = summary.results.map((r) => {
        const state = r.skipped ? (r.skipReason === 'already_applied' ? '已申请过跳过' : (r.skipReason === 'level_below_min' ? '等级不足跳过' : (r.skipReason === 'steal_ratio_above_max' ? '收偷比超限跳过' : '已是好友跳过'))) : (r.ok ? '成功' : `失败${r.errorCode ? `(${r.errorCode})` : ''}`);
        return `${r.gid || '-'}:${r.method || '未执行'}:${state}`;
    }).join('，');
    log('好友', `手动加好友（${mode}）：共 ${summary.total} 条，成功 ${summary.okCount}，跳过 ${summary.skippedCount}，失败 ${summary.failCount}${detail ? `；${detail}` : ''}`, {
        module: 'friend',
        event: '手动加好友',
        result: summary.failCount === 0 ? 'ok' : 'error',
        mode,
        total: summary.total,
        okCount: summary.okCount,
        skippedCount: summary.skippedCount,
        failCount: summary.failCount,
    });
}

/**
 * 在线手动加好友入口。
 * @param payload { text?: string, lines?: string[], mode?: 'auto'|'share_link'|'gid' }
 */
async function manualAddFriends(payload: any = {}, options: ManualAddOptions = {}): Promise<any> {
    const mode = normalizeMode(payload?.mode);
    const wx = isWxPlatform(options.platform ?? CONFIG.platform);
    const sleepFn = options.sleepFn || sleep;
    const ignoreApplied = resolveIgnoreApplied(payload, options);
    const filter = resolveManualAddFilter(payload);
    const rawLines = splitInputLines(payload?.lines ?? payload?.text ?? payload);
    const empty = { mode, platform: wx ? 'wx' : 'qq', ignoreApplied, appliedBeforeCount: 0, skippedAppliedGids: [] as number[], total: 0, okCount: 0, skippedCount: 0, failCount: 0, results: [] };
    if (rawLines.length === 0) {
        return { ok: false, error: '请输入至少一行 GID 或分享链接', ...empty };
    }
    if (rawLines.length > MAX_LINES_PER_REQUEST) {
        return { ok: false, error: `一次最多处理 ${MAX_LINES_PER_REQUEST} 行（本次 ${rawLines.length} 行）`, ...empty };
    }

    const items = parseAndDedupe(rawLines);
    // 默认总是先比对当前账号好友列表；只有内部 / 单测显式 skipExistingCheck 才跳过。
    const checkExisting = options.skipExistingCheck !== true;
    let existing: ExistingFriendsResult = { checked: false, gids: new Set(), count: 0, partial: false };
    if (checkExisting) {
        existing = await loadExistingFriendGids(options.getAllFriendsFn);
        if (!existing.checked) {
            return {
                ok: false,
                error: `${existing.error || '未能确认当前账号好友列表'}，为避免重复申请，本次未发送任何好友申请`,
                friendListChecked: false,
                ...empty,
                inputLines: rawLines.length,
            };
        }
    }

    const appliedGids: Set<number> = ignoreApplied ? appliedStore.loadAppliedGids(undefined, storeOptions(options)) : new Set<number>();
    const skippedAppliedGids: number[] = [];
    const results: ManualAddItemResult[] = [];
    let sentAny = false;
    let dailyLimitReached = false;
    for (const parsed of items) {
        const gidText = parsed.pureGid || parsed.uid;
        const gid = gidText ? Number(gidText) : 0;
        if (checkExisting && gid > 0 && existing.gids.has(gid)) {
            const choice = chooseMethod(parsed, mode, wx);
            results.push({
                ok: true,
                skipped: true,
                skipReason: 'already_friend',
                input: sanitizeInput(parsed),
                inputType: choice.inputType,
                method: choice.method,
                gid,
            });
            continue;
        }
        if (ignoreApplied && gid > 0 && appliedGids.has(gid)) {
            const choice = chooseMethod(parsed, mode, wx);
            skippedAppliedGids.push(gid);
            results.push({
                ok: true,
                skipped: true,
                skipReason: 'already_applied',
                input: sanitizeInput(parsed),
                inputType: choice.inputType,
                method: choice.method,
                gid,
            });
            continue;
        }
        // 只在真正处理（发出请求或校验失败）的条目之间间隔 2 秒；跳过的已有好友 / 已申请过的条目不等待
        if (sentAny) await sleepFn(ITEM_DELAY_MS);
        const itemResult = withRawInput(await processItem(parsed, mode, wx, filter, options), parsed);
        rememberApplied(itemResult, options);
        results.push(itemResult);
        sentAny = true;
        if (isDailyApplyLimitResult(itemResult)) {
            dailyLimitReached = true;
            break;
        }
    }
    const skippedCount = results.filter(r => r.skipped).length;
    const okCount = results.filter(r => r.ok && !r.skipped).length;
    const failCount = results.filter(r => !r.ok).length;
    const summary = {
        ...filter,
        filteredCount: results.filter(r => r.skipReason === 'level_below_min' || r.skipReason === 'steal_ratio_above_max').length,
        dailyLimitReached,
        ...(dailyLimitReached ? { stopReason: DAILY_APPLY_LIMIT_STOP_REASON } : {}),
        ok: failCount === 0 && (okCount > 0 || skippedCount > 0),
        mode,
        platform: wx ? 'wx' : 'qq',
        inputLines: rawLines.length,
        duplicatesRemoved: rawLines.length - items.length,
        total: results.length,
        okCount,
        skippedCount,
        failCount,
        friendListChecked: checkExisting ? existing.checked : false,
        friendListCount: existing.count,
        ignoreApplied,
        appliedBeforeCount: skippedAppliedGids.length,
        skippedAppliedGids,
        appliedRecordCount: currentAppliedRecordCount(options),
        results,
    };
    logSummary(mode, summary);
    return summary;
}


const MAX_JOB_LINES = 5000;
const MAX_JOB_RESULTS = 5000;
const STOP_CHECK_INTERVAL_MS = 200;

interface PendingJobItem {
    parsed: ParsedLine;
    gid: number;
}

interface ManualAddJob {
    jobId: string;
    running: boolean;
    mode: ManualAddMode;
    platform: 'wx' | 'qq';
    startedAt: number;
    finishedAt: number;
    stopRequested: boolean;
    inputLines: number;
    validLines: number;
    invalidLines: number;
    duplicatesRemoved: number;
    existingFriendCount: number;
    friendListCount: number;
    total: number;
    processed: number;
    okCount: number;
    skippedCount: number;
    failCount: number;
    stopped: boolean;
    done: boolean;
    error: string;
    results: ManualAddItemResult[];
    resultsTruncated: boolean;
    skippedExistingGids: number[];
    ignoreApplied: boolean;
    appliedBeforeCount: number;
    skippedAppliedGids: number[];
    invalidItems: InvalidItem[];
    filterMinLevelEnabled: boolean;
    minLevel: number;
    filterMaxStealRatioEnabled: boolean;
    maxStealRatioPercent: number;
    /** 被等级 / 收偷比过滤跳过的条数 */
    filteredCount: number;
    /** 因今日申请上限（1005027）自动停止 */
    dailyLimitReached: boolean;
    /** 自动停止原因（仅 dailyLimitReached 时有值） */
    stopReason: string;
    /** 因上限自动停止而未处理的剩余条数 */
    unprocessedCount: number;
}

interface JobOptions extends ManualAddOptions {
    /** 实际发出请求之间的间隔，默认 2000ms（单测可调小） */
    delayMs?: number;
}

let currentJob: ManualAddJob | null = null;
let jobStarting = false;
let jobSeq = 0;
/** 当前任务等待间隔用的提前唤醒函数 */
let wakeJobSleep: (() => void) | null = null;

function snapshotJob(): any {
    if (!currentJob) {
        return {
            hasJob: false,
            jobId: '',
            running: false,
            mode: 'auto',
            platform: isWxPlatform(CONFIG.platform) ? 'wx' : 'qq',
            startedAt: 0,
            finishedAt: 0,
            stopRequested: false,
            inputLines: 0,
            validLines: 0,
            invalidLines: 0,
            duplicatesRemoved: 0,
            existingFriendCount: 0,
            friendListCount: 0,
            total: 0,
            processed: 0,
            okCount: 0,
            skippedCount: 0,
            failCount: 0,
            stopped: false,
            done: false,
            error: '',
            results: [],
            resultsTruncated: false,
            skippedExistingGids: [],
            ignoreApplied: true,
            appliedBeforeCount: 0,
            skippedAppliedGids: [],
            invalidItems: [],
            ...resolveManualAddFilter({}),
            filteredCount: 0,
            dailyLimitReached: false,
            stopReason: '',
            unprocessedCount: 0,
            appliedRecordCount: currentAppliedRecordCount(),
        };
    }
    return {
        hasJob: true,
        ...currentJob,
        appliedRecordCount: currentAppliedRecordCount(),
        results: currentJob.results.map(r => ({ ...r })),
        skippedExistingGids: currentJob.skippedExistingGids.slice(),
        skippedAppliedGids: (currentJob.skippedAppliedGids || []).slice(),
        invalidItems: currentJob.invalidItems.map(i => ({ ...i })),
    };
}

function pushJobResult(job: ManualAddJob, result: ManualAddItemResult): void {
    job.results.push(result);
    if (job.results.length > MAX_JOB_RESULTS) {
        job.results.splice(0, job.results.length - MAX_JOB_RESULTS);
        job.resultsTruncated = true;
    }
}

function jobLogSummary(job: ManualAddJob, phase: string): void {
    log('好友', '手动加好友后台任务（' + job.mode + '）' + phase + '：待发送 ' + job.total + ' 条，已处理 ' + job.processed + ' 条，成功 ' + job.okCount + '，已是好友跳过 ' + job.skippedCount + '，失败 ' + job.failCount + (job.invalidLines ? '，无效 ' + job.invalidLines + ' 条' : '') + (job.error ? '；' + job.error : ''), {
        module: 'friend',
        event: '手动加好友后台任务',
        result: job.error || job.failCount > 0 ? 'error' : 'ok',
        jobId: job.jobId,
        total: job.total,
        processed: job.processed,
        okCount: job.okCount,
        skippedCount: job.skippedCount,
        failCount: job.failCount,
    });
}

function finishJob(job: ManualAddJob, phase: string): void {
    if (job.done) return;
    job.running = false;
    job.done = true;
    job.finishedAt = Date.now();
    jobLogSummary(job, phase);
}

/** 可被停止请求提前唤醒的等待。 */
function jobDelay(job: ManualAddJob, ms: number, sleepFn?: (ms: number) => Promise<void>): Promise<void> {
    if (ms <= 0 || job.stopRequested) return Promise.resolve();
    if (sleepFn) {
        return Promise.resolve().then(() => sleepFn(ms)).catch(() => undefined);
    }
    return new Promise<void>((resolve) => {
        let timer: NodeJS.Timeout | null = null;
        let checker: NodeJS.Timeout | null = null;
        const done = () => {
            if (timer) clearTimeout(timer);
            if (checker) clearInterval(checker);
            if (wakeJobSleep === done) wakeJobSleep = null;
            resolve();
        };
        timer = setTimeout(done, ms);
        checker = setInterval(() => { if (job.stopRequested) done(); }, STOP_CHECK_INTERVAL_MS);
        wakeJobSleep = done;
    });
}

async function runJobLoop(job: ManualAddJob, pending: PendingJobItem[], wx: boolean, delayMs: number, sleepFn?: (ms: number) => Promise<void>, options: ManualAddOptions = {}, filter?: ManualAddFilter | null): Promise<void> {
    try {
        for (let i = 0; i < pending.length; i++) {
            if (job.stopRequested) break;
            if (i > 0) {
                await jobDelay(job, delayMs, sleepFn);
                if (job.stopRequested) break;
            }
            const item = pending[i];
            let result: ManualAddItemResult;
            try {
                result = await processItem(item.parsed, job.mode, wx, filter, options);
            } catch (error: any) {
                const choice = chooseMethod(item.parsed, job.mode, wx);
                result = {
                    ok: false,
                    input: sanitizeInput(item.parsed),
                    inputType: choice.inputType,
                    method: choice.method,
                    gid: item.gid,
                    ...describeError(error),
                };
            }
            rememberApplied(result, options);
            pushJobResult(job, withRawInput(result, item.parsed));
            job.processed++;
            if (result.skipped) {
                job.skippedCount++;
                if (result.skipReason === 'level_below_min' || result.skipReason === 'steal_ratio_above_max') job.filteredCount++;
            }
            else if (result.ok) job.okCount++;
            else job.failCount++;
            if (isDailyApplyLimitResult(result) && i < pending.length) {
                // 今日申请已达上限：当前条目不记入已申请记录（失败本就不记录），剩余条目不再执行
                job.dailyLimitReached = true;
                job.stopReason = DAILY_APPLY_LIMIT_STOP_REASON;
                job.unprocessedCount = pending.length - (i + 1);
                break;
            }
        }
        if (job.dailyLimitReached) {
            finishJob(job, '已达上限自动停止');
            return;
        }
        if (job.stopRequested && job.processed < job.total) {
            job.stopped = true;
            finishJob(job, '已停止');
        } else {
            if (job.stopRequested) job.stopped = true;
            finishJob(job, job.stopped ? '已停止' : '已完成');
        }
    } catch (error: any) {
        job.error = '后台任务异常：' + String(error?.message || error || '未知错误');
        finishJob(job, '异常结束');
    }
}

/**
 * 启动后台异步加好友任务：解析、去重、过滤当前账号已是好友的 GID 后，立即返回任务快照，
 * 剩余条目在账号工作进程内按间隔逐条发送，关闭网页或切换菜单都不会中断。
 * @param payload { text?: string, lines?: string[], mode?: 'auto'|'share_link'|'gid' }，最多 5000 行
 */
async function startManualAddFriendsJob(payload: any = {}, options: JobOptions = {}): Promise<any> {
    const runningError = () => ({
        ok: false,
        code: 'JOB_RUNNING',
        error: '当前已有加好友后台任务正在执行，请等待完成或先停止',
        job: snapshotJob(),
    });
    if (currentJob?.running || jobStarting) return runningError();
    jobStarting = true;
    try {
        const mode = normalizeMode(payload?.mode);
        const wx = isWxPlatform(options.platform ?? CONFIG.platform);
        const ignoreApplied = resolveIgnoreApplied(payload, options);
        const filter = resolveManualAddFilter(payload);
        const rawLines = splitInputLines(payload?.lines ?? payload?.text ?? payload);
        if (rawLines.length === 0) {
            return { ok: false, code: 'INVALID_INPUT', error: '请输入或导入至少一行 GID 或分享链接', job: snapshotJob() };
        }
        if (rawLines.length > MAX_JOB_LINES) {
            return { ok: false, code: 'INVALID_INPUT', error: '一次最多处理 ' + MAX_JOB_LINES + ' 行（本次 ' + rawLines.length + ' 行）', job: snapshotJob() };
        }

        const items = parseAndDedupe(rawLines);
        const existing = await loadExistingFriendGids(options.getAllFriendsFn);
        if (!existing.checked) {
            return {
                ok: false,
                code: 'FRIEND_LIST_UNAVAILABLE',
                error: (existing.error || '未能确认当前账号好友列表') + '，为避免重复申请，未启动后台任务',
                job: snapshotJob(),
            };
        }

        const appliedGids: Set<number> = ignoreApplied ? appliedStore.loadAppliedGids(undefined, storeOptions(options)) : new Set<number>();
        const pending: PendingJobItem[] = [];
        const skippedExistingGids: number[] = [];
        const skippedAppliedGids: number[] = [];
        const invalidItems: InvalidItem[] = [];
        let validLines = 0;
        for (const parsed of items) {
            const choice = chooseMethod(parsed, mode, wx);
            const gidText = parsed.pureGid || parsed.uid;
            const gid = gidText ? Number(gidText) : 0;
            if (choice.error || gid <= 0) {
                invalidItems.push({ maskedInput: sanitizeInput(parsed), error: choice.error || '未找到有效的 GID / uid', rawInput: parsed.line });
                continue;
            }
            validLines++;
            if (existing.gids.has(gid)) {
                skippedExistingGids.push(gid);
                continue;
            }
            if (ignoreApplied && appliedGids.has(gid)) {
                skippedAppliedGids.push(gid);
                continue;
            }
            pending.push({ parsed, gid });
        }

        jobSeq++;
        const now = Date.now();
        const job: ManualAddJob = {
            jobId: 'manual-add-' + now + '-' + jobSeq,
            running: pending.length > 0,
            mode,
            platform: wx ? 'wx' : 'qq',
            startedAt: now,
            finishedAt: 0,
            stopRequested: false,
            inputLines: rawLines.length,
            validLines,
            invalidLines: invalidItems.length,
            duplicatesRemoved: rawLines.length - items.length,
            existingFriendCount: skippedExistingGids.length,
            friendListCount: existing.count,
            total: pending.length,
            processed: 0,
            okCount: 0,
            skippedCount: skippedExistingGids.length + skippedAppliedGids.length,
            failCount: 0,
            stopped: false,
            done: pending.length === 0,
            error: '',
            results: [],
            resultsTruncated: false,
            skippedExistingGids,
            ignoreApplied,
            appliedBeforeCount: skippedAppliedGids.length,
            skippedAppliedGids,
            invalidItems: invalidItems.slice(0, 50),
            ...filter,
            filteredCount: 0,
            dailyLimitReached: false,
            stopReason: '',
            unprocessedCount: 0,
        };
        currentJob = job;

        if (pending.length === 0) {
            job.finishedAt = now;
            jobLogSummary(job, '无需发送');
            return { ok: true, ...snapshotJob() };
        }

        const delayRaw = Number(options.delayMs);
        const delayMs = options.delayMs !== undefined && Number.isFinite(delayRaw) && delayRaw >= 0 ? delayRaw : ITEM_DELAY_MS;
        jobLogSummary(job, '已启动');
        // 脱离当前请求异步执行；runJobLoop 内部已兜底捕获异常
        setImmediate(() => {
            void runJobLoop(job, pending, wx, delayMs, options.sleepFn, options, filter).catch((error: any) => {
                job.error = '后台任务异常：' + String(error?.message || error || '未知错误');
                finishJob(job, '异常结束');
            });
        });
        return { ok: true, ...snapshotJob() };
    } finally {
        jobStarting = false;
    }
}

/** 查询当前账号后台加好友任务状态（只读副本）。 */
function getManualAddFriendsJobStatus(): any {
    return snapshotJob();
}

/** 请求停止后台加好友任务：当前条目处理完后停止，等待间隔中会提前唤醒。 */
function stopManualAddFriendsJob(reason?: string): any {
    const job = currentJob;
    if (job && job.running && !job.stopRequested) {
        job.stopRequested = true;
        if (wakeJobSleep) wakeJobSleep();
        log('好友', '手动加好友后台任务收到停止请求' + (reason ? '（' + reason + '）' : '') + '：已处理 ' + job.processed + ' / ' + job.total, {
            module: 'friend',
            event: '手动加好友后台任务',
            result: 'ok',
            jobId: job.jobId,
        });
    }
    return snapshotJob();
}

/**
 * 清空本次运行的后台加好友任务日志/结果（仅清内存中的任务快照，不影响「已申请过」记录）。
 * 任务仍在运行（或正在启动）时拒绝清空。
 */
function clearManualAddFriendsJob(): any {
    if (currentJob?.running || jobStarting) {
        throw Object.assign(new Error('批量加好友任务正在运行中，请先停止后再清空日志'), { code: 'JOB_RUNNING' });
    }
    const prev = currentJob;
    currentJob = null;
    if (prev) {
        log('好友', '手动加好友：已清空本次运行的任务日志与结果', {
            module: 'friend',
            event: '手动加好友清空任务日志',
            result: 'ok',
            jobId: prev.jobId,
        });
    }
    return {
        ok: true,
        cleared: true,
        hadJob: Boolean(prev),
        job: null,
        appliedRecordCount: currentAppliedRecordCount(),
    };
}

module.exports = {
    MAX_LINES_PER_REQUEST,
    MAX_PREVIEW_LINES,
    ITEM_DELAY_MS,
    normalizeMode,
    splitInputLines,
    parseLine,
    parseAndDedupe,
    chooseMethod,
    sanitizeInput,
    manualAddFriends,
    previewManualAddFriends,
    loadExistingFriendGids,
    MAX_JOB_LINES,
    startManualAddFriendsJob,
    getManualAddFriendsJobStatus,
    stopManualAddFriendsJob,
    clearManualAddFriendsJob,
    clearManualAddAppliedHistory,
    loadAppliedGids: (accountId?: string, options?: ManualAddOptions) => appliedStore.loadAppliedGids(accountId, options || {}),
    recordAppliedGid: (accountId: string | undefined, gid: number, method: string, options?: ManualAddOptions) => appliedStore.recordAppliedGid(accountId, gid, method, options || {}),
    clearAppliedGids: (accountId?: string, options?: ManualAddOptions) => appliedStore.clearAppliedGids(accountId, options || {}),
    getAppliedGidCount: (accountId?: string, options?: ManualAddOptions) => appliedStore.getAppliedGidCount(accountId, options || {}),
    resolveIgnoreApplied,
    resolveManualAddFilter,
    computeStealRatioPercent,
    DAILY_APPLY_LIMIT_CODE,
    DAILY_APPLY_LIMIT_STOP_REASON,
};

/** 清空当前账号的「已申请过」记录。 */
function clearManualAddAppliedHistory(options: ManualAddOptions = {}): any {
    try {
        const clearedCount = appliedStore.clearAppliedGids(undefined, storeOptions(options));
        log('好友', '手动加好友：已清空当前账号的已申请记录（' + clearedCount + ' 条）', {
            module: 'friend',
            event: '手动加好友清空已申请记录',
            result: 'ok',
        });
        return { ok: true, clearedCount, appliedRecordCount: currentAppliedRecordCount(options) };
    } catch (error: any) {
        return { ok: false, error: '清空已申请记录失败：' + String(error?.message || error || '未知错误'), appliedRecordCount: currentAppliedRecordCount(options) };
    }
}
