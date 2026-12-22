import crypto from 'node:crypto';

// PC Manager (电脑管家) channel protocol.
// Ported from YYB-Go-Enhanced v0.3.28 (internal/pcmgr: transport.go / client.go / buffer.go).
//
// 流程：
//   1. OAuth：微信 qrconnect（appid wx5cd60c5d4817a188 → security.guanjia.qq.com/login）
//   2. ExchangeCode：POST https://jprx.m.qq.com/data/3078/forward
//      （校验 wxscope 含 snsapi_runtime_pcsdk）
//   3. FetchBuffer：POST http://conna.gj.qq.com/ 原生 RPC
//      - cmd 395 引导包：RSA(PKCS1v15) 加密会话种子（key+iv+seq），AES-GCM 应答
//      - cmd 20138 GetLoginBuffer / cmd 20042 Renew：会话内 protobuf 业务包
//
// buffer 为标准 base64 protobuf（ticket/device/hostAppID），与 native-protocol.ts
// 的 getNativeWxLoginCode 兼容（host = wx5cd60c5d4817a188）。

export const PCMGR_HOST_APP_ID = 'wx5cd60c5d4817a188';

const NATIVE_ENDPOINT = 'http://conna.gj.qq.com/';
const NATIVE_PUBLIC_KEY_B64 =
    'MIGJAoGBAL6yyUhfCwUl37nvZ1Y3wqLxdIeuM1HegcWfoyWW9TJ3PF/Y8VSgdyuJjsN14F608TG5SlGagfT+i3j7JMqKI/Bq6F+nMISkgvMtrQ5NDsbGwerhop1R3MRxIjkNW4ZBtkElF3QbR41K1vpXRtl1goTbL1YTEm75EHNlFoDBIverAgMBAAE=';
const NATIVE_CLIENT_VERSION = 30865;

// ---------------------------------------------------------------------------
// 最小 protobuf 编解码（与 qimei-profile.ts 风格一致，独立实现避免耦合）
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

export function pbInt(dst: Buffer, field: number, v: bigint | number): Buffer {
    return Buffer.concat([dst, pbVarint(BigInt(field) << 3n), pbVarint(v)]);
}

export function pbBytes(dst: Buffer, field: number, v: Buffer): Buffer {
    return Buffer.concat([dst, pbVarint(BigInt(field) << 3n | 2n), pbVarint(v.length), v]);
}

export interface PbValue {
    wire: number;
    n: bigint;
    b: Buffer;
}

export function parsePb(raw: Buffer): Map<number, PbValue> {
    const out = new Map<number, PbValue>();
    let i = 0;
    while (i < raw.length) {
        // tag
        let tag = 0n;
        let shift = 0n;
        for (;;) {
            if (i >= raw.length) throw new Error('invalid PCMgr protobuf tag');
            const b = raw[i++];
            tag |= BigInt(b & 0x7f) << shift;
            if ((b & 0x80) === 0) break;
            shift += 7n;
        }
        const num = Number(tag >> 3n);
        const wire = Number(tag & 0x7n);
        if (out.has(num)) throw new Error(`duplicate PCMgr protobuf field ${num}`);
        if (wire === 0) {
            let v = 0n;
            shift = 0n;
            for (;;) {
                if (i >= raw.length) throw new Error('invalid PCMgr protobuf varint');
                const b = raw[i++];
                v |= BigInt(b & 0x7f) << shift;
                if ((b & 0x80) === 0) break;
                shift += 7n;
            }
            out.set(num, { wire, n: v, b: Buffer.alloc(0) });
        } else if (wire === 2) {
            let len = 0n;
            shift = 0n;
            for (;;) {
                if (i >= raw.length) throw new Error('invalid PCMgr protobuf length');
                const b = raw[i++];
                len |= BigInt(b & 0x7f) << shift;
                if ((b & 0x80) === 0) break;
                shift += 7n;
            }
            const l = Number(len);
            if (l < 0 || l > raw.length - i) throw new Error(`PCMgr protobuf field ${num} length out of bounds`);
            out.set(num, { wire, n: 0n, b: raw.subarray(i, i + l) });
            i += l;
        } else {
            throw new Error(`unsupported PCMgr protobuf wire type ${wire} (field ${num})`);
        }
    }
    return out;
}

