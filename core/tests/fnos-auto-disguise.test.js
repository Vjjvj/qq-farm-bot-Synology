const test = require('node:test');
const assert = require('node:assert/strict');
const { loadProto, types } = require('../dist/utils/proto');
const { normalizeFnosAutoDisguise, DEFAULT_FNOS_AUTO_DISGUISE, _internal } = require('../dist/services/fnos-auto-disguise');

test('SetDisplayInfoRequest and SetDisplayInfoReply match v98 wire fields', async () => {
    await loadProto();
    const reqBuf = types.SetDisplayInfoRequest.encode({
        name: '测试昵称',
        avatar_url: 'https://thirdwx.qlogo.cn/mmopen/test/132',
    }).finish();
    const reqDec = types.SetDisplayInfoRequest.decode(reqBuf);
    assert.equal(reqDec.name, '测试昵称');
    assert.equal(reqDec.avatar_url, 'https://thirdwx.qlogo.cn/mmopen/test/132');

    const rspBuf = types.SetDisplayInfoReply.encode({
        name: '测试昵称',
        avatar_url: 'https://thirdwx.qlogo.cn/mmopen/test/132',
        authorized_status: 2,
    }).finish();
    const rspDec = types.SetDisplayInfoReply.decode(rspBuf);
    assert.equal(rspDec.name, '测试昵称');
    assert.equal(rspDec.avatar_url, 'https://thirdwx.qlogo.cn/mmopen/test/132');
    assert.equal(rspDec.authorized_status, 2);
});

test('normalizeFnosAutoDisguise clamps and defaults properly', () => {
    assert.deepEqual(normalizeFnosAutoDisguise(undefined), DEFAULT_FNOS_AUTO_DISGUISE);
    const custom = normalizeFnosAutoDisguise({ enabled: true, intervalMinutes: 5, minLevel: 60, maxStealRatioPercent: 15.55 });
    assert.deepEqual(custom, { enabled: true, intervalMinutes: 10, minLevel: 60, maxStealRatioPercent: 15.6 });
});

test('filterFriendCandidates excludes self, low level, invalid avatar, and prefers distinct from current', () => {
    const friends = [
        { gid: 100, level: 80, name: '自己', avatar_url: 'https://example.com/self.png' },
        { gid: 101, level: 49, name: '低级', avatar_url: 'https://example.com/101.png' },
        { gid: 102, level: 55, name: '无头像', avatar_url: '' },
        { gid: 103, level: 60, name: '当前伪装', avatar_url: 'https://example.com/103.png' },
        { gid: 104, level: 50, name: '合格目标', avatar_url: 'https://example.com/104.png' },
    ];
    const list = _internal.filterFriendCandidates(friends, 100, 50, '当前伪装', 'https://example.com/103.png');
    assert.equal(list.length, 1);
    assert.equal(list[0].gid, 104);
});

test('computeStealRatioPercent calculates harvest/steal ratio accurately', () => {
    assert.equal(_internal.computeStealRatioPercent(100, 20), 20);
    assert.equal(_internal.computeStealRatioPercent(100, 19), 19);
    assert.equal(_internal.computeStealRatioPercent(0, 5), Infinity);
    assert.equal(_internal.computeStealRatioPercent(0, 0), 0);
});
