import crypto from 'node:crypto';
import WebSocket from 'ws';
import type { RawData } from 'ws';
import { getNativeWxLoginCode } from './native-protocol';
import {
    isPCAppstoreQimei36,
    mintPCQimei36,
    normalizeAppstoreQimei36,
    resolveEnvAppstoreQimei36,
} from './qimei-profile';
import {
    FileWxLoginDeviceStore,
    getDefaultWxLoginDeviceFile,
    isValidAppstoreGuid,
} from './device-store';
import type { WxLoginDevice, WxLoginDeviceStore } from './device-store';
import {
    QBBROWSER_HOST_APP_ID,
    qbbrowserBufferIdentity,
    qbbrowserExchangeCode,
    qbbrowserFetchBuffer,
    type QbbrowserCredentials,
} from './qbbrowser-protocol';

const { createModuleLogger } = require('../logger');

const log = createModuleLogger('wx-login');

const QR_CONNECT_URL = 'https://open.weixin.qq.com/connect/qrconnect';
const QR_IMAGE_BASE = 'https://open.weixin.qq.com/connect/qrcode/';
const QR_POLL_URL = 'https://long.open.weixin.qq.com/connect/l/qrconnect';
const CALLBACK_URL = 'https://yybadaccess.3g.qq.com/pc_yyb/pcyyb_oauth';
const CALLBACK_REFERER = 'https://open.weixin.qq.com/';
const LOGIN_BUFFER_URL = 'https://yybadaccess.3g.qq.com/pc_yyb_auth/pcyyb_get_wx_login_buffer_auth';
const USER_INFO_URL = 'https://yybadaccess.3g.qq.com/pc_yyb/pcyyb_get_user_info';
const OAUTH_APP_ID = 'wxd44977328b36e647';
// 雷电模拟器游戏中心渠道（YYB-Go-Enhanced internal/ldplayer）：
// OAuth 回调 ldmnq.com，OAuth code 直接换 buffer（GET JSON，无中间凭据层）。
const LDPLAYER_OAUTH_APP_ID = 'wx56135c126042c9e7';
const LDPLAYER_REDIRECT_URI = 'https://www.ldmnq.com/ldy/pcbox/tencent-login.html';
const LDPLAYER_BUFFER_URL = 'https://game-service.ldmnq.com/mini-game/wechat/login';
// QQ浏览器渠道（YYB-Go-Enhanced internal/qbbrowser）：OAuth 回调 go.browser.qq.com，
// WXAuth RPC（pbprxpc.qq.com）换凭据（含 wx_refresh_token 可续期），kde.qq.com 换 buffer。
const QBBROWSER_OAUTH_APP_ID = 'wx0dbc1ae97f156c38';
const QBBROWSER_REDIRECT_URI = 'https://go.browser.qq.com/wx-login.html';
// 腾讯 pcyyb_oauth 网关校验官方应用宝客户端特征（YYB-Go-Enhanced #198/#199 / v0.3.26）：
// 1) UA 需带 YYBAppClient 标识（2026-12-14 起为 CefView 变体）；
// 2) 每个 guid 需经 snowflake /ola/v2 (cpt=1) 实时签发独立 PC 型 qimei36（offset 24 = 3000）；
// 3) 回调 guid + qimei36 必须先经 subscribe 通道登记并保持在线，否则 403（RC_NO_AUTH_ERR -107）。
const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/144.0 CefView/1.0 (Windows; en-us) YYBAppClient/5.10.7600.6722 Safari/537.36';
const LOGIN_BUFFER_ACCESS_KEY = 'wgrdg373hy26ww2';
const APPSTORE_SUBSCRIBE_URL = 'wss://yybadaccessuse.3g.qq.com/pcyyb/subscribe';

/** 订阅通道地址；仅本地回环测试时通过 YYB_APPSTORE_SUBSCRIBE_URL 指向测试服务器。 */
function appstoreSubscribeUrl(): string {
    return String(process.env.YYB_APPSTORE_SUBSCRIBE_URL || '').trim() || APPSTORE_SUBSCRIBE_URL;
}

/** ws 消息数据（Buffer / ArrayBuffer / Buffer[]）统一转 UTF-8 字符串。 */
function wsDataToString(data: RawData): string {
    if (typeof data === 'string') return data;
    if (Buffer.isBuffer(data)) return data.toString('utf8');
    if (Array.isArray(data)) return Buffer.concat(data).toString('utf8');
    return Buffer.from(data as ArrayBuffer).toString('utf8');
}

export type ScanStatus = 'waiting' | 'scanned' | 'authorized' | 'cancelled' | 'expired';

/** 微信扫码登录渠道：appstore=应用宝（默认），ldplayer=雷电模拟器，qbbrowser=QQ浏览器。 */
export type WxLoginChannel = 'appstore' | 'ldplayer' | 'qbbrowser';

export function normalizeWxLoginChannel(raw: unknown): WxLoginChannel {
    const s = String(raw || '').trim().toLowerCase();
    if (s === 'ldplayer' || s === 'ld' || s === 'leidian') return 'ldplayer';
    if (s === 'qbbrowser' || s === 'qb' || s === 'qqbrowser') return 'qbbrowser';
    return 'appstore';
}

export interface WxLoginSession {
    cookies: Map<string, string>;
    uuid: string;
    /** 扫码渠道：appstore=应用宝（默认），ldplayer=雷电模拟器。 */
    channel: WxLoginChannel;
    /** OAuth state：回调网关校验要求的 32 位十六进制随机串，同时作为 guid Cookie。 */
    state?: string;
    /** 回调网关校验要求的 36 位十六进制独立 PC 型设备标识（offset 24 = 3000）。 */
    qimei36?: string;
    /** 设备 guid 是否已完成 subscribe 登记。 */
    guidRegistered?: boolean;
    oauthCode?: string;
    /** 本会话绑定的账号 ID；为空表示新增账号的临时扫码任务。 */
    accountId?: string;
    /**
     * 本会话设备的 subscribe 连接是否常驻：已绑定账号的设备为 true（不随会话结束释放）；
     * 新增账号的临时设备在 confirm 后释放，绑定到新账号后才转为常驻。
     */
    persistentDevice?: boolean;
    /** QQ浏览器渠道凭据（confirm 成功后填充；含 wx_refresh_token 可续期）。 */
    qbbrowserCredentials?: QbbrowserCredentials;
    openid?: string;
    nickname?: string;
    loginBuffer?: string;
}

export interface WxLoginServiceOptions {
    mintQimei36?: (guid: string) => Promise<string>;
    acquireSubscription?: (guid: string, qimei36: string) => Promise<void>;
    releaseSubscription?: (guid: string) => void;
    /**
     * 持久化设备标识存储。
     * - 显式传入 store：使用该 store；
     * - 显式传入 null：关闭持久化（每次扫码新 guid + 新 qimei36，会话结束释放订阅）；
     * - 未传入但指定 deviceFilePath：使用该文件；
     * - 都未传入：默认使用数据目录 wx-login-device.json；但若调用方注入了自定义
     *   mintQimei36 / acquireSubscription / releaseSubscription（通常是单测），默认关闭持久化，
     *   以免读写真实数据目录。
     */
    deviceStore?: WxLoginDeviceStore | null;
    deviceFilePath?: string;
}

