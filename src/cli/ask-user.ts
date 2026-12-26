import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as p from '@clack/prompts';
import { checkResponse, type ApprovalAnswer, type ApprovalRequest, type BudgetAnswer, type BudgetStatus, type UserPrompt, type UserResponse } from '../engine/index.js';
import type { Messages } from './messages.js';
import { stripControls } from './text.js';

/** 向用户提问。用户按 Ctrl+C 或 Esc 时返回 undefined，任务保持等待状态。 */
export async function askUser(prompt: UserPrompt, m: Messages): Promise<UserResponse | undefined> {
  if (prompt.kind === 'questions') {
    p.log.step(m.questionsTitle);
    const answers: string[] = [];
    for (const question of prompt.questions) {
      const answer = await p.text({ message: stripControls(question) });
      if (p.isCancel(answer)) return undefined;
      answers.push(answer ?? '');
    }
    return { action: 'answer', answers };
  }

  p.note(renderDocument(prompt, m), prompt.kind === 'confirm-requirements' ? m.documents.requirements : m.documents.design);
  while (true) {
    const action = await p.select({
      message: prompt.kind === 'confirm-requirements' ? m.confirmRequirements : m.confirmDesign,
      options: [
        { value: 'approve' as const, label: m.approve },
        { value: 'revise' as const, label: m.revise },
        { value: 'edit' as const, label: m.edit },
        { value: 'reject' as const, label: m.reject },
      ],
    });
    if (p.isCancel(action)) return undefined;
    if (action === 'approve' || action === 'reject') return { action };
    if (action === 'revise') {
      const feedback = await p.text({ message: m.feedback, validate: v => (v?.trim() ? undefined : m.required) });
      if (p.isCancel(feedback)) continue;
      return { action, feedback };
    }
    try {
      const response: UserResponse = { action: 'approve', document: editJson(prompt.document) };
      const problem = checkResponse(prompt, response);
      if (!problem) return response;
      p.log.error(m.editorFailed(problem));
    } catch (error) {
      p.log.error(m.editorFailed((error as Error).message));
    }
  }
}

/** 请用户同意一个操作。用户按 Ctrl+C 或 Esc 时返回 undefined。 */
export async function askApproval(request: Omit<ApprovalRequest, 'approvalId'>, m: Messages): Promise<ApprovalAnswer | undefined> {
  const lines = [request.command, '', `${m.approvalReason}：${request.reasons.join('；')}`, ...(request.network ? [m.approvalNetwork] : [])];
  p.note(stripControls(lines.join('\n')), m.approvalTitle(m.roles[request.role]));
  const decision = await p.select({
    message: m.approvalQuestion,
    options: [
      { value: 'once' as const, label: m.approvalOnce },
      { value: 'always' as const, label: m.approvalAlways },
      { value: 'deny' as const, label: m.approvalDeny },
    ],
  });
  if (p.isCancel(decision)) return undefined;
  if (decision !== 'deny') return { decision };
  const feedback = await p.text({ message: m.approvalFeedback });
  if (p.isCancel(feedback)) return undefined;
  return { decision, feedback: feedback ?? '' };
}

/** 达到预算上限时询问用户。用户按 Ctrl+C 或 Esc 时返回 undefined。 */
export async function askBudget({ limits, tokens, cost }: BudgetStatus, m: Messages): Promise<BudgetAnswer | undefined> {
  const action = await p.select({
    message: m.budgetQuestion,
    options: [
      { value: 'raise' as const, label: m.budgetRaise },
      { value: 'stop' as const, label: m.budgetStop },
    ],
  });
  if (p.isCancel(action)) return undefined;
  if (action === 'stop') return { action };
  // 只提高已经用完的那个上限。
  const double = (limit: number | null, used: number | undefined) => (limit !== null && used !== undefined && used >= limit ? Math.max(limit, used) * 2 : limit);
  return { action, limits: { maxCost: double(limits.maxCost, cost), maxTokens: double(limits.maxTokens, tokens) } };
}

export async function askClean(m: Messages): Promise<boolean> {
  const answer = await p.confirm({ message: m.cleanQuestion, active: m.cleanYes, inactive: m.cleanNo, initialValue: false });
  return answer === true;
}

function editJson(document: unknown): unknown {
  const dir = mkdtempSync(join(tmpdir(), 'crew-edit-'));
  try {
    const file = join(dir, 'document.json');
    writeFileSync(file, JSON.stringify(document, null, 2) + '\n');
    const editor = process.env['VISUAL'] || process.env['EDITOR'] || 'vi';
    // EDITOR 可能带参数（如 "code --wait"），所以交给 shell 解析；文件路径作为独立参数传入。
    const { status, error } = spawnSync('sh', ['-c', `${editor} "$1"`, 'sh', file], { stdio: 'inherit' });
    if (error) throw error;
    if (status !== 0) throw new Error(`${editor}: exit ${status}`);
    return JSON.parse(readFileSync(file, 'utf8'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function renderDocument(prompt: Exclude<UserPrompt, { kind: 'questions' }>, m: Messages): string {
  const list = (title: string, items: string[]) => (items.length ? [`${title}：`, ...items.map(i => `  - ${i}`)] : []);
  const lines =
    prompt.kind === 'confirm-requirements'
      ? [
          `${m.goal}：${prompt.document.goal}`,
          ...list(m.scope, prompt.document.scope),
          ...list(m.outOfScope, prompt.document.outOfScope),
          ...list(m.criteria, prompt.document.acceptanceCriteria.map(c => `${c.id} ${c.description}`)),
        ]
      : [
          `${m.approach}：${prompt.document.approach}`,
          ...list(m.files, prompt.document.files.map(f => `${f.path} (${f.change}) ${f.reason}`)),
          ...list(m.tasks, prompt.document.tasks.map(t => `${t.id} ${t.title} [${t.criteria.join(', ')}]`)),
          ...list(m.risks, prompt.document.risks),
        ];
  return lines.map(stripControls).join('\n');
}
