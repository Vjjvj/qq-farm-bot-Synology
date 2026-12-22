export {};
/**
 * 飞牛版手动加好友：按账号持久化记录「已成功发出过申请」的 GID。
 *
 * - 每个账号单独一个文件：<dataDir>/fnos-manual-friend-applied/<sanitizedAccountId>.json
 *   （数据目录规则与 runtime/fnos-today-delta.ts 一致：FARM_DATA_DIR > QQ_FARM_DATA_DIR / getDataDir()）。
 * - 只保存 { version: 1, updatedAt, records: { [gid]: { appliedAt, method } } }，
 *   绝不保存 openid、share_key 或原始分享链接。
 * - 账号之间严格隔离：文件名由 accountId 决定，缓存也按文件路径区分，绝不跨账号共用。
 */
const fs = require('node:fs');
const path = require('node:path');

interface AppliedRecord { appliedAt: number; method: string }
interface AppliedStore { version: 1; updatedAt: number; records: Record<string, AppliedRecord> }

interface AppliedStoreOptions {
    accountId?: string;
    /** 直接指定存放目录（单测隔离用）；不传时使用 <dataDir>/fnos-manual-friend-applied */
    storeDir?: string;
}

const STORE_SUBDIR = 'fnos-manual-friend-applied';
const cache = new Map<string, AppliedStore>();

function safeAccountId(accountId: unknown): string {
    return String(accountId ?? '').replace(/[^\w-]/g, '_').slice(0, 64);
}

/** 当前账号：优先显式传入，其次账号工作进程环境变量 FARM_ACCOUNT_ID。 */
function resolveAccountId(options: AppliedStoreOptions = {}): string {
    const explicit = options.accountId !== undefined && options.accountId !== null ? String(options.accountId).trim() : '';
    return explicit || String(process.env.FARM_ACCOUNT_ID || '').trim();
}

function baseDir(options: AppliedStoreOptions = {}): string {
    if (options.storeDir) return options.storeDir;
    const { getDataDir } = require('../../config/runtime-paths');
    return path.join(process.env.FARM_DATA_DIR || getDataDir(), STORE_SUBDIR);
}

/** 账号文件路径；没有账号标识时返回空串（不读写任何文件，避免落到共享文件）。 */
function storeFile(options: AppliedStoreOptions = {}): string {
    const id = safeAccountId(resolveAccountId(options));
    if (!id) return '';
    return path.join(baseDir(options), `${id}.json`);
}

function emptyStore(): AppliedStore {
    return { version: 1, updatedAt: 0, records: {} };
}

function readStore(file: string): AppliedStore {
    const cached = cache.get(file);
    if (cached) return cached;
    const store = emptyStore();
    try {
        const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
        const records = parsed && typeof parsed === 'object' ? parsed.records : null;
        if (records && typeof records === 'object') {
            for (const [gid, v] of Object.entries<any>(records)) {
                if (!/^\d{1,18}$/.test(gid) || Number(gid) <= 0) continue;
                store.records[gid] = {
                    appliedAt: Number(v?.appliedAt) || 0,
                    method: typeof v?.method === 'string' ? v.method.slice(0, 32) : '',
                };
            }
            store.updatedAt = Number(parsed.updatedAt) || 0;
        }
    } catch {
        // 文件不存在或损坏时按空记录处理
    }
    cache.set(file, store);
    return store;
}

function writeStore(file: string, store: AppliedStore): void {
    const { writeTextFileAtomic } = require('../json-db');
    writeTextFileAtomic(file, JSON.stringify({ version: 1, updatedAt: store.updatedAt, records: store.records }));
}

/** 读取当前账号已申请过的 GID 集合。 */
function loadAppliedGids(accountId?: string, options: AppliedStoreOptions = {}): Set<number> {
    const file = storeFile({ ...options, accountId: accountId ?? options.accountId });
    const out = new Set<number>();
    if (!file) return out;
    for (const gid of Object.keys(readStore(file).records)) out.add(Number(gid));
    return out;
}

/** 记录一次成功发出的申请并立即落盘。返回是否写入成功。 */
function recordAppliedGid(accountId: string | undefined, gid: number, method: string, options: AppliedStoreOptions = {}): boolean {
    const n = Number(gid);
    if (!Number.isFinite(n) || n <= 0) return false;
    const file = storeFile({ ...options, accountId: accountId ?? options.accountId });
    if (!file) return false;
    const prev = readStore(file);
    const next: AppliedStore = {
        version: 1,
        updatedAt: Date.now(),
        records: { ...prev.records, [String(Math.trunc(n))]: { appliedAt: Date.now(), method: String(method || '').slice(0, 32) } },
    };
    try {
        writeStore(file, next);
        cache.set(file, next);
        return true;
    } catch {
        return false;
    }
}

/** 清空当前账号的已申请记录，返回清掉的条数。 */
function clearAppliedGids(accountId?: string, options: AppliedStoreOptions = {}): number {
    const file = storeFile({ ...options, accountId: accountId ?? options.accountId });
    if (!file) return 0;
    const count = Object.keys(readStore(file).records).length;
    const next = { ...emptyStore(), updatedAt: Date.now() };
    try {
        if (fs.existsSync(file) || count > 0) writeStore(file, next);
        cache.set(file, next);
    } catch {
        cache.delete(file);
    }
    return count;
}

function getAppliedGidCount(accountId?: string, options: AppliedStoreOptions = {}): number {
    return loadAppliedGids(accountId, options).size;
}

module.exports = {
    STORE_SUBDIR,
    resolveAccountId,
    storeFile,
    loadAppliedGids,
    recordAppliedGid,
    clearAppliedGids,
    getAppliedGidCount,
};