interface HttpResult {
    status: number;
    body: Buffer;
    headers: Headers;
}

function cookieHeader(cookies: Map<string, string>): string {
    return Array.from(cookies, ([name, value]) => `${name}=${value}`).join('; ');
}

function storeCookies(cookies: Map<string, string>, headers: Headers): void {
    const headerValue = headers.get('set-cookie');
    const values = typeof (headers as any).getSetCookie === 'function'
        ? (headers as any).getSetCookie()
        : headerValue ? [headerValue] : [];
    for (const value of values) {
        const pair = value.split(';', 1)[0].trim();
        const separator = pair.indexOf('=');
        if (separator > 0) cookies.set(pair.slice(0, separator), pair.slice(separator + 1));
    }
}

async function request(url: string, cookies: Map<string, string>, init: RequestInit = {}, timeout = 35_000): Promise<HttpResult> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeout);
    try {
        let currentUrl = url;
        let method = init.method || 'GET';
        let body = init.body;
        for (let redirects = 0; redirects <= 5; redirects++) {
            const headers = new Headers(init.headers);
            if (!headers.has('User-Agent')) headers.set('User-Agent', USER_AGENT);
            const existingCookie = headers.get('Cookie');
            if (cookies.size || existingCookie) {
                headers.set('Cookie', [existingCookie, cookieHeader(cookies)].filter(Boolean).join('; '));
            }
            const response = await fetch(currentUrl, { ...init, method, body, headers, redirect: 'manual', signal: controller.signal });
            storeCookies(cookies, response.headers);
            const location = response.headers.get('location');
            if (response.status < 300 || response.status >= 400 || !location) {
                return { status: response.status, body: Buffer.from(await response.arrayBuffer()), headers: response.headers };
            }
            currentUrl = new URL(location, currentUrl).toString();
            if (response.status === 303 || ((response.status === 301 || response.status === 302) && method === 'POST')) {
                method = 'GET';
                body = undefined;
            }
        }
        throw new Error('Too many redirects while contacting WeChat');
    } finally {
        clearTimeout(timer);
    }
}

function requiredCookie(cookies: Map<string, string>, name: string): string {
    const value = cookies.get(name);
    if (!value) throw new Error(`WeChat OAuth callback did not provide ${name}`);
    return value;
}

/** 解析登录 buffer 的顶层 length-delimited protobuf 字段（num → bytes）。 */
function parsePbFields(raw: Buffer): Map<number, Buffer> {
    const fields = new Map<number, Buffer>();
    let i = 0;
    while (i < raw.length) {
        let tag = 0n;
        let shift = 0n;
        for (;;) {
            if (i >= raw.length) throw new Error('malformed buffer protobuf tag');
            const b = raw[i++];
            tag |= BigInt(b & 0x7f) << shift;
            if ((b & 0x80) === 0) break;
            shift += 7n;
        }
        const num = Number(tag >> 3n);
        const wire = Number(tag & 0x7n);
        if (wire === 0) {
            // varint 字段：跳过
            for (;;) {
                if (i >= raw.length) throw new Error('malformed buffer protobuf varint');
                const b = raw[i++];
                if ((b & 0x80) === 0) break;
            }
        } else if (wire === 2) {
            let len = 0n;
            shift = 0n;
            for (;;) {
                if (i >= raw.length) throw new Error('malformed buffer protobuf length');
                const b = raw[i++];
                len |= BigInt(b & 0x7f) << shift;
                if ((b & 0x80) === 0) break;
                shift += 7n;
            }
            const l = Number(len);
            if (l < 0 || l > raw.length - i) throw new Error(`buffer protobuf field ${num} length out of bounds`);
            if (!fields.has(num)) fields.set(num, raw.subarray(i, i + l));
            i += l;
        } else {
            throw new Error(`unsupported buffer protobuf wire type ${wire} (field ${num})`);
        }
    }
    return fields;
}

/**
 * Keep the OAuth callback parser as a fallback. The authoritative profile is
 * fetched from pcyyb_get_user_info after the login buffer is issued.
 */
function extractNickname(body: Buffer): string | undefined {
    let callbackData: unknown;
    try {
        callbackData = JSON.parse(body.toString('utf8'));
    } catch {
        return undefined;
    }

    if (!callbackData || typeof callbackData !== 'object') return undefined;
    let userInfo = (callbackData as Record<string, unknown>).user_info;
    if (typeof userInfo === 'string') {
        try {
            userInfo = JSON.parse(userInfo);
        } catch {
            return undefined;
        }
    }
    if (!userInfo || typeof userInfo !== 'object') return undefined;

    const info = userInfo as Record<string, unknown>;
    for (const key of ['nickname', 'nick_name', 'nickName']) {
        const value = info[key];
        if (typeof value === 'string' && value.trim()) return value.trim();
    }
    return undefined;
}

function extractUserInfoNickname(data: unknown): string | undefined {
    if (!data || typeof data !== 'object') return undefined;
    const info = data as Record<string, unknown>;
    for (const key of ['nick_name', 'nickname', 'nickName']) {
        const value = info[key];
        if (typeof value === 'string' && value.trim()) return value.trim();
    }

    // Some responses wrap the profile in user_info; the Go endpoint normally
    // returns nick_name at the top level, but accepting both keeps parsing
    // compatible with deployed response variants.
    let nested = info.user_info;
    if (typeof nested === 'string') {
        try {
            nested = JSON.parse(nested);
        } catch {
            nested = undefined;
        }
    }
    return extractUserInfoNickname(nested);
}

async function fetchUserInfo(
    cookies: Map<string, string>,
    openid: string,
    accessToken: string,
): Promise<unknown> {
    const timestamp = String(Date.now());
    const nonce = String(crypto.randomInt(0, 10000));
    const requestId = String(crypto.randomInt(1000, 10000));
    const signature = crypto.createHash('md5').update(`${timestamp}${nonce}`).digest('hex');
    const response = await request(USER_INFO_URL, cookies, {
        headers: {
            'Ual-Access-Access-Token': accessToken,
            'Ual-Access-Login-Type': '2',
            'Ual-Access-Openid': openid,
            'Ual-Access-Businessid': 'pc_yyb',
            'Ual-Access-Guid': 'web',
            'Ual-Access-Nonce': nonce,
            'Ual-Access-Requestid': requestId,
            'Ual-Access-Signature': signature,
            'Ual-Access-Timestamp': timestamp,
        },
    });
    if (response.status < 200 || response.status >= 300) {
        throw new Error(`Unable to obtain WeChat user info (HTTP ${response.status})`);
    }
    return JSON.parse(response.body.toString('utf8'));
}

