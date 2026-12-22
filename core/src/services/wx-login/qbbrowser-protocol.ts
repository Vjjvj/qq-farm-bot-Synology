import crypto from 'node:crypto';

// QQ Browser (QQ浏览器) WeChat mini-game channel.
// Ported from YYB-Go-Enhanced v0.3.28 (internal/qbbrowser: auth.go / qbbrowser.go).
//
// 流程：
//   1. OAuth：微信 qrconnect（appid wx0dbc1ae97f156c38，state=随机 hex）
//   2. ExchangeCode：WXAuth RPC → POST https://pbprxpc.qq.com/
//      protobuf 帧（4 字节大端长度头 + 路由 + body），明文无加密握手
//   3. FetchBuffer：POST https://kde.qq.com/trpc.ad.wx_oauth_svr.WxOauthHttpSvr/GetWxLoginBuffer
//      JSON {access_token, appid, user_id, guid} → {login_buffer, err_code}
//   4. Refresh：同 RPC 的 RefreshToken 方法（wx_refresh_token），长期续期
//
// buffer 为标准 base64 protobuf（ticket/device/hostAppID），与
// native-protocol.ts 的 getNativeWxLoginCode 兼容（host = wx0dbc1ae97f156c38）。

export const QBBROWSER_HOST_APP_ID = 'wx0dbc1ae97f156c38';

const PB_PROXY_URL = 'https://pbprxpc.qq.com/';
const WX_SERVANT = 'trpc.mtt.wx_auth.wx_auth';
const BUFFER_URL = 'https://kde.qq.com/trpc.ad.wx_oauth_svr.WxOauthHttpSvr/GetWxLoginBuffer';
const CLIENT_USER_AGENT =
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36 Core/1.134.621.400 QQBrowser/22.4.7011.400';

// ---------------------------------------------------------------------------
// 最小 protobuf 编解码
// ---------------------------------------------------------------------------

function pbVarint(v: bigint | number): Buffer {
    let val = typeof v === 'bigint' ? v : BigInt(v);
    if (val < 0n) val = BigInt.asUintN(64, val);
    const out: number[] = [];
    while (val >= 0x80n) {
        out.push(Number(val & 0x7fn) | 0x80);
        val >>= 7n;
    }
    out.push(Number(val));
    return Buffer.from(out);
}

function pbBytesPb(dst: Buffer, field: number, v: Buffer): Buffer {
    return Buffer.concat([dst, pbVarint(BigInt(field) << 3n | 2n), pbVarint(v.length), v]);
}

export interface PbField {
    wire: number;
    n: bigint;
    b: Buffer;
}

export function readPb(raw: Buffer): Map<number, PbField> {
    const fields = new Map<number, PbField>();
    let i = 0;
    while (i < raw.length) {
        let tag = 0n;
        let shift = 0n;
        for (;;) {
            if (i >= raw.length) throw new Error('invalid QQBrowser protobuf tag');
            const b = raw[i++];
            tag |= BigInt(b & 0x7f) << shift;
            if ((b & 0x80) === 0) break;
            shift += 7n;
        }
        const num = Number(tag >> 3n);
        const wire = Number(tag & 0x7n);
        // 1..5 和 7 不允许重复；其余（map/extension）可重复
        if ((num >= 1 && num <= 5) || num === 7) {
            if (fields.has(num)) throw new Error(`duplicate QQBrowser protobuf field ${num}`);
        }
        if (wire === 0) {
            let v = 0n;
            shift = 0n;
            for (;;) {
                if (i >= raw.length) throw new Error('invalid QQBrowser protobuf varint');
                const b = raw[i++];
                v |= BigInt(b & 0x7f) << shift;
                if ((b & 0x80) === 0) break;
                shift += 7n;
            }
            fields.set(num, { wire, n: v, b: Buffer.alloc(0) });
        } else if (wire === 2) {
            let len = 0n;
            shift = 0n;
            for (;;) {
                if (i >= raw.length) throw new Error('invalid QQBrowser protobuf length');
                const b = raw[i++];
                len |= BigInt(b & 0x7f) << shift;
                if ((b & 0x80) === 0) break;
                shift += 7n;
            }
            const l = Number(len);
            if (l < 0 || l > raw.length - i) throw new Error(`QQBrowser protobuf field ${num} length out of bounds`);
            fields.set(num, { wire, n: 0n, b: raw.subarray(i, i + l) });
            i += l;
        } else {
            throw new Error(`unsupported QQBrowser protobuf wire type ${wire} (field ${num})`);
        }
    }
    return fields;
}

function validTypes(fields: Map<number, PbField>, expected: Array<[number, number]>): boolean {
    for (const [num, typ] of expected) {
        const f = fields.get(num);
        if (f && f.wire !== typ) return false;
    }
    return true;
}

