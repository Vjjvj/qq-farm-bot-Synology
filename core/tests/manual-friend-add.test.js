// 在线手动加好友：解析、去重、分享链接 Enter(reason=5, share_key) → ApplyFriend → Leave / 按 GID / auto、Enter 失败、批量上限
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const protobuf = require('protobufjs');

const protoDir = path.resolve(__dirname, '../src/proto');
const root = new protobuf.Root();
root.resolvePath = (_o, t) => path.join(protoDir, path.basename(t));
root.loadSync(path.join(protoDir, 'friendpb.proto'), { keepCase: true });
const ApplyFriendRequest = root.lookupType('gamepb.friendpb.ApplyFriendRequest');
const ApplyFriendReply = root.lookupType('gamepb.friendpb.ApplyFriendReply');

function gameError(code, message) {
    const e = new Error(`gamepb 错误: code=${code} ${message}`);
    e.code = code;
    e.errorMessage = message;
    return e;
}

function harness({ platform = 'wx', enter, applyError, arkError, friends = [], friendsError, friendsPartial, accountId = 'test-account', storeDir } = {}) {
    const calls = [];
    const logs = [];
    const sleeps = [];
    const mock = (name, exports) => { const id = require.resolve(name); require.cache[id] = { id, filename: id, loaded: true, exports }; };
    mock('../dist/config/config', { CONFIG: { platform } });
    mock('../dist/utils/proto', { types: { ApplyFriendRequest, ApplyFriendReply } });
    mock('../dist/utils/utils', {
        toLong: v => Number(v) || 0,
        sleep: async ms => { sleeps.push(ms); },
        log: (tag, msg, extra) => { logs.push({ tag, msg, extra }); },
    });
    mock('../dist/utils/network', {
        sendMsgAsync: async (service, method, bytes) => {
            calls.push({ service, method, req: ApplyFriendRequest.toObject(ApplyFriendRequest.decode(bytes), { longs: Number }) });
            if (applyError) throw applyError;
            return { body: Buffer.alloc(0) };
        },
    });
    mock('../dist/services/friend/api', {
        getAllFriends: async () => {
            calls.push({ method: 'GetAllFriends' });
            if (friendsError) throw friendsError;
            return { game_friends: friends.map(gid => ({ gid, name: 'f' + gid })), ...(friendsPartial ? { partial: true } : {}) };
        },
        enterFriendFarm: async (gid, opts) => {
            calls.push({ method: 'Enter', gid, ...(opts && typeof opts === 'object' ? { opts } : {}) });
            if (enter) return enter(gid);
            return { apply_key: `abcdef0123456789:${gid}` };
        },
        leaveFriendFarm: async (gid) => { calls.push({ method: 'Leave', gid }); },
    });
    mock('../dist/services/invite', {
        sendReportArkClick: async (uid, openid, shareSource) => {
            calls.push({ method: 'ReportArkClick', uid, openid, shareSource });
            if (arkError) throw arkError;
            return {};
        },
    });
    const id = require.resolve('../dist/services/friend/manual-friend-add');
    delete require.cache[id];
    const mod = require(id);
    // 已申请记录写入独立临时目录，避免污染真实数据目录，也避免测试之间互相影响
    const dir = storeDir || fs.mkdtempSync(path.join(os.tmpdir(), 'qqfarm-applied-'));
    const wrap = (fn) => (payload, options = {}) => fn(payload, { accountId, storeDir: dir, ...options });
    for (const name of ['manualAddFriends', 'previewManualAddFriends', 'startManualAddFriendsJob']) {
        mod[name] = wrap(mod[name].bind(mod));
    }
    const origClear = mod.clearManualAddAppliedHistory.bind(mod);
    mod.clearManualAddAppliedHistory = (options = {}) => origClear({ accountId, storeDir: dir, ...options });
    return { mod, calls, logs, sleeps, storeDir: dir, accountId, store: require('../dist/services/friend/manual-friend-applied') };
}

const share = (uid, extra = '') => `?uid=${uid}&openid=test_openid_1234567890123456&share_key=0123456789abcdef0123456789abcdef&share_source=1&doc_id=10&swt=0${extra}`;

test('proto：ApplyFriend 与 EnterReply.apply_key 字段存在', () => {
    const f = ApplyFriendRequest.fields;
    assert.equal(f.friend_gid.id, 1);
    assert.equal(f.apply_key.id, 2);
    assert.equal(f.source.id, 3);
    const vroot = new protobuf.Root();
    vroot.resolvePath = (_o, t) => path.join(protoDir, path.basename(t));
    vroot.loadSync(path.join(protoDir, 'visitpb.proto'), { keepCase: true });
    const enterReply = vroot.lookupType('gamepb.visitpb.EnterReply');
    assert.equal(enterReply.fields.apply_key.id, 10);
    assert.equal(enterReply.fields.is_tourist.id, 9);
    const enterReq = vroot.lookupType('gamepb.visitpb.EnterRequest').fields;
    assert.equal(enterReq.host_gid.id, 1);
    assert.equal(enterReq.reason.id, 2);
    assert.equal(enterReq.host_type.id, 3);
    assert.equal(enterReq.share_id.id, 4);
    assert.equal(enterReq.share_open_id.id, 5);
    assert.equal(enterReq.share_cfg_id.id, 6);
    assert.equal(enterReq.share_key.id, 7);
});

test('解析：? 开头、纯 query、完整 URL、&amp; 转义、纯 GID', () => {
    const { mod } = harness();
    const a = mod.parseLine(share('1234567890'));
    assert.equal(a.uid, '1234567890');
    assert.equal(a.openid, 'test_openid_1234567890123456');
    assert.equal(a.shareKey, '0123456789abcdef0123456789abcdef');
    assert.equal(a.shareSource, '1');
    assert.equal(mod.parseLine(share('1234567890').slice(1)).uid, '1234567890');
    const url = mod.parseLine(`https://example.invalid/page?uid=1234567890&amp;openid=test_openid_1234567890123456&amp;share_source=1`);
    assert.equal(url.uid, '1234567890');
    assert.equal(url.openid, 'test_openid_1234567890123456');
    const xml = mod.parseLine(`<pagepath><![CDATA[${share('1234567890')}]]></pagepath>`);
    assert.equal(xml.uid, '1234567890');
    const g = mod.parseLine(' 2345678901 ');
    assert.equal(g.pureGid, '2345678901');
    assert.equal(mod.parseLine('abc').uid, '');
});

test('去重：同一 uid 的分享链接与纯 GID 只保留一次，保留顺序', () => {
    const { mod } = harness();
    const items = mod.parseAndDedupe([share('1234567890'), '1234567890', '2345678901', '', share('1234567890').slice(1)].join('\n'));
    assert.deepEqual(items.map(i => i.uid || i.pureGid), ['1234567890', '2345678901']);
});

test('回显输入会打码 openid / share_key', () => {
    const { mod } = harness();
    const s = mod.sanitizeInput(mod.parseLine(share('1234567890')));
    assert.ok(!s.includes('test_openid'));
    assert.ok(!s.includes('0123456789abcdef'));
    assert.ok(s.includes('uid=1234567890'));
});

test('share_link：Enter(reason=5, host_type=0, share_key) → ApplyFriend(apply_key 原样) → Leave，不调用 ReportArkClick', async () => {
    const { mod, calls, sleeps, logs } = harness({ platform: 'wx' });
    const res = await mod.manualAddFriends({ text: `${share('1234567890')}\n${share('2345678901')}`, mode: 'share_link' });
    assert.equal(res.okCount, 2);
    assert.equal(res.failCount, 0);
    assert.ok(!calls.some(c => c.method === 'ReportArkClick'));
    assert.deepEqual(calls.map(c => c.method).filter(m => m !== 'GetAllFriends'), ['Enter', 'ApplyFriend', 'Leave', 'Enter', 'ApplyFriend', 'Leave']);
    const enters = calls.filter(c => c.method === 'Enter');
    assert.equal(enters[0].gid, 1234567890);
    assert.deepEqual(enters[0].opts, { reason: 5, hostType: 0, shareKey: '0123456789abcdef0123456789abcdef' });
    const apply = calls.filter(c => c.method === 'ApplyFriend');
    assert.equal(apply[0].service, 'gamepb.friendpb.FriendService');
    assert.deepEqual(apply[0].req, { friend_gid: 1234567890, apply_key: 'abcdef0123456789:1234567890', source: 0 });
    assert.deepEqual(sleeps, [2000]);
    assert.equal(res.results[0].method, 'ApplyFriend');
    assert.equal(res.results[0].inputType, 'share_link');
    assert.equal(res.results[0].enterOk, true);
    assert.equal(res.results[0].applySent, true);
    const logText = JSON.stringify(logs);
    assert.ok(!logText.includes('test_openid'));
    assert.ok(!logText.includes('0123456789abcdef'));
    assert.ok(!JSON.stringify(res).includes('test_openid'));
    assert.ok(!JSON.stringify(res).includes('0123456789abcdef'));
});

