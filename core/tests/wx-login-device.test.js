const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
    WxLoginService,
    summarizeCallbackErrorBody,
    isDeviceAuthRejectedBody,
} = require('../dist/services/wx-login/service');
const { FileWxLoginDeviceStore } = require('../dist/services/wx-login/device-store');
const { isPCAppstoreQimei36 } = require('../dist/services/wx-login/qimei-profile');

function stubPcQimei36(guid) {
    const hash = crypto.createHash('sha1').update(`stub-qimei:${guid}`).digest('hex');
    return `${hash.slice(0, 24)}3000${hash.slice(24, 32)}`;
}

function memoryStore(initial = {}) {
    const accounts = new Map(Object.entries(initial));
    return {
        accounts,
        get(id) { const d = accounts.get(String(id)); return d ? { ...d } : undefined; },
        set(id, d) { accounts.set(String(id), { ...d }); },
        delete(id) { accounts.delete(String(id)); },
        entries() { return Array.from(accounts, ([id, d]) => [id, { ...d }]); },
    };
}

function qrFetch(responses) {
    const calls = [];
    global.fetch = async (url, init = {}) => {
        calls.push({ url: String(url), init });
        const next = responses.shift();
        assert.notEqual(next, undefined, `unexpected fetch ${url}`);
        const status = typeof next === 'object' ? next.status : 200;
        const body = typeof next === 'object' ? next.body : next;
        const headers = new Headers();
        if (String(url).includes('/pc_yyb/pcyyb_oauth') && status === 200) {
            headers.append('set-cookie', 'openid=openid-value; Path=/');
            headers.append('set-cookie', 'accesstoken=access-token-value; Path=/');
        }
        return { status, headers, arrayBuffer: async () => Buffer.from(body) };
    };
    return calls;
}

const QR_PAGE = '<html><img src="/connect/qrcode/test-uuid-123" /></html>';
const OK_TAIL = [
    '{}',
    JSON.stringify({ code: 0, ext_info: { list_s: { login_buffer: { value: ['login-buffer'] } } } }),
    JSON.stringify({ code: 0, nick_name: 'n' }),
];

function makeService(store, hooks = {}) {
    const minted = [];
    const acquired = [];
    const released = [];
    const service = new WxLoginService({
        deviceStore: store,
        mintQimei36: async guid => { minted.push(guid); return stubPcQimei36(guid); },
        acquireSubscription: async (guid, q) => { acquired.push([guid, q]); if (hooks.acquireFail?.(guid)) throw new Error('subscribe handshake failed'); },
        releaseSubscription: guid => { released.push(guid); },
    });
    return { service, minted, acquired, released };
}

test('per-account device: different accountIds get independent guid, same accountId reuses across sessions', async () => {
    const originalFetch = global.fetch;
    const store = memoryStore();
    const { service, minted, released } = makeService(store);
    try {
        qrFetch([QR_PAGE, 'jpeg', QR_PAGE, 'jpeg', QR_PAGE, 'jpeg', ...OK_TAIL]);
        const a1 = await service.createQrSession({ accountId: '1' });
        const b1 = await service.createQrSession({ accountId: '2' });
        const a2 = await service.createQrSession({ accountId: '1' });
        assert.equal(minted.length, 2);
        assert.notEqual(a1.session.state, b1.session.state);
        assert.notEqual(a1.session.qimei36, b1.session.qimei36);
        assert.equal(a2.session.state, a1.session.state);
        assert.equal(a2.session.qimei36, a1.session.qimei36);
        assert.equal(a1.session.accountId, '1');
        assert.equal(store.get('1').guid, a1.session.state);
        assert.equal(store.get('2').guid, b1.session.state);

        a1.session.oauthCode = 'oauth-code';
        await service.confirm(a1.session);
        service.destroy(a1.session);
        service.destroy(a2.session);
        service.destroy(b1.session);
        assert.deepEqual(released, [], 'bound account subscriptions stay resident');

        // 模拟重启：新实例从 store 读取同一账号设备
        qrFetch([QR_PAGE, 'jpeg']);
        const restarted = makeService(store);
        const a3 = await restarted.service.createQrSession({ accountId: '1' });
        assert.equal(a3.session.state, a1.session.state);
        assert.equal(restarted.minted.length, 0);
    } finally {
        global.fetch = originalFetch;
    }
});

