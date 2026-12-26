import { createHash, randomBytes } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { z } from 'zod';
import type { BudgetLimits } from '../budget/budget-guard.js';
import { TASK_MODES, type Role, type TaskMode } from '../config/config.js';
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

const TASK_ID = /^\d{8}-[0-9a-f]{6}$/;

export class RepoStore {
  private readonly tasksDir: string;
  /** 这个仓库的任务共用的下载缓存。 */
  readonly cacheDir: string;

  constructor(homeDir: string, repoRoot: string) {
    const hash = createHash('sha256').update(repoRoot).digest('hex').slice(0, 12);
    const repoDir = join(homeDir, 'repos', `${basename(repoRoot)}-${hash}`);
    this.tasksDir = join(repoDir, 'tasks');
    this.cacheDir = join(repoDir, 'cache');
  }

  create(request: string, mode: TaskMode): TaskStore {
    const now = new Date();
    const id = `${now.toISOString().slice(0, 10).replaceAll('-', '')}-${randomBytes(3).toString('hex')}`;
    mkdirSync(join(this.tasksDir, id, 'documents'), { recursive: true, mode: 0o700 });
    const store = new TaskStore(id, join(this.tasksDir, id));
    store.writeTask({ id, request, mode, createdAt: now.toISOString(), status: 'running' });
    return store;
  }

  open(id: string): TaskStore {
    // 先检查格式，避免任务 ID 被当成路径使用。
    if (!TASK_ID.test(id) || !existsSync(join(this.tasksDir, id, 'task.json'))) throw new CrewError('TASK_NOT_FOUND', id);
    return new TaskStore(id, join(this.tasksDir, id));
  }

  list(): TaskStore[] {
    if (!existsSync(this.tasksDir)) return [];
    return readdirSync(this.tasksDir)
      .filter(id => TASK_ID.test(id) && existsSync(join(this.tasksDir, id, 'task.json')))
      .map(id => new TaskStore(id, join(this.tasksDir, id)));
  }
}

export class TaskStore {
  constructor(
    readonly id: string,
    readonly dir: string,
  ) {}

  get databaseUrl(): string {
    return `file:${join(this.dir, 'progress.db')}`;
  }

  readTask(): TaskRecord {
    const parsed = taskSchema.safeParse(this.readJson('task.json'));
    if (!parsed.success) throw new CrewError('STORE_CORRUPT', join(this.dir, 'task.json'));
    return parsed.data;
  }

  writeTask(task: TaskRecord): void {
    this.writeJson('task.json', task);
  }

  readGate(phase: GatePhase): GateState {
    return this.readOptional<GateState>(`gate-${phase}.json`) ?? { dialogue: [] };
  }

  writeGate(phase: GatePhase, state: GateState): void {
    this.writeJson(`gate-${phase}.json`, state);
  }

  pendingPrompt(): UserPrompt | undefined {
    return this.readGate('design').pending ?? this.readGate('requirements').pending;
  }

  /** 写入交接文档，返回文件路径。内容在写入前已经由 Zod 校验。 */
  writeDocument(name: DocumentName, document: unknown): string {
    return this.writeJson(join('documents', `${name}.json`), document);
  }

  readDocument<T>(name: DocumentName, schema: z.ZodType<T>): T {
    const parsed = schema.safeParse(this.readJson(join('documents', `${name}.json`)));
    if (!parsed.success) throw new CrewError('STORE_CORRUPT', `${name}.json\n${z.prettifyError(parsed.error)}`);
    return parsed.data;
  }

  appendEvent(event: EngineEvent): void {
    this.appendLine('events.jsonl', event);
  }

  readEvents(): EngineEvent[] {
    return this.readLines<EngineEvent>('events.jsonl');
  }

  get worktreePath(): string {
    return join(this.dir, 'worktree');
  }

  readWorktree(): WorktreeRecord | undefined {
    return this.readOptional<WorktreeRecord>('worktree.json');
  }

  writeWorktree(record: WorktreeRecord): void {
    this.writeJson('worktree.json', record);
  }

  readSandbox(): SandboxRecord | undefined {
    return this.readOptional<SandboxRecord>('sandbox.json');
  }

  writeSandbox(record: SandboxRecord): void {
    this.writeJson('sandbox.json', record);
  }

  clearSandbox(): void {
    rmSync(join(this.dir, 'sandbox.json'), { force: true });
  }

  readCompletedTasks(): CompletedTask[] {
    return this.readOptional<CompletedTask[]>('completed-tasks.json') ?? [];
  }