// ---------------------------------------------------------------------------
// 凭据
// ---------------------------------------------------------------------------

export interface PcmgrCredentials {
    accountId: number;
    loginKey: string;
    clientGuid: string;
    openid: string;
    unionid: string;
    nickname: string;
    avatar: string;
    renewedAt: number;
    renewInterval: number;
}

export function validatePcmgrCredentials(creds: PcmgrCredentials): void {
    const guidOk = /^[0-9a-f]{32}$/.test(creds.clientGuid) && creds.clientGuid === creds.clientGuid.toLowerCase();
    if (creds.accountId <= 0 || !creds.loginKey || creds.loginKey.length > 1024 || !guidOk) {
        throw new Error('invalid PCMgr credentials');
    }
}

export function pcmgrIdentity(creds: PcmgrCredentials): string {
    return `pcmgr:${creds.accountId}`;
}

export function pcmgrNextRenewAt(creds: PcmgrCredentials): number {
    // 未知初始间隔按天检查；已知间隔按半间隔策略，低于 15 天的立即续期。
    let delay = 86400;
    if (creds.renewInterval > 0) {
        delay = Math.floor(creds.renewInterval / 2);
        if (creds.renewInterval < 15 * 86400) delay = 60;
    }
    return creds.renewedAt + delay;
}

// ---------------------------------------------------------------------------
// ExchangeCode：OAuth code → 凭据
// ---------------------------------------------------------------------------

interface ExchangeResp {
    ret?: number;
    data?: {
        resp?: {
            retCode?: number;
            accountId?: string | number;
            loginkey?: string;
            renewalTime?: string | number;
            wxscope?: unknown;
            thirdPartyAccInfo?: {
                bindAccount?: string;
                unionId?: string;
                nickName?: string;
                headUrl?: string;
            };
        };
    };
}

export async function pcmgrExchangeCode(
    code: string,
    guid: string,
    options: { fetchImpl?: typeof fetch; timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<PcmgrCredentials> {
    if (!code || !code.trim()) {
        throw new Error('PCMgr authorize code missing');
    }
    const fetchFn = options.fetchImpl ?? fetch;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 15_000);
    const onAbort = () => controller.abort();
    if (options.signal) {
        if (options.signal.aborted) controller.abort();
        else options.signal.addEventListener('abort', onAbort, { once: true });
    }
    try {
        const response = await fetchFn('https://jprx.m.qq.com/data/3078/forward', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ req: { platType: 3, loginAccType: 32, authCode: code, clientGuid: guid } }),
            signal: controller.signal,
        });
        if (response.status !== 200) {
            throw new Error(`PCMgr code exchange HTTP ${response.status}`);
        }
        const raw = Buffer.from(await response.arrayBuffer()).toString('utf8');
        let parsed: ExchangeResp;
        try {
            parsed = JSON.parse(raw);
        } catch {
            throw new Error('invalid PCMgr code exchange response');
        }
        const v = parsed?.data?.resp;
        if (typeof parsed?.ret !== 'number' || typeof v?.retCode !== 'number') {
            throw new Error('PCMgr code exchange missing result');
        }
        if (parsed.ret !== 0 || v.retCode !== 0) {
            throw new Error(`PCMgr code exchange rejected: gateway=${parsed.ret} business=${v.retCode}`);
        }
        let scopes: string[] = [];
        if (typeof v.wxscope === 'string') scopes = v.wxscope.split(',');
        else if (Array.isArray(v.wxscope)) scopes = v.wxscope.map(String);
        if (!scopes.some(s => s.trim() === 'snsapi_runtime_pcsdk')) {
            throw new Error('PCMgr authorization missing mini-program scope');
        }
        const accountId = Number(v.accountId);
        if (!Number.isSafeInteger(accountId) || accountId <= 0) {
            throw new Error('invalid PCMgr account identity');
        }
        let interval = Number(v.renewalTime);
        if (!Number.isSafeInteger(interval) || interval < 0 || interval > 365 * 86400) interval = 0;
        const creds: PcmgrCredentials = {
            accountId,
            loginKey: String(v.loginkey || ''),
            clientGuid: guid,
            openid: String(v.thirdPartyAccInfo?.bindAccount || ''),
            unionid: String(v.thirdPartyAccInfo?.unionId || ''),
            nickname: String(v.thirdPartyAccInfo?.nickName || ''),
            avatar: String(v.thirdPartyAccInfo?.headUrl || ''),
            renewedAt: Math.floor(Date.now() / 1000),
            renewInterval: interval,
        };
        validatePcmgrCredentials(creds);
        return creds;
    } finally {
        clearTimeout(timer);
        if (options.signal) options.signal.removeEventListener('abort', onAbort);
    }
}

