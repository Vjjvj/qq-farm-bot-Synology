const test = require('node:test');
const assert = require('node:assert/strict');

const {
    PCMGR_HOST_APP_ID,
    pbBytes,
    pbInt,
    parsePb,
    parsePcmgrBufferResponse,
    pcmgrExchangeCode,
    validatePcmgrCredentials,
} = require('../dist/services/wx-login/pcmgr-protocol');

function stubGuid() {
    return 'a'.repeat(32);
}

function stubPcmgrBuffer() {
    // 标准登录 buffer：field1=ticket, field2=device, field3=hostAppID
    return Buffer.concat([
        pbBytes(Buffer.alloc(0), 1, Buffer.from('ticket-bytes')),
        pbBytes(Buffer.alloc(0), 2, Buffer.from('device-bytes')),
        pbBytes(Buffer.alloc(0), 3, Buffer.from(PCMGR_HOST_APP_ID)),
    ]).toString('base64');
}

test('pcmgr parsePb roundtrip and duplicate detection', () => {
    const buf = Buffer.concat([
        pbInt(Buffer.alloc(0), 1, 42),
        pbBytes(Buffer.alloc(0), 2, Buffer.from('hello')),
    ]);
    const fields = parsePb(buf);
    assert.equal(fields.get(1).n, 42n);
    assert.equal(fields.get(2).b.toString(), 'hello');

    const duplicated = Buffer.concat([
        pbInt(Buffer.alloc(0), 1, 1),
        pbInt(Buffer.alloc(0), 1, 2),
    ]);
    assert.throws(() => parsePb(duplicated), /duplicate/);
});

test('pcmgr parsePcmgrBufferResponse rejects non-zero business code', () => {
    const rejected = pbInt(Buffer.alloc(0), 1, 6);
    assert.throws(() => parsePcmgrBufferResponse(rejected), /code=6/);
    assert.throws(() => parsePcmgrBufferResponse(Buffer.alloc(0)), /response size/);

    const empty = pbBytes(Buffer.alloc(0), 3, Buffer.alloc(0));
    assert.throws(() => parsePcmgrBufferResponse(empty), /no login buffer/);

    assert.equal(parsePcmgrBufferResponse(pbBytes(Buffer.alloc(0), 3, Buffer.from(stubPcmgrBuffer()))), stubPcmgrBuffer());
});

function mockFetchOnce(status, body) {
    const calls = [];
    const impl = async (url, init = {}) => {
        calls.push({ url: String(url), init });
        return {
            status,
            arrayBuffer: async () => Buffer.from(typeof body === 'string' ? body : JSON.stringify(body)),
        };
    };
    return { calls, impl };
}

test('pcmgrExchangeCode validates scope, identity, and credentials', async () => {
    const good = {
        ret: 0,
        data: { resp: { retCode: 0, accountId: '12345', loginkey: 'k'.repeat(16), renewalTime: 86400 * 30, wxscope: 'snsapi_userinfo,snsapi_runtime_pcsdk', thirdPartyAccInfo: { bindAccount: 'openid-x', unionId: 'union-x', nickName: '管家昵称', headUrl: 'https://a/av.jpg' } } },
    };
    const { impl } = mockFetchOnce(200, JSON.stringify(good));
    const creds = await pcmgrExchangeCode('the-code', stubGuid(), { fetchImpl: impl });
    assert.equal(creds.accountId, 12345);
    assert.equal(creds.openid, 'openid-x');
    assert.equal(creds.nickname, '管家昵称');
    assert.equal(creds.renewInterval, 86400 * 30);
    validatePcmgrCredentialsOk(creds);

    // 缺少小程序 scope
    const noScope = { ret: 0, data: { resp: { retCode: 0, accountId: '12345', loginkey: 'k', wxscope: 'snsapi_userinfo' } } };
    await assert.rejects(
        () => pcmgrExchangeCode('c', stubGuid(), { fetchImpl: mockFetchOnce(200, JSON.stringify(noScope)).impl }),
        /mini-program scope/,
    );

    // 业务拒绝
    const rejected = { ret: 0, data: { resp: { retCode: -3 } } };
    await assert.rejects(
        () => pcmgrExchangeCode('c', stubGuid(), { fetchImpl: mockFetchOnce(200, JSON.stringify(rejected)).impl }),
        /gateway=0 business=-3/,
    );
});

function validatePcmgrCredentialsOk(creds) {
    assert.doesNotThrow(() => validatePcmgrCredentials(creds));
}

test('pcmgrFetchBuffer provider mismatch defense (via decoded buffer fields)', () => {
    // 本地无法直连 conna.gj.qq.com 原生 RPC；只验证 provider 校验用的解码逻辑。
    const badProviderBuffer = Buffer.concat([
        pbBytes(Buffer.alloc(0), 1, Buffer.from('ticket')),
        pbBytes(Buffer.alloc(0), 2, Buffer.from('device')),
        pbBytes(Buffer.alloc(0), 3, Buffer.from('wx0000000000000000')),
    ]).toString('base64');
    const decoded = Buffer.from(badProviderBuffer, 'base64');
    const fields = parsePb(decoded);
    assert.equal(fields.get(3).b.toString(), 'wx0000000000000000');
    assert.notEqual(fields.get(3).b.toString(), PCMGR_HOST_APP_ID);
});

test('pcmgr credential validation rejects malformed inputs', () => {
    // 非法 guid
    assert.throws(() => validatePcmgrCredentials({ accountId: 1, loginKey: 'k', clientGuid: 'ZZ', openid: '', unionid: '', nickname: '', avatar: '', renewedAt: 0, renewInterval: 0 }), /invalid PCMgr credentials/);
    // 非法 accountId
    assert.throws(() => validatePcmgrCredentials({ accountId: 0, loginKey: 'k', clientGuid: stubGuid(), openid: '', unionid: '', nickname: '', avatar: '', renewedAt: 0, renewInterval: 0 }), /invalid PCMgr credentials/);
    // 空 loginKey
    assert.throws(() => validatePcmgrCredentials({ accountId: 1, loginKey: '', clientGuid: stubGuid(), openid: '', unionid: '', nickname: '', avatar: '', renewedAt: 0, renewInterval: 0 }), /invalid PCMgr credentials/);
});
