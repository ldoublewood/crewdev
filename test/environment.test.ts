import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LocalSandbox } from '@mastra/core/workspace';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { LocalEnvironment } from '../src/engine/execution/local-environment.js';
import { createRoleWorkspace } from '../src/engine/roles/role-tools.js';

async function open(isolation: 'auto' | 'off', envNames: string[] = []) {
  const base = mkdtempSync(join(tmpdir(), 'crew-env-'));
  const root = join(base, 'root');
  mkdirSync(root);
  writeFileSync(join(root, '.git'), 'gitdir: 原来的');
  writeFileSync(join(base, 'secret.txt'), 'secret');
  const env = await LocalEnvironment.open({ root, home: join(base, 'home'), cacheDir: join(base, 'cache'), readOnlyPaths: [], taskDir: base, envNames, isolation });
  onTestFinished(async () => {
    await env.close();
    rmSync(base, { recursive: true, force: true });
  });
  const run = (command: string, network = false, timeoutMs = 10_000) => env.run(command, { network, timeoutMs, signal: new AbortController().signal });
  return { base, root, env, run };
}

describe('文件边界', () => {
  it('拦截越界和对 .git 的修改', async () => {
    const { base, root, env } = await open('off');
    const fs = env.filesystem('write');
    symlinkSync(base, join(root, 'up'));
    symlinkSync(join(root, '.git'), join(root, 'alias'));
    mkdirSync(join(root, 'dir'));
    await fs.writeFile('dir/ok.txt', 'ok');
    expect(readFileSync(join(root, 'dir/ok.txt'), 'utf8')).toBe('ok');
    for (const path of ['../x.txt', join(base, 'x.txt'), 'up/x.txt', 'dir/../../x.txt']) {
      await expect(fs.writeFile(path, 'x'), path).rejects.toThrow();
    }
    expect(existsSync(join(base, 'x.txt'))).toBe(false);
    await expect(fs.readFile('up/secret.txt')).rejects.toThrow();
    for (const path of ['.git', './.git', 'dir/../.git', 'alias', '.GIT', join(root, '.git')]) {
      await expect(fs.writeFile(path, 'x'), path).rejects.toThrow('.git');
    }
    await expect(fs.deleteFile('.git')).rejects.toThrow('.git');
    await expect(fs.moveFile('dir/ok.txt', '.git', { overwrite: true })).rejects.toThrow('.git');
    await expect(fs.moveFile('.git', 'b')).rejects.toThrow('.git');
    await expect(fs.copyFile('dir/ok.txt', '.git', { overwrite: true })).rejects.toThrow('.git');
    await expect(fs.rmdir('.', { recursive: true })).rejects.toThrow('任务目录本身');
    expect(readFileSync(join(root, '.git'), 'utf8')).toBe('gitdir: 原来的');
  });

  it('只读角色既没有写入工具，文件系统本身也拒绝写入', async () => {
    const { env } = await open('off');
    const names = Object.keys(await toolsOf(createRoleWorkspace(env, 'read')));
    expect(names.sort()).toEqual(['file_stat', 'grep', 'list_files', 'read_file'].map(n => `mastra_workspace_${n}`));
    await expect(env.filesystem('read').writeFile('a.txt', 'x')).rejects.toThrow();
    expect(Object.keys(await toolsOf(createRoleWorkspace(env, 'write')))).not.toContain('mastra_workspace_delete');
  });
});

async function toolsOf(workspace: ReturnType<typeof createRoleWorkspace>) {
  const { createWorkspaceTools } = await import('@mastra/core/workspace');
  return createWorkspaceTools(workspace);
}

describe('命令', () => {
  it('不把密钥等环境变量传给命令，HOME 指向任务自己的目录', async () => {
    vi.stubEnv('DEEPSEEK_API_KEY', 'sk-test-secret');
    vi.stubEnv('EXTRA_FLAG', 'yes');
    const { base, run } = await open('off', ['EXTRA_FLAG']);
    const { stdout } = await run('env');
    vi.unstubAllEnvs();
    expect(stdout).not.toContain('sk-test-secret');
    expect(stdout).toContain('EXTRA_FLAG=yes');
    expect(stdout).toContain(`HOME=${join(base, 'home')}`);
  });

  it('记录真实退出码，超时会终止', async () => {
    const { run } = await open('off');
    expect(await run('echo out; echo err >&2; exit 3')).toMatchObject({ exitCode: 3, stdout: 'out\n', stderr: 'err\n', timedOut: false });
    expect(await run('sleep 20', false, 300)).toMatchObject({ timedOut: true, exitCode: 124 });
  });
});

describe.skipIf(LocalSandbox.detectIsolation().backend !== 'bwrap')('系统隔离（bubblewrap）', () => {
  it('挡住脚本里的越界读写、.git 修改和联网', async () => {
    const { base, root, env, run } = await open('auto');
    expect(env.isolation).toBe('bwrap');
    expect((await run('echo ok > in.txt')).exitCode).toBe(0);
    expect(existsSync(join(root, 'in.txt'))).toBe(true);
    const script = (code: string) => run(`node -e ${JSON.stringify(code)}`);
    expect((await script(`require('fs').readFileSync('${base}/secret.txt')`)).exitCode).not.toBe(0);
    await script(`require('fs').writeFileSync('${base}/escape.txt', 'x')`);
    expect(existsSync(join(base, 'escape.txt'))).toBe(false);
    expect((await run('echo x > .git')).exitCode).not.toBe(0);
    expect(readFileSync(join(root, '.git'), 'utf8')).toBe('gitdir: 原来的');
    const interfaces = `console.log(Object.keys(require('os').networkInterfaces()).filter(n => n !== 'lo').length)`;
    expect((await script(interfaces)).stdout.trim()).toBe('0');
    expect((await run('npm --version')).exitCode).toBe(0);
    // 共用缓存：获准联网的命令能写，普通命令只能读
    const file = join(base, 'cache', 'x');
    expect((await run(`echo 原内容 > ${file}`, true)).exitCode).toBe(0);
    expect(await run(`cat ${file}`)).toMatchObject({ exitCode: 0, stdout: '原内容\n' });
    expect((await run(`echo 篡改 > ${file}`)).exitCode).not.toBe(0);
    expect(readFileSync(file, 'utf8')).toBe('原内容\n');
  });
});
