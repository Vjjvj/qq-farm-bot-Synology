// 2026-12-22 「今日农场 / 今日牧场」每日净增减：经验、资产、库存。
// 每个账号每个指标记一份 { date, baseline, current }：当天第一次读到真实数值时 baseline = current（增减为 0），
// 之后 delta = current - baseline；跨天（与每日统计同一个日期键，默认北京时间）后第一次读数重新作为基准。
// 按账号持久化到 data/fnos-today-delta/<账号>.json，重启 / 刷新页面不会丢当天的基准。
// 没加载到的数值（null / undefined / 非数字 / 未连接 / 背包或牧场未读取）一律忽略，不会把基准写成 0。
export {};
const fs = require('node:fs');
const path = require('node:path');

type Unit = 'count' | 'hours';
interface Def { key: string, label: string, unit: Unit, imageId?: number }

// 指标定义：农场 / 牧场各自按首页「资产」「库存」里显示的项目列出；点券、金豆豆两边共用同一个指标。
const FARM_EXP: Def = { key: 'farmExp', label: '经验', unit: 'count' };
const RANCH_EXP: Def = { key: 'ranchExp', label: '经验', unit: 'count' };
const FARM_ASSETS: Def[] = [
    { key: 'gold', label: '金币', unit: 'count' },
    { key: 'coupon', label: '点券', unit: 'count' },
    { key: 'goldBean', label: '金豆豆', unit: 'count' },
    { key: 'diamond', label: '钻石', unit: 'count' },
];
const RANCH_ASSETS: Def[] = [
    { key: '1007', label: '金券', unit: 'count', imageId: 1007 },
    { key: 'coupon', label: '点券', unit: 'count', imageId: 1002 },
    { key: 'goldBean', label: '金豆豆', unit: 'count', imageId: 1005 },
    { key: '1008', label: '松果', unit: 'count', imageId: 1008 },
];
// 化肥桶、罐头按秒存，显示成小时
const FARM_STOCK: Def[] = [
    { key: 'f1011', label: '普通化肥', unit: 'hours' },
    { key: 'f1012', label: '有机化肥', unit: 'hours' },
    { key: 'f3001', label: '普通收藏点', unit: 'count' },
    { key: 'f3002', label: '典藏收藏点', unit: 'count' },
];
const RANCH_STOCK: Def[] = [
    { key: 'r7001', label: '牧草', unit: 'count', imageId: 7001 },
    { key: 'r7002', label: '便便', unit: 'count', imageId: 7002 },
    { key: 'r7003', label: '普通罐头', unit: 'hours', imageId: 80021 },
    { key: 'r7004', label: '有机罐头', unit: 'hours', imageId: 80031 },
];

function safeAccountId(accountId: unknown): string {
    return String(accountId || '').replace(/[^\w-]/g, '_').slice(0, 64);
}

/** 只接受真实的有限数字（含数字字符串）；null / undefined / '' / NaN 视为未加载。 */
function loadedNumber(value: unknown): number | null {
    if (value === null || value === undefined || typeof value === 'boolean') return null;
    if (typeof value === 'string' && !value.trim()) return null;
    if (typeof value !== 'number' && typeof value !== 'string' && typeof value !== 'bigint') return null;
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
}

function defaultDateKey(): string {
    try {
        return require('../utils/utils').getSystemDateKey();
    } catch {
        return new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10);
    }
}

type Entry = { date: string, baseline: number, current: number };

