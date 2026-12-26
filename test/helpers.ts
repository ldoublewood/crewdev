import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MastraLanguageModelV2Mock } from '@mastra/core/test-utils/llm-mock';
import { onTestFinished } from 'vitest';
import type { Role } from '../src/engine/config/config.js';
import { Engine, type ApprovalAnswer, type ApprovalRequest, type EngineEvent, type TaskMode, type TaskOutcome } from '../src/engine/index.js';
import type { WorkspaceBackend } from '../src/engine/workspace-backend.js';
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

export async function openEngine(at: { repo: string; homeDir: string }, script: Script = {}, backend?: WorkspaceBackend) {
  /** 每次模型调用：角色和它看到的全部输入。 */
  const calls: { role: Role; seen: string }[] = [];
  const queues = structuredClone(script);
  const engine = await Engine.open({
    cwd: at.repo,
    homeDir: at.homeDir,
    ...(backend ? { backend } : {}),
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
  /** 自动回答确认请求；测试可以替换。 */
  const approver = { answer: (_request: ApprovalRequest): ApprovalAnswer | undefined => ({ decision: 'deny' }) };
  engine.subscribe(e => {
    if (e.type !== 'approval_requested') return;
    const answer = approver.answer(e.request);
    if (answer) queueMicrotask(() => engine.answerApproval(e.request.approvalId, answer));
  });
  return { engine, calls, events, approver };
}

export function promptOf(outcome: TaskOutcome) {
  if (outcome.status !== 'waiting') throw new Error(`期望等待用户，实际是 ${JSON.stringify(outcome)}`);
  return outcome.prompt;
}

/** 跳过两个确认点，返回最终结果。 */
export async function runToEnd(engine: Engine, request = '需求', mode: TaskMode = 'full'): Promise<TaskOutcome> {
  let outcome = await engine.start(request, mode);
  while (outcome.status === 'waiting') {
    const { promptId, kind } = outcome.prompt;
    outcome = await engine.respond(outcome.taskId, promptId, kind === 'questions' ? { action: 'answer', answers: [''] } : { action: 'approve' });
  }
  return outcome;
}

export const writeFile = (path: string, content: string) => ({ tool: 'mastra_workspace_write_file', input: { path, content, overwrite: true } });
export const runCommand = (command: string) => ({ tool: 'run_command', input: { command } });
export const submitTask = (summary = '完成') => ({ tool: 'submit_task', input: { summary } });

export const goodRequirements = {
  goal: '目标',
  scope: ['范围'],
  outOfScope: [],
  acceptanceCriteria: [{ id: 'AC-1', description: '标准' }],
};
