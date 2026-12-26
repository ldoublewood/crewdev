import { join } from 'node:path';
import { z } from 'zod';
import type { ApprovalAnswer, ApprovalRequest } from '../approvals.js';
import type { BudgetAnswer, BudgetLimits } from '../budget/budget-guard.js';
import { TASK_MODES, type Role } from '../config/config.js';
import type { Design, Dispute, Requirements, Verification } from '../documents/schemas.js';
import { CrewError } from '../errors.js';
import type { DocumentName, EngineEvent } from '../events.js';
import type { GatePhase, UserPrompt } from '../prompts.js';

const taskSchema = z.object({
  id: z.string(),
  request: z.string(),
  /** 早期版本没有记录方式，那时只有完整团队。 */
  mode: z.enum(TASK_MODES).default('full'),
  createdAt: z.string(),
  status: z.enum(['running', 'waiting', 'completed', 'rejected', 'failed']),
  error: z.string().optional(),
  /** 工作目录已由用户清理，不能再继续。 */
  cleaned: z.boolean().optional(),
});
export type TaskRecord = z.infer<typeof taskSchema>;

/** 用户在某个确认点上的历次回答，角色重做时会看到。 */
export type DialogueEntry =
  | { kind: 'answers'; items: { question: string; answer: string }[] }
  | { kind: 'revision'; previous: Requirements | Design; feedback: string };

/** 一个人工确认点的完整状态。它是恢复时的唯一依据，不依赖工作流是否重放了用户的回答。 */
export interface GateState {
  dialogue: DialogueEntry[];
  pending?: UserPrompt;
  decision?: 'approved' | 'rejected';
}

/** 任务的 Git 工作目录。 */
export interface WorktreeRecord {
  branch: string;
  /** 任务开始时的提交，差异都相对它计算。 */
  base: string;
  /** worktree 自己的 git 目录和仓库共用的 git 目录。记下来是为了不依赖可能被改动的 .git 文件。 */
  gitDir: string;
  commonDir: string;
}

/** 任务使用的云端沙箱。ready 表示代码已经完整上传。 */
export interface SandboxRecord {
  id: string;
  provider: 'docker' | 'e2b';
  ready: boolean;
  /** 工作内容的编号。沙箱收起后重建时保持不变，表示未提交的改动还在。 */
  workspace: string;
  /** 重建过，还没有告诉模型。 */
  rebuilt?: boolean;
}

/** 等待太久而收起的工作内容：改动存在可信仓库里，沙箱已经销毁。 */
export interface ParkedWork {
  workspace: string;
  /** 没有未提交的改动时为空。 */
  ref?: string;
}

/** 已完成的开发任务。commit 为空表示确认过不需要改动。 */
export interface CompletedTask {
  taskId: string;
  summary: string;
  commit?: string;
}

export interface CheckedCriterion {
  criterionId: string;
  /** disputed：测试员认为标准本身有误，需要用户判断。 */
  status: 'passed' | 'failed' | 'unverified' | 'disputed';
  /** 程序给出这个状态的理由。 */
  reason: string;
  /** 支持这个状态的执行日志编号。 */
  evidence: string[];
  /** 测试员的说明，未经核实。 */
  notes: string;
}

/** 测试员报告的、验收标准没有覆盖到的缺陷。 */
export interface CheckedDefect {
  id: string;
  summary: string;
  file: string;
  line: number;
  /** confirmed：程序重跑命令复现了问题；unconfirmed：没有可用的证据。 */
  status: 'confirmed' | 'unconfirmed';
  reason: string;
  evidence: string[];
}

/** 一轮验证。第 0 轮是首次验证，之后每轮先返工再验证。 */
export interface VerificationRound {
  round: number;
  /** 返工的提交和说明。第 0 轮没有。 */
  fix?: { commit?: string; summary: string; disputes?: Dispute[] };
  /** 测试员提交的原始结论。 */
  claims?: Verification;
  /** 测试员新增测试的提交。 */
  testCommit?: string;
  /** 测试员改动过的已有文件，已被还原。 */
  tampered?: string[];
  /** 程序核对后的结果，有它才算这一轮结束。 */
  checked?: CheckedCriterion[];
  defects?: CheckedDefect[];
}