test('share_link：QQ 账号同样走 Enter(reason=5, share_key) → ApplyFriend', async () => {
    const { mod, calls } = harness({ platform: 'qq' });
    const res = await mod.manualAddFriends({ text: share('1234567890'), mode: 'share_link' });
    assert.equal(res.failCount, 0);
    assert.equal(res.okCount, 1);
    assert.ok(!calls.some(c => c.method === 'ReportArkClick'));
    assert.deepEqual(calls.find(c => c.method === 'Enter').opts, { reason: 5, hostType: 0, shareKey: '0123456789abcdef0123456789abcdef' });
    assert.ok(calls.some(c => c.method === 'ApplyFriend'));
});

test('share_link：ApplyFriend 被服务器拒绝时回显原始错误码，并且仍然 Leave', async () => {
    const { mod, calls } = harness({ platform: 'wx', applyError: gameError(100001, '已申请') });
    const res = await mod.manualAddFriends({ text: share('1234567890'), mode: 'share_link' });
    assert.equal(res.results[0].ok, false);
    assert.equal(res.results[0].errorCode, 100001);
    assert.equal(res.results[0].errorMessage, '已申请');
    assert.deepEqual(calls.map(c => c.method).filter(m => m !== 'GetAllFriends'), ['Enter', 'ApplyFriend', 'Leave']);
});

test('share_link：Enter 成功但没有 apply_key 时不拼造凭证、不发 ApplyFriend，并 Leave', async () => {
    const { mod, calls } = harness({ platform: 'wx', enter: () => ({ is_tourist: 1 }) });
    const res = await mod.manualAddFriends({ text: share('1234567890'), mode: 'share_link' });
    const r = res.results[0];
    assert.equal(r.ok, false);
    assert.equal(r.enterOk, true);
    assert.equal(r.applySent, false);
    assert.match(r.error, /apply_key/);
    assert.ok(!calls.some(c => c.method === 'ApplyFriend'));
    assert.ok(calls.some(c => c.method === 'Leave'));
});

test('share_link：Enter 失败返回服务器原始错误，不发 ApplyFriend，也不 Leave', async () => {
    const { mod, calls } = harness({ platform: 'wx', enter: () => { throw gameError(100200, '分享已失效'); } });
    const res = await mod.manualAddFriends({ text: share('1234567890'), mode: 'share_link' });
    const r = res.results[0];
    assert.equal(r.ok, false);
    assert.equal(r.enterOk, false);
    assert.equal(r.errorCode, 100200);
    assert.equal(r.errorMessage, '分享已失效');
    assert.ok(!calls.some(c => c.method === 'ApplyFriend' || c.method === 'Leave'));
});

test('share_link：Leave 失败不影响申请成功', async () => {
    const h = harness({ platform: 'wx' });
    // 直接让 mock 的 Leave 抛错
    const apiId = require.resolve('../dist/services/friend/api');
    require.cache[apiId].exports.leaveFriendFarm = async (gid) => { h.calls.push({ method: 'Leave', gid }); throw new Error('leave failed'); };
    const id = require.resolve('../dist/services/friend/manual-friend-add');
    delete require.cache[id];
    const mod = require(id);
    const res = await mod.manualAddFriends({ text: share('1234567890'), mode: 'share_link' }, { accountId: 'test-account', storeDir: h.storeDir });
    assert.equal(res.okCount, 1);
    assert.ok(h.calls.some(c => c.method === 'Leave'));
});

test('gid：Enter → 取 apply_key → ApplyFriend → Leave，纯 GID 或分享链接里的 uid 都可以', async () => {
    const { mod, calls } = harness({ platform: 'qq' });
    const res = await mod.manualAddFriends({ lines: ['1234567890', share('2345678901')], mode: 'gid' });
    assert.equal(res.okCount, 2);
    assert.deepEqual(calls.map(c => c.method).filter(m => m !== 'GetAllFriends'), ['Enter', 'ApplyFriend', 'Leave', 'Enter', 'ApplyFriend', 'Leave']);
    const apply = calls.filter(c => c.method === 'ApplyFriend');
    assert.equal(apply[0].service, 'gamepb.friendpb.FriendService');
    assert.deepEqual(apply[0].req, { friend_gid: 1234567890, apply_key: 'abcdef0123456789:1234567890', source: 0 });
    assert.equal(apply[1].req.friend_gid, 2345678901);
    // gid 模式不带分享参数，保持默认进入方式
    assert.ok(calls.filter(c => c.method === 'Enter').every(c => c.opts === undefined));
    assert.equal(res.results[0].enterOk, true);
    assert.equal(res.results[0].applyKeyPrefix, 'abcdef01');
    assert.equal(res.results[0].applySent, true);
});

test('gid：Enter 失败返回服务器原始错误，不发 ApplyFriend', async () => {
    const { mod, calls } = harness({ enter: () => { throw gameError(100200, '对方不允许访问'); } });
    const res = await mod.manualAddFriends({ text: '1234567890', mode: 'gid' });
    const r = res.results[0];
    assert.equal(r.ok, false);
    assert.equal(r.enterOk, false);
    assert.equal(r.applySent, false);
    assert.equal(r.errorCode, 100200);
    assert.equal(r.errorMessage, '对方不允许访问');
    assert.ok(!calls.some(c => c.method === 'ApplyFriend'));
});

test('gid：Enter 成功但没有 apply_key 时不拼造凭证、不发 ApplyFriend', async () => {
    const { mod, calls } = harness({ enter: () => ({}) });
    const res = await mod.manualAddFriends({ text: '1234567890', mode: 'gid' });
    const r = res.results[0];
    assert.equal(r.ok, false);
    assert.equal(r.enterOk, true);
    assert.equal(r.applySent, false);
    assert.match(r.error, /apply_key/);
    assert.ok(calls.some(c => c.method === 'Leave'));
    assert.ok(!calls.some(c => c.method === 'ApplyFriend'));
});

test('gid：ApplyFriend 被服务器拒绝时回显错误码', async () => {
    const { mod } = harness({ applyError: gameError(100300, '对方好友已满') });
    const res = await mod.manualAddFriends({ text: '1234567890', mode: 'gid' });
    assert.equal(res.results[0].applySent, true);
    assert.equal(res.results[0].errorCode, 100300);
});

test('auto：分享链接走 Enter(reason=5, share_key) + ApplyFriend；纯 GID 走默认 Enter + ApplyFriend；微信 / QQ 一致', async () => {
    for (const platform of ['wx', 'qq']) {
        let h = harness({ platform });
        let res = await h.mod.manualAddFriends({ text: `${share('1234567890')}\n2345678901` });
        assert.equal(res.mode, 'auto');
        assert.deepEqual(res.results.map(r => r.method), ['ApplyFriend', 'ApplyFriend']);
        assert.deepEqual(res.results.map(r => r.inputType), ['share_link', 'gid']);
        assert.ok(!h.calls.some(c => c.method === 'ReportArkClick'));
        const enters = h.calls.filter(c => c.method === 'Enter');
        assert.deepEqual(enters.map(c => c.gid), [1234567890, 2345678901]);
        assert.deepEqual(enters[0].opts, { reason: 5, hostType: 0, shareKey: '0123456789abcdef0123456789abcdef' });
        assert.equal(enters[1].opts, undefined);

        h = harness({ platform });
        res = await h.mod.manualAddFriends({ text: 'hello world' });
        assert.equal(res.results[0].ok, false);
        assert.equal(res.results[0].method, '');
        assert.equal(h.calls.filter(c => c.method !== 'GetAllFriends').length, 0);
    }

    // 只有 uid + share_key、没有 openid 的分享链接也按分享链接处理
    const h = harness({ platform: 'wx' });
    const res = await h.mod.manualAddFriends({ text: '?uid=1234567890&share_key=0123456789abcdef0123456789abcdef' });
    assert.equal(res.results[0].inputType, 'share_link');
    assert.equal(h.calls.find(c => c.method === 'Enter').opts.shareKey, '0123456789abcdef0123456789abcdef');
});

