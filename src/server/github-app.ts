import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type ServerResponse } from 'node:http';
import { z } from 'zod';

/**
 * 用 GitHub 的“App 清单”创建 App：所有设置都预先填好，用户在 GitHub 上只点一次创建，密钥由程序取回。
 * 文档：https://docs.github.com/en/apps/sharing-github-apps/registering-a-github-app-from-a-manifest
 */
const PERMISSIONS = { contents: 'write', pull_requests: 'write', metadata: 'read' };

const appSchema = z.object({
  id: z.number(),
  slug: z.string(),
  name: z.string(),
  client_id: z.string(),
  client_secret: z.string(),
  pem: z.string(),
  owner: z.object({ login: z.string() }),
});
export type CreatedApp = z.infer<typeof appSchema>;

export interface CreateAppOptions {
  port: number;
  host: string;
  publicUrl: string;
  /** 打开设置页面需要的代码。它只显示在日志里，防止别人抢先完成设置、成为所有者。 */
  accessCode: string;
  onReady: () => void;
  webUrl?: string;
  apiUrl?: string;
}

function manifest(publicUrl: string, name: string) {
  return {
    name,
    url: publicUrl,
    // 没有用到 webhook。GitHub 要求填一个公网地址，并且允许设为不启用。
    hook_attributes: { url: 'https://example.com', active: false },
    redirect_url: `${publicUrl}/created`,
    callback_urls: [`${publicUrl}/auth/callback`],
    setup_url: `${publicUrl}/auth/login`,
    setup_on_update: true,
    request_oauth_on_install: false,
    public: false,
    default_permissions: PERMISSIONS,
    default_events: [],
  };
}

const escape = (text: string) => text.replace(/[&<>"]/g, c => `&#${c.charCodeAt(0)};`);
const page = (body: string) => `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>crewdev 安装</title>
<style>body{font:18px/1.8 system-ui,'PingFang SC','Noto Sans CJK SC',sans-serif;color:#14213a;background:#eaf0f6;max-width:40rem;margin:15vh auto;padding:0 1.5rem}button,a.button{font:inherit;font-weight:700;color:#fff;background:#14213a;border:0;border-radius:4px;padding:.6rem 1.5rem;cursor:pointer;text-decoration:none}</style>${body}</html>`;

function sameText(a: string, b: string): boolean {
  const [x, y] = [Buffer.from(a), Buffer.from(b)];
  return x.length === y.length && timingSafeEqual(x, y);
}

/** 打开一个临时网页，引导用户创建 App，返回 App 的信息。onReady 在网页可以打开时调用。 */
export async function createGitHubApp({ port, host, publicUrl, accessCode, onReady, webUrl = 'https://github.com', apiUrl = 'https://api.github.com' }: CreateAppOptions): Promise<CreatedApp> {
  const state = randomBytes(24).toString('base64url');
  const name = `crewdev-${randomBytes(3).toString('hex')}`;
  let finish!: { resolve: (app: CreatedApp) => void; reject: (error: unknown) => void };
  const created = new Promise<CreatedApp>((resolve, reject) => (finish = { resolve, reject }));

  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? '/', publicUrl);
    const send = (status: number, body: string): ServerResponse => response.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', connection: 'close' }).end(page(body));
    if (url.pathname === '/' && !sameText(url.searchParams.get('setup') ?? '', accessCode)) {
      return send(403, '<h1>还没有完成设置</h1><p>请打开后台日志里显示的完整地址，它包含一个只有你能看到的代码：<br><code>docker compose logs app</code></p>');
    }
    if (url.pathname === '/') {
      return send(200, `<h1>第 1 步：创建 GitHub App</h1>
<p>点击后会打开 GitHub，名称和权限都已经填好，直接点绿色的 <strong>Create GitHub App</strong> 即可。创建的 App 只属于你，只能读写你选中的仓库内容和合并请求。</p>
<form method="post" action="${webUrl}/settings/apps/new?state=${state}"><input type="hidden" name="manifest" value="${escape(JSON.stringify(manifest(publicUrl, name)))}"><button>去 GitHub 创建</button></form>`);
    }
    if (url.pathname !== '/created') return send(404, '<h1>没有这个页面</h1>');
    if (!sameText(url.searchParams.get('state') ?? '', state)) return send(400, '<h1>链接已失效</h1><p>请回到第一页重新点击。</p>');
    try {
      const result = await fetch(`${apiUrl}/app-manifests/${encodeURIComponent(url.searchParams.get('code') ?? '')}/conversions`, {
        method: 'POST',
        headers: { accept: 'application/json', 'user-agent': 'crewdev' },
        signal: AbortSignal.timeout(30_000),
      });
      if (!result.ok) throw new Error(`GitHub 返回 ${result.status}`);
      const app = appSchema.parse(await result.json());
      const install = `${webUrl}/apps/${encodeURIComponent(app.slug)}/installations/new`;
      // 正式的后台稍后会在同一个地址启动，等它可用后自动进入下一步。
      send(200, `<h1>第 2 步：选择仓库</h1><p id="wait">App 已创建，正在启动后台……</p>
<p>接下来在 GitHub 上选 <strong>Only select repositories</strong>，只勾选一个用来试用的仓库。选好后会自动回来登录。</p>
<a class="button" id="next" href="${escape(install)}" hidden>去选择仓库</a>
<script>const timer=setInterval(async()=>{try{if((await fetch('/health')).ok){clearInterval(timer);document.getElementById('wait').textContent='后台已启动。';document.getElementById('next').hidden=false}}catch{}},1000)</script>`);
      finish.resolve(app);
    } catch (error) {
      send(502, `<h1>没有创建成功</h1><p>${escape((error as Error).message)}。请重新启动后台再试一次。</p>`);
      finish.reject(error);
    }
  });
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(port, host, resolve));
  onReady();
  try {
    return await created;
  } finally {
    // 等最后一个页面发送完再关闭，让出端口。
    await new Promise<void>(done => server.close(() => done()));
  }
}