// ---------------------------------------------------------------------------
// 凭据
// ---------------------------------------------------------------------------

export interface QbbrowserCredentials {
    qbAccessToken: string;
    wxRefreshToken: string;
    userId: string;
    openid: string;
    unionid: string;
    guid: string;
    nickname: string;
    /** 官方 runtime 的设备头（x-qbrn-cookie），可选。 */
    qbrnCookie?: string;
}

export function qbbrowserValidate(creds: QbbrowserCredentials): void {
    if (!creds.qbAccessToken.trim()) throw new Error('invalid QQBrowser credentials');
    if (!creds.userId.trim() && !qbbrowserCanRefresh(creds)) throw new Error('invalid QQBrowser credentials');
    if (creds.qbrnCookie && (creds.qbrnCookie.length > 8192 || /[\r\n]/.test(creds.qbrnCookie))) {
        throw new Error('invalid QQBrowser device header');
    }
}

export function qbbrowserCanRefresh(creds: QbbrowserCredentials): boolean {
    return !!creds.openid.trim() && !!creds.wxRefreshToken.trim();
}

export function qbbrowserIdentity(creds: QbbrowserCredentials): string {
    return `qbbrowser:${creds.openid || creds.guid}`;
}

// ---------------------------------------------------------------------------
// PBProxy RPC（WXAuth / RefreshToken）
// ---------------------------------------------------------------------------

export interface AuthError extends Error {
    operation: string;
    code: number;
    reauthorize: boolean;
}

export interface QbbrowserAuthResult {
    credentials: QbbrowserCredentials;
    /** 上游秒数；0 表示未知，不使用本地默认。 */
    expiresIn: number;
}

interface RpcOptions {
    fetchImpl?: typeof fetch;
    timeoutMs?: number;
    signal?: AbortSignal;
}

function callPb(method: string, body: Buffer, options: RpcOptions): Promise<Buffer> {
    // packet = field1(varint 100)
    let packet: Buffer = Buffer.concat([pbVarint((1n << 3n) | 0n), pbVarint(100n)]);
    packet = pbBytesPb(packet, 2, Buffer.from(WX_SERVANT, 'utf8'));
    packet = pbBytesPb(packet, 3, Buffer.from(`/${WX_SERVANT}/${method}`, 'utf8'));
    packet = pbBytesPb(packet, 4, body);
    const framed = Buffer.alloc(4);
    framed.writeUInt32BE(packet.length + 4, 0);
    const full = Buffer.concat([framed, packet]);

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 15_000);
    const onAbort = () => controller.abort();
    if (options.signal) {
        if (options.signal.aborted) controller.abort();
        else options.signal.addEventListener('abort', onAbort, { once: true });
    }
    return (async () => {
        try {
            const res = await (options.fetchImpl ?? fetch)(PB_PROXY_URL, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/x-www-form-urlencoded',
                    'User-Agent': CLIENT_USER_AGENT,
                    pb: '1',
                    is_auth: '1',
                },
                body: new Uint8Array(full),
                redirect: 'error',
                signal: controller.signal,
            });
            if (res.status !== 200) {
                throw new Error(`QQBrowser authentication HTTP ${res.status}`);
            }
            const raw = Buffer.from(await res.arrayBuffer());
            if (raw.length < 5 || raw.length > 1_000_000 || raw.readUInt32BE(0) !== raw.length) {
                throw new Error('invalid QQBrowser PBProxy frame');
            }
            const msg = readPb(raw.subarray(4));
            // 外层帧：2= servants 名、3= 短方法名、4= payload。proto3 缺省
            // 字段（1/5/7 等）会被服务器省略——缺失即零值，不能当错误。
            if (!validTypes(msg, [[2, 2], [3, 2], [4, 2]])) {
                throw new Error('invalid QQBrowser PBProxy reply');
            }
            const f2 = msg.get(2)!;
            const f3 = msg.get(3)!;
            const f4 = msg.get(4)!;
            const f5 = msg.get(5);
            const f7 = msg.get(7);
            // 应答用短方法名（请求是完整路由）；result/错误码字段缺失视为 0
            if (f2.b.toString('utf8') !== WX_SERVANT || f3.b.toString('utf8') !== method ||
                (f5 && f5.n !== 0n) || (f7 && f7.n !== 0n) || f4.b.length === 0) {
                throw new Error('QQBrowser PBProxy route or result mismatch');
            }
            return f4.b;
        } finally {
            clearTimeout(timer);
            if (options.signal) options.signal.removeEventListener('abort', onAbort);
        }
    })();
}