test('批量上限：超过 50 行直接拒绝；空输入报错；重复行去重', async () => {
    const { mod, calls } = harness();
    const many = Array.from({ length: 51 }, (_, i) => String(1000000000 + i)).join('\n');
    const res = await mod.manualAddFriends({ text: many, mode: 'gid' });
    assert.equal(res.ok, false);
    assert.match(res.error, /最多/);
    assert.equal(calls.length, 0);

    const empty = await mod.manualAddFriends({ text: '   \n ' });
    assert.equal(empty.ok, false);
    assert.equal(empty.total, 0);

    const dup = await mod.manualAddFriends({ text: '1234567890\n1234567890', mode: 'gid' });
    assert.equal(dup.total, 1);
    assert.equal(dup.duplicatesRemoved, 1);
});

test('预览：解析、去重、无效行、过滤已是好友，返回准确计数与待发送列表（保留原始行）', async () => {
    const { mod, calls, logs } = harness({ platform: 'wx', friends: [2345678901, 3456789012] });
    const text = [
        share('1234567890'),
        share('1234567890').slice(1), // 重复
        '1234567890', // 同一 uid 的纯 GID，重复
        share('2345678901'), // 已是好友
        '3456789012', // 已是好友
        '4567890123',
        'not a gid',
        share('4567890123'), // 重复
    ].join('\n');
    const res = await mod.previewManualAddFriends({ text });
    assert.equal(res.ok, true);
    assert.equal(res.friendListChecked, true);
    assert.equal(res.inputLines, 8);
    assert.equal(res.duplicatesRemoved, 3);
    assert.equal(res.validLines, 4);
    assert.equal(res.invalidLines, 1);
    assert.equal(res.existingFriendCount, 2);
    assert.equal(res.pendingCount, 2);
    assert.equal(res.friendListCount, 2);
    assert.deepEqual(res.skippedExistingGids, [2345678901, 3456789012]);
    assert.deepEqual(res.pendingItems.map(i => i.gid), [1234567890, 4567890123]);
    assert.equal(res.pendingItems[0].raw, share('1234567890'));
    assert.equal(res.pendingItems[0].method, 'ApplyFriend');
    assert.equal(res.pendingItems[0].inputType, 'share_link');
    assert.equal(res.pendingItems[1].raw, '4567890123');
    assert.equal(res.pendingItems[1].method, 'ApplyFriend');
    assert.ok(!res.pendingItems[0].maskedInput.includes('test_openid'));
    // 预览不发送任何申请
    assert.deepEqual(calls.map(c => c.method), ['GetAllFriends']);
    const logText = JSON.stringify(logs);
    assert.ok(!logText.includes('test_openid'));
    assert.ok(!logText.includes('0123456789abcdef'));
});

test('预览：好友列表获取失败或只有一部分时 friendListChecked=false，不给出待发送列表', async () => {
    let h = harness({ friendsError: new Error('网络断开') });
    let res = await h.mod.previewManualAddFriends({ text: '1234567890' });
    assert.equal(res.ok, false);
    assert.equal(res.friendListChecked, false);
    assert.match(res.error, /好友列表失败/);
    assert.deepEqual(res.pendingItems, []);

    h = harness({ friends: [1234567890], friendsPartial: true });
    res = await h.mod.previewManualAddFriends({ text: '1234567890\n2345678901' });
    assert.equal(res.friendListChecked, false);
    assert.equal(res.friendListPartial, true);
    assert.deepEqual(res.pendingItems, []);
});

test('预览：最多 5000 行，超过 5000 行拒绝；空输入报错', async () => {
    const { mod, calls } = harness();
    const lines = n => Array.from({ length: n }, (_, i) => share(String(1000000000 + i))).join('\n');
    const ok = await mod.previewManualAddFriends({ text: lines(5000) });
    assert.equal(ok.ok, true);
    assert.equal(ok.inputLines, 5000);
    assert.equal(ok.pendingCount, 5000);

    const tooMany = await mod.previewManualAddFriends({ text: lines(5001) });
    assert.equal(tooMany.ok, false);
    assert.match(tooMany.error, /5000/);

    const empty = await mod.previewManualAddFriends({ text: ' \n' });
    assert.equal(empty.ok, false);
    assert.equal(calls.filter(c => c.method !== 'GetAllFriends').length, 0);
});

test('发送：已是好友的条目跳过，不调用 Enter / ApplyFriend，跳过的条目不间隔 2 秒', async () => {
    const { mod, calls, sleeps, logs } = harness({ platform: 'wx', friends: [2345678901, 3456789012] });
    const res = await mod.manualAddFriends({
        text: [share('2345678901'), share('1234567890'), '3456789012', share('4567890123')].join('\n'),
    });
    assert.equal(res.total, 4);
    assert.equal(res.okCount, 2);
    assert.equal(res.skippedCount, 2);
    assert.equal(res.failCount, 0);
    assert.equal(res.friendListChecked, true);
    assert.deepEqual(res.results.map(r => [r.gid, !!r.skipped]), [[2345678901, true], [1234567890, false], [3456789012, true], [4567890123, false]]);
    assert.equal(res.results[0].ok, true);
    assert.equal(res.results[0].skipReason, 'already_friend');
    assert.ok(!res.results[0].input.includes('test_openid'));
    assert.deepEqual(calls.filter(c => c.method === 'ApplyFriend').map(c => c.req.friend_gid), [1234567890, 4567890123]);
    assert.ok(!calls.some(c => c.method === 'ReportArkClick'));
    // 两次实际发送之间只等一次 2 秒
    assert.deepEqual(sleeps, [2000]);
    const logText = JSON.stringify(logs);
    assert.ok(!logText.includes('test_openid'));
    assert.ok(logText.includes('跳过 2'));
});

test('发送：好友列表获取失败时不发送任何申请', async () => {
    const { mod, calls } = harness({ friendsError: new Error('timeout') });
    const res = await mod.manualAddFriends({ text: share('1234567890') });
    assert.equal(res.ok, false);
    assert.equal(res.friendListChecked, false);
    assert.match(res.error, /未发送/);
    assert.deepEqual(calls.map(c => c.method), ['GetAllFriends']);
});

test('发送：全部已是好友时只返回跳过结果', async () => {
    const { mod, calls, sleeps } = harness({ friends: [1234567890] });
    const res = await mod.manualAddFriends({ text: '1234567890' });
    assert.equal(res.ok, true);
    assert.equal(res.skippedCount, 1);
    assert.equal(res.okCount, 0);
    assert.deepEqual(sleeps, []);
    assert.ok(!calls.some(c => c.method === 'ApplyFriend' || c.method === 'Enter'));
});

const tick = (ms = 20) => new Promise(resolve => setTimeout(resolve, ms));

async function waitFor(fn, timeoutMs = 5000) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
        if (fn()) return true;
        await tick(10);
    }
    return fn();
}

test('后台任务：start 立即返回 running，条目在后台异步执行并完成，计数准确', async () => {
    const { mod, calls, logs } = harness({ platform: 'wx' });
    assert.equal(mod.getManualAddFriendsJobStatus().hasJob, false);
    const text = [share('1234567890'), share('2345678901'), '3456789012', share('1234567890')].join('\n');
    const t0 = Date.now();
    const started = await mod.startManualAddFriendsJob({ text }, { delayMs: 40 });
    assert.ok(Date.now() - t0 < 500);
    assert.equal(started.ok, true);
    assert.equal(started.hasJob, true);
    assert.equal(started.running, true);
    assert.equal(started.done, false);
    assert.equal(started.inputLines, 4);
    assert.equal(started.duplicatesRemoved, 1);
    assert.equal(started.total, 3);
    assert.equal(started.processed, 0);
    assert.ok(started.jobId);
    // 返回时后台尚未全部完成
    assert.ok(calls.filter(c => c.method === 'Enter').length < 3);

    // 运行中查询状态
    const mid = mod.getManualAddFriendsJobStatus();
    assert.equal(mid.running, true);
    assert.equal(mid.jobId, started.jobId);

    assert.ok(await waitFor(() => mod.getManualAddFriendsJobStatus().done));
    const end = mod.getManualAddFriendsJobStatus();
    assert.equal(end.running, false);
    assert.equal(end.stopped, false);
    assert.equal(end.processed, 3);
    assert.equal(end.okCount, 3);
    assert.equal(end.failCount, 0);
    assert.equal(end.results.length, 3);
    assert.ok(end.finishedAt >= end.startedAt);
    assert.deepEqual(calls.filter(c => c.method === 'Enter').map(c => c.gid), [1234567890, 2345678901, 3456789012]);
    assert.ok(!calls.some(c => c.method === 'ReportArkClick'));
    const logText = JSON.stringify(logs);
    assert.ok(!logText.includes('test_openid'));
    assert.ok(!logText.includes('0123456789abcdef'));
    assert.ok(logText.includes('后台任务'));
    // 快照是副本
    end.results.length = 0;
    assert.equal(mod.getManualAddFriendsJobStatus().results.length, 3);
});