test('per-account device: invalid stored record is replaced by a freshly minted device for that account only', async () => {
    const originalFetch = global.fetch;
    const guid2 = 'b'.repeat(32);
    const store = memoryStore({ 1: { guid: 'not-a-guid', qimei36: 'x' }, 2: { guid: guid2, qimei36: stubPcQimei36(guid2) } });
    const { service, minted } = makeService(store);
    try {
        qrFetch([QR_PAGE, 'jpeg']);
        const { session } = await service.createQrSession({ accountId: '1' });
        assert.equal(minted.length, 1);
        assert.match(session.state, /^[0-9a-f]{32}$/);
        assert.equal(store.get('1').guid, session.state);
        assert.equal(isPCAppstoreQimei36(store.get('1').qimei36), true);
        assert.equal(store.get('2').guid, guid2);
    } finally {
        global.fetch = originalFetch;
    }
});

test('per-account device: YYB_APPSTORE_QIMEI36 override still wins for qimei36 while account guid is reused', async () => {
    const originalFetch = global.fetch;
    const originalEnv = process.env.YYB_APPSTORE_QIMEI36;
    const guid = 'b'.repeat(32);
    const envQimei = `${'c'.repeat(24)}3000${'d'.repeat(8)}`;
    process.env.YYB_APPSTORE_QIMEI36 = envQimei;
    const store = memoryStore({ 7: { guid, qimei36: stubPcQimei36(guid) } });
    const acquired = [];
    const service = new WxLoginService({
        deviceStore: store,
        mintQimei36: async () => { throw new Error('must not mint'); },
        acquireSubscription: async (g, q) => { acquired.push([g, q]); },
        releaseSubscription: () => {},
    });
    try {
        qrFetch([QR_PAGE, 'jpeg']);
        const { session } = await service.createQrSession({ accountId: '7' });
        assert.equal(session.state, guid);
        assert.equal(session.qimei36, envQimei);
        assert.deepEqual(acquired, [[guid, envQimei]]);
    } finally {
        global.fetch = originalFetch;
        if (originalEnv === undefined) delete process.env.YYB_APPSTORE_QIMEI36;
        else process.env.YYB_APPSTORE_QIMEI36 = originalEnv;
    }
});

test('new account (no accountId): temporary device never reuses existing account devices, released on destroy, persisted after binding', async () => {
    const originalFetch = global.fetch;
    const store = memoryStore();
    const { service, released, acquired } = makeService(store);
    try {
        qrFetch([QR_PAGE, 'jpeg', QR_PAGE, 'jpeg', QR_PAGE, 'jpeg', QR_PAGE, 'jpeg']);
        const existing = await service.createQrSession({ accountId: '1' });
        const t1 = await service.createQrSession();
        const t2 = await service.createQrSession();
        assert.equal(t1.session.accountId, undefined);
        assert.equal(t1.session.persistentDevice, false);
        assert.notEqual(t1.session.state, existing.session.state);
        assert.notEqual(t2.session.state, existing.session.state);
        assert.notEqual(t1.session.state, t2.session.state);
        assert.equal(store.accounts.size, 1, 'temporary devices are not persisted before the account is created');

        // 放弃的临时任务：释放自己的订阅
        service.destroy(t2.session);
        assert.deepEqual(released, [t2.session.state]);

        // 取到 code 后记住 taskId -> 设备，账号创建成功后绑定
        service.rememberPendingDevice('task-1', t1.session);
        service.destroy(t1.session);
        assert.equal(await service.bindPendingDevice('task-1', '5'), true);
        assert.equal(store.get('5').guid, t1.session.state);
        assert.equal(store.get('5').qimei36, t1.session.qimei36);
        assert.deepEqual(acquired.at(-1), [t1.session.state, t1.session.qimei36], 'bound device subscription becomes resident');
        assert.equal(await service.bindPendingDevice('task-1', '6'), false, 'pending binding is single-use');
        assert.equal(await service.bindPendingDevice('missing', '6'), false);

        const again = await service.createQrSession({ accountId: '5' });
        assert.equal(again.session.state, t1.session.state);
        assert.equal(store.get('1').guid, existing.session.state);
    } finally {
        global.fetch = originalFetch;
    }
});