function wxAuth(method: 'WXAuth' | 'RefreshToken', body: Buffer, previous: QbbrowserCredentials, options: RpcOptions): Promise<QbbrowserAuthResult> {
    return callPb(method, body, options).then(data => {
        const msg = readPb(data);
        const header = msg.get(1);
        if (!header || header.wire !== 2) throw new Error('QQBrowser authentication header missing');
        const h = readPb(header.b);
        if (!validTypes(h, [[1, 0], [2, 2]])) throw new Error('invalid QQBrowser authentication header');
        // proto3 零值省略：header field1（result=0）与 field2（reason）都可能被省略
        const hf1 = h.get(1);
        const hf2 = h.get(2);
        const code = hf1 && hf1.wire === 0 ? Number(BigInt.asIntN(32, hf1.n)) : 0;
        if (code !== 0) {
            const reason = hf2 ? hf2.b.toString('utf8').toLowerCase() : '';
            const reauthorize = code === 40030 || code === 42002 || code === 42007 ||
                (reason.includes('refresh_token') && (reason.includes('invalid') || reason.includes('expired')));
            const err = new Error(`QQBrowser ${method} rejected: code=${code}`) as AuthError;
            err.operation = method;
            err.code = code;
            err.reauthorize = reauthorize;
            throw err;
        }
        // proto3 缺省字段会被省略：field5（expire）缺失视为 0，field6 可选
        if (!validTypes(msg, [[2, 2], [3, 2], [4, 2]])) {
            throw new Error('invalid QQBrowser token fields');
        }
        const c: QbbrowserCredentials = { ...previous };
        const f2 = msg.get(2)!;
        const f3 = msg.get(3)!;
        const f4 = msg.get(4)!;
        const f5 = msg.get(5);
        if (f2.b.length) c.openid = f2.b.toString('utf8');
        c.qbAccessToken = f4.b.toString('utf8');
        if (method === 'WXAuth') {
            const f7 = msg.get(7);
            if (f7 && f7.wire !== 2) throw new Error('invalid QQBrowser identity fields');
            c.unionid = f7 ? f7.b.toString('utf8') : '';
        }
        if (f3.b.length) c.wxRefreshToken = f3.b.toString('utf8');
        if (!c.openid || !c.qbAccessToken || !c.wxRefreshToken ||
            (previous.openid && c.openid !== previous.openid)) {
            throw new Error('QQBrowser authentication identity or tokens missing/mismatched');
        }
        const expires = f5 && f5.wire === 0 ? f5.n : 0n;
        if (expires > 366n * 86400n) throw new Error('invalid QQBrowser token lifetime');
        return { credentials: c, expiresIn: Number(expires) };
    });
}

/** OAuth code → QQ浏览器凭据（含 wx_refresh_token，可续期）。 */
export function qbbrowserExchangeCode(code: string, guid: string, options: RpcOptions = {}): Promise<QbbrowserAuthResult> {
    if (!code.trim() || code.length > 4096) throw new Error('invalid QQBrowser authorization code');
    // field2 = { field1 = "qb" }（AuthCall.call_from）
    let body = pbBytesPb(Buffer.alloc(0), 2, pbBytesPb(Buffer.alloc(0), 1, Buffer.from('qb', 'utf8')));
    body = pbBytesPb(body, 3, Buffer.from(code, 'utf8'));
    body = pbBytesPb(body, 4, Buffer.from(QBBROWSER_HOST_APP_ID, 'utf8'));
    return wxAuth('WXAuth', body, {
        qbAccessToken: '', wxRefreshToken: '', userId: '', openid: '', unionid: '', guid, nickname: '',
    }, options);
}

/** 用 wx_refresh_token 续期（长期保活）。 */
export function qbbrowserRefresh(c: QbbrowserCredentials, options: RpcOptions = {}): Promise<QbbrowserAuthResult> {
    if (!qbbrowserCanRefresh(c)) throw new Error('QQBrowser WeChat refresh token is missing');
    let body = pbBytesPb(Buffer.alloc(0), 2, pbBytesPb(Buffer.alloc(0), 1, Buffer.from('qb', 'utf8')));
    body = pbBytesPb(body, 3, Buffer.from(c.wxRefreshToken, 'utf8'));
    body = pbBytesPb(body, 4, Buffer.from(QBBROWSER_HOST_APP_ID, 'utf8'));
    body = pbBytesPb(body, 5, Buffer.from(c.openid, 'utf8'));
    return wxAuth('RefreshToken', body, c, options);
}

// ---------------------------------------------------------------------------
// GetWxLoginBuffer（kde.qq.com）
// ---------------------------------------------------------------------------

