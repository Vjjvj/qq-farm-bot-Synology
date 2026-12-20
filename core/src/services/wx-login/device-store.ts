import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const { getDataFile } = require('../../config/runtime-paths');
const { createModuleLogger } = require('../logger');

const log = createModuleLogger('wx-login');

/** 持久化的应用宝设备标识文件名（位于数据目录下），按 accountId 分别保存。 */
export const WX_LOGIN_DEVICE_FILE = 'wx-login-device.json';
const DEVICE_FILE_VERSION = 2;

export interface WxLoginDevice {
    guid: string;
    qimei36: string;
    updatedAt?: string;
}

/**
 * 按账号存储设备标识的抽象：便于单测注入内存实现，避免污染真实数据目录。
 * get 返回 undefined 表示该账号没有记录；set/delete 抛错由调用方容错处理。
 */
export interface WxLoginDeviceStore {
    get(accountId: string): WxLoginDevice | undefined;
    set(accountId: string, device: WxLoginDevice): void;
    delete(accountId: string): void;
    /** 列出全部账号记录（用于避免不同账号拿到同一个 guid）。 */
    entries?(): Array<[string, WxLoginDevice]>;
}

export function isValidAppstoreGuid(guid: unknown): guid is string {
    return typeof guid === 'string' && /^[0-9a-f]{32}$/i.test(guid);
}

export function getDefaultWxLoginDeviceFile(): string {
    return getDataFile(WX_LOGIN_DEVICE_FILE);
}

function normalizeRecord(data: any): WxLoginDevice | undefined {
    if (!data || typeof data !== 'object') return undefined;
    return {
        guid: typeof data.guid === 'string' ? data.guid.toLowerCase() : '',
        qimei36: typeof data.qimei36 === 'string' ? data.qimei36 : '',
        updatedAt: typeof data.updatedAt === 'string' ? data.updatedAt : undefined,
    };
}

/**
 * 基于 JSON 文件的按账号设备存储：
 * 文件格式 { version: 2, accounts: { [accountId]: { guid, qimei36, updatedAt } } }。
 * 旧版单设备格式（顶层 guid/qimei36，无 accounts）无法判断归属哪个账号，直接忽略，
 * 各账号下次扫码时分别签发自己的设备，绝不把同一个 guid 分给多个账号。
 * 原子写（临时文件 + rename），文件权限 0600。
 */
export class FileWxLoginDeviceStore implements WxLoginDeviceStore {
    constructor(readonly filePath: string) {}

    private readAll(): Record<string, WxLoginDevice> {
        let raw: string;
        try {
            raw = fs.readFileSync(this.filePath, 'utf8');
        } catch {
            return {};
        }
        let data: any;
        try {
            data = JSON.parse(raw);
        } catch {
            log.warn('wx-login device file is not valid JSON, devices will be issued per account');
            return {};
        }
        if (!data || typeof data !== 'object') return {};
        if (!data.accounts || typeof data.accounts !== 'object' || Array.isArray(data.accounts)) {
            if (typeof data.guid === 'string') {
                log.info('ignoring legacy shared wx-login device file, each account will get its own device');
            }
            return {};
        }
        const out: Record<string, WxLoginDevice> = {};
        for (const [accountId, record] of Object.entries(data.accounts)) {
            const normalized = normalizeRecord(record);
            if (accountId && normalized) out[accountId] = normalized;
        }
        return out;
    }

    private writeAll(accounts: Record<string, WxLoginDevice>): void {
        const dir = path.dirname(this.filePath);
        fs.mkdirSync(dir, { recursive: true });
        const tmp = path.join(dir, `.${path.basename(this.filePath)}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`);
        const payload = `${JSON.stringify({ version: DEVICE_FILE_VERSION, accounts }, null, 2)}\n`;
        try {
            fs.writeFileSync(tmp, payload, { mode: 0o600 });
            fs.chmodSync(tmp, 0o600);
            fs.renameSync(tmp, this.filePath);
            try { fs.chmodSync(this.filePath, 0o600); } catch { /* ignore */ }
        } catch (error) {
            try { fs.unlinkSync(tmp); } catch { /* ignore */ }
            throw error;
        }
    }

    get(accountId: string): WxLoginDevice | undefined {
        const record = this.readAll()[String(accountId)];
        return record ? { ...record } : undefined;
    }

    set(accountId: string, device: WxLoginDevice): void {
        const accounts = this.readAll();
        accounts[String(accountId)] = {
            guid: device.guid,
            qimei36: device.qimei36,
            updatedAt: device.updatedAt || new Date().toISOString(),
        };
        this.writeAll(accounts);
    }

    delete(accountId: string): void {
        if (!fs.existsSync(this.filePath)) return;
        const accounts = this.readAll();
        if (!(String(accountId) in accounts)) {
            // 旧版单设备文件：顺手清掉，避免遗留共享 guid。
            try {
                const data = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
                if (data && typeof data === 'object' && !data.accounts && typeof data.guid === 'string') fs.unlinkSync(this.filePath);
            } catch { /* ignore */ }
            return;
        }
        delete accounts[String(accountId)];
        this.writeAll(accounts);
    }

    entries(): Array<[string, WxLoginDevice]> {
        return Object.entries(this.readAll()).map(([id, d]) => [id, { ...d }]);
    }
}

/** 内存实现（单测用）。 */
export class MemoryWxLoginDeviceStore implements WxLoginDeviceStore {
    readonly accounts = new Map<string, WxLoginDevice>();

    get(accountId: string): WxLoginDevice | undefined {
        const d = this.accounts.get(String(accountId));
        return d ? { ...d } : undefined;
    }

    set(accountId: string, device: WxLoginDevice): void {
        this.accounts.set(String(accountId), { ...device });
    }

    delete(accountId: string): void {
        this.accounts.delete(String(accountId));
    }

    entries(): Array<[string, WxLoginDevice]> {
        return Array.from(this.accounts, ([id, d]) => [id, { ...d }]);
    }
}