const CALLBACK_DIAG_MAX_CHARS = 200;
const CALLBACK_DIAG_KEYS = ['ret', 'code', 'errcode', 'errno', 'result', 'status', 'msg', 'message', 'errmsg', 'err_msg', 'reason', 'error'];


/** code 字段只有是短整数错误码（如 -107、403）时才保留，其余 code 值视为凭据脱敏。 */
function redactCodeValue(value: string): string {
    const bare = value.replace(/^["']|["']$/g, '');
    return /^-?\d{1,6}$/.test(bare) ? bare : '[REDACTED]';
}

/** 对诊断文本做兜底脱敏：去掉任何可能的凭据 / 设备标识值。 */
export function redactCallbackDiagnostics(text: string): string {
    let out = text;
    // Cookie / Set-Cookie 整段抹掉
    out = out.replace(/\b(set-cookie|cookie)\b\s*[:=]\s*[^\r\n]*/gi, '$1: [REDACTED]');
    // URL / 表单 / 文本里的敏感参数：openid=..., guid=... 等
    out = out.replace(/\b(oauth_?code|login_?buffer|access_?token|refresh_?token|set-cookie|cookie|openid|unionid|qimei36|qimei|guid|state|ticket|token)\b(\s*[=:]\s*)("[^"]*"|'[^']*'|[^\s;,&"'<>]+)/gi, '$1$2[REDACTED]');
    out = out.replace(/\bcode\b(\s*[=:]\s*)("[^"]*"|'[^']*'|[^\s;,&"'<>]+)/gi, (_m, sep, value) => `code${sep}${redactCodeValue(value)}`);
    // JSON 里的敏感字段："openid": "..."
    out = out.replace(/("(?:oauth_?code|login_?buffer|access_?token|refresh_?token|set-cookie|cookie|openid|unionid|qimei36|qimei|guid|state|ticket|token)"\s*:\s*)("(?:[^"\\]|\\.)*"|[^\s,\}\\]]+)/gi, '$1"[REDACTED]"');
    out = out.replace(/("code"\s*:\s*)("(?:[^"\\\\]|\\\\.)*"|[^\s,\}\\]]+)/gi, (_m, prefix, value) => {
        const kept = redactCodeValue(value);
        return kept === '[REDACTED]' ? `${prefix}"[REDACTED]"` : `${prefix}${kept}`;
    });
    // 兜底：长十六进制串（guid / qimei36 / token 等）一律抹掉
    out = out.replace(/\b[0-9a-f]{24,}\b/gi, '[REDACTED]');
    return out;
}

function collectDiagFields(value: unknown, out: string[], prefix = '', depth = 0): void {
    if (!value || typeof value !== 'object' || depth > 3) return;
    if (Array.isArray(value)) {
        for (const item of value.slice(0, 3)) collectDiagFields(item, out, prefix, depth + 1);
        return;
    }
    for (const [key, v] of Object.entries(value as Record<string, unknown>)) {
        const lower = key.toLowerCase();
        const name = prefix ? `${prefix}.${key}` : key;
        if ((typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') && CALLBACK_DIAG_KEYS.includes(lower)) {
            const text = String(v).trim();
            if (text) out.push(`${name}=${text}`);
        } else if (v && typeof v === 'object') {
            collectDiagFields(v, out, name, depth + 1);
        }
    }
}

/**
 * 从 pcyyb_oauth 错误响应体提取精简、脱敏的诊断摘要（<= 200 字符）。
 * JSON：提取 ret/code/errcode/msg/message 等字段；其他：去 HTML 标签与换行后的纯文本。
 */
export function summarizeCallbackErrorBody(body: Buffer | string | undefined): string {
    if (!body) return '';
    const raw = (typeof body === 'string' ? body : body.toString('utf8')).trim();
    if (!raw) return '';
    let summary = '';
    if (raw.startsWith('{') || raw.startsWith('[')) {
        try {
            const fields: string[] = [];
            collectDiagFields(JSON.parse(raw), fields);
            summary = fields.join(', ');
        } catch {
            summary = '';
        }
    }
    if (!summary) {
        summary = raw
            .replace(/<script[\s\S]*?<\/script>/gi, ' ')
            .replace(/<style[\s\S]*?<\/style>/gi, ' ')
            .replace(/<[^>]*>/g, ' ')
            .replace(/&nbsp;/gi, ' ')
            .replace(/\s+/g, ' ')
            .trim();
    }
    summary = redactCallbackDiagnostics(summary).replace(/\s+/g, ' ').trim();
    if (summary.length > CALLBACK_DIAG_MAX_CHARS) summary = `${summary.slice(0, CALLBACK_DIAG_MAX_CHARS - 1)}…`;
    return summary;
}

/** 403 响应体是否明确表示设备未登记 / 设备标识失效（RC_NO_AUTH_ERR -107）。 */
export function isDeviceAuthRejectedBody(body: Buffer | string | undefined): boolean {
    if (!body) return false;
    const raw = typeof body === 'string' ? body : body.toString('utf8');
    return /RC_NO_AUTH_ERR/i.test(raw) || /(^|[^\d])-107([^\d]|$)/.test(raw);
}

/**
 * 常驻应用宝订阅守护（对齐 YYB-Go-Enhanced v0.3.26）。
 *
 * 2026-12-15 起网关要求：以该 guid 注册的 wss subscribe 连接必须保持在线，
 * pcyyb_oauth 回调才放行（断开 50ms 内即 403 -107）。官方 AndrowsSvr 客户端协议：
 *  1. 连接后发送 type=1 登记帧 {"guid","type":1,"qimei36"}，等待 {"Ret":0,"Msg":"ok"}；
 *  2. 周期心跳（默认 300s）：WS Ping 帧（payload {"guid","type":2}）+
 *     type=5 设备属性上报帧，等待 Pong；
 *  3. 连接断开后自动指数退避重连（1s→30s）。
 */
const APPSTORE_ATTRIBUTE_GUID_VERSION = '5.10.7600.6722';

interface AppstoreSubscription {
    guid: string;
    qimei36: string;
    socket: WebSocket;
    connected: boolean;
    lastPingAt: number;
    reconnectTimer?: NodeJS.Timeout;
    pingTimer?: NodeJS.Timeout;
    closed: boolean;
    backoffMs: number;
}

const appstoreSubscriptions = new Map<string, AppstoreSubscription>();
const APPSTORE_PING_INTERVAL_MS = 300_000;
const APPSTORE_MAX_SUBSCRIPTIONS = 64;

function appstoreAttributePayload(guid: string, qimei36: string): string {
    const now = Math.floor(Date.now() / 1000);
    return JSON.stringify({
        attr: {
            env_info: {
                abox_version: '5.10.1399.1196',
                androws_version: APPSTORE_ATTRIBUTE_GUID_VERSION,
                architecture: 'x64',
                architecture_machine: 'x64',
                client_type: 0,
                cpu_core_number: 8,
                cpu_model: 'Intel(R) Core(TM) i7 CPU',
                cpu_vendor: 'GenuineIntel',
                directx_version: '',
                graphics_model: '',
                graphics_vendor: '',
                guid,
                hyperv_env_state: 0,
                hyperv_fix_reboot_state: -2,
                hyperv_state: 0,
                image_version: '5.10.7600.2878',
                is_auto_pre_download: 1,
                is_open_market: 1,
                is_support_hyperv: 1,
                locale: 'zh-CN',
                login_openid: '',
                login_type: '',
                main_version: '5.10.76.60',
                max_disk_size: 0,
                media_channel: '2100100012',
                oem_type: 0,
                physical_cpu_core_number: 8,
                physical_memory: 16,
                qimei: qimei36,
                region: 'CN',
                system_version: '10.0.26300',
                vt_state: 1,
                yyb_install_time: now,
                yyb_open_time: now,
            },
            ext_info: { cmd_attr: '{"window_status":"1"}' },
            installed_game_list: [],
            running_game_list: [],
        },
        guid,
        type: 5,
    });
}

function stopSubscription(sub: AppstoreSubscription): void {
    sub.closed = true;
    sub.connected = false;
    if (sub.reconnectTimer) { clearTimeout(sub.reconnectTimer); sub.reconnectTimer = undefined; }
    if (sub.pingTimer) { clearInterval(sub.pingTimer); sub.pingTimer = undefined; }
    const ws = sub.socket;
    if (!ws) return;
    try {
        // 连接尚未建立时 close() 会触发 error，先挂一个空监听避免未处理异常。
        ws.on('error', () => { /* ignore */ });
        if (ws.readyState === WebSocket.CONNECTING) ws.terminate();
        else if (ws.readyState !== WebSocket.CLOSED) ws.close();
    } catch {
        try { ws.terminate(); } catch { /* ignore */ }
    }
}

/** 建立一条订阅连接：握手 → type=1 登记 → 启动心跳。成功 resolve 已就绪的订阅。 */
async function connectSubscription(guid: string, qimei36: string): Promise<AppstoreSubscription> {
    const sub: AppstoreSubscription = { guid, qimei36, socket: undefined as unknown as WebSocket, connected: false, lastPingAt: 0, closed: false, backoffMs: 1000 };
    await openSubscriptionSession(sub);
    startPingLoop(sub);
    return sub;
}

async function openSubscriptionSession(sub: AppstoreSubscription): Promise<void> {
    const ws = new WebSocket(appstoreSubscribeUrl(), { headers: { 'user-agent': USER_AGENT } });
    sub.socket = ws;
    await new Promise<void>((resolve, reject) => {
        let settled = false;
        const timeout = setTimeout(() => {
            if (settled) return;
            settled = true;
            reject(new Error('subscribe handshake timed out'));
        }, 15_000);
        ws.on('open', () => {
            // 官方 AndrowsSvr 登记帧：type=1 + qimei36，服务器回 {"Ret":0,"Msg":"ok"}。
            ws.send(JSON.stringify({ guid: sub.guid, type: 1, qimei36: sub.qimei36 }));
        });
        ws.on('message', (data: RawData) => {
            const text = wsDataToString(data);
            if (!settled && (text.includes('"Ret":0') || text.includes('"ret":0'))) {
                settled = true;
                clearTimeout(timeout);
                sub.connected = true;
                sub.backoffMs = 1000;
                resolve();
            }
        });
        ws.on('error', () => {
            clearTimeout(timeout);
            if (!settled) {
                settled = true;
                reject(new Error('subscribe handshake failed'));
            }
        });
        ws.on('close', () => {
            sub.connected = false;
            clearTimeout(timeout);
            if (!settled) {
                settled = true;
                reject(new Error('subscribe connection closed before registration'));
            }
            scheduleReconnect(sub);
        });
    });
}

function scheduleReconnect(sub: AppstoreSubscription): void {
    if (sub.closed) return;
    if (sub.pingTimer) { clearInterval(sub.pingTimer); sub.pingTimer = undefined; }
    sub.reconnectTimer = setTimeout(() => {
        sub.reconnectTimer = undefined;
        if (sub.closed) return;
        openSubscriptionSession(sub)
            .then(() => startPingLoop(sub))
            .catch(() => {
                sub.backoffMs = Math.min(sub.backoffMs * 2, 30_000);
                scheduleReconnect(sub);
            });
    }, sub.backoffMs);
}

function startPingLoop(sub: AppstoreSubscription): void {
    if (sub.pingTimer) clearInterval(sub.pingTimer);
    sub.pingTimer = setInterval(() => {
        if (!sub.connected) return;
        const ws = sub.socket;
        if (!ws || ws.readyState !== WebSocket.OPEN) {
            sub.connected = false;
            return;
        }
        // 心跳：WS Ping 控制帧（payload type=2）+ type=5 设备属性上报帧。
        try {
            ws.ping(JSON.stringify({ guid: sub.guid, type: 2 }));
        } catch { /* ping 失败不影响属性上报，断线由 close 事件处理 */ }
        try {
            ws.send(appstoreAttributePayload(sub.guid, sub.qimei36));
            sub.lastPingAt = Date.now();
        } catch {
            sub.connected = false;
        }
    }, APPSTORE_PING_INTERVAL_MS);
}

/**
 * 取一条已登记的订阅守护：同 guid 复用现有连接，否则新建。
 * 回调完成后调用 releaseAppstoreSubscription 释放引用（LRU 上限淘汰）。
 */
async function acquireAppstoreSubscription(guid: string, qimei36: string): Promise<void> {
    const key = `pcyyb:${guid}`;
    const existing = appstoreSubscriptions.get(key);
    if (existing && existing.connected) return;
    if (existing) stopSubscription(existing);
    appstoreSubscriptions.delete(key);
    while (appstoreSubscriptions.size >= APPSTORE_MAX_SUBSCRIPTIONS) {
        const oldest = appstoreSubscriptions.keys().next().value;
        if (oldest === undefined) break;
        const victim = appstoreSubscriptions.get(oldest);
        appstoreSubscriptions.delete(oldest);
        if (victim) stopSubscription(victim);
    }
    let lastError: unknown;
    for (let attempt = 0; attempt < 2; attempt++) {
        try {
            const sub = await connectSubscription(guid, qimei36);
            appstoreSubscriptions.set(key, sub);
            return;
        } catch (error) {
            lastError = error;
            if (attempt === 0) await new Promise(resolve => setTimeout(resolve, 300));
        }
    }
    throw lastError instanceof Error ? lastError : new Error('Unable to register the appstore device guid');
}

function releaseAppstoreSubscription(guid: string): void {
    const key = `pcyyb:${guid}`;
    const sub = appstoreSubscriptions.get(key);
    if (sub) {
        appstoreSubscriptions.delete(key);
        stopSubscription(sub);
    }
}

/** UUIDv4 布局的 32 位十六进制设备 guid（对齐上游 newAppstoreGUID）。 */
function newAppstoreGuid(): string {
    const bytes = crypto.randomBytes(16);
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    return bytes.toString('hex');
}

/**
 * 为本次会话的 guid 获取独立的 PC 型 qimei36：
 * - 若配置了 YYB_APPSTORE_QIMEI36 且通过 isPCAppstoreQimei36 校验，优先使用环境变量值；
 * - 否则通过 snowflake /ola/v2 (cpt=1) 实时签发与该 guid 绑定的独立 PC qimei36。
 */
export async function resolveSessionQimei36(guid: string): Promise<string> {
    const envOverride = resolveEnvAppstoreQimei36();
    if (envOverride) {
        return envOverride;
    }
    const minted = await mintPCQimei36(guid);
    return minted.qimei36;
}

const PENDING_DEVICE_TTL_MS = 10 * 60_000;
const PENDING_DEVICE_MAX = 64;

interface PendingDevice {
    guid: string;
    qimei36: string;
    expiresAt: number;
    /** 创建扫码任务的面板用户（标准版多用户）；绑定时必须一致。 */
    owner?: string;
}

export interface WxLoginQrSessionOptions {
    /** 已有账号重新扫码时传入；为空表示新增账号，签发临时独立设备。 */
    accountId?: string;
    /** 扫码渠道：appstore=应用宝（默认），ldplayer=雷电模拟器。 */
    channel?: WxLoginChannel;
}

export class WxLoginService {
    private readonly mintQimei36Fn: (guid: string) => Promise<string>;
    private readonly acquireSubscriptionFn: (guid: string, qimei36: string) => Promise<void>;
    private readonly releaseSubscriptionFn: (guid: string) => void;
    private readonly deviceStore: WxLoginDeviceStore | null;
    /** 内存中的按账号设备（磁盘不可写时仍可在进程内复用）。 */
    private readonly memoryDevices = new Map<string, WxLoginDevice>();
    /** 内存中已删除/轮换、但磁盘可能仍残留的账号记录。 */
    private readonly memoryDeleted = new Set<string>();
    /** 新增账号临时扫码任务：taskId -> 本次签发的设备，等待账号创建成功后绑定。 */
    private readonly pendingDevices = new Map<string, PendingDevice>();
    /** 串行化设备解析与绑定，避免并发扫码 / 绑定互相覆盖。 */
    private deviceLock: Promise<void> = Promise.resolve();

    constructor(options: WxLoginServiceOptions = {}) {
        this.mintQimei36Fn = options.mintQimei36 ?? resolveSessionQimei36;
        this.acquireSubscriptionFn = options.acquireSubscription ?? acquireAppstoreSubscription;
        this.releaseSubscriptionFn = options.releaseSubscription ?? releaseAppstoreSubscription;
        if (options.deviceStore !== undefined) {
            this.deviceStore = options.deviceStore;
        } else if (options.deviceFilePath) {
            this.deviceStore = new FileWxLoginDeviceStore(options.deviceFilePath);
        } else if (options.mintQimei36 || options.acquireSubscription || options.releaseSubscription) {
            this.deviceStore = null;
        } else {
            this.deviceStore = new FileWxLoginDeviceStore(getDefaultWxLoginDeviceFile());
        }
        if (this.deviceStore && !(options.mintQimei36 || options.acquireSubscription || options.releaseSubscription)) {
            registerDefaultService(this);
        }
    }

    private async withDeviceLock<T>(fn: () => Promise<T>): Promise<T> {
        const previous = this.deviceLock;
        let release!: () => void;
        this.deviceLock = new Promise<void>(resolve => { release = resolve; });
        await previous;
        try {
            return await fn();
        } finally {
            release();
        }
    }

    private static isValidDevice(device: WxLoginDevice | undefined | null): device is WxLoginDevice {
        return !!device && isValidAppstoreGuid(device.guid) && isPCAppstoreQimei36(normalizeAppstoreQimei36(device.qimei36));
    }

    private static normalizeDevice(device: WxLoginDevice): WxLoginDevice {
        return { guid: device.guid.toLowerCase(), qimei36: normalizeAppstoreQimei36(device.qimei36), updatedAt: device.updatedAt };
    }

    /** 读取某账号绑定的合法设备。 */
    private loadAccountDevice(accountId: string): WxLoginDevice | null {
        if (!this.deviceStore) return null;
        let device = this.memoryDevices.get(accountId);
        if (!device && !this.memoryDeleted.has(accountId)) {
            try {
                device = this.deviceStore.get(accountId);
            } catch (error: any) {
                log.warn('failed to read persisted wx-login device, a new device will be issued', { error: error?.message || String(error) });
                device = undefined;
            }
        }
        if (!WxLoginService.isValidDevice(device)) return null;
        // 防御：若同一个 guid 同时出现在其他账号名下，视为非法，重新签发。
        const guid = device.guid.toLowerCase();
        for (const [otherId, other] of this.listAccountDevices()) {
            if (otherId !== accountId && other.guid?.toLowerCase() === guid) {
                log.warn('wx-login device guid is shared by multiple accounts, issuing a new device for this account', { accountId });
                return null;
            }
        }
        return WxLoginService.normalizeDevice(device);
    }

    private listAccountDevices(): Array<[string, WxLoginDevice]> {
        const merged = new Map<string, WxLoginDevice>();
        if (this.deviceStore?.entries) {
            try {
                for (const [id, d] of this.deviceStore.entries()) merged.set(id, d);
            } catch { /* ignore */ }
        }
        for (const id of this.memoryDeleted) merged.delete(id);
        for (const [id, d] of this.memoryDevices) merged.set(id, d);
        return Array.from(merged);
    }

    private persistAccountDevice(accountId: string, device: WxLoginDevice): void {
        this.memoryDevices.set(accountId, { ...device });
        this.memoryDeleted.delete(accountId);
        if (!this.deviceStore) return;
        try {
            this.deviceStore.set(accountId, { ...device, updatedAt: new Date().toISOString() });
        } catch (error: any) {
            // 写盘失败不阻断登录流程，进程内继续复用内存中的设备。
            log.warn('failed to persist wx-login device, reusing it in memory only', { accountId, error: error?.message || String(error) });
        }
    }

    private removeAccountDevice(accountId: string): WxLoginDevice | undefined {
        const existing = this.memoryDevices.get(accountId) ?? (() => {
            try { return this.deviceStore?.get(accountId); } catch { return undefined; }
        })();
        this.memoryDevices.delete(accountId);
        this.memoryDeleted.add(accountId);
        if (this.deviceStore) {
            try {
                this.deviceStore.delete(accountId);
            } catch (error: any) {
                log.warn('failed to remove persisted wx-login device', { accountId, error: error?.message || String(error) });
            }
        }
        return existing;
    }

    private releaseQuietly(guid: string | undefined): void {
        if (!guid) return;
        try {
            this.releaseSubscriptionFn(guid);
        } catch { /* ignore */ }
    }

    /**
     * 故障自愈轮换：只清除当前账号的设备记录并关闭它自己的订阅（guid 未被其他账号使用时），
     * 不影响其他账号；下次该账号扫码重新签发。
     */
    private rotateAccountDevice(session: WxLoginSession, reason: string): void {
        const accountId = session.accountId;
        const guid = session.state;
        if (!this.deviceStore || !accountId || !guid) return;
        const current = this.loadAccountDevice(accountId);
        if (current && current.guid !== guid) return;
        this.removeAccountDevice(accountId);
        const usedElsewhere = this.listAccountDevices().some(([, d]) => d.guid?.toLowerCase() === guid);
        if (!usedElsewhere) this.releaseQuietly(guid);
        log.warn('rotated wx-login device for account, a new guid + qimei36 will be issued on its next QR login', { accountId, reason });
    }

    private async issueNewDevice(excludeGuids: Set<string> = new Set()): Promise<{ guid: string; qimei36: string }> {
        let guid = newAppstoreGuid();
        for (let i = 0; i < 5 && excludeGuids.has(guid); i++) guid = newAppstoreGuid();
        const qimei36 = normalizeAppstoreQimei36(await this.mintQimei36Fn(guid));
        if (!isPCAppstoreQimei36(qimei36)) {
            throw new Error(`Invalid PC qimei36 issued for session: ${qimei36 || '(empty)'}`);
        }
        return { guid, qimei36 };
    }

    private knownGuids(): Set<string> {
        const guids = new Set<string>();
        for (const [, d] of this.listAccountDevices()) if (d.guid) guids.add(d.guid.toLowerCase());
        for (const p of this.pendingDevices.values()) guids.add(p.guid);
        return guids;
    }

    /**
     * 解析本次扫码使用的 guid + qimei36：
     * - 未启用持久化：保持旧行为，每次新 guid + 新 qimei36；
     * - 带 accountId：复用该账号绑定的合法设备，否则为该账号签发并保存新设备；
     * - 不带 accountId（新增账号）：签发临时独立设备，绝不复用其他账号的设备，账号创建成功后再绑定；
     * - 配置 YYB_APPSTORE_QIMEI36 时，qimei36 继续以环境变量为准。
     */
    private async resolveSessionDevice(accountId?: string): Promise<{ guid: string; qimei36: string; persistent: boolean; accountId?: string }> {
        if (!this.deviceStore) {
            const fresh = await this.issueNewDevice();
            return { ...fresh, persistent: false };
        }
        return this.withDeviceLock(async () => {
            const envQimei = resolveEnvAppstoreQimei36();
            if (accountId) {
                const persisted = this.loadAccountDevice(accountId);
                if (persisted) {
                    return { guid: persisted.guid, qimei36: envQimei || persisted.qimei36, persistent: true, accountId };
                }
                const fresh = await this.issueNewDevice(this.knownGuids());
                this.persistAccountDevice(accountId, fresh);
                return { guid: fresh.guid, qimei36: envQimei || fresh.qimei36, persistent: true, accountId };
            }
            const fresh = await this.issueNewDevice(this.knownGuids());
            return { guid: fresh.guid, qimei36: envQimei || fresh.qimei36, persistent: false };
        });
    }

    private prunePendingDevices(): void {
        const now = Date.now();
        for (const [taskId, pending] of this.pendingDevices) {
            if (pending.expiresAt <= now) this.pendingDevices.delete(taskId);
        }
        while (this.pendingDevices.size > PENDING_DEVICE_MAX) {
            const oldest = this.pendingDevices.keys().next().value;
            if (oldest === undefined) break;
            this.pendingDevices.delete(oldest);
        }
    }

    /** 新增账号扫码取到 code 后，短时记住 taskId -> 设备，供随后创建账号成功时绑定。 */
    rememberPendingDevice(taskId: string, session: WxLoginSession, owner?: string): void {
        if (!this.deviceStore || !taskId || session.accountId || !session.state || !session.qimei36) return;
        const qimei36 = normalizeAppstoreQimei36(session.qimei36);
        if (!isValidAppstoreGuid(session.state) || !isPCAppstoreQimei36(qimei36)) return;
        this.prunePendingDevices();
        this.pendingDevices.set(taskId, { guid: session.state.toLowerCase(), qimei36, expiresAt: Date.now() + PENDING_DEVICE_TTL_MS, owner: owner || undefined });
    }

    /**
     * 把新增账号扫码任务签发的设备绑定到新建（或按备注重新登录命中）的账号。
     * 返回是否绑定成功；任务不存在 / 已过期返回 false。
     */
    async bindPendingDevice(taskId: string, accountId: string, owner?: string): Promise<boolean> {
        if (!this.deviceStore || !taskId || !accountId) return false;
        return this.withDeviceLock(async () => {
            this.prunePendingDevices();
            const pending = this.pendingDevices.get(taskId);
            if (!pending) return false;
            if (pending.owner && pending.owner !== (owner || '')) return false;
            this.pendingDevices.delete(taskId);
            const previous = this.loadAccountDevice(accountId);
            this.persistAccountDevice(accountId, { guid: pending.guid, qimei36: pending.qimei36 });
            if (previous && previous.guid !== pending.guid) {
                const usedElsewhere = this.listAccountDevices().some(([id, d]) => id !== accountId && d.guid?.toLowerCase() === previous.guid);
                if (!usedElsewhere) this.releaseQuietly(previous.guid);
            }
            try {
                // 绑定成功后转为该账号的常驻订阅。
                await this.acquireSubscriptionFn(pending.guid, pending.qimei36);
            } catch (error: any) {
                log.warn('failed to keep wx-login subscription for newly bound account device', { accountId, error: error?.message || String(error) });
            }
            return true;
        });
    }

    /** 删除账号时调用：删除该账号的设备绑定并释放它自己的订阅连接。 */
    forgetAccountDevice(accountId: string): void {
        if (!accountId) return;
        const existing = this.removeAccountDevice(String(accountId));
        const guid = existing?.guid?.toLowerCase();
        if (guid && !this.listAccountDevices().some(([, d]) => d.guid?.toLowerCase() === guid)) {
            this.releaseQuietly(guid);
        }
    }

    async createQrSession(options: WxLoginQrSessionOptions = {}): Promise<{ session: WxLoginSession; qr: Buffer }> {
        const cookies = new Map<string, string>();
        const requestedAccountId = String(options.accountId || '').trim() || undefined;
        const channel = normalizeWxLoginChannel(options.channel);
        const device = await this.resolveSessionDevice(requestedAccountId);
        const state = device.guid;
        const qimei36 = device.qimei36;
        if (!isPCAppstoreQimei36(qimei36)) {
            throw new Error(`Invalid PC qimei36 issued for session: ${qimei36 || '(empty)'}`);
        }
        if (channel === 'appstore') {
            try {
                await this.acquireSubscriptionFn(state, qimei36);
            } catch (error) {
                if (device.persistent) this.rotateAccountDevice({ cookies, uuid: '', state, channel, accountId: device.accountId }, 'subscribe registration failed');
                throw error;
            }
        }
        const params = new URLSearchParams(
            channel === 'ldplayer'
                ? {
                    appid: LDPLAYER_OAUTH_APP_ID,
                    redirect_uri: LDPLAYER_REDIRECT_URI,
                    response_type: 'code',
                    scope: 'snsapi_login,snsapi_runtime_pcsdk',
                    state: 'ldplayer',
                    self_redirect: 'true',
                }
                : channel === 'qbbrowser'
                    ? {
                        appid: QBBROWSER_OAUTH_APP_ID,
                        redirect_uri: QBBROWSER_REDIRECT_URI,
                        response_type: 'code',
                        scope: 'snsapi_login,snsapi_runtime_pcsdk',
                        state: crypto.randomBytes(16).toString('hex'),
                        self_redirect: 'true',
                    }
                    : {
                        appid: OAUTH_APP_ID,
                        redirect_uri: `${CALLBACK_URL}?login_type=WX`,
                        response_type: 'code',
                        scope: 'snsapi_login,snsapi_runtime_pcsdk',
                        state,
                        fast_login: '1',
                        self_redirect: 'true',
                    },
        );
        const page = await request(`${QR_CONNECT_URL}?${params}`, cookies, {
            headers: {
                'User-Agent': USER_AGENT,
                Cookie: `guid=${state}; qimei36=${qimei36}`,
            },
        });
        if (page.status < 200 || page.status >= 300) throw new Error(`Unable to create WeChat QR session (HTTP ${page.status})`);
        const uuid = /\/connect\/qrcode\/([^"'>\s]+)/.exec(page.body.toString('utf8'))?.[1];
        if (!uuid) throw new Error('Unable to parse the WeChat QR session');
        const qr = await request(`${QR_IMAGE_BASE}${encodeURIComponent(uuid)}`, cookies);
        if (qr.status < 200 || qr.status >= 300) throw new Error(`Unable to download WeChat QR image (HTTP ${qr.status})`);
        return { session: { cookies, uuid, channel, state, guidRegistered: channel === 'appstore', qimei36, persistentDevice: device.persistent && channel === 'appstore', accountId: device.accountId }, qr: qr.body };
    }

    async poll(session: WxLoginSession): Promise<ScanStatus> {
        if (session.oauthCode) return 'authorized';
        const params = new URLSearchParams({ uuid: session.uuid, _: String(Date.now()) });
        const response = await request(`${QR_POLL_URL}?${params}`, session.cookies, {}, 35_000);
        if (response.status < 200 || response.status >= 300) throw new Error(`WeChat QR polling failed (HTTP ${response.status})`);
        const body = response.body.toString('utf8');
        const errcode = /wx_errcode\s*=\s*(\d+)/.exec(body)?.[1];
        if (errcode === '408') return 'waiting';
        if (errcode === '404') return 'scanned';
        if (errcode === '403') return 'cancelled';
        if (errcode === '402') return 'expired';
        if (errcode === '405') {
            const code = /wx_code\s*=\s*'([^']+)'/.exec(body)?.[1];
            if (!code) throw new Error('WeChat authorization response did not include a code');
            session.oauthCode = code;
            return 'authorized';
        }
        throw new Error('Unrecognized WeChat QR polling response');
    }

    async confirm(session: WxLoginSession): Promise<{ openid: string; loginBuffer: string }> {
        if (!session.oauthCode) throw new Error('Waiting for scan authorization');
        if (session.channel === 'ldplayer') return this.confirmLdplayer(session);
        if (session.channel === 'qbbrowser') return this.confirmQbbrowser(session);
        if (!session.state) throw new Error('WeChat login session is missing the OAuth state');
        let qimei36 = normalizeAppstoreQimei36(session.qimei36);
        if (!isPCAppstoreQimei36(qimei36)) {
            qimei36 = normalizeAppstoreQimei36(await this.mintQimei36Fn(session.state));
            if (!isPCAppstoreQimei36(qimei36)) {
                throw new Error(`Invalid PC qimei36 issued for session: ${qimei36 || '(empty)'}`);
            }
        }
        session.qimei36 = qimei36;
        // guid 未登记时补建订阅守护（诊断脚本直连 confirm 等场景）。
        if (session.guidRegistered !== true) {
            try {
                await this.acquireSubscriptionFn(session.state, qimei36);
            } catch (error) {
                if (session.persistentDevice) this.rotateAccountDevice(session, 'subscribe registration failed');
                throw error;
            }
            session.guidRegistered = true;
        }
        try {
            return await this.exchangeCallback(session, qimei36);
        } finally {
            // 回调完成后释放该 guid 的订阅守护；已绑定账号设备的订阅常驻复用（心跳 + 自动重连），不随单个会话结束断开。
            if (!session.persistentDevice) this.releaseSubscriptionFn(session.state);
        }
    }

    /**
     * 雷电渠道：OAuth code 直接 GET 换 buffer（{"code":200,"data":"<base64>"}），
     * 无中间凭据层。buffer 与 getNativeWxLoginCode 兼容（host = 雷电 appid）。
     */
    private async confirmLdplayer(session: WxLoginSession): Promise<{ openid: string; loginBuffer: string }> {
        const url = `${LDPLAYER_BUFFER_URL}?code=${encodeURIComponent(session.oauthCode!)}`;
        const response = await request(url, session.cookies, {
            method: 'POST',
            headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' },
        });
        if (response.status !== 200) {
            const summary = summarizeCallbackErrorBody(response.body);
            throw new Error(summary
                ? `LDPlayer buffer request failed (HTTP ${response.status}: ${summary})`
                : `LDPlayer buffer request failed (HTTP ${response.status})`);
        }
        const data = JSON.parse(response.body.toString('utf8')) as { code?: number; data?: string };
        if (data.code !== 200 || typeof data.data !== 'string' || !data.data.trim()) {
            throw new Error(`LDPlayer buffer rejected: code=${data.code}`);
        }
        const loginBuffer = data.data.trim();
        // 校验 ticket 结构与渠道归属（protobuf field 3 = 雷电 appid）
        const decoded = Buffer.from(loginBuffer, 'base64');
        const fields = parsePbFields(decoded);
        const ticket = fields.get(1);
        const device = fields.get(2);
        const host = fields.get(3);
        if (!ticket || !ticket.length || !device || !device.length || host?.toString('utf8') !== LDPLAYER_OAUTH_APP_ID) {
            throw new Error('LDPlayer ticket provider mismatch');
        }
        // openid 由 buffer 的 ticket 派生（SHA-256 前 16 字节 hex，对齐上游 BufferIdentity）
        const openid = crypto.createHash('sha256').update(ticket).digest('hex').slice(0, 16);
        session.cookies.clear();
        session.openid = `ldplayer:${openid}`;
        session.loginBuffer = loginBuffer;
        return { openid: session.openid, loginBuffer };
    }

    /**
     * QQ浏览器渠道：OAuth code → WXAuth RPC 换凭据（含 wx_refresh_token）→
     * GetWxLoginBuffer 换 buffer。凭据含 refresh token，可长期续期。
     */
    private async confirmQbbrowser(session: WxLoginSession): Promise<{ openid: string; loginBuffer: string }> {
        if (!session.state) throw new Error('WeChat login session is missing the device guid');
        const result = await qbbrowserExchangeCode(session.oauthCode!, session.state);
        const creds: QbbrowserCredentials = result.credentials;
        const loginBuffer = await qbbrowserFetchBuffer(creds);
        session.cookies.clear();
        // openid 用微信开放平台 openid；无则从 ticket 派生稳定标识
        session.openid = creds.openid ? `qbbrowser:${creds.openid}` : `qbbrowser:${qbbrowserBufferIdentity(loginBuffer)}`;
        session.nickname = creds.nickname;
        session.loginBuffer = loginBuffer;
        session.qbbrowserCredentials = creds;
        log.info('qbbrowser credentials exchanged', {
            openidLength: creds.openid.length,
            hasRefreshToken: !!creds.wxRefreshToken,
            expiresIn: result.expiresIn,
        });
        return { openid: session.openid, loginBuffer };
    }

    private async exchangeCallback(session: WxLoginSession, qimei36: string): Promise<{ openid: string; loginBuffer: string }> {
        const params = new URLSearchParams({ login_type: 'WX', code: session.oauthCode!, state: session.state! });
        const callback = await request(`${CALLBACK_URL}?${params}`, session.cookies, {
            headers: {
                'User-Agent': USER_AGENT,
                Referer: CALLBACK_REFERER,
                Cookie: `guid=${session.state}; qimei36=${qimei36}`,
            },
        });
        if (callback.status < 200 || callback.status >= 400) {
            const summary = summarizeCallbackErrorBody(callback.body);
            log.warn('WeChat authorization callback rejected by pcyyb_oauth', { status: callback.status, summary: summary || '(empty body)' });
            // 注意：403 -107 / RC_NO_AUTH_ERR 常见于微信号级临时频控，不据此轮换账号绑定的设备，
            // 否则每次重试都会变成一台「新电脑」。仅订阅登记失败时才自愈轮换。
            throw new Error(summary
                ? `WeChat authorization callback failed (HTTP ${callback.status}: ${summary})`
                : `WeChat authorization callback failed (HTTP ${callback.status})`);
        }
        const nickname = extractNickname(callback.body);
        const openid = requiredCookie(session.cookies, 'openid');
        const accessToken = requiredCookie(session.cookies, 'accesstoken');
        const payload = JSON.stringify({ extInfo: { listS: { unionid: { value: [openid] }, user_id: { value: [openid] }, access_token: { value: [accessToken] } }, listI: { user_type: { value: [0] } } } });
        const timestamp = String(Date.now());
        const nonce = String(crypto.randomInt(1000, 10000));
        const signature = crypto.createHash('md5').update(`${payload}${timestamp}${LOGIN_BUFFER_ACCESS_KEY}${nonce}`).digest('hex');
        const response = await request(LOGIN_BUFFER_URL, session.cookies, {
            method: 'POST', body: payload,
            headers: { 'Content-Type': 'application/json', 'Ual-Access-Businessid': 'pc_yyb_auth', 'Ual-Access-Timestamp': timestamp, 'Ual-Access-Nonce': nonce, 'Ual-Access-Signature': signature },
        });
        if (response.status < 200 || response.status >= 300) throw new Error(`Unable to obtain WeChat login buffer (HTTP ${response.status})`);
        const data = JSON.parse(response.body.toString('utf8'));
        const loginBuffer = data?.code === 0 ? data?.ext_info?.list_s?.login_buffer?.value?.[0] : '';
        if (typeof loginBuffer !== 'string' || !loginBuffer) throw new Error('WeChat login buffer response is invalid');
        let userInfoNickname: string | undefined;
        try {
            const userInfo = await fetchUserInfo(session.cookies, openid, accessToken);
            userInfoNickname = extractUserInfoNickname(userInfo);
        } catch {
            // The Go implementation treats profile lookup as best effort.
        }
        session.cookies.clear();
        session.openid = openid;
        session.nickname = userInfoNickname || nickname;
        session.loginBuffer = loginBuffer;
        return { openid, loginBuffer };
    }

    async issueCode(session: WxLoginSession, appId: string): Promise<string> {
        if (!session.loginBuffer) throw new Error('WeChat login session has not been confirmed');
        return getNativeWxLoginCode(session.loginBuffer, appId);
    }

    destroy(session: WxLoginSession): void {
        session.cookies.clear();
        session.oauthCode = undefined;
        session.openid = undefined;
        session.nickname = undefined;
        session.loginBuffer = undefined;
        // 已绑定账号设备的订阅连接常驻，避免并发扫码 / 后续扫码被断开。
        if (session.state && !session.persistentDevice) this.releaseSubscriptionFn(session.state);
    }
}

// ===== 默认服务实例登记：供删除账号等非路由代码清理设备绑定 =====
const defaultServices = new Set<WxLoginService>();

function registerDefaultService(service: WxLoginService): void {
    defaultServices.add(service);
}

/**
 * 删除账号时清理其微信扫码设备绑定并释放订阅。
 * 若 wx-login 路由尚未创建默认服务实例，则直接清理默认设备文件。
 */
export function forgetWxLoginAccountDevice(accountId: unknown): void {
    const id = String(accountId ?? '').trim();
    if (!id) return;
    try {
        if (defaultServices.size === 0) {
            new FileWxLoginDeviceStore(getDefaultWxLoginDeviceFile()).delete(id);
            return;
        }
        for (const service of defaultServices) service.forgetAccountDevice(id);
    } catch (error: any) {
        log.warn('failed to clean up wx-login device for deleted account', { accountId: id, error: error?.message || String(error) });
    }
}

/** 仅供单测：直接登记 / 释放订阅守护（走真实 ws 连接）。 */
export const __subscriptionTestHooks = {
    acquire: acquireAppstoreSubscription,
    release: releaseAppstoreSubscription,
    pingIntervalMs: APPSTORE_PING_INTERVAL_MS,
};
