import { rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { MastraModelConfig } from '@mastra/core/llm';
import { LibSQLStore } from '@mastra/libsql';
import { PRODUCT } from '../product.js';
import type { ApprovalAnswer } from './approvals.js';
import type { BudgetAnswer } from './budget/budget-guard.js';
import { hasPrice } from './budget/pricing.js';
import { readConfig, ROLES, writeDefaultConfig, type CrewConfig, type Role, type TaskMode } from './config/config.js';
import { CrewError } from './errors.js';
import type { EngineListener } from './events.js';
import { findRepoRoot } from './git/repository.js';
import { LocalBackend } from './local-backend.js';
import { createRedactor, resolveModel as resolveConfiguredModel } from './models/resolve-model.js';
import type { UserResponse } from './prompts.js';
import { RepoStore, type FileTaskStore } from './store/file-task-store.js';
import type { TaskRecord } from './store/task-store.js';
import { TaskRunner, type TaskOutcome as RunnerOutcome } from './task-runner.js';
import type { WorkspaceBackend } from './workspace-backend.js';

export type { ApprovalAnswer, ApprovalRequest } from './approvals.js';
export type { BudgetAnswer, BudgetLimits, BudgetStatus } from './budget/budget-guard.js';
export type { CrewConfig, Role, TaskMode } from './config/config.js';
export { CrewError, type CrewErrorCode } from './errors.js';
export type { DocumentName, EngineEvent, EngineListener } from './events.js';
export { checkResponse, type UserPrompt, type UserResponse } from './prompts.js';
/** 本机运行时总是原地等待用户，不会出现 paused。 */
export type TaskOutcome = Exclude<RunnerOutcome, { status: 'paused' }>;

export interface EngineOptions {
  /** 用户所在目录，引擎会自动找到仓库根目录。 */
  cwd: string;
  /** 任务数据目录，默认在用户主目录下。 */
  homeDir?: string;
  /** 替换模型的来源，供测试使用。 */
  resolveModel?: (role: Role, model: string) => MastraModelConfig;
  /** 任务在哪里进行，默认在本机。 */
  backend?: WorkspaceBackend;
}

export interface TaskInfo {
  id: string;
  request: string;
  mode: TaskMode;
  createdAt: string;
  /** interrupted 表示进程中途退出，可以用 resume 继续。 */
  status: TaskRecord['status'] | 'interrupted';
  error?: string;
  tokens: number;
  /** 有调用没有价格时为 undefined。 */
  cost: number | undefined;
  branch?: string;
  /** 正在工作或最后工作的角色。 */
  role?: Role;
  /** 已完成的开发任务数，以及返工次数。 */
  completedTasks: number;
  reworks: number;
  cleaned?: boolean;
  dir: string;
}

/** 在本机运行任务，供命令行使用。 */
export class Engine {
  private readonly listeners = new Set<EngineListener>();
  private readonly runner: TaskRunner;

  private constructor(
    readonly repoRoot: string,
    private readonly tasks: RepoStore,
    private readonly resolveModel: NonNullable<EngineOptions['resolveModel']>,
    private readonly backend: WorkspaceBackend,
  ) {
    this.runner = new TaskRunner({
      resolveModel,
      backend,
      waitInPlace: true,
      redact: text => createRedactor()(text),
      createStorage: store => {
        const storage = new LibSQLStore({ id: `task-${store.id}`, url: (store as FileTaskStore).databaseUrl });
        return { store: storage, close: () => storage.close() };
      },
      onEvent: event => {
        for (const listener of this.listeners) listener(event);
      },
    });
  }

  static async open(options: EngineOptions): Promise<Engine> {
    const repoRoot = await findRepoRoot(options.cwd);
    const homeDir = options.homeDir ?? process.env[PRODUCT.homeEnvVar] ?? join(homedir(), PRODUCT.homeDirName);
    const tasks = new RepoStore(homeDir, repoRoot);
    return new Engine(repoRoot, tasks, options.resolveModel ?? resolveConfiguredModel, options.backend ?? new LocalBackend(repoRoot, tasks.cacheDir));
  }

  /** 订阅事件流，返回取消订阅的函数。 */
  subscribe(listener: EngineListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** 创建默认配置，返回文件路径。 */
  init(): string {
    return writeDefaultConfig(this.repoRoot);
  }

  config(): CrewConfig {
    return readConfig(this.repoRoot);
  }

  async start(request: string, mode: TaskMode = 'lite'): Promise<TaskOutcome> {
    if (!request.trim()) throw new CrewError('EMPTY_REQUEST');
    this.checkedConfig(); // 配置有问题时不要留下空任务
    const store = this.tasks.create(request.trim(), mode);
    this.runner.emitter(store)({ type: 'task_created', request: request.trim() });
    return this.advance(store);
  }

  /** 回答当前的问题并继续执行。 */
  async respond(taskId: string, promptId: string, response: UserResponse): Promise<TaskOutcome> {
    return this.advance(this.tasks.open(taskId), { promptId, response });
  }

  /** 继续中断的任务。如果任务正在等用户回答，直接返回那个问题。 */
  async resume(taskId: string): Promise<TaskOutcome> {
    const store = this.tasks.open(taskId);
    const { status, cleaned } = store.readTask();
    if (cleaned || (status !== 'running' && status !== 'waiting')) throw new CrewError('TASK_NOT_RESUMABLE', cleaned ? 'cleaned' : status);
    this.runner.emitter(store)({ type: 'task_resumed' });
    return this.advance(store);
  }

  /** 回答 approval_requested 事件。引擎在收到回答之前不会执行对应的操作。 */
  answerApproval(approvalId: string, answer: ApprovalAnswer): void {
    this.runner.answer(approvalId, answer);
  }

  /** 回答 budget_exceeded 事件。在此之前引擎不会再调用模型。 */
  answerBudget(requestId: string, answer: BudgetAnswer): void {
    this.runner.answer(requestId, answer);
  }

  /** 配置了模型却没有价格的角色。它们的费用未知，费用上限不会生效。 */
  unpricedModels(): string[] {
    const config = this.config();
    return [...new Set(ROLES.map(role => config.roles[role].model).filter(model => !hasPrice(model, config.pricing)))];
  }

  /** 清理前的说明：会删除什么，会保留什么。 */
  async inspectWorkFiles(taskId: string): Promise<{ path: string; branch?: string; unfinished: boolean; uncommitted: boolean }> {
    const store = this.tasks.open(taskId);
    const { status } = store.readTask();
    const worktree = this.backend.hasFiles(store) ? await this.backend.openRepository(store) : undefined;
    return {
      path: store.worktreePath,
      branch: worktree?.record.branch ?? store.readWorktree()?.branch,
      unfinished: status === 'running' || status === 'waiting',
      uncommitted: (await worktree?.isDirty()) ?? false,
    };
  }

  /** 这个仓库的共用下载缓存。 */
  get cacheDir(): string {
    return this.tasks.cacheDir;
  }

  /** 删除共用下载缓存，下次安装依赖时会重新下载。有任务正在运行时拒绝。 */
  cleanCache(): void {
    const busy = this.tasks.list().find(store => store.isLocked());
    if (busy) throw new CrewError('TASK_LOCKED', busy.id);
    rmSync(this.tasks.cacheDir, { recursive: true, force: true });
  }

  /**
   * 删除任务的工作目录和已安装的依赖。分支、提交、文档、日志和报告都保留，未提交的改动先存成备份。
   * 没有完成的任务清理后不能再继续。
   */
  async clean(taskId: string): Promise<{ backupRef?: string }> {
    const store = this.tasks.open(taskId);
    const unlock = store.lock();
    try {
      const backupRef = await this.backend.clean(store);
      store.writeTask({ ...store.readTask(), cleaned: true });
      return { backupRef };
    } finally {
      unlock();
    }
  }

  /** 已结束任务的验收报告（Markdown）。 */
  report(taskId: string): string {
    const report = this.tasks.open(taskId).readReport();
    if (report === undefined) throw new CrewError('REPORT_NOT_READY', taskId);
    return report;
  }

  /** 安全停下：中止模型调用、结束正在运行的命令并保存进度。正在等待的调用会返回 interrupted。 */
  interrupt(): void {
    this.runner.interrupt();
  }

  listTasks(): TaskInfo[] {
    return this.tasks
      .list()
      .map(store => {
        const task = store.readTask();
        const status: TaskInfo['status'] = task.status === 'running' && !store.isLocked() ? 'interrupted' : task.status;
        return { ...task, status, ...store.totals(), branch: store.readWorktree()?.branch,
          role: store.readEvents().findLast(e => e.type === 'role_started')?.role,
          completedTasks: store.readCompletedTasks().length,
          reworks: store.readRounds().filter(r => r.fix).length,
          dir: store.dir,
        };
      })
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  private async advance(store: FileTaskStore, answer?: { promptId: string; response: UserResponse }): Promise<TaskOutcome> {
    return (await this.runner.advance(store, this.checkedConfig(), answer)) as TaskOutcome;
  }

  /** 读取配置并确认四个角色的模型都可用，避免跑到一半才发现。 */
  private checkedConfig(): CrewConfig {
    const config = this.config();
    for (const role of ROLES) this.resolveModel(role, config.roles[role].model);
    return config;
  }
}
