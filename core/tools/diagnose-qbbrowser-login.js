// QQ浏览器渠道端到端诊断：生成二维码 → 轮询 → confirm（WXAuth + buffer）→
// getNativeWxLoginCode 全链路换码。
// 用法：node tools/diagnose-qbbrowser-login.js（在 repo/core 下运行）
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { WxLoginService } = require('../dist/services/wx-login/service');
const { getNativeWxLoginCode } = require('../dist/services/wx-login/native-protocol');

const OUT_DIR = path.join(__dirname, 'out');
const TARGET_APP_ID = 'wx5306c5978fdb76e4';

async function main() {
    fs.mkdirSync(OUT_DIR, { recursive: true });
    console.log('=== QQ浏览器渠道端到端诊断 ===');
    const wxLogin = new WxLoginService();
    const { session, qr } = await wxLogin.createQrSession({ channel: 'qbbrowser' });
    const qrPath = path.join(OUT_DIR, 'qbbrowser-qr.jpg');
    fs.writeFileSync(qrPath, qr);
    console.log(`[1] 二维码已保存: ${qrPath}（请用微信扫码并确认）`);
    console.log(`    guid=${session.state} channel=${session.channel}`);

    let status = '';
    for (let i = 0; i < 40; i++) {
        status = await wxLogin.poll(session);
        if (status !== 'waiting' && status !== 'scanned') console.log(`[poll] ${status}`);
        if (status === 'authorized') break;
        if (status === 'cancelled' || status === 'expired') { console.log('扫码未完成，退出'); return; }
        await new Promise(r => setTimeout(r, 1500));
    }

    console.log('[2] confirm（WXAuth + GetWxLoginBuffer）…');
    const { openid, loginBuffer } = await wxLogin.confirm(session);
    console.log(`    ✅ buffer 获取成功: ${loginBuffer.length} 字符（base64）`);
    console.log(`    openid=${openid}`);
    console.log(`    凭据: hasRefreshToken=${!!session.qbbrowserCredentials?.wxRefreshToken} expiresIn=${session.qbbrowserCredentials ? '(见日志)' : '-'}`);
    fs.writeFileSync(path.join(OUT_DIR, 'qbbrowser-login-buffer.txt'), loginBuffer);
    fs.writeFileSync(path.join(OUT_DIR, 'qbbrowser-creds.json'), JSON.stringify(session.qbbrowserCredentials, null, 2));

    console.log('[3] getNativeWxLoginCode 全链路换码（目标 appid=' + TARGET_APP_ID + '）…');
    const code = await getNativeWxLoginCode(loginBuffer, TARGET_APP_ID);
    console.log(`    ✅ 换码成功! code 长度 ${code.length}（${code.slice(0, 8)}…）`);
    console.log('=== 全链路验证通过，QQ浏览器渠道可用 ===');
    console.log('凭据已存 tools/out/qbbrowser-creds.json（含 refresh_token，可续期）');
}

main().catch(e => { console.error(`[失败] ${e.message}`); process.exit(1); });