test('pending binding: owner mismatch is rejected (multi-user)', async () => {
    const originalFetch = global.fetch;
    const store = memoryStore();
    const { service } = makeService(store);
    try {
        qrFetch([QR_PAGE, 'jpeg']);
        const t = await service.createQrSession();
        service.rememberPendingDevice('task-owner', t.session, 'alice');
        assert.equal(await service.bindPendingDevice('task-owner', '9', 'bob'), false);
        assert.equal(store.get('9'), undefined);
        assert.equal(await service.bindPendingDevice('task-owner', '9', 'alice'), true);
        assert.equal(store.get('9').guid, t.session.state);
    } finally {
        global.fetch = originalFetch;
    }
});

test('per-account rotation: subscribe failure rotates only that account', async () => {
    const originalFetch = global.fetch;
    const g1 = '1'.repeat(32);
    const g2 = '2'.repeat(32);
    const store = memoryStore({ 1: { guid: g1, qimei36: stubPcQimei36(g1) }, 2: { guid: g2, qimei36: stubPcQimei36(g2) } });
    const { service, released } = makeService(store, { acquireFail: guid => guid === g1 });
    try {
        await assert.rejects(service.createQrSession({ accountId: '1' }), /subscribe handshake failed/);
        assert.equal(store.get('1'), undefined);
        assert.equal(store.get('2').guid, g2);
        assert.deepEqual(released, [g1]);
    } finally {
        global.fetch = originalFetch;
    }
});

test('403 with -107 / RC_NO_AUTH_ERR keeps the account device binding (no rotation) and reports sanitized diagnostics', async () => {
    const originalFetch = global.fetch;
    const g1 = '1'.repeat(32);
    const g2 = '2'.repeat(32);
    const store = memoryStore({ 2: { guid: g2, qimei36: stubPcQimei36(g2) }, 3: { guid: g1, qimei36: stubPcQimei36(g1) } });
    const { service, released } = makeService(store);
    try {
        for (const body of ['{"ret":-107,"msg":"RC_NO_AUTH_ERR"}', '{"code":-107,"msg":"RC_NO_AUTH_ERR"}', 'Forbidden']) {
            released.length = 0;
            qrFetch([{ status: 403, body }]);
            const session = { cookies: new Map(), uuid: 'u', state: g2, qimei36: stubPcQimei36(g2), guidRegistered: true, persistentDevice: true, accountId: '2', oauthCode: 'oauth-code' };
            await assert.rejects(service.confirm(session), err => {
                if (body.includes('-107')) {
                    assert.equal(err.message, `HTTP 403: ${body.includes('ret') ? 'ret' : 'code'}=-107, msg=RC_NO_AUTH_ERR`.replace(/^/, 'WeChat authorization callback failed (').concat(')'));
                } else {
                    assert.equal(err.message, 'WeChat authorization callback failed (HTTP 403: Forbidden)');
                }
                return true;
            });
            assert.equal(store.get('2').guid, g2, `binding kept for body=${body}`);
            assert.equal(store.get('3').guid, g1, 'other account untouched');
            assert.deepEqual(released, [], 'subscription of the bound device is not released');
        }

        // 下次该账号扫码仍复用原 guid
        qrFetch([QR_PAGE, 'jpeg']);
        const again = await service.createQrSession({ accountId: '2' });
        assert.equal(again.session.state, g2);
    } finally {
        global.fetch = originalFetch;
    }
});

test('deleting an account removes only its device binding and releases its subscription', async () => {
    const g1 = '1'.repeat(32);
    const g2 = '2'.repeat(32);
    const store = memoryStore({ 1: { guid: g1, qimei36: stubPcQimei36(g1) }, 2: { guid: g2, qimei36: stubPcQimei36(g2) } });
    const { service, released } = makeService(store);
    service.forgetAccountDevice('1');
    assert.equal(store.get('1'), undefined);
    assert.equal(store.get('2').guid, g2);
    assert.deepEqual(released, [g1]);
    service.forgetAccountDevice('1');
    assert.deepEqual(released, [g1]);
});