// ---------------------------------------------------------------------------
// 原生 RPC 传输（conna.gj.qq.com）：cmd 395 引导 + 业务命令
// ---------------------------------------------------------------------------

function packetHeader(cmd: number, seq: number, size: number): Buffer {
    const b = Buffer.alloc(56);
    b.writeUInt16BE(11, 0);
    b.writeUInt16BE(cmd, 2);
    b.writeUInt16BE(56, 4);
    b.writeUInt16BE(0x5200, 6);
    b.writeUInt32BE(size >>> 0, 8);
    b.writeUInt32BE(seq >>> 0, 12);
    b.writeUInt16BE(1, 40);
    return b;
}

function readPacketBody(raw: Buffer, cmd: number, seq: number): Buffer {
    if (raw.length < 56 || raw.length > 2_000_000 ||
        raw.readUInt16BE(0) !== 11 || raw.readUInt16BE(2) !== cmd ||
        raw.readUInt16BE(4) !== 56 || raw.readUInt32BE(8) !== raw.length ||
        raw.readUInt32BE(12) !== seq) {
        throw new Error('PCMgr envelope mismatch');
    }
    return raw.subarray(56);
}

function nonceFor(iv: Buffer, seq: number, response: boolean): Buffer {
    const n = Buffer.from(iv);
    const offset = response ? 4 : 0;
    n.writeUInt32LE((n.readUInt32LE(offset) + seq) >>> 0, offset);
    return n;
}

function decryptPacket(raw: Buffer, key: Buffer, iv: Buffer, cmd: number, seq: number): Buffer {
    const body = readPacketBody(raw, cmd, seq);
    const tag = raw.subarray(24, 40);
    if (body.length === 0) {
        // 服务器返回空壳（仅 outer 头）：业务请求被拒（凭据无效/过期或风控），
        // 其 tag 不是有效 GCM 标签，直接给出明确错误而不是晦涩的认证失败。
        throw new Error(`PCMgr command ${cmd} rejected by server (empty response envelope)`);
    }
    const plain = crypto.createDecipheriv('aes-128-gcm', key, nonceFor(iv, seq, true));
    plain.setAAD(Buffer.alloc(0));
    plain.setAuthTag(tag);
    const decoded = Buffer.concat([plain.update(body), plain.final()]);
    if (decoded.length < 64 || decoded.readUInt16BE(0) !== 11 || decoded.readUInt16BE(2) !== cmd ||
        decoded.readUInt32BE(4) !== seq ||
        (decoded.readUInt32BE(8) !== decoded.length && !(cmd === 395 && decoded.readUInt32BE(8) === 64))) {
        throw new Error('PCMgr authenticated response invalid');
    }
    return decoded.subarray(64);
}

function appendKvBlob(b: Buffer, tag: number, v: Buffer): Buffer {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(v.length, 0);
    return Buffer.concat([b, Buffer.from([tag, 14, 1]), len, v]);
}

interface KvValue { kind: number; b: Buffer; }

