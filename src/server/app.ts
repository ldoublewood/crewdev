import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { serveStatic } from '@hono/node-server/serve-static';
import { streamSSE } from 'hono/streaming';
import { secureHeaders } from 'hono/secure-headers';
import { z } from 'zod';
import { configSchema, DEMO_MODEL, ROLES, TASK_MODES } from '../engine/config/config.js';
import { checkResponse, userResponseSchema, type UserPrompt } from '../engine/prompts.js';
import type { Report } from '../engine/report/build-report.js';
import { newTaskId } from '../engine/store/file-task-store.js';
import { LoginRefused, SESSION_DAYS, type Accounts } from './accounts.js';
import type { Database, Query } from './database.js';
import { GitHubError, type GitHub } from './github.js';
import type { KeyVault } from './key-vault.js';
import { MODEL_PRICES, MODEL_PROVIDERS, providerOf } from './models.js';

export interface AppOptions {
  db: Database;
  accounts: Accounts;
  github: Pick<GitHub, 'authorizeUrl' | 'exchangeCode' | 'user' | 'repositories'>;
  vault: KeyVault;
  /** 用户访问的网址，例如 https://example.com。 */
  publicUrl: string;
  /** 在 GitHub 上选择授权哪些仓库的页面。 */
  installUrl: string;
  /** 演示模式：可以选用不需要密钥的模拟模型。 */
  demo?: boolean;
  /** 网页文件所在的目录。没有时只提供接口。 */
  webDir?: string;
  log: (message: string) => void;
}