/** 一条执行日志，由程序写入，模型无法修改。 */
export interface CommandRecord {
  id: string;
  role: Role;
  command: string;
  /** executed：执行了；denied：规则禁止；rejected：用户没同意。 */
  outcome: 'executed' | 'denied' | 'rejected';
  reasons: string[];
  startedAt: string;
  commit: string;
  /** 测试员命令所属的验证轮次。 */
  round?: number;
  /** 由程序发起的复核，而不是模型要求执行的。 */
  recheckOf?: string;
  exitCode?: number;
  timedOut?: boolean;
  durationMs?: number;
  stdout?: string;
  stderr?: string;
}

export const TASK_ID = /^\d{8}-[0-9a-f]{6}$/;

/** 对话进行到哪里。进程重启后从这里接着做，不必从头再来。 */
export interface RoleCheckpoint {
  /** 哪个角色的哪一项工作，例如 engineer:T-1。 */
  key: string;
  /** 对话对应的工作目录或沙箱。它没了，对话里提到的改动也就没了，不能再接着做。 */
  workspace: string;
  messages: unknown[];
  failures: number;
}

/** 引擎停下来，等用户同意某个操作或提高预算。 */
export interface PauseRequest {
  requestId: string;
  /** key 相同表示同一件事，用来匹配稍后的答复。 */
  key: string;
  /** 等待同意的操作；没有表示在等用户决定预算。 */
  approval?: Omit<ApprovalRequest, 'approvalId'>;
}

/** 用户在引擎没有运行时做出的决定，引擎下次运行时取用。 */
export interface StoredDecision extends Omit<PauseRequest, 'requestId'> {
  answer: ApprovalAnswer | BudgetAnswer;
}

/**
 * 一个任务的全部状态：若干份文档，加上几条只增不改的日志。
 *
 * 读写都是同步的。写入必须按顺序持久化：进程在任何时刻退出，保存下来的都是某一时刻之前的完整状态，
 * 恢复逻辑依赖这一点。flush 之后，之前的写入保证已经保存。
 */
export abstract class TaskStore {
  constructor(
    readonly id: string,
    /** 本机上的工作目录，存放 Git 仓库等文件。 */
    readonly dir: string,
  ) {}

  protected abstract read(key: string): unknown;
  protected abstract write(key: string, value: unknown): void;
  protected abstract remove(key: string): void;
  protected abstract append(log: string, value: unknown): void;
  protected abstract readLog<T>(log: string): T[];
  abstract flush(): Promise<void>;
  /** 数据所在的位置，用于显示和错误信息。 */
  abstract locate(key: string): string;
  /** 是否有活着的进程正在处理这个任务。 */
  abstract isLocked(): boolean;
  /** 取得任务锁，返回释放函数。防止两个进程同时推进同一个任务。 */
  abstract lock(): () => void;

  readTask(): TaskRecord {
    const parsed = taskSchema.safeParse(this.read('task'));
    if (!parsed.success) throw new CrewError('STORE_CORRUPT', this.locate('task'));
    return parsed.data;
  }

  writeTask(task: TaskRecord): void {
    this.write('task', task);
  }

  readGate(phase: GatePhase): GateState {
    return (this.read(`gate-${phase}`) as GateState | undefined) ?? { dialogue: [] };
  }

  writeGate(phase: GatePhase, state: GateState): void {
    this.write(`gate-${phase}`, state);
  }

  pendingPrompt(): UserPrompt | undefined {
    return this.readGate('design').pending ?? this.readGate('requirements').pending;
  }

  /** 写入交接文档，返回文件路径。内容在写入前已经由 Zod 校验。 */
  writeDocument(name: DocumentName, document: unknown): string {
    this.write(`documents/${name}`, document);
    return this.locate(`documents/${name}`);
  }

  readDocument<T>(name: DocumentName, schema: z.ZodType<T>): T {
    const parsed = schema.safeParse(this.read(`documents/${name}`));
    if (!parsed.success) throw new CrewError('STORE_CORRUPT', `${name}.json\n${z.prettifyError(parsed.error)}`);
    return parsed.data;
  }

  appendEvent(event: EngineEvent): void {
    this.append('events', event);
  }

  readEvents(): EngineEvent[] {
    return this.readLog<EngineEvent>('events');
  }

  /** 本机方式下的 worktree 目录。 */
  get worktreePath(): string {
    return join(this.dir, 'worktree');
  }

  readWorktree(): WorktreeRecord | undefined {
    return this.read('worktree') as WorktreeRecord | undefined;
  }

  writeWorktree(record: WorktreeRecord): void {
    this.write('worktree', record);
  }