function parseKv(raw: Buffer): Map<string, KvValue> {
    if (raw.length < 4) throw new Error('truncated PCMgr bootstrap');
    let i = 0;
    const count = raw.readUInt32BE(i);
    i += 4;
    if (count > 64) throw new Error('oversized PCMgr bootstrap');
    const widths = [0, 1, 1, 2, 2, 4, 4, 8, 8, 4, 8, 16, 20, -1, -1, -1, -1, 4, -1, 0];
    const values = new Map<string, KvValue>();
    for (let idx = 0; idx < count; idx++) {
        if (raw.length - i < 2) throw new Error('truncated PCMgr bootstrap key');
        const size = raw.readUInt16BE(i);
        i += 2;
        if (size < 1 || size > 128 || raw.length - i < size + 2) throw new Error('invalid PCMgr bootstrap key');
        const name = raw.subarray(i, i + size).toString('latin1').replace(/\0+$/, '');
        i += size;
        const kind = raw[i];
        i += 2;
        if (kind >= widths.length) throw new Error('invalid PCMgr bootstrap type');
        let length = widths[kind];
        if (length <= 0) {
            if (raw.length - i < 4) throw new Error('truncated PCMgr bootstrap length');
            length = raw.readUInt32BE(i);
            i += 4;
            if (length > raw.length - i) throw new Error('truncated PCMgr bootstrap value');
        }
        if (length > raw.length - i) throw new Error('truncated PCMgr bootstrap value');
        if (values.has(name)) throw new Error('duplicate PCMgr bootstrap key');
        values.set(name, { kind, b: raw.subarray(i, i + length) });
        i += length;
    }
    if (i !== raw.length) throw new Error('trailing PCMgr bootstrap data');
    return values;
}

async function exchangeRaw(packet: Buffer, options: { fetchImpl?: typeof fetch; timeoutMs?: number; signal?: AbortSignal }): Promise<Buffer> {
    const fetchFn = options.fetchImpl ?? fetch;
    const response = await fetchFn(NATIVE_ENDPOINT, {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: new Uint8Array(packet),
        redirect: 'error',
        signal: options.signal,
    });
    if (response.status !== 200) {
        throw new Error(`PCMgr transport HTTP ${response.status}`);
    }
    const raw = Buffer.from(await response.arrayBuffer());
    if (raw.length > 2_000_000) throw new Error('PCMgr response too large');
    return raw;
}

interface PcmgrCallOptions {
    fetchImpl?: typeof fetch;
    timeoutMs?: number;
    signal?: AbortSignal;
}

