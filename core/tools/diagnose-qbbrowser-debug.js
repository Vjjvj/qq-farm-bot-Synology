// QQ浏览器 PBProxy 应答结构诊断：截获 WXAuth 应答原始字节并打印字段拓扑。
// 用法：node tools/diagnose-qbbrowser-debug.js
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { WxLoginService } = require('../dist/services/wx-login/service');

// hook fetch：抓 pbprxpc.qq.com 的应答
const origFetch = global.fetch;
let captured = [];
global.fetch = async function (url, init) {
    const res = await origFetch(url, init);
    if (String(url).includes('pbprxpc.qq.com')) {
        // 克隆：一份给调用方，一份自己读取（避免 body 已读错误）
        const clone = res.clone();
        const raw = Buffer.from(await clone.arrayBuffer());
        captured.push({ url: String(url), status: res.status, raw });
        return res;
    }
    return res;
};

// 读取 PB 字段（宽松：允许可选字段缺失）
function readPbLoose(raw) {
    const fields = new Map();
    let i = 0;
    while (i < raw.length) {
        let tag = 0n, shift = 0n;
        for (;;) {
            if (i >= raw.length) return { fields, truncated: true };
            const b = raw[i++];
            tag |= BigInt(b & 0x7f) << shift;
            if ((b & 0x80) === 0) break;
            shift += 7n;
        }
        const num = Number(tag >> 3n);
        const wire = Number(tag & 0x7n);
        if (wire === 0) {
            let v = 0n; shift = 0n;
            for (;;) {
                if (i >= raw.length) return { fields, truncated: true };
                const b = raw[i++];
                v |= BigInt(b & 0x7f) << shift;
                if ((b & 0x80) === 0) break;
                shift += 7n;
            }
            fields.set(num, { wire, n: v, b: null });
        } else if (wire === 2) {
            let len = 0n; shift = 0n;
            for (;;) {
                if (i >= raw.length) return { fields, truncated: true };
                const b = raw[i++];
                len |= BigInt(b & 0x7f) << shift;
                if ((b & 0x80) === 0) break;
                shift += 7n;
            }
            const l = Number(len);
            if (i + l > raw.length) return { fields, truncated: true };
            fields.set(num, { wire, n: 0n, b: raw.subarray(i, i + l) });
            i += l;
        } else {
            return { fields, truncated: true, badWire: wire };
        }
    }
    return { fields, truncated: false };
}

function dumpPb(raw, indent) {
    const { fields, truncated } = readPbLoose(raw);
    for (const [num, f] of fields) {
        if (f.wire === 0) console.log(`${indent}field ${num} varint = ${f.n}`);
        else {
            const isText = f.b.length && [...f.b].every(c => c >= 32 && c < 127);
            console.log(`${indent}field ${num} bytes(${f.b.length}) = ${isText ? JSON.stringify(f.b.toString('utf8').slice(0, 60)) : f.b.toString('hex').slice(0, 80)}`);
            // 尝试递归一层
            if (f.b.length > 4 && num === 4) {
                try { dumpPb(f.b, indent + '  '); } catch { /* 忽略 */ }
            }
        }
    }
    if (truncated) console.log(`${indent}(截断)`);
}

async function main() {
    const OUT_DIR = path.join(__dirname, 'out');
    fs.mkdirSync(OUT_DIR, { recursive: true });
    console.log('=== QQ浏览器 PBProxy 应答结构诊断 ===');
    // hook fetch 必须在 createQrSession 之前生效——脚本顶层已完成 hook。
    // 上个版本失败是因为 hook 包装 Response 时 body 被读两次；这里修正为
    // 克隆响应再读取。
    const wxLogin = new WxLoginService();
    const { session, qr } = await wxLogin.createQrSession({ channel: 'qbbrowser' });
    const qrPath = path.join(OUT_DIR, 'qbbrowser-qr.jpg');
    fs.writeFileSync(qrPath, qr);
    console.log(`[1] 二维码: ${qrPath}`);

    let status = '';
    for (let i = 0; i < 40; i++) {
        status = await wxLogin.poll(session);
        if (status === 'authorized') break;
        if (status === 'cancelled' || status === 'expired') { console.log('扫码未完成'); return; }
        await new Promise(r => setTimeout(r, 1500));
    }
    console.log('[2] 已授权，发起 WXAuth…');

    // 直接 hook：让 confirm 失败但我们已捕获应答
    try {
        await wxLogin.confirm(session);
        console.log('[意外] confirm 成功了');
        return;
    } catch (e) {
        console.log(`[预期失败] ${e.message}`);
    }
    if (!captured.length) { console.log('未捕获 pbprxpc 应答'); return; }
    for (const c of captured) {
        console.log(`\n=== 应答 ${c.status} ${c.raw.length}B ===`);
        if (c.raw.length < 5) { console.log('过短:', c.raw.toString('hex')); continue; }
        const frameLen = c.raw.readUInt32BE(0);
        console.log(`帧长=${frameLen} 实际=${c.raw.length}`);
        dumpPb(c.raw.subarray(4), '  ');
        fs.writeFileSync(path.join(OUT_DIR, 'qbbrowser-pbproxy-raw.bin'), c.raw);
    }
}

main().catch(e => { console.error(`[失败] ${e.message}`); process.exit(1); });