test('后台任务：运行中再次启动被拒绝；完成后可再次启动', async () => {
    const { mod } = harness({ platform: 'wx' });
    const first = await mod.startManualAddFriendsJob({ text: [share('1234567890'), share('2345678901'), share('3456789012')].join('\n') }, { delayMs: 60 });
    assert.equal(first.running, true);
    const second = await mod.startManualAddFriendsJob({ text: share('4567890123') }, { delayMs: 0 });
    assert.equal(second.ok, false);
    assert.equal(second.code, 'JOB_RUNNING');
    assert.match(second.error, /当前已有加好友后台任务正在执行/);
    assert.equal(second.job.jobId, first.jobId);
    // 并发启动
    const [a, b] = await Promise.all([
        (async () => { mod.stopManualAddFriendsJob(); return null; })(),
        mod.startManualAddFriendsJob({ text: share('5678901234') }, { delayMs: 0 }),
    ]);
    assert.equal(b.ok, false);
    assert.equal(a, null);
    assert.ok(await waitFor(() => !mod.getManualAddFriendsJobStatus().running));
    assert.equal(mod.getManualAddFriendsJobStatus().stopped, true);
    const third = await mod.startManualAddFriendsJob({ text: share('4567890123') }, { delayMs: 0 });
    assert.equal(third.ok, true);
    assert.notEqual(third.jobId, first.jobId);
    assert.ok(await waitFor(() => mod.getManualAddFriendsJobStatus().done));
    assert.equal(mod.getManualAddFriendsJobStatus().okCount, 1);
});

test('后台任务：stop 停止剩余条目（stopped=true, running=false），等待间隔会被提前唤醒', async () => {
    const { mod, calls } = harness({ platform: 'wx' });
    const text = Array.from({ length: 5 }, (_, i) => share(String(1000000001 + i))).join('\n');
    const started = await mod.startManualAddFriendsJob({ text }, { delayMs: 2000 });
    assert.equal(started.running, true);
    assert.ok(await waitFor(() => mod.getManualAddFriendsJobStatus().processed >= 1));
    const t0 = Date.now();
    const stopping = mod.stopManualAddFriendsJob('用户停止');
    assert.equal(stopping.stopRequested, true);
    assert.ok(await waitFor(() => !mod.getManualAddFriendsJobStatus().running, 1500));
    assert.ok(Date.now() - t0 < 1500);
    const end = mod.getManualAddFriendsJobStatus();
    assert.equal(end.stopped, true);
    assert.equal(end.done, true);
    assert.equal(end.running, false);
    assert.ok(end.processed >= 1 && end.processed < 5);
    assert.equal(calls.filter(c => c.method === 'ApplyFriend').length, end.processed);
    // 未运行时停止安全返回当前快照
    const again = mod.stopManualAddFriendsJob();
    assert.equal(again.stopped, true);
});

test('后台任务：启动前过滤已是好友；好友列表失败或 partial 时拒绝启动', async () => {
    let h = harness({ platform: 'wx', friends: [2345678901] });
    let res = await h.mod.startManualAddFriendsJob({ text: [share('2345678901'), share('1234567890'), 'not a gid'].join('\n') }, { delayMs: 0 });
    assert.equal(res.ok, true);
    assert.equal(res.existingFriendCount, 1);
    assert.equal(res.skippedCount, 1);
    assert.equal(res.invalidLines, 1);
    assert.equal(res.total, 1);
    assert.deepEqual(res.skippedExistingGids, [2345678901]);
    assert.ok(await waitFor(() => h.mod.getManualAddFriendsJobStatus().done));
    assert.deepEqual(h.calls.filter(c => c.method === 'ApplyFriend').map(c => c.req.friend_gid), [1234567890]);

    for (const opts of [{ friendsError: new Error('timeout') }, { friends: [1], friendsPartial: true }]) {
        h = harness(opts);
        res = await h.mod.startManualAddFriendsJob({ text: share('1234567890') }, { delayMs: 0 });
        assert.equal(res.ok, false);
        assert.equal(res.code, 'FRIEND_LIST_UNAVAILABLE');
        assert.match(res.error, /未启动/);
        assert.equal(res.job.hasJob, false);
        await tick(30);
        assert.ok(!h.calls.some(c => c.method === 'ApplyFriend' || c.method === 'Enter'));
    }
});

test('后台任务：没有待发送条目时立即完成（done=true, running=false）；空输入与超过 5000 行拒绝', async () => {
    let h = harness({ platform: 'wx', friends: [1234567890] });
    let res = await h.mod.startManualAddFriendsJob({ text: '1234567890' }, { delayMs: 0 });
    assert.equal(res.ok, true);
    assert.equal(res.running, false);
    assert.equal(res.done, true);
    assert.equal(res.total, 0);
    assert.equal(res.skippedCount, 1);

    h = harness();
    res = await h.mod.startManualAddFriendsJob({ text: '  \n' });
    assert.equal(res.ok, false);
    assert.equal(res.code, 'INVALID_INPUT');
    const lines = n => Array.from({ length: n }, (_, i) => String(1000000000 + i)).join('\n');
    res = await h.mod.startManualAddFriendsJob({ text: lines(5001) });
    assert.equal(res.ok, false);
    assert.match(res.error, /5000/);
    assert.equal(h.mod.getManualAddFriendsJobStatus().hasJob, false);
});

test('后台任务：单条异常记录为失败，不影响后续条目', async () => {
    const { mod } = harness({ platform: 'wx', applyError: gameError(1001, '拒绝') });
    const res = await mod.startManualAddFriendsJob({ text: [share('1234567890'), share('2345678901')].join('\n') }, { delayMs: 0 });
    assert.equal(res.running, true);
    assert.ok(await waitFor(() => mod.getManualAddFriendsJobStatus().done));
    const end = mod.getManualAddFriendsJobStatus();
    assert.equal(end.processed, 2);
    assert.equal(end.failCount, 2);
    assert.equal(end.results[0].errorCode, 1001);
});

// ===== 已申请过的 GID 记录（按账号持久化）与「忽略已申请过的好友」 =====

function readStoreFile(dir, accountId) {
    return fs.readFileSync(path.join(dir, accountId + '.json'), 'utf8');
}

test('已申请记录：成功发送后立即落盘，只保存 gid / appliedAt / method，不写 openid / share_key', async () => {
    const h = harness({ platform: 'wx' });
    const res = await h.mod.manualAddFriends({ text: [share('1234567890'), '2345678901'].join('\n') });
    assert.equal(res.okCount, 2);
    const raw = readStoreFile(h.storeDir, 'test-account');
    const doc = JSON.parse(raw);
    assert.equal(doc.version, 1);
    assert.ok(Number(doc.updatedAt) > 0);
    assert.deepEqual(Object.keys(doc.records).sort(), ['1234567890', '2345678901']);
    assert.equal(doc.records['1234567890'].method, 'ApplyFriend');
    assert.equal(doc.records['2345678901'].method, 'ApplyFriend');
    assert.ok(Number(doc.records['1234567890'].appliedAt) > 0);
    assert.deepEqual(Object.keys(doc).sort(), ['records', 'updatedAt', 'version']);
    for (const r of Object.values(doc.records)) assert.deepEqual(Object.keys(r).sort(), ['appliedAt', 'method']);
    assert.ok(!raw.includes('test_openid'));
    assert.ok(!raw.includes('0123456789abcdef'));
    assert.ok(!raw.includes('openid'));
    assert.ok(!raw.includes('share_key'));
    assert.equal(h.mod.getAppliedGidCount('test-account', { storeDir: h.storeDir }), 2);
    assert.equal(res.appliedRecordCount, 2);
});