/** 执行一条允许的业务命令（20042 Renew / 20138 GetLoginBuffer）。 */
export async function pcmgrCall(cmd: 20042 | 20138, guid: Buffer, request: Buffer, options: PcmgrCallOptions = {}): Promise<Buffer> {
    if (typeof cmd !== 'number' || ![20042, 20138].includes(cmd) || guid.length !== 16 || request.length > 1_000_000) {
        throw new Error('invalid PCMgr call');
    }
    const timeoutMs = options.timeoutMs ?? 15_000;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const onAbort = () => controller.abort();
    if (options.signal) {
        if (options.signal.aborted) controller.abort();
        else options.signal.addEventListener('abort', onAbort, { once: true });
    }
    try {
        const seed = crypto.randomBytes(48);
        const key: Buffer = seed.subarray(0, 16);
        const iv: Buffer = seed.subarray(16, 28);
        const seq = seed.readUInt32LE(28) & 0x7ffffffe;
        let auth: Buffer = Buffer.from([0, 0, 0, 5]);
        auth = appendKvBlob(auth, 1, key);
        auth = appendKvBlob(auth, 2, iv);
        auth = Buffer.concat([auth, Buffer.from([3, 6, 1]), ((): Buffer => { const b = Buffer.alloc(4); b.writeUInt32LE(seq, 0); return b; })()]);
        auth = Buffer.concat([auth, Buffer.from([4, 8, 1]), Buffer.alloc(8)]);
        auth = appendKvBlob(auth, 5, guid);
        // 上游 transport.go 用 x509.ParsePKCS1PublicKey：这是 PKCS#1 (RSAPublicKey) 公钥。
        const pub = crypto.createPublicKey({
            key: Buffer.from(NATIVE_PUBLIC_KEY_B64, 'base64'),
            format: 'der',
            type: 'pkcs1',
        });
        const encrypted = crypto.publicEncrypt({ key: pub, padding: crypto.constants.RSA_PKCS1_PADDING }, auth);
        const bootstrap = Buffer.concat([packetHeader(395, seq, 56 + encrypted.length), encrypted]);
        const raw = await exchangeRaw(bootstrap, { fetchImpl: options.fetchImpl, signal: controller.signal });
        const plain = decryptPacket(raw, key, iv, 395, seq);
        const kv = parseKv(plain);
        const ret = kv.get('ret');
        if (!ret || ret.b.length !== 4 || ret.b.readUInt32LE(0) !== 0) {
            throw new Error('PCMgr bootstrap rejected');
        }
        const sessionKey = kv.get('session_key')?.b;
        const sessionIv = kv.get('session_aes_iv')?.b;
        const sessionId = kv.get('session_id')?.b;
        if (!sessionKey || sessionKey.length !== 16 || !sessionIv || sessionIv.length !== 12 || !sessionId || sessionId.length !== 8) {
            throw new Error('PCMgr bootstrap missing session');
        }
        const nextSeq = (seq + 1) >>> 0;
        let head = pbBytes(Buffer.alloc(0), 1, guid);
        head = pbBytes(head, 2, Buffer.alloc(0));
        head = pbBytes(head, 3, Buffer.from('thisisjustatestaccount', 'utf8'));
        let body = pbInt(Buffer.alloc(0), 1, nextSeq);
        body = pbInt(body, 2, cmd);
        body = pbBytes(body, 3, head);
        body = pbBytes(body, 4, request);
        const inner = Buffer.alloc(64);
        inner.writeUInt16BE(11, 0);
        inner.writeUInt16BE(cmd, 2);
        inner.writeUInt32BE(nextSeq, 4);
        inner.writeUInt32BE(64 + body.length, 8);
        inner.writeUInt32BE(2010, 12);
        inner.writeUInt32BE(nextSeq, 36);
        inner.writeUInt32BE(NATIVE_CLIENT_VERSION, 40);
        inner.writeUInt16BE(1, 60);
        const gcm = crypto.createCipheriv('aes-128-gcm', sessionKey, nonceFor(sessionIv, nextSeq, false));
        gcm.setAAD(Buffer.alloc(0));
        const sealedBody = Buffer.concat([inner, body]);
        const sealed = Buffer.concat([gcm.update(sealedBody), gcm.final()]);
        const authTag = sealed.subarray(sealed.length - 16);
        const cipherBody = sealed.subarray(0, sealed.length - 16);
        const outer = packetHeader(cmd, nextSeq, 56 + cipherBody.length);
        sessionId.copy(outer, 16);
        authTag.copy(outer, 24);
        const businessRaw = await exchangeRaw(Buffer.concat([outer, cipherBody]), { fetchImpl: options.fetchImpl, signal: controller.signal });
        const businessPlain = decryptPacket(businessRaw, sessionKey, sessionIv, cmd, nextSeq);
        const envelopeFields = parsePb(businessPlain);
        const f2 = envelopeFields.get(2);
        const f3 = envelopeFields.get(3);
        if (!f2 || f2.n !== BigInt(cmd) || !f3 || f3.wire !== 2) {
            throw new Error('PCMgr response command mismatch');
        }
        const response = parsePb(f3.b);
        const r1 = response.get(1);
        const r2 = response.get(2);
        const r3 = response.get(3);
        const r4 = response.get(4);
        if (!r1 || r1.n !== BigInt(nextSeq)) {
            throw new Error('PCMgr response sequence mismatch');
        }
        for (const f of [r2, r3]) {
            if (f && f.n !== 0n) {
                throw new Error(`PCMgr command ${cmd} rejected: code=${BigInt.asIntN(32, f.n)}`);
            }
        }
        if (!r4 || r4.wire !== 2 || r4.b.length === 0) {
            throw new Error('PCMgr response missing business data');
        }
        return r4.b;
    } finally {
        clearTimeout(timer);
        if (options.signal) options.signal.removeEventListener('abort', onAbort);
    }
}