test('file device store: per-account v2 format, 0600 atomic write, legacy single-device file ignored', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wx-login-device-'));
    try {
        const file = path.join(dir, 'nested', 'wx-login-device.json');
        const store = new FileWxLoginDeviceStore(file);
        assert.equal(store.get('1'), undefined);
        const g1 = 'a'.repeat(32);
        const g2 = 'b'.repeat(32);
        store.set('1', { guid: g1, qimei36: stubPcQimei36(g1) });
        store.set('2', { guid: g2, qimei36: stubPcQimei36(g2) });
        // Windows 的 POSIX 权限位语义不同（chmod 0600 也报告 0666），仅在非 Windows 断言。
        if (process.platform !== 'win32') {
            assert.equal(fs.statSync(file).mode & 0o777, 0o600);
        }
        assert.deepEqual(fs.readdirSync(path.dirname(file)), ['wx-login-device.json'], 'no temp file left');
        const onDisk = JSON.parse(fs.readFileSync(file, 'utf8'));
        assert.equal(onDisk.version, 2);
        assert.deepEqual(Object.keys(onDisk.accounts).sort(), ['1', '2']);
        assert.equal(store.get('1').guid, g1);
        assert.equal(store.get('2').qimei36, stubPcQimei36(g2));
        store.delete('1');
        assert.equal(store.get('1'), undefined);
        assert.equal(store.get('2').guid, g2);
        store.delete('1');

        // 旧版单设备格式：忽略，不分配给任何账号
        fs.writeFileSync(file, JSON.stringify({ guid: g1, qimei36: stubPcQimei36(g1), updatedAt: 'x' }));
        assert.equal(store.get('1'), undefined);
        assert.equal(store.get('2'), undefined);
        assert.deepEqual(store.entries(), []);
        store.set('3', { guid: g2, qimei36: stubPcQimei36(g2) });
        assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).version, 2);
        assert.equal(store.get('3').guid, g2);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('device store write failure does not block QR login', async () => {
    const originalFetch = global.fetch;
    const store = {
        get() { return undefined; },
        set() { throw new Error('EROFS: read-only file system'); },
        delete() {},
    };
    const { service, minted } = makeService(store);
    try {
        qrFetch([QR_PAGE, 'jpeg', QR_PAGE, 'jpeg']);
        const a = await service.createQrSession({ accountId: '1' });
        const b = await service.createQrSession({ accountId: '1' });
        assert.equal(minted.length, 1, 'memory device reused when disk write fails');
        assert.equal(a.session.state, b.session.state);
    } finally {
        global.fetch = originalFetch;
    }
});

test('callback error summary extracts JSON fields, strips HTML and redacts secrets', () => {
    assert.equal(summarizeCallbackErrorBody(Buffer.from('')), '');
    assert.equal(
        summarizeCallbackErrorBody(Buffer.from(JSON.stringify({ ret: -107, msg: 'RC_NO_AUTH_ERR', data: { openid: 'secret-openid' } }))),
        'ret=-107, msg=RC_NO_AUTH_ERR',
    );
    assert.equal(summarizeCallbackErrorBody(Buffer.from(JSON.stringify({ code: -107 }))), 'code=-107');
    const html = summarizeCallbackErrorBody(Buffer.from('<html>\n<body><h1>403 Forbidden</h1>\n<p>denied</p></body></html>'));
    assert.equal(html, '403 Forbidden denied');
    const leaky = summarizeCallbackErrorBody(Buffer.from(
        `denied code=031abc&openid=oXYZ guid=${'a'.repeat(32)} qimei36=${'b'.repeat(36)} accesstoken=tok123 loginBuffer=lb`,
    ));
    for (const secret of ['031abc', 'oXYZ', 'a'.repeat(32), 'b'.repeat(36), 'tok123', 'lb']) {
        assert.equal(leaky.includes(secret), false, `leaked ${secret}: ${leaky}`);
    }
    assert.equal(summarizeCallbackErrorBody(Buffer.from('Cookie: foo=bar; sid=x')), 'Cookie: [REDACTED]');
    const jsonLeak = summarizeCallbackErrorBody(Buffer.from(JSON.stringify({ code: 'oauth-secret-code', message: 'bad', guid: 'x' })));
    assert.equal(jsonLeak.includes('oauth-secret-code'), false);
    assert.ok(jsonLeak.includes('message=bad'));
    const long = summarizeCallbackErrorBody(Buffer.from('x'.repeat(500)));
    assert.ok(long.length <= 200);
    assert.equal(isDeviceAuthRejectedBody(Buffer.from('{"ret":-107}')), true);
    assert.equal(isDeviceAuthRejectedBody(Buffer.from('RC_NO_AUTH_ERR')), true);
    assert.equal(isDeviceAuthRejectedBody(Buffer.from('ret=-1070')), false);
    assert.equal(isDeviceAuthRejectedBody(Buffer.from('Forbidden')), false);
});

