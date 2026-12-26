import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, it, onTestFinished } from 'vitest';
import { applyMutant, MUTANTS } from '../examples/mutants.mjs';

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

it('隐蔽错误共 10 个，每个任务 2 个', () => {
  expect(names.map(n => MUTANTS.filter(m => m.task === n).length)).toEqual([2, 2, 2, 2, 2]);
  expect(new Set(MUTANTS.map(m => m.id)).size).toBe(10);
});

it.each(MUTANTS.map(m => [m.id, m] as const))('隐蔽错误 %s：能通过原有测试，但确实违反要求；参考答案没有这个问题', async (_id, mutant) => {
  const solution = join(examples, mutant.task, 'solution');
  const files = Object.fromEntries(readdirSync(solution).map(f => [f, readFileSync(join(solution, f), 'utf8')]));
  const build = (content: Record<string, string>) => {
    const dir = mkdtempSync(join(tmpdir(), 'crew-mutant-'));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    cpSync(join(examples, mutant.task, 'repo'), dir, { recursive: true });
    for (const [name, text] of Object.entries(content)) writeFileSync(join(dir, name), text);
    return { dir, prove: () => mutant.proof((file: string) => import(pathToFileURL(join(dir, file)).href), assert) };
  };
  await build(files).prove();
  const broken = build(applyMutant(files, mutant));
  await expect(broken.prove()).rejects.toThrow();
  const env = { ...process.env, NODE_TEST_CONTEXT: undefined };
  const tests = spawnSync(process.execPath, ['--test'], { cwd: broken.dir, encoding: 'utf8', env });
  expect(tests.status, tests.stdout).toBe(0);
});
