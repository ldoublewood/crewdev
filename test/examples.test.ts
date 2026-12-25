import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';

const examples = join(import.meta.dirname, '..', 'examples');
const names = readdirSync(examples).filter(n => /^\d-/.test(n));

function prepare(name: string, solved: boolean) {
  const dir = mkdtempSync(join(tmpdir(), 'crew-example-'));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  cpSync(join(examples, name, 'repo'), dir, { recursive: true });
  if (solved) cpSync(join(examples, name, 'solution'), dir, { recursive: true });
  const env = { ...process.env, NODE_TEST_CONTEXT: undefined };
  const check = spawnSync(process.execPath, [join(examples, 'run-check.mjs'), join(examples, name), dir], { encoding: 'utf8', env });
  const tests = spawnSync(process.execPath, ['--test'], { cwd: dir, encoding: 'utf8', env });
  return { check, tests };
}

it('共有 5 个示例任务', () => expect(names).toHaveLength(5));

it.each(names)('%s：原始代码通不过隐藏检查，参考答案全部通过，两者都能通过已有测试', name => {
  const original = prepare(name, false);
  expect(original.check.status, original.check.stdout).toBe(1);
  expect(original.tests.status, original.tests.stdout).toBe(0);
  const solved = prepare(name, true);
  expect(solved.check.status, solved.check.stdout).toBe(0);
  expect(solved.tests.status, solved.tests.stdout).toBe(0);
});
