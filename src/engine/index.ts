import { existsSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Mastra } from '@mastra/core/mastra';
import type { MastraModelConfig } from '@mastra/core/llm';
import { LibSQLStore } from '@mastra/libsql';
import { PRODUCT } from '../product.js';
import type { ApprovalAnswer } from './approvals.js';
import { BudgetGuard, type BudgetAnswer } from './budget/budget-guard.js';
import { hasPrice } from './budget/pricing.js';
import { readConfig, ROLES, writeDefaultConfig, type CrewConfig, type Role, type TaskMode } from './config/config.js';
import { CrewError } from './errors.js';
import type { EngineEventBody, EngineListener } from './events.js';
import { CommandRunner } from './execution/command-runner.js';
import { killLeftovers } from './execution/leftovers.js';
import { LocalEnvironment } from './execution/local-environment.js';
import { countUncommitted, findRepoRoot } from './git/repository.js';
import { Worktree } from './git/worktree.js';
import { createRedactor, resolveModel as resolveConfiguredModel } from './models/resolve-model.js';
import { checkResponse, type UserPrompt, type UserResponse } from './prompts.js';
import { buildReport } from './report/build-report.js';
import { renderMarkdown } from './report/render-markdown.js';
import type { Verdict, VerdictReason } from './verification/conclusion.js';
import { isTestFile } from './verification/test-files.js';
import { RepoStore, type TaskRecord, type TaskStore } from './store/task-store.js';
import { createCrewWorkflow, WORKFLOW_ID, type Workbench } from './workflow/crew-workflow.js';

export type { ApprovalAnswer, ApprovalRequest } from './approvals.js';
export type { BudgetAnswer, BudgetLimits, BudgetStatus } from './budget/budget-guard.js';
export type { CrewConfig, Role, TaskMode } from './config/config.js';
export { CrewError, type CrewErrorCode } from './errors.js';
export type { DocumentName, EngineEvent, EngineListener } from './events.js';
export { checkResponse, type UserPrompt, type UserResponse } from './prompts.js';

export interface EngineOptions {
  /** 用户所在目录，引擎会自动找到仓库根目录。 */
  cwd: string;
  /** 任务数据目录，默认在用户主目录下。 */
  homeDir?: string;
  /** 替换模型的来源，供测试使用。 */
  resolveModel?: (role: Role, model: string) => MastraModelConfig;
}

export type TaskOutcome =
  | { taskId: string; status: 'waiting'; prompt: UserPrompt }
  /** 进度已保存，可以 resume。有 error 时是模型接口出错，否则是用户中断。 */
  | { taskId: string; status: 'interrupted'; error?: string }
  | { taskId: string; status: 'rejected' }
  | { taskId: string; status: 'completed'; branch: string; commits: number; verdict: Verdict; reason: VerdictReason; reportPath: string }
  | { taskId: string; status: 'failed'; error: string; reportPath?: string };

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

export class Engine {
  private readonly listeners = new Set<EngineListener>();
  /** 等待界面回答的请求。 */
  private readonly pending = new Map<string, (answer: never) => void>();
  private readonly running = new Set<AbortController>();

  private constructor(
    readonly repoRoot: string,
    private readonly tasks: RepoStore,
    private readonly resolveModel: NonNullable<EngineOptions['resolveModel']>,
  ) {}

  static async open(options: EngineOptions): Promise<Engine> {
    // Mastra 默认会上报使用数据，在创建任何 Mastra 对象之前关闭。
    process.env['MASTRA_TELEMETRY_DISABLED'] = '1';
    const repoRoot = await findRepoRoot(options.cwd);
    const homeDir = options.homeDir ?? process.env[PRODUCT.homeEnvVar] ?? join(homedir(), PRODUCT.homeDirName);
    return new Engine(repoRoot, new RepoStore(homeDir, repoRoot), options.resolveModel ?? resolveConfiguredModel);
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
    this.emitter(store)({ type: 'task_created', request: request.trim() });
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
    this.emitter(store)({ type: 'task_resumed' });
    return this.advance(store);
  }

  /** 回答 approval_requested 事件。引擎在收到回答之前不会执行对应的操作。 */
  answerApproval(approvalId: string, answer: ApprovalAnswer): void {
    this.answer(approvalId, answer);
  }

