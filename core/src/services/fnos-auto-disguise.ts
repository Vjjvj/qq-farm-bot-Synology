export {};
/**
 * 每小时随机更换头像与昵称（按好友等级与收偷比筛选）
 *
 * 规则：
 * - 从当前账号的好友列表中随机抽取：
 *   1. 等级 >= minLevel（默认 50）
 *   2. 生涯收偷比（偷菜 ÷ 收获 × 100%）<= maxStealRatioPercent（默认 20%，且收获 > 0）
 *   3. 具有非空昵称与有效 http(s) 头像 URL
 * - 通过 gamepb.userpb.UserService.SetDisplayInfo 提交新昵称与头像，并立即更新 worker 实时 userState（概览页实时显示）。
 * - 账号列表 / 侧栏账号选择器保留用户自己配置的头像与名称（worker-manager 在本开关开启时不回写覆盖 accounts.json）。
 */

export interface FnosAutoDisguiseConfig {
    enabled: boolean;
    intervalMinutes: number;
    minLevel: number;
    maxStealRatioPercent: number;
}

export const DEFAULT_FNOS_AUTO_DISGUISE: FnosAutoDisguiseConfig = {
    enabled: false,
    intervalMinutes: 60,
    minLevel: 50,
    maxStealRatioPercent: 20,
};

const POLL_TICK_MS = 5 * 60 * 1000;
const FIRST_TICK_DELAY_MS = 45 * 1000;
const RETRY_COOLDOWN_MS = 10 * 60 * 1000;
const MAX_CAREER_PROBES = 25;
const PROBE_DELAY_MS = 120;

const rt = {
    lastChangedAt: 0,
    nextTryAt: 0,
    lastTargetGid: 0,
    lastLog: '',
};

let activeScheduler: any = null;
let activeTick: (() => Promise<any>) | null = null;
let runningPromise: Promise<any> | null = null;

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
    const n = Number(value);
    if (!Number.isFinite(n)) return fallback;
    return Math.max(min, Math.min(max, Math.round(n)));
}

function clampFloat(value: unknown, min: number, max: number, fallback: number): number {
    const n = Number(value);
    if (!Number.isFinite(n)) return fallback;
    return Math.max(min, Math.min(max, Math.round(n * 10) / 10));
}

function normalizeFnosAutoDisguise(input: unknown, fallback: FnosAutoDisguiseConfig = DEFAULT_FNOS_AUTO_DISGUISE): FnosAutoDisguiseConfig {
    const src = (input && typeof input === 'object') ? input as Record<string, any> : {};
    const base = fallback || DEFAULT_FNOS_AUTO_DISGUISE;
    return {
        enabled: src.enabled !== undefined ? !!src.enabled : !!base.enabled,
        intervalMinutes: src.intervalMinutes !== undefined ? clampInt(src.intervalMinutes, 10, 10080, base.intervalMinutes) : base.intervalMinutes,
        minLevel: src.minLevel !== undefined ? clampInt(src.minLevel, 1, 300, base.minLevel) : base.minLevel,
        maxStealRatioPercent: src.maxStealRatioPercent !== undefined ? clampFloat(src.maxStealRatioPercent, 0, 1000, base.maxStealRatioPercent) : base.maxStealRatioPercent,
    };
}

function readConfig(accountId?: string): FnosAutoDisguiseConfig {
    try {
        const store = require('../models/store');
        const snap = store.getConfigSnapshot(accountId) || {};
        return normalizeFnosAutoDisguise(snap.fnosAutoDisguise);
    } catch {
        return { ...DEFAULT_FNOS_AUTO_DISGUISE };
    }
}

function computeStealRatioPercent(harvest: number, steal: number): number {
    if (harvest <= 0) return steal > 0 ? Infinity : 0;
    return (steal / harvest) * 100;
}

function shuffle<T>(list: T[]): T[] {
    const arr = [...list];
    for (let i = arr.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [arr[i], arr[j]] = [arr[j], arr[i]];
    }
    return arr;
}

function sleep(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
}

