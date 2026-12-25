import { homedir } from 'node:os';
import { join } from 'node:path';
import { Mastra } from '@mastra/core/mastra';
import type { MastraModelConfig } from '@mastra/core/llm';
import { LibSQLStore } from '@mastra/libsql';
import { PRODUCT } from '../product.js';
import { DEMO_MODEL, readConfig, ROLES, writeDefaultConfig, type CrewConfig, type Role } from './config/config.js';
import { CrewError } from './errors.js';
import type { EngineEventBody, EngineListener } from './events.js';
import { describeRepo, findRepoRoot } from './git/repository.js';
import { createDemoModel } from './models/demo-model.js';
import { checkResponse, type UserPrompt, type UserResponse } from './prompts.js';
import { RepoStore, type TaskRecord, type TaskStore } from './store/task-store.js';
import { createCrewWorkflow, WORKFLOW_ID } from './workflow/crew-workflow.js';

export type { CrewConfig, Role } from './config/config.js';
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
  | { taskId: string; status: 'completed' | 'rejected' }
  | { taskId: string; status: 'failed'; error: string };

export interface TaskInfo {
  id: string;
  request: string;
  createdAt: string;
  /** interrupted 表示进程中途退出，可以用 resume 继续。 */
  status: TaskRecord['status'] | 'interrupted';
  error?: string;
  tokens: number;
  dir: string;
}

export class Engine {
  private readonly listeners = new Set<EngineListener>();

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
    return new Engine(repoRoot, new RepoStore(homeDir, repoRoot), options.resolveModel ?? resolveBuiltinModel);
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

  async start(request: string): Promise<TaskOutcome> {
    if (!request.trim()) throw new CrewError('EMPTY_REQUEST');
    this.checkedConfig(); // 配置有问题时不要留下空任务
    const store = this.tasks.create(request.trim());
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
    const { status } = store.readTask();
    if (status !== 'running' && status !== 'waiting') throw new CrewError('TASK_NOT_RESUMABLE', status);
    this.emitter(store)({ type: 'task_resumed' });
    return this.advance(store);
  }

  listTasks(): TaskInfo[] {
    return this.tasks
      .list()
      .map(store => {
        const task = store.readTask();
        const status: TaskInfo['status'] = task.status === 'running' && !store.isLocked() ? 'interrupted' : task.status;
        return { ...task, status, tokens: store.totalTokens(), dir: store.dir };
      })
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  /** 把任务推进到下一个需要用户参与的地方，或者推进到结束。 */
  private async advance(store: TaskStore, answer?: { promptId: string; response: UserResponse }): Promise<TaskOutcome> {
    const config = this.checkedConfig();
    const unlock = store.lock();
    let storage: LibSQLStore | undefined;
    try {
      if (answer) {
        const pending = store.pendingPrompt();
        if (store.readTask().status !== 'waiting' || pending?.promptId !== answer.promptId) throw new CrewError('STALE_PROMPT', answer.promptId);
        const problem = checkResponse(pending, answer.response);
        if (problem) throw new CrewError('INVALID_RESPONSE', problem);
      }
      const emit = this.emitter(store);
      const crew = createCrewWorkflow({ store, config, repository: await describeRepo(this.repoRoot), resolveModel: this.resolveModel, emit });
      storage = new LibSQLStore({ id: `task-${store.id}`, url: store.databaseUrl });
      const workflow = new Mastra({ workflows: { [WORKFLOW_ID]: crew }, storage, logger: false }).getWorkflow(WORKFLOW_ID);
      const saved = await workflow.getWorkflowRunById(store.id);
      const run = await workflow.createRun({ runId: store.id });

      let result: { status: string; error?: unknown };
      if (!saved) {
        result = await run.start({ inputData: {} });
      } else if (saved.status === 'suspended') {
        if (!answer) return this.settle(store, 'suspended');
        store.writeTask({ ...store.readTask(), status: 'running' });
        result = await run.resume({ resumeData: answer });
      } else if (saved.status === 'success' || saved.status === 'failed') {
        // 流程已经结束，只是进程在更新任务状态之前退出了。
        result = saved;
      } else {
        result = await run.restart();
      }
      return this.settle(store, result.status, result.error);
    } finally {
      await storage?.close();
      unlock();
    }
  }

  private settle(store: TaskStore, workflowStatus: string, error?: unknown): TaskOutcome {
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
      const status = rejected ? 'rejected' : 'completed';
      store.writeTask({ ...task, status });
      emit({ type: 'task_finished', status });
      return { taskId: store.id, status };
    }
    const message = errorMessage(error) ?? `workflow ${workflowStatus}`;
    store.writeTask({ ...task, status: 'failed', error: message });
    emit({ type: 'task_finished', status: 'failed', error: message });
    return { taskId: store.id, status: 'failed', error: message };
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

function resolveBuiltinModel(role: Role, model: string): MastraModelConfig {
  if (model === DEMO_MODEL) return createDemoModel(role);
  throw new CrewError('MODEL_UNSUPPORTED', `${role}: ${model}`);
}

function errorMessage(error: unknown): string | undefined {
  if (typeof error === 'object' && error !== null && 'message' in error) return String(error.message);
  return typeof error === 'string' ? error : undefined;
}