test('已申请记录：后台任务成功发送也落盘；失败的发送不记录', async () => {
    let h = harness({ platform: 'wx' });
    await h.mod.startManualAddFriendsJob({ text: share('1234567890') }, { delayMs: 0 });
    assert.ok(await waitFor(() => h.mod.getManualAddFriendsJobStatus().done));
    assert.equal(h.mod.getManualAddFriendsJobStatus().okCount, 1);
    assert.deepEqual([...h.store.loadAppliedGids('test-account', { storeDir: h.storeDir })], [1234567890]);

    h = harness({ platform: 'wx', enter: () => { throw gameError(1002, '无法进入'); } });
    const res = await h.mod.manualAddFriends({ text: [share('1234567890'), '2345678901'].join('\n') });
    assert.equal(res.failCount, 2);
    assert.equal(h.mod.getAppliedGidCount('test-account', { storeDir: h.storeDir }), 0);

    await h.mod.startManualAddFriendsJob({ text: share('3456789012') }, { delayMs: 0 });
    assert.ok(await waitFor(() => h.mod.getManualAddFriendsJobStatus().done));
    assert.equal(h.mod.getManualAddFriendsJobStatus().failCount, 1);
    assert.equal(h.mod.getAppliedGidCount('test-account', { storeDir: h.storeDir }), 0);
});

test('忽略已申请过：默认开启时，预览与后台启动都跳过之前申请过的 GID（appliedBeforeCount=1），不重复发送', async () => {
    const h = harness({ platform: 'wx' });
    let res = await h.mod.manualAddFriends({ text: share('1234567890') });
    assert.equal(res.okCount, 1);

    // 模拟应用 / 账号重启：重新加载模块，记录仍从磁盘读到
    const id = require.resolve('../dist/services/friend/manual-friend-add');
    delete require.cache[id];

    const pv = await h.mod.previewManualAddFriends({ text: [share('1234567890'), share('2345678901')].join('\n') });
    assert.equal(pv.ok, true);
    assert.equal(pv.ignoreApplied, true);
    assert.equal(pv.appliedBeforeCount, 1);
    assert.deepEqual(pv.skippedAppliedGids, [1234567890]);
    assert.equal(pv.appliedRecordCount, 1);
    assert.equal(pv.pendingCount, 1);
    assert.deepEqual(pv.pendingItems.map(i => i.gid), [2345678901]);

    h.calls.length = 0;
    const st = await h.mod.startManualAddFriendsJob({ text: [share('1234567890'), share('2345678901')].join('\n') }, { delayMs: 0 });
    assert.equal(st.ok, true);
    assert.equal(st.ignoreApplied, true);
    assert.equal(st.appliedBeforeCount, 1);
    assert.deepEqual(st.skippedAppliedGids, [1234567890]);
    assert.equal(st.total, 1);
    assert.equal(st.skippedCount, 1);
    assert.ok(await waitFor(() => h.mod.getManualAddFriendsJobStatus().done));
    assert.deepEqual(h.calls.filter(c => c.method === 'ApplyFriend').map(c => c.req.friend_gid), [2345678901]);

    // 同步发送接口同样跳过
    h.calls.length = 0;
    res = await h.mod.manualAddFriends({ text: share('1234567890') });
    assert.equal(res.skippedCount, 1);
    assert.equal(res.appliedBeforeCount, 1);
    assert.equal(res.results[0].skipReason, 'already_applied');
    assert.ok(!h.calls.some(c => c.method === 'ReportArkClick'));
});

test('忽略已申请过：ignoreApplied=false 时包含并重新发送之前申请过的 GID，但仍跳过已是好友', async () => {
    const h = harness({ platform: 'wx', friends: [3456789012] });
    h.store.recordAppliedGid('test-account', 1234567890, 'ReportArkClick', { storeDir: h.storeDir });
    const text = [share('1234567890'), share('3456789012'), share('2345678901')].join('\n');

    let pv = await h.mod.previewManualAddFriends({ text });
    assert.equal(pv.appliedBeforeCount, 1);
    assert.deepEqual(pv.pendingItems.map(i => i.gid), [2345678901]);

    pv = await h.mod.previewManualAddFriends({ text, ignoreApplied: false });
    assert.equal(pv.ignoreApplied, false);
    assert.equal(pv.appliedBeforeCount, 0);
    assert.deepEqual(pv.skippedAppliedGids, []);
    assert.equal(pv.existingFriendCount, 1);
    assert.deepEqual(pv.pendingItems.map(i => i.gid), [1234567890, 2345678901]);

    const st = await h.mod.startManualAddFriendsJob({ text, ignoreApplied: false }, { delayMs: 0 });
    assert.equal(st.ignoreApplied, false);
    assert.equal(st.total, 2);
    assert.equal(st.existingFriendCount, 1);
    assert.ok(await waitFor(() => h.mod.getManualAddFriendsJobStatus().done));
    assert.deepEqual(h.calls.filter(c => c.method === 'ApplyFriend').map(c => c.req.friend_gid).sort(), [1234567890, 2345678901]);

    h.calls.length = 0;
    const res = await h.mod.manualAddFriends({ text, ignoreApplied: false });
    assert.equal(res.ignoreApplied, false);
    assert.equal(res.okCount, 2);
    assert.equal(res.skippedCount, 1);
    assert.ok(!h.calls.some(c => c.method === 'ReportArkClick' && c.uid === '3456789012'));
});

test('清空记录：clearAppliedGids / clearManualAddAppliedHistory 清空持久化记录后，开启忽略也可再次发送', async () => {
    const h = harness({ platform: 'wx' });
    await h.mod.manualAddFriends({ text: share('1234567890') });
    assert.equal(h.mod.getAppliedGidCount('test-account', { storeDir: h.storeDir }), 1);

    const cleared = h.mod.clearManualAddAppliedHistory();
    assert.deepEqual(cleared, { ok: true, clearedCount: 1, appliedRecordCount: 0 });
    assert.deepEqual(JSON.parse(readStoreFile(h.storeDir, 'test-account')).records, {});

    const pv = await h.mod.previewManualAddFriends({ text: share('1234567890') });
    assert.equal(pv.appliedBeforeCount, 0);
    assert.equal(pv.pendingCount, 1);
    h.calls.length = 0;
    const res = await h.mod.manualAddFriends({ text: share('1234567890') });
    assert.equal(res.okCount, 1);
    assert.equal(h.calls.filter(c => c.method === 'ApplyFriend').length, 1);
    assert.equal(h.store.clearAppliedGids('test-account', { storeDir: h.storeDir }), 1);
    assert.equal(h.store.getAppliedGidCount('test-account', { storeDir: h.storeDir }), 0);
});

test('账号隔离：账号 A 申请过的 GID 不会让账号 B 跳过，记录分别存放在各自的文件里', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqfarm-applied-iso-'));
    const a = harness({ platform: 'wx', accountId: 'account-A', storeDir: dir });
    const res = await a.mod.manualAddFriends({ text: share('1234567890') });
    assert.equal(res.okCount, 1);
    assert.ok(fs.existsSync(path.join(dir, 'account-A.json')));
    assert.ok(!fs.existsSync(path.join(dir, 'account-B.json')));

    const b = harness({ platform: 'wx', accountId: 'account-B', storeDir: dir });
    const pvB = await b.mod.previewManualAddFriends({ text: share('1234567890') });
    assert.equal(pvB.appliedBeforeCount, 0);
    assert.equal(pvB.appliedRecordCount, 0);
    assert.equal(pvB.pendingCount, 1);
    b.calls.length = 0;
    const stB = await b.mod.startManualAddFriendsJob({ text: share('1234567890') }, { delayMs: 0 });
    assert.equal(stB.appliedBeforeCount, 0);
    assert.equal(stB.total, 1);
    assert.ok(await waitFor(() => b.mod.getManualAddFriendsJobStatus().done));
    assert.deepEqual(b.calls.filter(c => c.method === 'ApplyFriend').map(c => c.req.friend_gid), [1234567890]);
    assert.deepEqual(fs.readdirSync(dir).sort(), ['account-A.json', 'account-B.json']);

    // A 仍然跳过自己申请过的 GID；清空 B 不影响 A
    const pvA = await a.mod.previewManualAddFriends({ text: share('1234567890') });
    assert.equal(pvA.appliedBeforeCount, 1);
    assert.equal(pvA.pendingCount, 0);
    b.mod.clearManualAddAppliedHistory();
    assert.equal(a.mod.getAppliedGidCount('account-A', { storeDir: dir }), 1);
    assert.equal(b.mod.getAppliedGidCount('account-B', { storeDir: dir }), 0);

    // 默认账号取工作进程环境变量 FARM_ACCOUNT_ID
    const prev = process.env.FARM_ACCOUNT_ID;
    try {
        process.env.FARM_ACCOUNT_ID = 'account-A';
        assert.equal(a.store.getAppliedGidCount(undefined, { storeDir: dir }), 1);
        process.env.FARM_ACCOUNT_ID = 'account-B';
        assert.equal(a.store.getAppliedGidCount(undefined, { storeDir: dir }), 0);
    } finally {
        if (prev === undefined) delete process.env.FARM_ACCOUNT_ID;
        else process.env.FARM_ACCOUNT_ID = prev;
    }
});

