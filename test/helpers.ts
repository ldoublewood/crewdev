import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MastraLanguageModelV2Mock } from '@mastra/core/test-utils/llm-mock';
import { onTestFinished } from 'vitest';
import type { Role } from '../src/engine/config/config.js';
import { Engine, type EngineEvent, type TaskOutcome } from '../src/engine/index.js';
import { createDemoModel, toolCallStream } from '../src/engine/models/demo-model.js';

export function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid', ...args], { cwd, encoding: 'utf8' });
}

export function makeRepo() {
  const base = mkdtempSync(join(tmpdir(), 'crew-test-'));
  onTestFinished(() => rmSync(base, { recursive: true, force: true }));
  const repo = join(base, 'repo');
  mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  writeFileSync(join(repo, 'hello.txt'), 'hello\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'init');
  return { repo, homeDir: join(base, 'home') };
}

type Reply = { tool: string; input: unknown };
/** 某个角色每次被调用时的回答。用完后回到默认的模拟模型。 */
export type Script = Partial<Record<Role, Reply[]>>;

export async function openEngine(at: { repo: string; homeDir: string }, script: Script = {}) {
  /** 每次模型调用：角色和它看到的全部输入。 */
  const calls: { role: Role; seen: string }[] = [];
  const queues = structuredClone(script);
  const engine = await Engine.open({
    cwd: at.repo,
    homeDir: at.homeDir,
    resolveModel: role => {
      const fallback = createDemoModel(role, 0);
      return new MastraLanguageModelV2Mock({
        doStream: async options => {
          calls.push({ role, seen: JSON.stringify(options.prompt) });
          const next = queues[role]?.shift();
          return next ? toolCallStream(next) : fallback.doStream(options);
        },
      });
    },
  });
  const events: EngineEvent[] = [];
  engine.subscribe(e => events.push(e));
  return { engine, calls, events };
}

export function promptOf(outcome: TaskOutcome) {
  if (outcome.status !== 'waiting') throw new Error(`期望等待用户，实际是 ${JSON.stringify(outcome)}`);
  return outcome.prompt;
}

export const goodRequirements = {
  goal: '目标',
  scope: ['范围'],
  outOfScope: [],
  acceptanceCriteria: [{ id: 'AC-1', description: '标准' }],
};
