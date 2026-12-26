import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { stripControls } from '../src/cli/text.js';

const src = join(import.meta.dirname, '..', 'src');
const files = readdirSync(src, { recursive: true, encoding: 'utf8' })
  .filter(f => f.endsWith('.ts'))
  .map(f => ({ path: f, code: readFileSync(join(src, f), 'utf8') }));

it('引擎不依赖命令行界面，也不直接向终端输出', () => {
  const engine = files.filter(f => f.path.startsWith('engine'));
  expect(engine.length).toBeGreaterThan(5);
  for (const { path, code } of engine) {
    expect(code, path).not.toMatch(/\/cli\/|@clack\/|console\.|process\.std(out|err)/);
  }
});

it('依赖方向固定：引擎不知道沙箱和后台，沙箱不知道后台，命令行不带入后台代码，正式后台不带入演示代码', () => {
  const forbidden: Record<string, RegExp> = { engine: /from '[^']*\/(sandbox|server)\//, sandbox: /from '[^']*\/(server|cli)\//, cli: /from '[^']*\/(server|sandbox|demo)\//, server: /from '[^']*\/(demo|cli)\// };
  for (const { path, code } of files) expect(code, path).not.toMatch(forbidden[path.split('/')[0]!] ?? /(?!)/);
});

it('命令行界面只通过引擎的公开入口使用它', () => {
  for (const { path, code } of files.filter(f => f.path.startsWith('cli'))) {
    expect(code, path).not.toMatch(/engine\/(?!index\.js)/);
  }
});

it('不引用 Mastra 企业版代码', () => {
  for (const { path, code } of files) expect(code, path).not.toMatch(/from '@mastra\/[^']*\/ee\b/);
});

it('显示模型输出前去掉终端控制字符', () => {
  expect(stripControls('a\u001b[2Jb\u001b]0;title\u0007c\rd\ne')).toBe('abcd\ne');
});