// ===== enterFriendFarm 编码：分享参数写入 EnterRequest，普通进入保持原样 =====

test('enterFriendFarm：带 shareKey 时编码 host_gid / reason=5 / host_type=0 / share_key；普通调用只带 host_gid / reason', async () => {
    const vroot = new protobuf.Root();
    vroot.resolvePath = (_o, t) => path.join(protoDir, path.basename(t));
    vroot.loadSync(path.join(protoDir, 'visitpb.proto'), { keepCase: true });
    const EnterRequest = vroot.lookupType('gamepb.visitpb.EnterRequest');
    const EnterReply = vroot.lookupType('gamepb.visitpb.EnterReply');

    const sent = [];
    const mock = (name, exports) => { const id = require.resolve(name); require.cache[id] = { id, filename: id, loaded: true, exports }; };
    const apiId = require.resolve('../dist/services/friend/api');
    delete require.cache[apiId];
    mock('../dist/utils/proto', { types: { VisitEnterRequest: EnterRequest, VisitEnterReply: EnterReply } });
    mock('../dist/utils/network', {
        networkEvents: { on: () => {}, emit: () => {} },
        sendMsgAsync: async (service, method, bytes, opts) => {
            sent.push({ service, method, opts, req: EnterRequest.toObject(EnterRequest.decode(bytes), { longs: Number }) });
            const reply = EnterReply.create({ is_tourist: 1, apply_key: 'ff00:1234567890' });
            return { body: Buffer.from(EnterReply.encode(reply).finish()) };
        },
    });
    mock('../dist/services/friend/pet-cache', { recordFriendDogFromEnterReply: () => {} });
    const api = require(apiId);

    const reply = await api.enterFriendFarm(1234567890, { reason: 5, hostType: 0, shareKey: '0123456789abcdef0123456789abcdef' });
    assert.equal(sent[0].service, 'gamepb.visitpb.VisitService');
    assert.equal(sent[0].method, 'Enter');
    assert.deepEqual(sent[0].req, { host_gid: 1234567890, reason: 5, host_type: 0, share_key: '0123456789abcdef0123456789abcdef' });
    assert.equal(reply.apply_key, 'ff00:1234567890');
    assert.equal(reply.is_tourist, 1);

    // 已有调用方式不变：默认 reason=2，不带 host_type / share_key
    await api.enterFriendFarm(222);
    assert.deepEqual(sent[1].req, { host_gid: 222, reason: 2 });
    assert.equal(sent[1].opts.priority, 'normal');
    // 放兔子：第三个参数 reason=5，优先级 low
    await api.enterFriendFarm(333, 'low', 5);
    assert.deepEqual(sent[2].req, { host_gid: 333, reason: 5 });
    assert.equal(sent[2].opts.priority, 'low');
});

// ===== 失败条目保留原始输入（rawInput），只回给前端，不写日志、不落盘 =====

const SECRET_OPENID = 'test_openid_1234567890123456';
const SECRET_SHARE_KEY = '0123456789abcdef0123456789abcdef';

function assertNoSecretsInLogs(logs) {
    const logText = JSON.stringify(logs);
    assert.ok(!logText.includes(SECRET_OPENID), '日志不应包含 openid');
    assert.ok(!logText.includes(SECRET_SHARE_KEY), '日志不应包含 share_key');
    assert.ok(!logText.includes('share_key='), '日志不应包含原始分享链接');
    assert.ok(!logText.includes('rawInput'), '日志不应包含 rawInput');
}

test('失败保留原始信息：Enter 成功但没有 apply_key 时，结果带 rawInput 与非敏感 enterInfo', async () => {
    const { mod, logs } = harness({ platform: 'wx', enter: () => ({ is_tourist: 1, basic: { name: '昵称不应出现', open_id: SECRET_OPENID }, lands: [{}, {}, {}] }) });
    const line = share('1234567890');
    const res = await mod.manualAddFriends({ text: line, mode: 'share_link' });
    const r = res.results[0];
    assert.equal(r.ok, false);
    assert.equal(r.rawInput, line);
    assert.equal(r.enterInfo, 'Enter 回包：is_tourist=true，basic=有，lands=3');
    assert.ok(!r.enterInfo.includes('昵称'));
    assert.ok(!r.enterInfo.includes(SECRET_OPENID));
    assertNoSecretsInLogs(logs);
});

test('失败保留原始信息：Enter 报错与 ApplyFriend 报错的条目都带 rawInput，并保留原始错误码与错误消息', async () => {
    const h1 = harness({ platform: 'wx', enter: () => { throw gameError(100200, '分享已失效'); } });
    const line = share('1234567890');
    const r1 = (await h1.mod.manualAddFriends({ text: line, mode: 'share_link' })).results[0];
    assert.equal(r1.ok, false);
    assert.equal(r1.enterOk, false);
    assert.equal(r1.rawInput, line);
    assert.equal(r1.errorCode, 100200);
    assert.equal(r1.errorMessage, '分享已失效');
    assert.equal(r1.enterInfo, undefined);
    assertNoSecretsInLogs(h1.logs);

    const h2 = harness({ platform: 'wx', applyError: gameError(100001, '已申请') });
    const r2 = (await h2.mod.manualAddFriends({ text: line, mode: 'share_link' })).results[0];
    assert.equal(r2.ok, false);
    assert.equal(r2.rawInput, line);
    assert.equal(r2.errorCode, 100001);
    assert.equal(r2.errorMessage, '已申请');
    assertNoSecretsInLogs(h2.logs);

    // 没有单独 errorMessage 的异常：用异常消息兜底，不吞掉原文
    const h3 = harness({ platform: 'wx', applyError: new Error('socket hang up') });
    const r3 = (await h3.mod.manualAddFriends({ text: '2345678901' })).results[0];
    assert.equal(r3.ok, false);
    assert.equal(r3.rawInput, '2345678901');
    assert.equal(r3.errorMessage, 'socket hang up');
});

test('失败保留原始信息：成功条目与跳过条目不带 rawInput；单次发送中的无效行带 rawInput', async () => {
    const { mod, logs } = harness({ platform: 'wx', friends: [3456789012], applyError: undefined });
    const okLine = share('1234567890');
    const res = await mod.manualAddFriends({ text: [okLine, share('3456789012'), 'not a gid'].join('\n') });
    const ok = res.results.find(r => r.gid === 1234567890);
    const skipped = res.results.find(r => r.gid === 3456789012);
    const invalid = res.results.find(r => !r.gid);
    assert.equal(ok.ok, true);
    assert.equal('rawInput' in ok, false);
    assert.equal(skipped.skipped, true);
    assert.equal('rawInput' in skipped, false);
    assert.equal(invalid.ok, false);
    assert.equal(invalid.rawInput, 'not a gid');
    assertNoSecretsInLogs(logs);
});

test('失败保留原始信息：后台任务结果与状态查询透传失败条目 rawInput，无效行也带 rawInput，成功条目不带', async () => {
    const failLine = share('1234567890');
    const okLine = share('2345678901');
    const { mod, logs, storeDir, accountId } = harness({
        platform: 'wx',
        enter: gid => (gid === 1234567890 ? { is_tourist: 1, lands: [] } : { apply_key: 'abcdef0123456789:' + gid }),
    });
    const res = await mod.startManualAddFriendsJob({ text: [failLine, okLine, 'garbage line', share('3456789012')].join('\n') }, { delayMs: 0 });
    assert.equal(res.ok, true);
    assert.ok(await waitFor(() => mod.getManualAddFriendsJobStatus().done));
    const end = mod.getManualAddFriendsJobStatus();
    assert.equal(end.failCount, 1);
    assert.equal(end.okCount, 2);
    const failed = end.results.find(r => r.gid === 1234567890);
    assert.equal(failed.ok, false);
    assert.equal(failed.rawInput, failLine);
    assert.equal(failed.enterInfo, 'Enter 回包：is_tourist=true，basic=无，lands=0');
    for (const r of end.results.filter(r => r.ok)) assert.equal('rawInput' in r, false);
    assert.equal(end.invalidItems.length, 1);
    assert.equal(end.invalidItems[0].rawInput, 'garbage line');
    assertNoSecretsInLogs(logs);
    // 已申请记录落盘文件不含原始输入 / openid / share_key
    const storePath = path.join(storeDir, accountId + '.json');
    if (fs.existsSync(storePath)) {
        const stored = fs.readFileSync(storePath, 'utf8');
        assert.ok(!stored.includes(SECRET_OPENID));
        assert.ok(!stored.includes(SECRET_SHARE_KEY));
        assert.ok(!stored.includes('rawInput'));
    }
});