test('callback 403 error message and warn log carry the sanitized reason', async () => {
    const originalFetch = global.fetch;
    const state = 'a'.repeat(32);
    const session = {
        cookies: new Map(), uuid: 'u', state, qimei36: stubPcQimei36(state), guidRegistered: true, oauthCode: 'oauth-secret-code',
    };
    const service = new WxLoginService({
        mintQimei36: async g => stubPcQimei36(g),
        acquireSubscription: async () => {},
        releaseSubscription: () => {},
    });
    try {
        qrFetch([{ status: 403, body: JSON.stringify({ ret: 403, msg: 'risk control', code: 'oauth-secret-code' }) }]);
        await assert.rejects(service.confirm(session), err => {
            assert.match(err.message, /^WeChat authorization callback failed \(HTTP 403: /);
            assert.ok(err.message.includes('msg=risk control'), err.message);
            assert.equal(err.message.includes('oauth-secret-code'), false, err.message);
            return true;
        });
        qrFetch([{ status: 403, body: '' }]);
        await assert.rejects(service.confirm(session), err => {
            assert.equal(err.message, 'WeChat authorization callback failed (HTTP 403)');
            return true;
        });
    } finally {
        global.fetch = originalFetch;
    }
});

test('ws subscription heartbeat sends ping control frame (type=2) and type=5 attribute frame over a local loopback server', async (t) => {
    const { WebSocketServer } = require('ws');
    const { __subscriptionTestHooks } = require('../dist/services/wx-login/service');
    const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    await new Promise(resolve => wss.once('listening', resolve));
    const port = wss.address().port;
    const received = [];
    const pings = [];
    let userAgent = '';
    wss.on('connection', (socket, req) => {
        userAgent = String(req.headers['user-agent'] || '');
        socket.on('message', (data) => {
            const text = data.toString('utf8');
            received.push(text);
            if (text.includes('"type":1')) socket.send(Buffer.from('{"Ret":0,"Msg":"ok"}'));
        });
        socket.on('ping', data => { pings.push(data.toString('utf8')); });
    });
    const originalUrl = process.env.YYB_APPSTORE_SUBSCRIBE_URL;
    process.env.YYB_APPSTORE_SUBSCRIBE_URL = `ws://127.0.0.1:${port}/pcyyb/subscribe`;
    const guid = 'c'.repeat(32);
    try {
        t.mock.timers.enable({ apis: ['setInterval'] });
        await __subscriptionTestHooks.acquire(guid, stubPcQimei36(guid));
        assert.equal(received.length, 1);
        assert.deepEqual(JSON.parse(received[0]), { guid, type: 1, qimei36: stubPcQimei36(guid) });
        assert.match(userAgent, /YYBAppClient\//);

        t.mock.timers.tick(__subscriptionTestHooks.pingIntervalMs);
        await new Promise(resolve => setTimeout(resolve, 200));
        assert.deepEqual(pings, [JSON.stringify({ guid, type: 2 })], 'ping control frame sent');
        assert.equal(received.length, 2, 'type=5 attribute frame sent after ping');
        const attr = JSON.parse(received[1]);
        assert.equal(attr.type, 5);
        assert.equal(attr.guid, guid);
        assert.equal(attr.attr.env_info.qimei, stubPcQimei36(guid));

        t.mock.timers.reset();
        __subscriptionTestHooks.release(guid);
        await new Promise(resolve => setTimeout(resolve, 100));
        assert.equal(wss.clients.size, 0, 'release closes the ws connection');
    } finally {
        t.mock.timers.reset();
        __subscriptionTestHooks.release(guid);
        if (originalUrl === undefined) delete process.env.YYB_APPSTORE_SUBSCRIBE_URL;
        else process.env.YYB_APPSTORE_SUBSCRIBE_URL = originalUrl;
        for (const c of wss.clients) c.terminate();
        await new Promise(resolve => wss.close(resolve));
    }
});