/** 可以告诉用户的错误。其他错误一律只返回“内部错误”，细节写进日志。 */
class ApiError extends Error {
  constructor(
    readonly status: 400 | 401 | 403 | 404 | 409,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

type Env = { Variables: { userId: string } };

const MAX_BODY_BYTES = 1024 * 1024;
const EVENTS_PER_PAGE = 500;
const STREAM_MS = 10 * 60_000;
const STREAM_POLL_MS = 1000;
const KEEP_ALIVE_MS = 20_000;
const DOCUMENTS = ['requirements', 'design', 'implementation', 'verification'] as const;

const limits = z.strictObject({ maxCost: z.number().positive().nullable(), maxTokens: z.number().int().positive().nullable() });
const newTask = z.strictObject({
  repositoryId: z.uuid(),
  request: z.string().trim().min(1).max(20_000),
  mode: z.enum(TASK_MODES).default('lite'),
  model: z.string().max(200).regex(/^[a-z0-9-]+\/[\w.:-]+$/, '格式应为 供应商/模型'),
  budget: limits.optional(),
  language: z.enum(['zh', 'en']).default('zh'),
});
/** 只接受可见字符。引号和反斜杠在 JSON 里会变形，导致无法从日志中去除。 */
const newKey = z.strictObject({ key: z.string().trim().min(20).max(500).regex(/^[A-Za-z0-9_.:=+/-]+$/, '密钥含有不支持的字符') });

const answerSchemas = {
  gate: userResponseSchema,
  approval: z.discriminatedUnion('decision', [
    z.strictObject({ decision: z.literal('once') }),
    z.strictObject({ decision: z.literal('always') }),
    z.strictObject({ decision: z.literal('deny'), feedback: z.string().max(5000).optional() }),
  ]),
  budget: z.discriminatedUnion('action', [z.strictObject({ action: z.literal('raise'), limits }), z.strictObject({ action: z.literal('stop') })]),
  retry: z.strictObject({ action: z.literal('continue') }),
};

const notFound = () => new ApiError(404, 'NOT_FOUND', '没有找到');

/** 网页、命令行和以后的手机端共用的接口。 */
export function createApp({ db, accounts, github, vault, publicUrl, installUrl, webDir, demo = false, log }: AppOptions): Hono<Env> {
  const origin = new URL(publicUrl).origin;
  const secure = origin.startsWith('https:');
  // __Host- 前缀让浏览器保证 cookie 只来自本站的加密连接。
  const [sessionCookie, loginCookie] = secure ? ['__Host-session', '__Host-login'] : ['session', 'login'];
  const cookieOptions = { httpOnly: true, secure, sameSite: 'Lax', path: '/' } as const;
  const redirectUri = `${origin}/auth/callback`;

  const app = new Hono<Env>();
  // 网页只能加载本站的内容。即使模型写的文字里混进了脚本，浏览器也不会执行。
  app.use(secureHeaders({ contentSecurityPolicy: { defaultSrc: ["'self'"], objectSrc: ["'none'"], baseUri: ["'none'"], formAction: ["'self'"], frameAncestors: ["'none'"] }, referrerPolicy: 'same-origin' }));
  app.use(bodyLimit({ maxSize: MAX_BODY_BYTES, onError: c => c.json({ error: { code: 'TOO_LARGE', message: '内容过大' } }, 413) }));
  app.onError((error, c) => {
    if (error instanceof ApiError) return c.json({ error: { code: error.code, message: error.message } }, error.status);
    if (error instanceof z.ZodError) return c.json({ error: { code: 'INVALID', message: z.prettifyError(error) } }, 400);
    log(`${c.req.method} ${c.req.path}：${error.message}`);
    if (error instanceof GitHubError) return c.json({ error: { code: 'GITHUB', message: '访问 GitHub 失败，请稍后重试' } }, 502);
    return c.json({ error: { code: 'INTERNAL', message: '内部错误' } }, 500);
  });
  app.notFound(c => c.json({ error: { code: 'NOT_FOUND', message: '没有找到' } }, 404));

  app.get('/health', async c => {
    await db.asSystem(query => query('select 1'));
    return c.json({ ok: true });
  });

  // —— 登录 ——

  /** 登录页需要的信息，不登录也能读取。 */
  app.get('/auth/options', c => c.json({ needsInvite: accounts.needsInvite }));

  app.get('/auth/login', c => {
    // 邀请码先存在 cookie 里，从 GitHub 回来后再核对。
    const invite = (c.req.query('invite') ?? '').replace(/[^A-Za-z]/g, '').slice(0, 40);
    const [state, verifier] = [randomBytes(24).toString('base64url'), randomBytes(32).toString('base64url')];
    setCookie(c, loginCookie, `${state}.${verifier}.${invite}`, { ...cookieOptions, maxAge: 600 });
    return c.redirect(github.authorizeUrl(state, createHash('sha256').update(verifier).digest('base64url'), redirectUri));
  });

  app.get('/auth/callback', async c => {
    const [state = '', verifier = '', invite = ''] = (getCookie(c, loginCookie) ?? '').split('.');
    deleteCookie(c, loginCookie, cookieOptions);
    const { code, state: returned } = c.req.query();
    // 核对 state，防止别人把自己的登录结果塞给用户。
    if (!code || !returned || !state || !sameText(state, returned)) throw new ApiError(400, 'LOGIN_EXPIRED', '登录已过期，请重新登录');
    const token = await github.exchangeCode(code, verifier, redirectUri);
    const user = await github.user(token);
    let session: string;
    try {
      session = await accounts.logIn(user, await github.repositories(token), invite);
    } catch (error) {
      // 回到登录页说明原因，用户可以直接在那里填写邀请码。
      if (error instanceof LoginRefused) return c.redirect(`/?refused=${error.reason}`);
      throw error;
    }
    setCookie(c, sessionCookie, session, { ...cookieOptions, maxAge: SESSION_DAYS * 86_400 });
    return c.redirect('/');
  });

  app.post('/auth/logout', async c => {
    const bearer = bearerToken(c);
    if (!bearer) checkOrigin(c, origin);
    const token = bearer ?? getCookie(c, sessionCookie);
    if (token) await accounts.logOut(token);
    deleteCookie(c, sessionCookie, cookieOptions);
    return c.json({ ok: true });
  });

  app.post('/auth/device', async c => {
    const { deviceCode, userCode } = await accounts.startDevice();
    return c.json({ deviceCode, userCode, url: `${origin}/device?code=${userCode}` });
  });

  app.post('/auth/device/token', async c => c.json(await accounts.redeemDevice(z.strictObject({ deviceCode: z.string().max(100) }).parse(await json(c)).deviceCode)));

  // —— 以下全部需要登录 ——

  app.use('/api/*', async (c, next) => {
    const bearer = bearerToken(c);
    const token = bearer ?? getCookie(c, sessionCookie);
    const userId = token && (await accounts.userOf(token));
    if (!userId) throw new ApiError(401, 'NOT_LOGGED_IN', '请先登录');
    // 浏览器会自动带上 cookie，所以要确认修改请求来自我们自己的网页。
    if (!bearer && c.req.method !== 'GET') checkOrigin(c, origin);
    c.set('userId', userId);
    c.header('cache-control', 'no-store');
    await next();
  });
  /** 以当前用户的身份访问数据库。接口里不使用 asSystem，漏写条件时由数据库的行级安全兜底。 */
  const asUser = <T>(c: Context<Env>, work: (query: Query, userId: string) => Promise<T>) => db.asUser(c.get('userId'), query => work(query, c.get('userId')));

  app.get('/api/me', async c => {
    const [me] = await asUser(c, (query, userId) => query('select id, login from users where id = $1', [userId]));
    return c.json({ ...me, providers: MODEL_PROVIDERS, pricedModels: [...Object.keys(MODEL_PRICES), ...(demo ? [DEMO_MODEL] : [])], installUrl, demo });
  });

  app.post('/api/device/approve', async c => {
    // 只能在网页上同意，已经泄露的命令行令牌不能用来再登录别的设备。
    if (c.req.header('authorization')) throw new ApiError(403, 'BROWSER_ONLY', '请在网页上操作');
    const { userCode } = z.strictObject({ userCode: z.string().max(20) }).parse(await json(c));
    if (!(await accounts.approveDevice(c.get('userId'), userCode.trim().toUpperCase()))) throw new ApiError(404, 'CODE_EXPIRED', '代码不正确或已过期，请在命令行重新运行登录');
    return c.json({ ok: true });
  });

  app.get('/api/repositories', async c =>
    c.json(await asUser(c, (query, userId) => query(`select id, full_name as "fullName", private from repositories where user_id = $1 and authorized order by full_name`, [userId]))),
  );

  app.get('/api/model-keys', async c =>
    c.json(await asUser(c, (query, userId) => query(`select provider, hint, updated_at as "updatedAt" from model_keys where user_id = $1 order by provider`, [userId]))),
  );

  app.put('/api/model-keys/:provider', async c => {
    const provider = z.enum(MODEL_PROVIDERS).parse(c.req.param('provider'));
    const { key } = newKey.parse(await json(c));
    const hint = key.slice(-4);
    await asUser(c, async (query, userId) => {
      const { wrappedKey, ciphertext } = vault.seal(userId, provider, key);
      await query(
        `insert into model_keys (user_id, provider, hint, wrapped_key, ciphertext) values ($1, $2, $3, $4, $5)
         on conflict (user_id, provider) do update set hint = $3, wrapped_key = $4, ciphertext = $5, updated_at = now()`,
        [userId, provider, hint, wrappedKey, ciphertext],
      );
      await query(`insert into audit_log (user_id, action, detail) values ($1, 'model-key.save', $2)`, [userId, provider]);
    });
    return c.json({ provider, hint });
  });

  app.delete('/api/model-keys/:provider', async c => {
    const provider = z.enum(MODEL_PROVIDERS).parse(c.req.param('provider'));
    await asUser(c, async (query, userId) => {
      const removed = await query('delete from model_keys where user_id = $1 and provider = $2 returning provider', [userId, provider]);
      if (removed.length === 0) throw notFound();
      await query(`insert into audit_log (user_id, action, detail) values ($1, 'model-key.delete', $2)`, [userId, provider]);
    });
    return c.json({ ok: true });
  });

  // —— 任务 ——

  app.post('/api/tasks', async c => {
    const input = newTask.parse(await json(c));
    const provider = providerOf(input.model);
    const scripted = demo && input.model === DEMO_MODEL;
    if (input.budget?.maxCost && !scripted && !(input.model in MODEL_PRICES)) throw new ApiError(400, 'NO_PRICE', `不知道 ${input.model} 的价格，无法限制费用。请不要设置费用上限，token 上限仍然有效`);
    const config = configSchema.parse({
      pricing: { models: MODEL_PRICES },
      language: input.language,
      roles: Object.fromEntries(ROLES.map(role => [role, { model: input.model }])),
      ...(input.budget ? { budget: input.budget } : {}),
    });
    const id = newTaskId();
    await asUser(c, async (query, userId) => {
      const repository = await query('select 1 from repositories where user_id = $1 and id = $2 and authorized', [userId, input.repositoryId]);
      if (repository.length === 0) throw new ApiError(404, 'REPOSITORY_NOT_FOUND', '没有找到这个仓库，或者还没有授权');
      const key = await query('select provider from model_keys where user_id = $1 and provider = $2', [userId, provider]);
      if (key.length === 0 && !scripted) throw new ApiError(400, 'MODEL_KEY_MISSING', `请先填写 ${provider} 的密钥`);
      await query('insert into tasks (id, user_id, repository_id, request, mode, config) values ($1, $2, $3, $4, $5, $6)', [id, userId, input.repositoryId, input.request, input.mode, JSON.stringify(config)]);
    });
    return c.json({ id }, 201);
  });

  const TASK_COLUMNS = `t.id, r.full_name as repository, t.request, t.mode, t.status, t.cancel_requested as "cancelRequested", t.error, t.created_at as "createdAt", t.updated_at as "updatedAt"`;
  const FROM_TASKS = 'from tasks t join repositories r on r.id = t.repository_id';

  app.get('/api/tasks', async c => c.json(await asUser(c, (query, userId) => query(`select ${TASK_COLUMNS} ${FROM_TASKS} where t.user_id = $1 order by t.created_at desc limit 100`, [userId]))));

  /** 确认任务属于当前用户，然后执行查询。别人的任务和不存在的任务返回同样的结果。 */
  const forTask = <T>(c: Context<Env>, work: (query: Query, taskId: string, userId: string) => Promise<T>) =>
    asUser(c, async (query, userId) => {
      const taskId = c.req.param('id') ?? '';
      const owned = await query('select 1 from tasks where id = $1 and user_id = $2', [taskId, userId]);
      if (owned.length === 0) throw notFound();
      return work(query, taskId, userId);
    });

  const readTask = async (query: Query, taskId: string) => {
    const [task] = await query(`select ${TASK_COLUMNS} ${FROM_TASKS} where t.id = $1`, [taskId]);
    const prompts = await query<{ id: string; kind: string; payload: string }>(`select id, kind, payload, created_at as "createdAt" from prompts where task_id = $1 and status = 'pending' order by created_at`, [taskId]);
    const [publication] = await query('select status, number, url, error from publications where task_id = $1', [taskId]);
    return { ...task, prompts: prompts.map(p => ({ ...p, payload: JSON.parse(p.payload) as unknown })), publication: publication ?? null };
  };
  app.get('/api/tasks/:id', async c => c.json(await forTask(c, readTask)));

  const readLog = async (query: Query, taskId: string, log: string, after: number) =>
    (await query<{ seq: number; value: string }>('select seq, value from task_log where task_id = $1 and log = $2 and seq > $3 order by seq limit $4', [taskId, log, after, EVENTS_PER_PAGE])).map(({ seq, value }) => ({ seq, ...(JSON.parse(value) as object) }));

  /**
   * 实时进度。先补齐 after 之后的事件，再持续推送；任务状态或待处理事项变化时推送 task。
   * 浏览器断线后会带上最后收到的序号自动重连。连接定期结束，让重连时重新检查登录状态。
   */
  app.get('/api/tasks/:id/stream', async c => {
    let after = z.coerce.number().int().min(0).default(0).parse(c.req.header('last-event-id') || c.req.query('after'));
    const poll = () => forTask(c, async (query, taskId) => ({ task: JSON.stringify(await readTask(query, taskId)), events: await readLog(query, taskId, 'events', after) }));
    let next = await poll();
    c.header('x-accel-buffering', 'no');
    return streamSSE(c, async stream => {
      const endsAt = Date.now() + STREAM_MS;
      let lastTask = '';
      let lastSent = Date.now();
      while (!stream.aborted && Date.now() < endsAt) {
        for (const event of next.events) {
          after = event.seq;
          await stream.writeSSE({ event: 'log', id: String(after), data: JSON.stringify(event) });
        }
        // 事件还没补完时先不发状态，免得界面先看到结果、后看到过程。
        const caughtUp = next.events.length < EVENTS_PER_PAGE;
        const changed = caughtUp && next.task !== lastTask;
        if (changed) await stream.writeSSE({ event: 'task', data: (lastTask = next.task) });
        // 长时间没有内容时发一个空行，避免中间的代理断开连接。
        const idle = !changed && next.events.length === 0;
        if (idle && Date.now() - lastSent > KEEP_ALIVE_MS) await stream.write(':\n\n');
        if (!idle || Date.now() - lastSent > KEEP_ALIVE_MS) lastSent = Date.now();
        if (caughtUp) await stream.sleep(STREAM_POLL_MS);
        next = await poll();
      }
    }, async error => log(`推送进度中断：${error.message}`));
  });

  /** 从 after 之后的序号开始读取，客户端断线重连后用它补齐。 */
  const logRoute = (path: string, log: string) =>
    app.get(`/api/tasks/:id/${path}`, async c => {
      const after = z.coerce.number().int().min(0).default(0).parse(c.req.query('after'));
      return c.json(await forTask(c, (query, taskId) => readLog(query, taskId, log, after)));
    });
  logRoute('events', 'events');
  logRoute('commands', 'commands');

  const readState = async (c: Context<Env>, key: string) => {
    const [row] = await forTask(c, (query, taskId) => query<{ value: string }>('select value from task_state where task_id = $1 and key = $2', [taskId, key]));
    if (!row) throw notFound();
    return JSON.parse(row.value) as unknown;
  };
  app.get('/api/tasks/:id/documents/:name', async c => {
    const name = z.enum(DOCUMENTS).parse(c.req.param('name'));
    return c.json((await readState(c, `documents/${name}`)) as object);
  });
  app.get('/api/tasks/:id/report', async c => c.text(String(await readState(c, 'report.md'))));
  app.get('/api/tasks/:id/report.json', async c => c.json((await readState(c, 'report')) as object));
  app.get('/api/tasks/:id/patch', async c => c.text(String(await readState(c, 'patch'))));

  app.post('/api/tasks/:id/prompts/:promptId/answer', async c => {
    const body = await json(c);
    await forTask(c, async (query, taskId) => {
      const promptId = c.req.param('promptId');
      const [prompt] = await query<{ kind: keyof typeof answerSchemas; payload: string }>('select kind, payload from prompts where task_id = $1 and id = $2', [taskId, promptId]);
      if (!prompt) throw notFound();
      const answer = answerSchemas[prompt.kind].parse(body);
      if (prompt.kind === 'gate') {
        const problem = checkResponse(JSON.parse(prompt.payload) as UserPrompt, userResponseSchema.parse(answer));
        if (problem) throw new ApiError(400, 'INVALID', problem);
      }
      // 两处同时答复时，数据库保证只有一个能把状态从“待处理”改掉。
      const answered = await query(`update prompts set status = 'answered', answer = $3, answered_at = now() where task_id = $1 and id = $2 and status = 'pending' returning id`, [taskId, promptId, JSON.stringify(answer)]);
      const resumed = answered.length > 0 && (await query(`update tasks set status = 'queued', queued_at = now(), updated_at = now() where id = $1 and status = 'waiting' and not cancel_requested returning id`, [taskId]));
      if (!resumed || resumed.length === 0) throw new ApiError(409, 'ALREADY_HANDLED', '这件事已经处理过了');
    });
    return c.json({ ok: true });
  });

  /** 用户看过报告后同意推送。head 是报告对应的提交，用来确认用户看到的就是要推送的内容。 */
  app.post('/api/tasks/:id/publish', async c => {
    const body = await json(c);
    await forTask(c, async (query, taskId, userId) => {
      const { head } = z.strictObject({ head: z.string() }).parse(body);
      const [row] = await query<{ status: string; value: string | null }>(`select t.status, s.value from tasks t left join task_state s on s.task_id = t.id and s.key = 'report' where t.id = $1`, [taskId]);
      const report = row?.value ? (JSON.parse(row.value) as Report) : undefined;
      if (row?.status !== 'completed' || !report) throw new ApiError(409, 'NOT_COMPLETED', '任务还没有完成');
      if (report.head !== head) throw new ApiError(409, 'STALE_REPORT', '报告已经变化，请刷新后重新查看');
      if (report.head === report.base) throw new ApiError(400, 'NO_CHANGES', '这个任务没有改动，不需要推送');
      if (report.automationFiles.some(path => path.startsWith('.github/workflows/'))) {
        throw new ApiError(400, 'WORKFLOW_FILES', '改动包含 GitHub Actions 配置。我们没有申请修改它的权限，请下载补丁，检查后自己应用');
      }
      const changed = await query(
        `insert into publications (task_id, user_id) values ($1, $2)
         on conflict (task_id) do update set status = 'pending', error = null where publications.status = 'failed' returning task_id`,
        [taskId, userId],
      );
      if (changed.length === 0) throw new ApiError(409, 'ALREADY_HANDLED', '已经在推送，或者已经推送过了');
      await query(`insert into audit_log (user_id, action, detail) values ($1, 'task.publish', $2)`, [userId, taskId]);
    });
    return c.json({ ok: true });
  });

  /** 只登记取消请求，由工作进程停止模型调用并销毁沙箱。 */
  app.post('/api/tasks/:id/cancel', async c => {
    await forTask(c, async (query, taskId) => {
      const changed = await query(`update tasks set cancel_requested = true, updated_at = now() where id = $1 and status not in ('completed', 'failed', 'cancelled') returning id`, [taskId]);
      if (changed.length === 0) throw new ApiError(409, 'ALREADY_FINISHED', '任务已经结束');
    });
    return c.json({ ok: true });
  });

  if (webDir) {
    app.use('/assets/*', async (c, next) => {
      await next();
      if (c.res.ok) c.header('cache-control', 'public, max-age=31536000, immutable');
    });
    app.get('*', async (c, next) => (/^\/(api|auth)\//.test(c.req.path) ? c.notFound() : next()), serveStatic({ root: webDir }));
    // 页面地址由网页自己处理，都返回同一个入口。
    app.get('*', async (c, next) => (c.req.path.includes('.') ? c.notFound() : next()), serveStatic({ root: webDir, path: 'index.html' }));
  }
  return app;
}

async function json(c: Context): Promise<unknown> {
  try {
    return await c.req.json();
  } catch {
    throw new ApiError(400, 'INVALID', '内容不是有效的 JSON');
  }
}

/** 命令行使用的令牌。浏览器不会自动带上它，所以不需要检查请求来源。 */
function bearerToken(c: Context): string | undefined {
  return c.req.header('authorization')?.match(/^Bearer ([\w-]+)$/)?.[1];
}

function checkOrigin(c: Context, origin: string): void {
  if (c.req.header('origin') !== origin) throw new ApiError(403, 'BAD_ORIGIN', '请求来源不正确');
}

function sameText(a: string, b: string): boolean {
  const [x, y] = [Buffer.from(a), Buffer.from(b)];
  return x.length === y.length && timingSafeEqual(x, y);
}
