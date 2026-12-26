import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, expect, it } from 'vitest';
import { createGitHubApp } from '../scripts/lib/github-app.mjs';

const servers: Server[] = [];
afterEach(() => servers.splice(0).forEach(server => server.close()));

/** 模拟 GitHub 用临时代码换取 App 信息的接口。 */
async function fakeApi(status = 201) {
  const seen: string[] = [];
  const server = createServer((request, response) => {
    seen.push(`${request.method} ${request.url}`);
    response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify({ id: 7, slug: 'crewdev-x', name: 'crewdev-x', client_id: 'Iv1', client_secret: 'secret-value', pem: 'PEM-VALUE', owner: { login: 'alice' } }));
  });
  servers.push(server);
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen };
}

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  const { port } = server.address() as AddressInfo;
  await new Promise(done => server.close(done));
  return port;
}

async function begin(apiUrl: string) {
  const port = await freePort();
  const publicUrl = `http://127.0.0.1:${port}`;
  let app!: Promise<any>;
  await new Promise<void>(ready => {
    app = createGitHubApp({ port, publicUrl, onReady: ready, apiUrl });
    app.catch(() => undefined);
  });
  const html = await (await fetch(publicUrl)).text();
  const manifest = JSON.parse(html.match(/name="manifest" value="([^"]*)"/)![1]!.replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code))));
  return { app, publicUrl, html, manifest, state: html.match(/state=([\w-]+)/)![1]! };
}

it('一键创建 GitHub App：设置与后台需要的一致，换回密钥后让出端口', async () => {
  const api = await fakeApi();
  const { app, publicUrl, html, manifest, state } = await begin(api.url);
  expect(html).toContain('https://github.com/settings/apps/new?state=');
  expect(manifest).toMatchObject({
    callback_urls: [`${publicUrl}/auth/callback`],
    setup_url: `${publicUrl}/auth/login`,
    setup_on_update: true,
    request_oauth_on_install: false,
    public: false,
    hook_attributes: { active: false },
    default_permissions: { contents: 'write', pull_requests: 'write', metadata: 'read' },
  });
  // 名称不能超过 GitHub 的长度限制
  expect(manifest.name.length).toBeLessThanOrEqual(34);

  // 伪造的跳转不会被接受，也不会联系 GitHub
  expect((await fetch(`${publicUrl}/created?code=x&state=wrong`)).status).toBe(400);
  expect(api.seen).toEqual([]);

  const done = await (await fetch(`${publicUrl}/created?code=abc%2F..&state=${state}`)).text();
  expect(api.seen).toEqual(['POST /app-manifests/abc%2F../conversions']);
  expect(done).toContain('https://github.com/apps/crewdev-x/installations/new');
  expect(done).not.toMatch(/secret-value|PEM-VALUE/);
  expect(await app).toMatchObject({ id: 7, client_secret: 'secret-value', pem: 'PEM-VALUE' });
  await expect(fetch(publicUrl)).rejects.toThrow();
});

it('GitHub 没有接受时：说明原因并结束', async () => {
  const api = await fakeApi(404);
  const { app, publicUrl, state } = await begin(api.url);
  expect((await fetch(`${publicUrl}/created?code=x&state=${state}`)).status).toBe(502);
  await expect(app).rejects.toThrow('GitHub 返回 404');
});