  readSandbox(): SandboxRecord | undefined {
    return this.read('sandbox') as SandboxRecord | undefined;
  }

  writeSandbox(record: SandboxRecord): void {
    this.write('sandbox', record);
  }

  clearSandbox(): void {
    this.remove('sandbox');
  }

  readParked(): ParkedWork | undefined {
    return this.read('parked') as ParkedWork | undefined;
  }

  writeParked(work: ParkedWork): void {
    this.write('parked', work);
  }

  clearParked(): void {
    this.remove('parked');
  }

  readCompletedTasks(): CompletedTask[] {
    return (this.read('completed-tasks') as CompletedTask[] | undefined) ?? [];
  }

  writeCompletedTasks(tasks: CompletedTask[]): void {
    this.write('completed-tasks', tasks);
  }

  readRounds(): VerificationRound[] {
    return (this.read('rounds') as VerificationRound[] | undefined) ?? [];
  }

  writeRounds(rounds: VerificationRound[]): void {
    this.write('rounds', rounds);
  }

  /** 写入报告，返回位置。 */
  writeReport(json: unknown, markdown: string): string {
    this.write('report', json);
    this.write('report.md', markdown);
    return this.locate('report.md');
  }

  readReport(): string | undefined {
    return this.read('report.md') as string | undefined;
  }

  /** 任务的全部代码改动。云端用它展示结果，本机直接看分支。 */
  writePatch(patch: string): void {
    this.write('patch', patch);
  }

  readCheckpoint(): RoleCheckpoint | undefined {
    return this.read('checkpoint') as RoleCheckpoint | undefined;
  }

  writeCheckpoint(checkpoint: RoleCheckpoint): void {
    this.write('checkpoint', checkpoint);
  }

  /** 正在等用户决定的事。用户答复之前，这个任务不会继续。 */
  readPause(): PauseRequest | undefined {
    return this.read('pause') as PauseRequest | undefined;
  }

  writePause(request: PauseRequest): void {
    this.write('pause', request);
  }

  /** 记下用户对当前暂停的答复。先存决定再清除暂停，中途退出后重复调用也只会留下一份。 */
  decide(answer: StoredDecision['answer']): void {
    const pause = this.readPause();
    if (!pause) return;
    const { requestId: _, ...request } = pause;
    this.write('decisions', [...this.readDecisions().filter(d => d.key !== request.key), { ...request, answer }]);
    this.remove('pause');
  }

  readDecisions(): StoredDecision[] {
    return (this.read('decisions') as StoredDecision[] | undefined) ?? [];
  }

  /**
   * 取出一个决定，每个决定只能用一次。
   * 复核例外：复核被打断后会从头重来，同一条日志的复核不应该再问一遍。
   */
  takeDecision(key: string): StoredDecision['answer'] | undefined {
    const decisions = this.readDecisions();
    const found = decisions.find(d => d.key === key);
    if (found && !found.approval?.recheckOf) this.write('decisions', decisions.filter(d => d !== found));
    return found?.answer;
  }

  readBudget(): { limits: BudgetLimits; warned: boolean } | undefined {
    return this.read('budget') as { limits: BudgetLimits; warned: boolean } | undefined;
  }

  writeBudget(state: { limits: BudgetLimits; warned: boolean }): void {
    this.write('budget', state);
  }

  appendCommand(record: Omit<CommandRecord, 'id'>): CommandRecord {
    const full = { id: `cmd-${String(this.readCommands().length + 1).padStart(3, '0')}`, ...record };
    this.append('commands', full);
    return full;
  }

  readCommands(): CommandRecord[] {
    return this.readLog<CommandRecord>('commands');
  }

  isApproved(command: string): boolean {
    return this.approvedCommands().includes(command);
  }

  rememberApproval(command: string): void {
    this.write('approvals', [...this.approvedCommands(), command]);
  }

  private approvedCommands(): string[] {
    return (this.read('approvals') as string[] | undefined) ?? [];
  }

  /** 到目前为止的累计用量。只要有一次调用没有价格，总费用就是未知。 */
  totals(): { tokens: number; cost: number | undefined } {
    let tokens = 0;
    let cost: number | undefined = 0;
    for (const e of this.readEvents()) {
      if (e.type !== 'usage') continue;
      tokens += e.inputTokens + e.outputTokens;
      cost = cost === undefined || e.cost === undefined ? undefined : cost + e.cost;
    }
    return { tokens, cost };
  }
}