  writeCompletedTasks(tasks: CompletedTask[]): void {
    this.writeJson('completed-tasks.json', tasks);
  }

  readRounds(): VerificationRound[] {
    return this.readOptional<VerificationRound[]>('rounds.json') ?? [];
  }

  writeRounds(rounds: VerificationRound[]): void {
    this.writeJson('rounds.json', rounds);
  }

  hasDocument(name: DocumentName): boolean {
    return existsSync(join(this.dir, 'documents', `${name}.json`));
  }

  /** 写入报告，返回文件路径。 */
  writeReport(json: unknown, markdown: string): string {
    this.writeJson('report.json', json);
    const path = join(this.dir, 'report.md');
    writeFileSync(`${path}.tmp`, markdown);
    renameSync(`${path}.tmp`, path);
    return path;
  }

  readReport(): string | undefined {
    const path = join(this.dir, 'report.md');
    return existsSync(path) ? readFileSync(path, 'utf8') : undefined;
  }

  readBudget(): { limits: BudgetLimits; warned: boolean } | undefined {
    return this.readOptional('budget.json');
  }

  writeBudget(state: { limits: BudgetLimits; warned: boolean }): void {
    this.writeJson('budget.json', state);
  }

  /** 删除占空间的工作目录和依赖缓存，保留文档、日志和报告。 */
  removeWorkFiles(): void {
    for (const name of ['worktree', 'home']) rmSync(join(this.dir, name), { recursive: true, force: true });
  }

  appendCommand(record: Omit<CommandRecord, 'id'>): CommandRecord {
    const full = { id: `cmd-${String(this.readCommands().length + 1).padStart(3, '0')}`, ...record };
    this.appendLine('commands.jsonl', full);
    return full;
  }

  readCommands(): CommandRecord[] {
    return this.readLines<CommandRecord>('commands.jsonl');
  }

  isApproved(command: string): boolean {
    return (this.readOptional<string[]>('approvals.json') ?? []).includes(command);
  }

  rememberApproval(command: string): void {
    this.writeJson('approvals.json', [...(this.readOptional<string[]>('approvals.json') ?? []), command]);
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

  /** 是否有活着的进程正在处理这个任务。 */
  isLocked(): boolean {
    const path = join(this.dir, 'lock');
    if (!existsSync(path)) return false;
    const pid = Number(readFileSync(path, 'utf8'));
    return Number.isInteger(pid) && pid > 0 && processExists(pid);
  }

  /** 取得任务锁，返回释放函数。防止两个终端同时推进同一个任务。 */
  lock(): () => void {
    const path = join(this.dir, 'lock');
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        writeFileSync(path, String(process.pid), { flag: 'wx' });
        return () => rmSync(path, { force: true });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        if (this.isLocked()) break;
        rmSync(path, { force: true }); // 持有者已经退出，清掉残留的锁再试一次
      }
    }
    throw new CrewError('TASK_LOCKED', this.id);
  }

  private appendLine(file: string, value: unknown): void {
    const path = join(this.dir, file);
    // 上次可能只写了半行就被强杀，先补一个换行，避免新内容接在残行后面一起作废。
    const broken = existsSync(path) && !readFileSync(path, 'utf8').endsWith('\n');
    appendFileSync(path, `${broken ? '\n' : ''}${JSON.stringify(value)}\n`);
  }

  private readLines<T>(file: string): T[] {
    const path = join(this.dir, file);
    if (!existsSync(path)) return [];
    return readFileSync(path, 'utf8')
      .split('\n')
      .flatMap(line => {
        // 强制结束进程可能留下写了一半的行，跳过即可。
        try {
          return [JSON.parse(line) as T];
        } catch {
          return [];
        }
      });
  }

  private readOptional<T>(file: string): T | undefined {
    return existsSync(join(this.dir, file)) ? (this.readJson(file) as T) : undefined;
  }

  private readJson(file: string): unknown {
    const path = join(this.dir, file);
    try {
      return JSON.parse(readFileSync(path, 'utf8'));
    } catch {
      throw new CrewError('STORE_CORRUPT', path);
    }
  }

  /** 先写临时文件再改名，进程中途被杀也不会留下半个文件。 */
  private writeJson(file: string, value: unknown): string {
    const path = join(this.dir, file);
    writeFileSync(`${path}.tmp`, JSON.stringify(value, null, 2) + '\n');
    renameSync(`${path}.tmp`, path);
    return path;
  }
}

function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}