function createTodayDeltaTracker(options: { dir?: string | (() => string), dateKey?: () => string } = {}) {
    const dateKey = typeof options.dateKey === 'function' ? options.dateKey : defaultDateKey;
    const mem = new Map<string, Record<string, Entry>>();

    function baseDir(): string {
        const d = typeof options.dir === 'function' ? options.dir() : options.dir;
        if (d) return d;
        const { getDataDir } = require('../config/runtime-paths');
        return path.join(process.env.FARM_DATA_DIR || getDataDir(), 'fnos-today-delta');
    }
    const file = (id: string) => path.join(baseDir(), `${safeAccountId(id)}.json`);

    function load(id: string): Record<string, Entry> {
        let data = mem.get(id);
        if (data) return data;
        data = {};
        try {
            const parsed = JSON.parse(fs.readFileSync(file(id), 'utf8'));
            const entries = parsed && typeof parsed === 'object' ? parsed.entries : null;
            if (entries && typeof entries === 'object') {
                for (const [k, v] of Object.entries<any>(entries)) {
                    if (v && typeof v.date === 'string' && Number.isFinite(Number(v.baseline)) && Number.isFinite(Number(v.current))) {
                        data[k] = { date: v.date, baseline: Number(v.baseline), current: Number(v.current) };
                    }
                }
            }
        } catch { /* 没有或损坏都当作没有记录 */ }
        mem.set(id, data);
        return data;
    }

    function save(id: string, data: Record<string, Entry>): void {
        try {
            const target = file(id);
            fs.mkdirSync(path.dirname(target), { recursive: true });
            const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
            fs.writeFileSync(tmp, JSON.stringify({ entries: data }));
            fs.renameSync(tmp, target);
        } catch { /* 写盘失败不影响运行，内存里仍保留 */ }
    }

    /** 记录一组已加载的读数：readings 里值为 null / undefined / 非数字的键跳过。 */
    function observe(accountId: string, readings: Record<string, unknown>): boolean {
        const id = String(accountId || '');
        if (!id || !readings) return false;
        const today = dateKey();
        const data = load(id);
        let changed = false;
        for (const [key, raw] of Object.entries(readings)) {
            const value = loadedNumber(raw);
            if (value === null) continue;
            const prev = data[key];
            if (!prev || prev.date !== today) {
                data[key] = { date: today, baseline: value, current: value };
                changed = true;
            } else if (prev.current !== value) {
                prev.current = value;
                changed = true;
            }
        }
        if (changed) save(id, data);
        return changed;
    }

    /** 农场状态同步：只有已连接且等级 > 0（登录数据已就绪）时才记录金币 / 点券 / 金豆豆 / 累计经验。 */
    function observeFarmStatus(accountId: string, status: any): boolean {
        if (!status || !status.connection?.connected) return false;
        const s = status.status || {};
        if (!(Number(s.level) > 0)) return false;
        return observe(accountId, { gold: s.gold, coupon: s.coupon, goldBean: s.goldBean, farmExp: s.exp });
    }

    /** 钻石：只在真正查到钻石余额时调用（pay.getDiamondBalance 成功后）。 */
    function observeDiamond(accountId: string, diamond: unknown): boolean {
        return observe(accountId, { diamond });
    }

    /** 农场背包：只取化肥桶 / 收藏点，数量为 0 的项不会出现在列表里，按 0 记。 */
    function observeFarmBag(accountId: string, items: any[]): boolean {
        if (!Array.isArray(items)) return false;
        const count = (id: number) => {
            const it = items.find((i: any) => Number(i?.id) === id);
            return it ? (loadedNumber(it.count) ?? 0) : 0;
        };
        return observe(accountId, { f1011: count(1011), f1012: count(1012), f3001: count(3001), f3002: count(3002) });
    }

    /** 牧场状态：牧场背包读到后才有 currencies；没解锁 / 没等级不记。 */
    function observeRanchState(accountId: string, state: any): boolean {
        if (!state || state.unlocked === false || !(Number(state.level) > 0)) return false;
        const readings: Record<string, unknown> = { ranchExp: state.exp };
        if (Array.isArray(state.currencies)) {
            const cur = (id: number) => state.currencies.find((c: any) => Number(c?.id) === id);
            const c1007 = cur(1007); const c1002 = cur(1002); const c1005 = cur(1005); const c1008 = cur(1008);
            if (c1007) readings['1007'] = c1007.count;
            if (c1002) readings.coupon = c1002.count;
            if (c1005) readings.goldBean = c1005.count;
            if (c1008) readings['1008'] = c1008.count;
            const dung = cur(7002);
            if (dung) readings.r7002 = dung.count;
        }
        if (state.grass !== undefined && state.grass !== null) readings.r7001 = state.grass;
        if (Array.isArray(state.buckets)) {
            const bucket = (id: number) => {
                const b = state.buckets.find((x: any) => Number(x?.id) === id);
                return b ? (loadedNumber(b.seconds) ?? 0) : 0;
            };
            readings.r7003 = bucket(7003);
            readings.r7004 = bucket(7004);
        }
        return observe(accountId, readings);
    }

    function pick(data: Record<string, Entry>, today: string, defs: Def[]): any[] {
        const out: any[] = [];
        for (const def of defs) {
            const e = data[def.key];
            if (!e || e.date !== today) continue; // 今天还没读到真实数值：不显示
            const item: any = { key: def.key, label: def.label, unit: def.unit, delta: e.current - e.baseline };
            if (def.imageId) item.imageId = def.imageId;
            out.push(item);
        }
        return out;
    }

    /** 今天的增减：{ date, farm: { exp, assets, stock }, ranch: { exp, assets, stock } }，只含今天已有基准的项。 */
    function view(accountId: string): any {
        const id = String(accountId || '');
        const today = dateKey();
        const data = id ? load(id) : {};
        return {
            date: today,
            farm: { exp: pick(data, today, [FARM_EXP]), assets: pick(data, today, FARM_ASSETS), stock: pick(data, today, FARM_STOCK) },
            ranch: { exp: pick(data, today, [RANCH_EXP]), assets: pick(data, today, RANCH_ASSETS), stock: pick(data, today, RANCH_STOCK) },
        };
    }

    return { observe, observeFarmStatus, observeDiamond, observeFarmBag, observeRanchState, view };
}

let defaultTracker: ReturnType<typeof createTodayDeltaTracker> | null = null;
function getTodayDeltaTracker(): ReturnType<typeof createTodayDeltaTracker> {
    if (!defaultTracker) defaultTracker = createTodayDeltaTracker();
    return defaultTracker;
}

module.exports = { createTodayDeltaTracker, getTodayDeltaTracker };