test('失败保留原始信息：后台任务中 ApplyFriend 报错的条目带 rawInput', async () => {
    const { mod, logs } = harness({ platform: 'wx', applyError: gameError(1001, '拒绝') });
    const line = share('1234567890');
    await mod.startManualAddFriendsJob({ text: line }, { delayMs: 0 });
    assert.ok(await waitFor(() => mod.getManualAddFriendsJobStatus().done));
    const end = mod.getManualAddFriendsJobStatus();
    assert.equal(end.results[0].ok, false);
    assert.equal(end.results[0].rawInput, line);
    assert.equal(end.results[0].errorCode, 1001);
    assertNoSecretsInLogs(logs);
});

test('失败保留原始信息：预览的无效行带 rawInput，日志不含原始内容', async () => {
    const { mod, logs } = harness({ platform: 'wx' });
    const bad = 'bad?openid=' + SECRET_OPENID + '&share_key=' + SECRET_SHARE_KEY;
    const res = await mod.previewManualAddFriends({ text: [share('1234567890'), bad, 'not a gid'].join('\n') });
    assert.equal(res.invalidLines, 2);
    assert.deepEqual(res.invalidItems.map(i => i.rawInput), [bad, 'not a gid']);
    assertNoSecretsInLogs(logs);
});

test('清空日志：无任务时调用 clearManualAddFriendsJob 返回成功', () => {
    const { mod } = harness({ platform: 'wx' });
    assert.equal(mod.getManualAddFriendsJobStatus().hasJob, false);
    const res = mod.clearManualAddFriendsJob();
    assert.equal(res.ok, true);
    assert.equal(res.cleared, true);
    assert.equal(res.hadJob, false);
    assert.equal(res.job, null);
    assert.equal(typeof res.appliedRecordCount, 'number');
    assert.equal(mod.getManualAddFriendsJobStatus().hasJob, false);
});

test('清空日志：已完成的任务清空后 getManualAddFriendsJobStatus 返回无任务，且不影响已申请记录', async () => {
    const h = harness({ platform: 'wx' });
    const started = await h.mod.startManualAddFriendsJob({ text: [share('1234567890'), share('2345678901')].join('\n') }, { delayMs: 0 });
    assert.equal(started.ok, true);
    assert.ok(await waitFor(() => h.mod.getManualAddFriendsJobStatus().done));
    assert.equal(h.mod.getManualAddFriendsJobStatus().hasJob, true);
    const appliedBefore = h.mod.getAppliedGidCount('test-account', { storeDir: h.storeDir });
    assert.equal(appliedBefore, 2);
    const res = h.mod.clearManualAddFriendsJob();
    assert.equal(res.ok, true);
    assert.equal(res.hadJob, true);
    assert.equal(res.job, null);
    assert.equal(typeof res.appliedRecordCount, 'number');
    const after = h.mod.getManualAddFriendsJobStatus();
    assert.equal(after.hasJob, false);
    assert.equal(after.running, false);
    assert.deepEqual(after.results, []);
    // 清空任务日志不影响持久化的「已申请过」记录
    assert.equal(h.mod.getAppliedGidCount('test-account', { storeDir: h.storeDir }), appliedBefore);
    // 再次清空仍然成功
    assert.equal(h.mod.clearManualAddFriendsJob().hadJob, false);
});

test('清空日志：运行中的任务调用 clearManualAddFriendsJob 抛出 JOB_RUNNING 且不清空', async () => {
    const { mod } = harness({ platform: 'wx' });
    const started = await mod.startManualAddFriendsJob({ text: [share('1234567890'), share('2345678901'), share('3456789012')].join('\n') }, { delayMs: 60 });
    assert.equal(started.running, true);
    assert.throws(() => mod.clearManualAddFriendsJob(), (err) => {
        assert.equal(err.code, 'JOB_RUNNING');
        assert.match(err.message, /正在运行/);
        return true;
    });
    const mid = mod.getManualAddFriendsJobStatus();
    assert.equal(mid.hasJob, true);
    assert.equal(mid.jobId, started.jobId);
    assert.ok(await waitFor(() => mod.getManualAddFriendsJobStatus().done));
    assert.equal(mod.getManualAddFriendsJobStatus().processed, 3);
    const cleared = mod.clearManualAddFriendsJob();
    assert.equal(cleared.hadJob, true);
    assert.equal(mod.getManualAddFriendsJobStatus().hasJob, false);
});

test('清空日志：已停止的任务可以清空', async () => {
    const { mod } = harness({ platform: 'wx' });
    await mod.startManualAddFriendsJob({ text: [share('1234567890'), share('2345678901'), share('3456789012')].join('\n') }, { delayMs: 60 });
    mod.stopManualAddFriendsJob('用户停止');
    assert.ok(await waitFor(() => !mod.getManualAddFriendsJobStatus().running));
    assert.equal(mod.clearManualAddFriendsJob().hadJob, true);
    assert.equal(mod.getManualAddFriendsJobStatus().hasJob, false);
});

// ===== 申请前等级 / 收偷比过滤，以及今日申请上限（1005027）自动停止 =====

function filterHarness(opts = {}) {
    const h = harness(opts);
    const careerCalls = [];
    const career = opts.career || {};
    const getCareerInfoFn = async (gid) => {
        careerCalls.push(gid);
        const c = typeof career === 'function' ? career(gid) : career[gid];
        if (c instanceof Error) throw c;
        if (c === undefined) throw new Error('no career');
        return c;
    };
    return { ...h, careerCalls, getCareerInfoFn };
}

const levels = { 1000000001: 32, 1000000002: 40, 1000000003: 55 };
const enterWithLevel = gid => ({ apply_key: `abcdef0123456789:${gid}`, basic: { level: levels[gid] ?? 60 } });
const gids3 = ['1000000001', '1000000002', '1000000003'].join('\n');

async function runJob(mod, payload, options) {
    const started = await mod.startManualAddFriendsJob(payload, { delayMs: 1, ...options });
    assert.equal(started.ok, true);
    assert.ok(await waitFor(() => mod.getManualAddFriendsJobStatus().done));
    return { started, end: mod.getManualAddFriendsJobStatus() };
}

test('收偷比公式：偷菜 ÷ 收获 × 100%；偷菜 0 为 0%，收获 0 且偷菜 > 0 为 Infinity', () => {
    const { mod } = harness();
    assert.equal(Math.round(mod.computeStealRatioPercent(25875200, 18249800) * 10) / 10, 70.5);
    assert.equal(mod.computeStealRatioPercent(1000, 0), 0);
    assert.equal(mod.computeStealRatioPercent(0, 5), Infinity);
    assert.equal(mod.computeStealRatioPercent(0, 0), 0);
});

test('过滤默认关闭：不读取等级也不查生涯，行为与原来一致', async () => {
    const { mod, calls, careerCalls, getCareerInfoFn } = filterHarness({ enter: enterWithLevel });
    const { started, end } = await runJob(mod, { text: gids3 }, { getCareerInfoFn });
    assert.equal(started.filterMinLevelEnabled, false);
    assert.equal(started.filterMaxStealRatioEnabled, false);
    assert.equal(started.minLevel, 40);
    assert.equal(started.maxStealRatioPercent, 50);
    assert.equal(end.okCount, 3);
    assert.equal(end.filteredCount, 0);
    assert.equal(careerCalls.length, 0);
    assert.equal(calls.filter(c => c.method === 'ApplyFriend').length, 3);
});