function filterFriendCandidates(
    rawFriends: any[],
    selfGid: number,
    minLevel: number,
    currentName: string,
    currentAvatar: string,
) {
    const { toNum } = require('../utils/utils');
    const seen = new Set<number>();
    const all: Array<{ gid: number; level: number; name: string; avatarUrl: string }> = [];
    for (const f of Array.isArray(rawFriends) ? rawFriends : []) {
        const gid = toNum(f?.gid);
        if (!gid || gid === selfGid || seen.has(gid)) continue;
        seen.add(gid);
        const level = toNum(f?.level);
        if (level < minLevel) continue;
        const name = String(f?.name || '').trim();
        const avatarUrl = String(f?.avatar_url || f?.avatarUrl || '').trim();
        if (!name || !/^https?:\/\//i.test(avatarUrl)) continue;
        all.push({ gid, level, name, avatarUrl });
    }
    // 优先抽取与当前显示资料不同的好友，避免连续抽到同一个
    const distinct = all.filter(c => !(c.name === currentName && c.avatarUrl === currentAvatar));
    return shuffle(distinct.length > 0 ? distinct : all);
}

async function applyDisplayInfo(name: string, avatarUrl: string): Promise<{ name: string; avatarUrl: string }> {
    const { sendMsgAsync, getUserState } = require('../utils/network');
    const { types } = require('../utils/proto');
    const body = Buffer.from(types.SetDisplayInfoRequest.encode(types.SetDisplayInfoRequest.create({
        name,
        avatar_url: avatarUrl,
    })).finish());
    const { body: replyBody } = await sendMsgAsync('gamepb.userpb.UserService', 'SetDisplayInfo', body, 10000);
    const reply = types.SetDisplayInfoReply.decode(replyBody);
    const appliedName = String(reply?.name || name).trim() || name;
    const appliedAvatar = String(reply?.avatar_url || avatarUrl).trim() || avatarUrl;

    const userState = getUserState();
    if (userState) {
        userState.name = appliedName;
        userState.avatarUrl = appliedAvatar;
    }
    try {
        require('./status').updateStatusFromLogin({
            name: appliedName,
            avatarUrl: appliedAvatar,
            level: userState?.level,
            gold: userState?.gold,
            exp: userState?.exp,
            coupon: userState?.coupon,
        });
    } catch { /* ignore */ }
    try {
        require('../utils/network').networkEvents?.emit?.('displayInfoChanged');
    } catch { /* ignore */ }
    return { name: appliedName, avatarUrl: appliedAvatar };
}

function log(message: string, meta: Record<string, any>, warn = false): void {
    try {
        const u = require('../utils/utils');
        (warn ? u.logWarn : u.log)('系统', message, { module: 'system', event: '随机换装', ...meta });
    } catch { /* ignore */ }
}

async function executeDisguise(cfg: FnosAutoDisguiseConfig, source: 'auto' | 'manual'): Promise<{
    ok: boolean;
    changed: boolean;
    name?: string;
    avatarUrl?: string;
    level?: number;
    ratioPercent?: number;
    message: string;
}> {
    const { getAllFriends } = require('./friend/api');
    const { getCareerInfoOrNull } = require('./career');
    const { getUserState } = require('../utils/network');

    const userState = getUserState() || {};
    const selfGid = Number(userState.gid) || 0;
    const currentName = String(userState.name || '').trim();
    const currentAvatar = String(userState.avatarUrl || '').trim();

    const reply = await getAllFriends(false, source === 'manual' ? 'normal' : 'low');
    const rawFriends = Array.isArray(reply?.game_friends) ? reply.game_friends : [];
    const candidates = filterFriendCandidates(rawFriends, selfGid, cfg.minLevel, currentName, currentAvatar);

    if (candidates.length === 0) {
        return {
            ok: false,
            changed: false,
            message: `好友列表中没有满足「等级 ≥ ${cfg.minLevel} 且有头像和昵称」的候选人`,
        };
    }

    let picked: { gid: number; level: number; name: string; avatarUrl: string; ratioPercent: number } | null = null;
    const probeLimit = Math.min(candidates.length, MAX_CAREER_PROBES);
    for (let i = 0; i < probeLimit; i++) {
        const cand = candidates[i];
        if (i > 0) await sleep(PROBE_DELAY_MS);
        const career = await getCareerInfoOrNull(cand.gid);
        if (!career || career.harvest <= 0) continue;
        const ratioPercent = computeStealRatioPercent(career.harvest, career.steal);
        if (ratioPercent <= cfg.maxStealRatioPercent) {
            picked = { ...cand, ratioPercent };
            break;
        }
    }

    if (!picked) {
        return {
            ok: false,
            changed: false,
            message: `已随机抽检 ${probeLimit} 位 ${cfg.minLevel} 级以上好友，暂未找到收偷比 ≤ ${cfg.maxStealRatioPercent}% 的目标`,
        };
    }

    const applied = await applyDisplayInfo(picked.name, picked.avatarUrl);
    rt.lastChangedAt = Date.now();
    rt.lastTargetGid = picked.gid;
    rt.lastLog = '';
    const ratioText = `${picked.ratioPercent.toFixed(1)}%`;
    log(`已随机更换显示资料（目标 Lv.${picked.level}，收偷比 ${ratioText}）`, {
        result: 'ok',
        source,
        level: picked.level,
        ratioPercent: Number(picked.ratioPercent.toFixed(1)),
    });
    return {
        ok: true,
        changed: true,
        name: applied.name,
        avatarUrl: applied.avatarUrl,
        level: picked.level,
        ratioPercent: Number(picked.ratioPercent.toFixed(1)),
        message: `已更换为随机好友资料（Lv.${picked.level}，收偷比 ${ratioText}）`,
    };
}

async function runFnosAutoDisguiseTick(nowMs: number = Date.now(), options: { force?: boolean } = {}): Promise<boolean> {
    const cfg = readConfig();
    if (!cfg.enabled) return false;
    const intervalMs = cfg.intervalMinutes * 60 * 1000;
    if (!options.force) {
        if (nowMs < rt.nextTryAt) return false;
        if (rt.lastChangedAt > 0 && nowMs - rt.lastChangedAt < intervalMs) return false;
    }
    if (runningPromise) return false;

    const task = executeDisguise(cfg, 'auto');
    runningPromise = task;
    try {
        const res = await task;
        if (!res.ok) {
            rt.nextTryAt = nowMs + RETRY_COOLDOWN_MS;
            if (rt.lastLog !== res.message) {
                rt.lastLog = res.message;
                log(`随机更换资料跳过：${res.message}`, { result: 'skip' }, true);
            }
            return false;
        }
        return true;
    } catch (e: any) {
        rt.nextTryAt = nowMs + RETRY_COOLDOWN_MS;
        const msg = String(e?.message || e);
        if (rt.lastLog !== msg) {
            rt.lastLog = msg;
            log(`随机更换资料失败：${msg}，10 分钟后再试`, { result: 'error' }, true);
        }
        return false;
    } finally {
        if (runningPromise === task) runningPromise = null;
    }
}

async function runFnosAutoDisguiseManual() {
    if (runningPromise) {
        return { ok: false, changed: false, message: '正在执行随机更换，请稍候' };
    }
    const cfg = readConfig();
    const task = executeDisguise(cfg, 'manual');
    runningPromise = task;
    try {
        return await task;
    } finally {
        if (runningPromise === task) runningPromise = null;
    }
}

function startFnosAutoDisguise(scheduler: any, runExclusive: (name: string, fn: () => Promise<any>) => Promise<any>): void {
    rt.nextTryAt = 0;
    rt.lastLog = '';
    const quietIdle = () => {
        try { return !!require('./fnos-quiet-priority').isFnosIdleActive(); } catch { return false; }
    };
    const miscWait = () => {
        try { return !!require('./fnos-timetable').miscShouldWait(); } catch { return false; }
    };
    const tick = () => {
        if (quietIdle()) return Promise.resolve(null);
        if (miscWait()) {
            scheduler.setTimeoutTask('fnos_disguise_misc_retry', 30_000, tick);
            return Promise.resolve(null);
        }
        return runExclusive('fnos_auto_disguise', () => runFnosAutoDisguiseTick()).catch(() => null);
    };
    activeScheduler = scheduler;
    activeTick = tick;
    scheduler.setTimeoutTask('fnos_disguise_first', FIRST_TICK_DELAY_MS, tick);
    scheduler.setIntervalTask('fnos_disguise', POLL_TICK_MS, tick);
}

function onFnosAutoDisguiseConfigChanged(): void {
    rt.nextTryAt = 0;
    rt.lastLog = '';
    if (activeScheduler && activeTick) {
        try { activeScheduler.setTimeoutTask('fnos_disguise_first', 5_000, activeTick); } catch { /* ignore */ }
    }
}

module.exports = {
    DEFAULT_FNOS_AUTO_DISGUISE,
    normalizeFnosAutoDisguise,
    startFnosAutoDisguise,
    runFnosAutoDisguiseTick,
    runFnosAutoDisguiseManual,
    onFnosAutoDisguiseConfigChanged,
    _internal: {
        computeStealRatioPercent,
        filterFriendCandidates,
        rt,
    },
};