// ---------------------------------------------------------------------------
// GetLoginBuffer (cmd 20138) / Renew (cmd 20042)
// ---------------------------------------------------------------------------

export interface PcmgrBufferRejectedError extends Error {
    code: number;
}

export function parsePcmgrBufferResponse(raw: Buffer): string {
    if (raw.length === 0 || raw.length > 2_000_000) {
        throw new Error('invalid PCMgr response size');
    }
    const fields = parsePb(raw);
    const codeField = fields.get(1);
    const bufferField = fields.get(3);
    const code = codeField && codeField.wire === 0 ? BigInt.asIntN(32, codeField.n) : 0n;
    const buffer = bufferField && bufferField.wire === 2 ? bufferField.b.toString('utf8') : '';
    if (code !== 0n) {
        const err = new Error(`PCMgr GetLoginBuffer rejected: code=${code}`) as PcmgrBufferRejectedError;
        err.code = Number(code);
        throw err;
    }
    if (!buffer) {
        throw new Error('PCMgr response has no login buffer');
    }
    return buffer;
}

/** 通过管家原生 RPC 获取 login buffer（base64，与 getNativeWxLoginCode 兼容）。 */
export async function pcmgrFetchBuffer(creds: PcmgrCredentials, options: PcmgrCallOptions = {}): Promise<string> {
    validatePcmgrCredentials(creds);
    const guid = Buffer.from(creds.clientGuid, 'hex');
    let req = pbInt(Buffer.alloc(0), 1, creds.accountId);
    req = pbBytes(req, 2, Buffer.from(creds.loginKey, 'utf8'));
    req = pbBytes(req, 3, Buffer.from(creds.clientGuid, 'utf8'));
    const raw = await pcmgrCall(20138, guid, req, options);
    const buffer = parsePcmgrBufferResponse(raw);
    const decoded = Buffer.from(buffer, 'base64');
    const fields = parsePb(decoded);
    const f1 = fields.get(1);
    const f2 = fields.get(2);
    const f3 = fields.get(3);
    if (!f1 || !f1.b.length || !f2 || !f2.b.length || !f3 || f3.b.toString('utf8') !== PCMGR_HOST_APP_ID) {
        throw new Error('PCMgr ticket provider mismatch');
    }
    return buffer;
}

/** 续期凭据（cmd 20042），返回新凭据。 */
export async function pcmgrRenew(creds: PcmgrCredentials, options: PcmgrCallOptions = {}): Promise<PcmgrCredentials> {
    validatePcmgrCredentials(creds);
    const guid = Buffer.from(creds.clientGuid, 'hex');
    let req = pbInt(Buffer.alloc(0), 1, 2);
    req = pbInt(req, 2, creds.accountId);
    req = pbBytes(req, 3, Buffer.from(creds.loginKey, 'utf8'));
    req = pbBytes(req, 4, Buffer.from(creds.clientGuid, 'utf8'));
    const raw = await pcmgrCall(20042, guid, req, options);
    const fields = parsePb(raw);
    const f1 = fields.get(1);
    const f2 = fields.get(2);
    const f3 = fields.get(3);
    const f4 = fields.get(4);
    const f5 = fields.get(5);
    if (!f1 || f1.wire !== 0 || f1.n !== 0n) {
        const code = f1 ? BigInt.asIntN(32, f1.n) : -1n;
        const err = new Error(`PCMgr command 20042 rejected: code=${code}`) as PcmgrBufferRejectedError;
        err.code = Number(code);
        throw err;
    }
    if (!f2 || f2.n !== 2n || !f3 || f3.n !== BigInt(creds.accountId) || !f4 || f4.wire !== 2 || !f5 || f5.n < 1n || f5.n > 0x7fffffffn) {
        throw new Error('PCMgr renewal identity or interval mismatch');
    }
    const renewed: PcmgrCredentials = {
        ...creds,
        loginKey: f4.b.toString('utf8'),
        renewInterval: Number(f5.n),
        renewedAt: Math.floor(Date.now() / 1000),
    };
    validatePcmgrCredentials(renewed);
    return renewed;
}