  /** 回答 budget_exceeded 事件。在此之前引擎不会再调用模型。 */
  answerBudget(requestId: string, answer: BudgetAnswer): void {
    this.answer(requestId, answer);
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
    const worktree = existsSync(store.worktreePath) ? await Worktree.open(this.repoRoot, store) : undefined;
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
      killLeftovers(store.dir);
      let backupRef: string | undefined;
      if (existsSync(store.worktreePath) && store.readWorktree()) {
        const worktree = await Worktree.open(this.repoRoot, store);
        backupRef = await worktree.setAside();
        await worktree.remove(this.repoRoot);
      }
      store.removeWorkFiles();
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
    for (const controller of this.running) controller.abort();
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

  /** 把任务推进到下一个需要用户参与的地方，或者推进到结束。 */
  private async advance(store: TaskStore, answer?: { promptId: string; response: UserResponse }): Promise<TaskOutcome> {
    const config = this.checkedConfig();
    const unlock = store.lock();
    let storage: LibSQLStore | undefined;
    let closeWorkbench: (() => Promise<void>) | undefined;
    const controller = new AbortController();
    let haltedBy: string | undefined;
    this.running.add(controller);
    try {
      if (answer) {
        const pending = store.pendingPrompt();
        if (store.readTask().status !== 'waiting' || pending?.promptId !== answer.promptId) throw new CrewError('STALE_PROMPT', answer.promptId);
        const problem = checkResponse(pending, answer.response, config.language);
        if (problem) throw new CrewError('INVALID_RESPONSE', problem);
      }
      const emit = this.emitter(store);
      const { workbench, close } = this.prepareWorkbench(store, config, controller.signal, emit);
      closeWorkbench = close;
      const crew = createCrewWorkflow({ store, config, workbench, signal: controller.signal, resolveModel: this.resolveModel, emit,
        halt: error => {
          haltedBy = createRedactor()(error.detail);
          controller.abort();
        },
        createBudgetGuard: spent =>
          new BudgetGuard({
            read: () => store.readBudget() ?? { limits: config.budget, warned: false },
            write: state => store.writeBudget(state),
            spent,
            onWarning: status => emit({ type: 'budget_warning', status }),
            ask: status => this.ask<BudgetAnswer>(controller.signal, requestId => emit({ type: 'budget_exceeded', requestId, status })),
          }),
      });
      storage = new LibSQLStore({ id: `task-${store.id}`, url: store.databaseUrl });
      const workflow = new Mastra({ workflows: { [WORKFLOW_ID]: crew }, storage, logger: false }).getWorkflow(WORKFLOW_ID);
      const saved = await workflow.getWorkflowRunById(store.id);
      const run = await workflow.createRun({ runId: store.id });

      const interrupted = new Promise<{ status: 'interrupted' }>(done => {
        controller.signal.addEventListener('abort', () => done({ status: 'interrupted' }), { once: true });
      });
      let result: { status: string; error?: unknown };
      if (!saved) {
        result = await Promise.race([interrupted, run.start({ inputData: {} })]);
      } else if (saved.status === 'suspended') {
        if (!answer) return await this.settle(store, config, 'suspended');
        store.writeTask({ ...store.readTask(), status: 'running', error: undefined });
        result = await Promise.race([interrupted, run.resume({ resumeData: answer })]);
      } else if (saved.status === 'success' || saved.status === 'failed') {
        // 流程已经结束，只是进程在更新任务状态之前退出了。
        result = saved;
      } else {
        store.writeTask({ ...store.readTask(), status: 'running', error: undefined });
        result = await Promise.race([interrupted, run.restart()]);
      }
      if (result.status === 'interrupted') {
        if (haltedBy) store.writeTask({ ...store.readTask(), error: haltedBy });
        emit({ type: 'task_interrupted', error: haltedBy });
        return { taskId: store.id, status: 'interrupted', error: haltedBy };
      }
      return await this.settle(store, config, result.status, result.error);
    } finally {
      this.running.delete(controller);
      await closeWorkbench?.();
      await storage?.close();
      unlock();
    }
  }

  /** 工作目录和执行环境在第一次用到时才创建，并在这次推进结束时关闭。 */
  private prepareWorkbench(store: TaskStore, config: CrewConfig, signal: AbortSignal, emit: (body: EngineEventBody) => void) {
    let opened: Promise<Workbench> | undefined;
    const open = async (): Promise<Workbench> => {
      const isNew = !store.readWorktree();
      const worktree = await Worktree.open(this.repoRoot, store);
      if (isNew) {
        const uncommittedFiles = await countUncommitted(this.repoRoot);
        emit({ type: 'worktree_ready', branch: worktree.record.branch, path: worktree.path, uncommittedFiles });
      }
      const { allow, timeoutSeconds, isolation, readOnlyPaths, env: envNames } = config.commands;
      const env = await LocalEnvironment.open({
        root: worktree.path,
        taskDir: store.dir,
        home: join(store.dir, 'home'),
        cacheDir: this.tasks.cacheDir,
        // 只读的 git 命令要用到仓库的 .git 目录。
        readOnlyPaths: [worktree.record.commonDir, ...readOnlyPaths],
        envNames,
        isolation,
      });
      const runner = new CommandRunner({
        env,
        store,
        allowPrefixes: allow,
        language: config.language,
        timeoutMs: timeoutSeconds * 1000,
        signal,
        currentCommit: () => worktree.head(),
        temporaryFiles: async () => (await worktree.untrackedFiles()).filter(path => !isTestFile(path)),
        requestApproval: request =>
          this.ask<ApprovalAnswer>(signal, approvalId => emit({ type: 'approval_requested', request: { approvalId, ...request } })),
        emit,
        redact: createRedactor(),
      });
      return { worktree, env, runner };
    };
    return {
      workbench: () => (opened ??= open()),
      close: async () => {
        // 创建失败时错误已经由流程报告过，这里不用再抛一次。
        const bench = await opened?.catch(() => undefined);
        await bench?.env.close();
      },
    };
  }

  /** 发出请求并等待界面回答；中断时放弃等待。 */
  private ask<T>(signal: AbortSignal, request: (id: string) => void): Promise<T> {
    const id = randomUUID();
    return new Promise<T>((resolve, reject) => {
      signal.throwIfAborted();
      const onAbort = () => {
        this.pending.delete(id);
        reject(signal.reason);
      };
      signal.addEventListener('abort', onAbort, { once: true });
      this.pending.set(id, answer => {
        signal.removeEventListener('abort', onAbort);
        resolve(answer);
      });
      request(id);
    });
  }

  private answer(id: string, answer: ApprovalAnswer | BudgetAnswer): void {
    const settle = this.pending.get(id);
    if (!settle) throw new CrewError('APPROVAL_NOT_FOUND', id);
    this.pending.delete(id);
    settle(answer as never);
  }

  private async settle(store: TaskStore, config: CrewConfig, workflowStatus: string, error?: unknown): Promise<TaskOutcome> {
    const { error: _previous, ...task } = store.readTask();
    const emit = this.emitter(store);
    if (workflowStatus === 'suspended') {
      const prompt = store.pendingPrompt();
      if (!prompt) throw new CrewError('STORE_CORRUPT', store.dir);
      store.writeTask({ ...task, status: 'waiting' });
      emit({ type: 'waiting_for_user', prompt });
      return { taskId: store.id, status: 'waiting', prompt };
    }
    if (workflowStatus === 'success') {
      const rejected = [store.readGate('requirements'), store.readGate('design')].some(g => g.decision === 'rejected');
      if (rejected) {
        // 目录可能在上次退出前已经移除。
        if (existsSync(store.worktreePath)) await (await Worktree.open(this.repoRoot, store)).removeIfUnused(this.repoRoot);
        store.writeTask({ ...task, status: 'rejected' });
        emit({ type: 'task_finished', status: 'rejected' });
        return { taskId: store.id, status: 'rejected' };
      }
      const worktree = await Worktree.open(this.repoRoot, store);
      const report = await buildReport({ store, worktree, config });
      const reportPath = store.writeReport(report, renderMarkdown(report, config.language));
      store.writeTask({ ...task, status: 'completed' });
      emit({ type: 'task_finished', status: 'completed', reportPath });
      const { verdict, reason } = report.conclusion;
      return { taskId: store.id, status: 'completed', branch: worktree.record.branch, commits: (await worktree.commits()).length, verdict, reason, reportPath };
    }
    const message = errorMessage(error) ?? `workflow ${workflowStatus}`;
    const reportPath = await this.reportFailure(store, config, message);
    store.writeTask({ ...task, status: 'failed', error: message });
    emit({ type: 'task_finished', status: 'failed', error: message, reportPath });
    return { taskId: store.id, status: 'failed', error: message, reportPath };
  }

  /** 中途失败也要如实报告做到了哪一步。报告本身出错时不能掩盖原来的错误。 */
  private async reportFailure(store: TaskStore, config: CrewConfig, error: string): Promise<string | undefined> {
    if (!store.readWorktree()) return undefined;
    try {
      const report = await buildReport({ store, worktree: await Worktree.open(this.repoRoot, store), config, error });
      return store.writeReport(report, renderMarkdown(report, config.language));
    } catch {
      return undefined;
    }
  }

  /** 事件先落盘，再通知界面。 */
  private emitter(store: TaskStore): (body: EngineEventBody) => void {
    return body => {
      const event = { taskId: store.id, at: new Date().toISOString(), ...body };
      store.appendEvent(event);
      for (const listener of this.listeners) listener(event);
    };
  }

  /** 读取配置并确认四个角色的模型都可用，避免跑到一半才发现。 */
  private checkedConfig(): CrewConfig {
    const config = this.config();
    for (const role of ROLES) this.resolveModel(role, config.roles[role].model);
    return config;
  }
}

function errorMessage(error: unknown): string | undefined {
  if (typeof error === 'object' && error !== null && 'message' in error) return String(error.message);
  return typeof error === 'string' ? error : undefined;
}
