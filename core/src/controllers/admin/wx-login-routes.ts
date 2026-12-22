import crypto from 'node:crypto';
import type { Application, Request, Response } from 'express';
import type { AdminContext } from './context';
import { WxLoginService, normalizeWxLoginChannel } from '../../services/wx-login/service';
import type { ScanStatus, WxLoginSession, WxLoginChannel } from '../../services/wx-login/service';

const { resolveAccId, getAccountList } = require('./middleware');
import type { ScanStatus as _ScanStatus, WxLoginSession as _WxLoginSession } from '../../services/wx-login/service';

export { };

const TARGET_APP_ID = 'wx5306c5978fdb76e4';
const TASK_TTL_MS = 110_000;
type Status = ScanStatus | 'ready_for_code' | 'failed';
interface Task { id: string; accountId?: string; channel: WxLoginChannel; createdAt: number; status: Status; session: WxLoginSession; qr: Buffer; code?: string; pending?: Promise<void>; }
const tasks = new Map<string, Task>();
const wxLogin = new WxLoginService();

function destroy(task: Task): void { wxLogin.destroy(task.session); task.code = undefined; tasks.delete(task.id); }
function publicTask(task: Task) { return { task_id: task.id, app_id: TARGET_APP_ID, channel: task.channel, status: task.status, expires_at: Math.floor((task.createdAt + TASK_TTL_MS) / 1000) }; }
function findTask(req: Request, res: Response): Task | null {
    const task = tasks.get(String(req.params.taskId || ''));
    if (!task || Date.now() - task.createdAt > TASK_TTL_MS) { if (task) destroy(task); res.status(404).json({ ok: false, error: 'Login task not found or expired' }); return null; }
    return task;
}
async function createTask(accountId?: string, channel: WxLoginChannel = 'appstore'): Promise<Task> {
    const { session, qr } = await wxLogin.createQrSession({ ...(accountId ? { accountId } : {}), channel });

    const task: Task = { id: crypto.randomBytes(32).toString('hex'), accountId: accountId || undefined, channel, createdAt: Date.now(), status: 'waiting', session, qr };
    tasks.set(task.id, task);
    return task;
}
async function poll(task: Task): Promise<void> { if (task.status === 'authorized' || task.status === 'ready_for_code') return; task.status = await wxLogin.poll(task.session); }
async function confirm(task: Task): Promise<void> {
    if (task.status !== 'authorized') throw new Error('Waiting for scan authorization');
    await wxLogin.confirm(task.session);
    task.status = 'ready_for_code';
}
async function consumeCode(task: Task): Promise<void> { if (task.status !== 'ready_for_code') throw new Error('Login code is not ready'); task.code = await wxLogin.issueCode(task.session, TARGET_APP_ID); }

/** 解析并校验请求中的 accountId：返回 '' 表示新增账号；账号不存在时抛错。 */
function resolveRequestedAccountId(req: Request, ctx: AdminContext): string {
    const raw = String(req.body?.accountId ?? req.body?.account_id ?? '').trim();
    if (!raw) return '';
    const resolved = resolveAccId(ctx, raw);
    const exists = getAccountList(ctx).some((account: any) => String(account.id) === String(resolved || raw));
    if (!resolved || !exists) throw Object.assign(new Error('Account not found'), { statusCode: 404 });
    return String(resolved);
}

/**
 * 新增账号扫码完成后，把该任务签发的设备绑定到账号（POST /api/accounts 带 wxLoginTaskId 时调用）。
 */
async function bindWxLoginTaskDevice(taskId: unknown, accountId: unknown, owner?: string): Promise<boolean> {
    const id = String(taskId || '').trim();
    const acc = String(accountId || '').trim();
    if (!id || !acc) return false;
    try {
        return await wxLogin.bindPendingDevice(id, acc, owner);
    } catch {
        return false;
    }
}


function mountWxLoginRoutes(app: Application, ctx: AdminContext): void {
    app.post('/api/wx-login/tasks', async (req, res) => { if (req.body?.app_id && req.body.app_id !== TARGET_APP_ID) return res.status(400).json({ ok: false, error: 'Unsupported app_id' }); let requestedAccountId = ''; try { requestedAccountId = resolveRequestedAccountId(req, ctx); } catch (error: any) { return res.status(error.statusCode || 400).json({ ok: false, error: error.message }); } try { const channel = normalizeWxLoginChannel(req.body?.channel); const task = await createTask(requestedAccountId || undefined, channel); res.json({ ok: true, data: { ...publicTask(task), qr_url: `/api/wx-login/tasks/${task.id}/qr` } }); } catch (error: any) { res.status(502).json({ ok: false, error: error.message }); } });
    app.get('/api/wx-login/tasks/:taskId/qr', (req, res) => { const task = findTask(req, res); if (task) res.type('jpeg').send(task.qr); });
    app.delete('/api/wx-login/tasks/:taskId', (req, res) => {
        const task = tasks.get(String(req.params.taskId || ''));
        if (!task) return res.status(404).json({ ok: false, error: 'Login task not found or expired' });
        destroy(task);
        return res.json({ ok: true });
    });
    app.get('/api/wx-login/tasks/:taskId/status', async (req, res) => { const task = findTask(req, res); if (!task) return; try { if (!task.pending) task.pending = poll(task).finally(() => { task.pending = undefined; }); await task.pending; const data = publicTask(task); if (task.status === 'cancelled' || task.status === 'expired') destroy(task); res.json({ ok: true, data }); } catch (error: any) { task.status = 'failed'; destroy(task); res.status(502).json({ ok: false, error: error.message }); } });
    app.post('/api/wx-login/tasks/:taskId/confirm', async (req, res) => { const task = findTask(req, res); if (!task) return; try { if (!task.pending) task.pending = confirm(task).finally(() => { task.pending = undefined; }); await task.pending; res.json({ ok: true, data: publicTask(task) }); } catch (error: any) { task.status = 'failed'; destroy(task); res.status(502).json({ ok: false, error: error.message }); } });
    app.post('/api/wx-login/tasks/:taskId/code', async (req, res) => { const task = findTask(req, res); if (!task) return; try { if (!task.pending) task.pending = consumeCode(task).finally(() => { task.pending = undefined; }); await task.pending; const data = { openid: task.session.openid, app_id: TARGET_APP_ID, code: task.code, nickname: task.session.nickname || '', err_msg: 'login:ok' }; wxLogin.rememberPendingDevice(task.id, task.session, (task as any).owner); destroy(task); res.json({ ok: true, data }); } catch (error: any) { task.status = 'failed'; destroy(task); res.status(502).json({ ok: false, error: error.message }); } });
}
module.exports = { mountWxLoginRoutes, bindWxLoginTaskDevice };