test('只开等级过滤：等级 < 40 跳过，不发 ApplyFriend，不写已申请记录，仍 Leave', async () => {
    const { mod, calls, careerCalls, getCareerInfoFn, store, storeDir, accountId } = filterHarness({ enter: enterWithLevel });
    const { end } = await runJob(mod, { text: gids3, filterMinLevelEnabled: true, minLevel: 40 }, { getCareerInfoFn });
    assert.equal(end.okCount, 2);
    assert.equal(end.filteredCount, 1);
    assert.equal(end.failCount, 0);
    const skipped = end.results.find(r => r.gid === 1000000001);
    assert.equal(skipped.skipped, true);
    assert.equal(skipped.skipReason, 'level_below_min');
    assert.equal(skipped.reason, '等级 32 < 40');
    assert.equal(skipped.level, 32);
    assert.equal(skipped.applySent, false);
    assert.equal(skipped.rawInput, undefined);
    assert.deepEqual(calls.filter(c => c.method === 'ApplyFriend').map(c => c.req.friend_gid), [1000000002, 1000000003]);
    assert.ok(calls.some(c => c.method === 'Leave' && c.gid === 1000000001));
    assert.equal(careerCalls.length, 0);
    const applied = store.loadAppliedGids(accountId, { storeDir });
    assert.ok(!applied.has(1000000001));
    assert.ok(applied.has(1000000002));
});

test('只开收偷比过滤：1824.98万 / 2587.52万 = 70.5% > 50% 跳过，并带上生涯数据', async () => {
    const career = {
        1000000001: { harvest: 25875200, steal: 18249800 },
        1000000002: { harvest: 1000000, steal: 500000 },
        1000000003: { harvest: 1000000, steal: 0 },
    };
    const { mod, calls, careerCalls, getCareerInfoFn, store, storeDir, accountId } = filterHarness({ enter: enterWithLevel, career });
    const { end } = await runJob(mod, { text: gids3, filterMaxStealRatioEnabled: true, maxStealRatioPercent: 50 }, { getCareerInfoFn });
    assert.equal(end.okCount, 2);
    assert.equal(end.filteredCount, 1);
    const skipped = end.results.find(r => r.gid === 1000000001);
    assert.equal(skipped.skipReason, 'steal_ratio_above_max');
    assert.equal(skipped.reason, '收偷比 70.5% > 50%（收获 2587.52万 / 偷菜 1824.98万）');
    assert.equal(skipped.harvestCount, 25875200);
    assert.equal(skipped.stealCount, 18249800);
    assert.equal(skipped.stealRatioPercent, 70.5);
    assert.deepEqual(careerCalls.sort(), [1000000001, 1000000002, 1000000003]);
    assert.ok(!calls.some(c => c.method === 'ApplyFriend' && c.req.friend_gid === 1000000001));
    assert.ok(calls.some(c => c.method === 'Leave' && c.gid === 1000000001));
    const applied = store.loadAppliedGids(accountId, { storeDir });
    assert.ok(!applied.has(1000000001));
    assert.ok(applied.has(1000000002) && applied.has(1000000003));
});

test('收偷比边界：收获 0 且偷菜 > 0 视为超限；偷菜 0 视为 0% 放行', async () => {
    const career = { 1000000001: { harvest: 0, steal: 10 }, 1000000002: { harvest: 0, steal: 0 } };
    const { mod, getCareerInfoFn } = filterHarness({ enter: enterWithLevel, career });
    const { end } = await runJob(mod, { text: '1000000001\n1000000002', filterMaxStealRatioEnabled: 'true', maxStealRatioPercent: '50' }, { getCareerInfoFn });
    const a = end.results.find(r => r.gid === 1000000001);
    const b = end.results.find(r => r.gid === 1000000002);
    assert.equal(a.skipReason, 'steal_ratio_above_max');
    assert.match(a.reason, /^收偷比 ∞% > 50%/);
    assert.equal(b.ok, true);
    assert.ok(!b.skipped);
});

test('两个过滤都开：等级不足的不查生涯；等级通过后再按收偷比过滤', async () => {
    const career = { 1000000002: { harvest: 25875200, steal: 18249800 }, 1000000003: { harvest: 1000, steal: 100 } };
    const { mod, careerCalls, getCareerInfoFn } = filterHarness({ enter: enterWithLevel, career });
    const { end } = await runJob(mod, { text: gids3, filterMinLevelEnabled: true, minLevel: 40, filterMaxStealRatioEnabled: true, maxStealRatioPercent: 50 }, { getCareerInfoFn });
    assert.equal(end.results.find(r => r.gid === 1000000001).skipReason, 'level_below_min');
    assert.equal(end.results.find(r => r.gid === 1000000002).skipReason, 'steal_ratio_above_max');
    assert.equal(end.results.find(r => r.gid === 1000000003).ok, true);
    assert.equal(end.filteredCount, 2);
    assert.equal(end.okCount, 1);
    assert.ok(!careerCalls.includes(1000000001));
});

test('拉不到生涯数据：不崩溃，放行并注明已忽略收偷比限制', async () => {
    const { mod, calls, getCareerInfoFn } = filterHarness({ enter: enterWithLevel, career: { 1000000001: new Error('timeout') } });
    const { end } = await runJob(mod, { text: '1000000001', filterMaxStealRatioEnabled: true }, { getCareerInfoFn });
    assert.equal(end.okCount, 1);
    assert.equal(end.failCount, 0);
    assert.equal(end.results[0].filterNote, '未获取到生涯数据，已忽略收偷比限制');
    assert.equal(calls.filter(c => c.method === 'ApplyFriend').length, 1);
});

test('Enter 回包没有等级：等级过滤放行并注明', async () => {
    const { mod, getCareerInfoFn } = filterHarness({ enter: gid => ({ apply_key: `abcdef0123456789:${gid}` }) });
    const { end } = await runJob(mod, { text: '1000000001', filterMinLevelEnabled: true, minLevel: 40 }, { getCareerInfoFn });
    assert.equal(end.okCount, 1);
    assert.equal(end.results[0].filterNote, '未获取到对方等级，已忽略等级限制');
});

test('同步接口 manualAddFriends 同样支持过滤', async () => {
    const { mod, getCareerInfoFn } = filterHarness({ enter: enterWithLevel });
    const res = await mod.manualAddFriends({ text: gids3, filterMinLevelEnabled: true, minLevel: 40 }, { getCareerInfoFn });
    assert.equal(res.filteredCount, 1);
    assert.equal(res.okCount, 2);
});

test('今日申请上限 1005027：立即停止剩余条目，当前与剩余都不写已申请记录', async () => {
    const h = harness({ enter: enterWithLevel, applyError: gameError(1005027, '今日发出的好友申请已达上限，明天再来吧') });
    const { mod, calls, store, storeDir, accountId } = h;
    const text = ['1000000001', '1000000002', '1000000003', '1000000004'].join('\n');
    const { end } = await runJob(mod, { text }, {});
    assert.equal(end.dailyLimitReached, true);
    assert.equal(end.stopReason, '今日发出的好友申请已达上限（错误码 1005027），已自动停止剩余任务');
    assert.equal(end.stopped, false);
    assert.equal(end.processed, 1);
    assert.equal(end.unprocessedCount, 3);
    assert.equal(end.failCount, 1);
    assert.equal(calls.filter(c => c.method === 'Enter').length, 1);
    assert.equal(calls.filter(c => c.method === 'ApplyFriend').length, 1);
    assert.equal(end.results[0].dailyLimitReached, true);
    assert.equal(end.results[0].errorCode, 1005027);
    assert.ok(calls.some(c => c.method === 'Leave' && c.gid === 1000000001));
    assert.equal(store.loadAppliedGids(accountId, { storeDir }).size, 0);
});

test('今日申请上限：只有错误信息没有错误码时也识别', async () => {
    const h = harness({ enter: enterWithLevel, applyError: gameError(0, '今日发出的好友申请已达上限，明天再来吧') });
    const { end } = await runJob(h.mod, { text: gids3 }, {});
    assert.equal(end.dailyLimitReached, true);
    assert.equal(end.processed, 1);
    assert.equal(end.unprocessedCount, 2);
});

test('同步接口遇 1005027 也停止后续条目', async () => {
    const h = harness({ enter: enterWithLevel, applyError: gameError(1005027, '今日发出的好友申请已达上限，明天再来吧') });
    const res = await h.mod.manualAddFriends({ text: gids3 });
    assert.equal(res.dailyLimitReached, true);
    assert.equal(res.results.length, 1);
    assert.equal(h.calls.filter(c => c.method === 'Enter').length, 1);
});