/** 凭据换 login buffer（base64，与 getNativeWxLoginCode 兼容）。 */
export async function qbbrowserFetchBuffer(creds: QbbrowserCredentials, options: RpcOptions = {}): Promise<string> {
    qbbrowserValidate(creds);
    const input: Record<string, unknown> = {
        access_token: creds.qbAccessToken,
        appid: QBBROWSER_HOST_APP_ID,
    };
    if (creds.userId) {
        input.user_id = creds.userId;
        input.guid = creds.guid;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 15_000);
    const onAbort = () => controller.abort();
    if (options.signal) {
        if (options.signal.aborted) controller.abort();
        else options.signal.addEventListener('abort', onAbort, { once: true });
    }
    try {
        const res = await (options.fetchImpl ?? fetch)(BUFFER_URL, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json; charset=utf-8',
                'Accept': 'application/json; charset=utf-8',
                'User-Agent': CLIENT_USER_AGENT,
                ...(creds.qbrnCookie ? { 'x-qbrn-cookie': creds.qbrnCookie } : {}),
            },
            body: JSON.stringify(input),
            signal: controller.signal,
        });
        if (res.status !== 200) {
            throw new Error(`QQBrowser buffer HTTP ${res.status}`);
        }
        const raw = Buffer.from(await res.arrayBuffer()).toString('utf8');
        let out: { login_buffer?: string; err_code?: unknown };
        try {
            out = JSON.parse(raw);
        } catch {
            throw new Error('invalid QQBrowser buffer response');
        }
        if (out.err_code !== undefined && out.err_code !== null) {
            const code = Number(out.err_code);
            if (!Number.isFinite(code)) throw new Error('invalid QQBrowser business code');
            if (code !== 0) {
                const err = new Error(`QQBrowser GetWxLoginBuffer rejected: code=${code}`) as AuthError;
                err.operation = 'GetWxLoginBuffer';
                err.code = code;
                err.reauthorize = false;
                throw err;
            }
        }
        const buffer = (out.login_buffer || '').trim();
        if (!buffer) throw new Error('QQBrowser response has no login buffer');
        const decoded = Buffer.from(buffer, 'base64');
        const fields = parsePbTicket(decoded);
        const ticket = fields.get(1);
        const device = fields.get(2);
        const host = fields.get(3);
        if (!ticket || !ticket.length || !device || !device.length || host?.toString('utf8') !== QBBROWSER_HOST_APP_ID) {
            throw new Error('QQBrowser ticket provider mismatch');
        }
        return buffer;
    } finally {
        clearTimeout(timer);
        if (options.signal) options.signal.removeEventListener('abort', onAbort);
    }
}

/** 解析登录 buffer 的顶层 length-delimited protobuf 字段。 */
function parsePbTicket(raw: Buffer): Map<number, Buffer> {
    const fields = new Map<number, Buffer>();
    let i = 0;
    while (i < raw.length) {
        let tag = 0n;
        let shift = 0n;
        for (;;) {
            if (i >= raw.length) throw new Error('malformed tag');
            const b = raw[i++];
            tag |= BigInt(b & 0x7f) << shift;
            if ((b & 0x80) === 0) break;
            shift += 7n;
        }
        const num = Number(tag >> 3n);
        const wire = Number(tag & 0x7n);
        if (wire !== 2) {
            // 非 bytes 字段：跳过（ticket 顶层只需 1/2/3）
            if (wire === 0) {
                for (;;) {
                    if (i >= raw.length) throw new Error('malformed varint');
                    const b = raw[i++];
                    if ((b & 0x80) === 0) break;
                }
            } else {
                throw new Error('ticket field must be bytes');
            }
            continue;
        }
        let len = 0n;
        shift = 0n;
        for (;;) {
            if (i >= raw.length) throw new Error('malformed bytes');
            const b = raw[i++];
            len |= BigInt(b & 0x7f) << shift;
            if ((b & 0x80) === 0) break;
            shift += 7n;
        }
        const l = Number(len);
        if (l < 0 || l > raw.length - i) throw new Error('malformed bytes');
        if (num <= 3 && fields.has(num)) throw new Error('duplicate ticket field');
        if (num <= 3 || !fields.has(num)) fields.set(num, raw.subarray(i, i + l));
        i += l;
    }
    return fields;
}

/** 从 buffer 的 ticket（field 1）派生稳定 openid（SHA-256 前 16 字节 hex）。 */
export function qbbrowserBufferIdentity(bufferB64: string): string {
    const decoded = Buffer.from(bufferB64.trim(), 'base64');
    const fields = parsePbTicket(decoded);
    const ticket = fields.get(1);
    if (!ticket || !ticket.length) throw new Error('invalid QQBrowser ticket');
    return crypto.createHash('sha256').update(ticket).digest('hex').slice(0, 16);
}
