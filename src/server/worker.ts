import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type { PostgresStore } from '@mastra/pg';
import type { ApprovalAnswer } from '../engine/approvals.js';
import type { BudgetAnswer } from '../engine/budget/budget-guard.js';
import { configSchema, type TaskMode } from '../engine/config/config.js';
import { git } from '../engine/git/repository.js';
import type { UserResponse } from '../engine/prompts.js';
import type { Report } from '../engine/report/build-report.js';
import { renderSummary } from '../engine/report/render-markdown.js';
import type { WorktreeRecord } from '../engine/store/task-store.js';
import { TaskRunner, type TaskOutcome } from '../engine/task-runner.js';
import { SandboxBackend, type CodeSource } from '../sandbox/sandbox-backend.js';
import { SandboxGoneError, type SandboxProvider } from '../sandbox/types.js';
import type { Database } from './database.js';
import type { GitHub, GitHubUser } from './github.js';
import type { KeyVault } from './key-vault.js';
import { userModels } from './models.js';
import { assertLease, LeaseLostError, PgTaskStore } from './pg-task-store.js';
import { createSecretFilter } from './redact.js';

export interface WorkerOptions {
  db: Database;
  /** 工作流进度的存储，所有任务共用。 */
  progress: PostgresStore;
  github: Pick<GitHub, 'source' | 'publish'>;
  vault: KeyVault;
  provider: SandboxProvider;
  /** 存放可信仓库的目录，需要备份。 */
  dataDir: string;
  /** 同时处理的任务数。 */
  concurrency: number;
  /** 租约时长。进程失联超过这个时间，任务由其他进程接手。 */
  leaseMs?: number;
  pollMs?: number;
  sweepMs?: number;
  /** 等待用户超过这个时间就收起沙箱，默认 7 天。改动会保存下来，用户答复后重建环境继续。 */
  parkAfterMs?: number;
  /** 后台自己的密钥，写日志前去掉。 */
  secrets?: string[];
  log?: (message: string) => void;
  /** 替换模型，供测试使用。 */
  resolveModel?: typeof userModels;
}

interface Claim {
  id: string;
  userId: string;
  token: string;
  request: string;
  mode: TaskMode;
  config: string;
  crashes: number;
  cancelRequested: boolean;
  user: GitHubUser;
  repository: { installationId: number; githubId: number; authorized: boolean };
}

interface OpenTask {
  store: PgTaskStore;
  backend: SandboxBackend;
  keys: ReadonlyMap<string, string>;
  redact: (text: string) => string;
}

type FinalStatus = 'completed' | 'failed' | 'cancelled';
type Ending = { status: FinalStatus; error?: string } | { status: 'queued' } | { status: 'waiting'; prompt: { id: string; kind: 'gate' | 'approval' | 'budget' | 'retry'; payload: unknown } };

/** 连续这么多次在处理同一个任务时失联，就不再重试，避免一个任务反复拖垮后台。 */
const MAX_CRASHES = 5;
const MAX_PATCH_CHARS = 5_000_000;
const TERMINAL = `('completed', 'failed', 'cancelled')`;

/**
 * 工作进程：从数据库领取任务，推进到需要用户处理或者结束为止。
 *
 * 任务表本身就是队列。领取时获得一个有时限的租约并定期续期；进程失联后租约过期，由其他进程从保存的进度继续。
 */
export class Worker {
  private readonly active = new Map<string, { stop: () => void; done: Promise<void> }>();
  private readonly leaseMs: number;
  private readonly filter: (text: string) => string;
  private timers: NodeJS.Timeout[] = [];
  private stopping = false;
  private readonly polling = new Set<Promise<unknown>>();

  constructor(private readonly options: WorkerOptions) {
    this.leaseMs = options.leaseMs ?? 30_000;
    this.filter = createSecretFilter(options.secrets);
  }

  start(): void {
    const every = (ms: number, work: () => Promise<unknown>) => {
      let busy = false;
      this.timers.push(
        setInterval(() => {
          if (busy) return;
          busy = true;
          const run = work().catch(error => this.log('后台任务出错', error)).finally(() => {
            busy = false;
            this.polling.delete(run);
          });
          this.polling.add(run);
        }, ms),
      );
    };
    every(this.options.pollMs ?? 1000, () => this.fill());
    every(this.options.pollMs ?? 1000, () => this.publishNext());
    every(this.options.sweepMs ?? 5 * 60_000, async () => {
      await this.parkIdle();
      await this.sweep();
    });
  }

  /** 安全停下：保存进度并交还任务，重启后会继续。 */
  async stop(): Promise<void> {
    this.stopping = true;
    this.timers.forEach(clearInterval);
    await Promise.all(this.polling);
    for (const task of this.active.values()) task.stop();
    await Promise.all([...this.active.values()].map(task => task.done));
  }

  /** 领取任务，直到没有可做的或者达到并发上限。返回新领取的数量。 */
  async fill(): Promise<number> {
    let count = 0;
    while (!this.stopping && this.active.size < this.options.concurrency) {
      const claim = await this.claim();
      if (!claim) break;
      count++;
      this.launch(claim);
    }
    return count;
  }

  /** 等当前领取的任务都告一段落，供测试使用。 */
  async idle(): Promise<void> {
    while (this.active.size > 0) await Promise.all([...this.active.values()].map(task => task.done));
  }

  /** 销毁没有对应任务的沙箱。它们通常是进程在关键时刻被杀留下的，不清理会一直占用资源或扣费。 */
  async sweep(): Promise<string[]> {
    // 先列沙箱再查任务：反过来会误删两步之间新建的沙箱。
    const sandboxes = await this.options.provider.list({});
    if (sandboxes.length === 0) return [];
    const inUse = await this.options.db.asSystem(query =>
      query<{ id: string; leased: boolean; sandbox: string | null }>(
        `select t.id, coalesce(t.lease_until > now(), false) as leased, s.value as sandbox
         from tasks t left join task_state s on s.task_id = t.id and s.key = 'sandbox' where t.status not in ${TERMINAL}`,
      ),
    );
    const tasks = new Map(inUse.map(t => [t.id, t]));
    const removed: string[] = [];
    for (const { id, labels } of sandboxes) {
      const task = tasks.get(labels['crew.task'] ?? '');
      if (task && (task.leased || (task.sandbox && (JSON.parse(task.sandbox) as { id: string }).id === id))) continue;
      try {
        await (await this.options.provider.attach(id)).destroy();
        removed.push(id);
        this.log(`清理了没有对应任务的沙箱 ${id}`);
      } catch (error) {
        // 服务商的列表可能有延迟，仍会列出已经销毁的。
        if (!(error instanceof SandboxGoneError)) this.log(`清理沙箱 ${id} 失败`, error);
      }
    }
    return removed;
  }

  /** 收起等待太久的沙箱，返回处理的数量。 */
  async parkIdle(): Promise<number> {
    let count = 0;
    while (!this.stopping) {
      const claim = await this.claim('idle');
      if (!claim) break;
      count++;
      await this.withTask(claim, {}, async ({ store, backend }) => {
        await backend.park(store);
        await store.flush();
        // 只交还租约，任务仍在等待。用户可能正好在这时答复了，不能改动状态。
        await this.options.db.asSystem(query => query('update tasks set lease_token = null, lease_until = null, crashes = 0 where id = $1 and lease_token = $2', [claim.id, claim.token]));
      }).catch(error => this.log(`收起任务 ${claim.id} 的沙箱失败`, error));
    }
    return count;
  }

  /** 执行一个推送请求。中途退出后，租约到期会重新执行；已经完成的步骤不会重复。 */
  async publishNext(): Promise<boolean> {
    const { db, github } = this.options;
    const [row] = await db.asSystem(query =>
      query<{ task_id: string; title: string; report: string; worktree: string; language: string; github_user: string; login: string; installation_id: string; github_id: string; authorized: boolean }>(
        `with next as (
           select task_id from publications where status = 'pending' and (lease_until is null or lease_until < now())
           order by created_at limit 1 for update skip locked
         )
         update publications p set lease_until = now() + interval '15 minutes'
         from next, tasks t, users u, repositories r, task_state s, task_state w
         where p.task_id = next.task_id and t.id = p.task_id and u.id = t.user_id and r.id = t.repository_id
           and s.task_id = t.id and s.key = 'report' and w.task_id = t.id and w.key = 'worktree'
         returning p.task_id, t.request as title, s.value as report, w.value as worktree, t.config::json ->> 'language' as language,
           u.github_id as github_user, u.login, r.installation_id, r.github_id, r.authorized`,
      ),
    );
    if (!row) return false;
    let result: { status: 'published'; number: number; url: string; error: null } | { status: 'failed'; number: null; url: null; error: string };
    try {
      if (!row.authorized) throw new Error('仓库的授权已经撤销，请重新登录并授权');
      const report = JSON.parse(row.report) as Report;
      const { gitDir, branch } = JSON.parse(row.worktree) as WorktreeRecord;
      const pull = await github.publish(
        { installationId: Number(row.installation_id), githubId: Number(row.github_id) },
        { id: Number(row.github_user), login: row.login },
        // 推送报告对应的那个提交，而不是分支当前的位置。
        { gitDir, branch, head: report.head, ...renderSummary(report, row.title, row.language === 'en' ? 'en' : 'zh') },
      );
      result = { status: 'published', ...pull, error: null };
    } catch (error) {
      this.log(`推送任务 ${row.task_id} 失败`, error);
      result = { status: 'failed', number: null, url: null, error: this.filter(error instanceof Error ? error.message : String(error)) };
    }
    await db.asSystem(query => query('update publications set status = $2, number = $3, url = $4, error = $5, lease_until = null where task_id = $1', [row.task_id, result.status, result.number, result.url, result.error]));
    return true;
  }

  private async claim(kind: 'work' | 'idle' = 'work'): Promise<Claim | undefined> {
    const token = randomUUID();
    const wanted =
      kind === 'work'
        ? `(status in ('queued', 'preparing', 'running') or (status = 'waiting' and cancel_requested))`
        : `status = 'waiting' and not cancel_requested and updated_at < now() - $3 * interval '1 millisecond' and exists (select 1 from task_state s where s.task_id = tasks.id and s.key = 'sandbox')`;
    return this.options.db.asSystem(async query => {
      const [row] = await query<{ id: string; user_id: string; request: string; mode: TaskMode; config: string; crashes: number; cancel_requested: boolean; github_user: string; login: string; installation_id: string; github_id: string; authorized: boolean }>(
        `with next as (
           select id from tasks
           where ${wanted}
             and (lease_until is null or lease_until < now())
           order by queued_at limit 1 for update skip locked
         )
         update tasks t set
           -- 上次的租约没有正常交还，说明那个进程失联了
           crashes = t.crashes + (t.lease_token is not null)::int,
           lease_token = $1, lease_until = now() + $2 * interval '1 millisecond',
           status = case when t.status = 'queued' then 'preparing' else t.status end,
           updated_at = case when t.status = 'waiting' then t.updated_at else now() end
         from next, users u, repositories r
         where t.id = next.id and u.id = t.user_id and r.id = t.repository_id
         returning t.id, t.user_id, t.request, t.mode, t.config, t.crashes, t.cancel_requested,
           u.github_id as github_user, u.login, r.installation_id, r.github_id, r.authorized`,
        [token, this.leaseMs, ...(kind === 'idle' ? [this.options.parkAfterMs ?? 7 * 86_400_000] : [])],
      );
      if (!row) return undefined;
      return {
        id: row.id,
        userId: row.user_id,
        token,
        request: row.request,
        mode: row.mode,
        config: row.config,
        crashes: row.crashes,
        cancelRequested: row.cancel_requested,
        user: { id: Number(row.github_user), login: row.login },
        repository: { installationId: Number(row.installation_id), githubId: Number(row.github_id), authorized: row.authorized },
      };
    });
  }

  private launch(claim: Claim): void {
    const control = { stop: () => {}, done: Promise.resolve() };
    this.active.set(claim.id, control);
    control.done = this.process(claim, control)
      // 不交还租约：到期后会自动重试，次数有上限。
      .catch(error => this.log(`任务 ${claim.id} 中断`, error))
      .finally(() => this.active.delete(claim.id));
  }

  /** 打开任务并保持租约，直到 work 结束。租约失效或用户取消时调用 on 里的函数。 */
  private async withTask(claim: Claim, on: { lost?: () => void; cancel?: () => void }, work: (task: OpenTask) => Promise<void>): Promise<void> {
    const { db, provider, github } = this.options;
    const keys = await this.openKeys(claim.userId);
    const redact = createSecretFilter([...keys.values(), ...(this.options.secrets ?? [])]);
    const store = await PgTaskStore.open({ db, taskId: claim.id, userId: claim.userId, leaseToken: claim.token, tasksDir: join(this.options.dataDir, 'tasks'), redact, onLost: () => on.lost?.() });
    const heartbeat = this.keepLease(claim, store, () => on.cancel?.());
    try {
      const backend = new SandboxBackend({ provider, source: this.checkedSource(claim, github), isOwner: () => this.ownsLease(claim) });
      await work({ store, backend, keys, redact });
    } finally {
      clearInterval(heartbeat);
    }
  }

  private async process(claim: Claim, control: { stop: () => void }): Promise<void> {
    const { db, progress } = this.options;
    let interrupt = () => {};
    let cancelled = claim.cancelRequested;
    let started = false;
    let halted = false;
    const onCancel = () => {
      cancelled = true;
      interrupt();
    };
    await this.withTask(claim, { lost: () => interrupt(), cancel: onCancel }, async ({ store, backend, keys, redact }) => {
      const runner = new TaskRunner({
        backend,
        redact,
        waitInPlace: false,
        resolveModel: (this.options.resolveModel ?? userModels)(keys),
        createStorage: () => ({ store: progress, close: async () => {} }),
        onEvent: event => {
          if (event.type !== 'role_started' || started) return;
          started = true;
          void db
            .asSystem(query => query(`update tasks set status = 'running', updated_at = now() where id = $1 and lease_token = $2 and status = 'preparing'`, [claim.id, claim.token]))
            .catch(error => this.log('更新任务状态失败', error));
        },
      });
      interrupt = () => {
        halted = true;
        runner.interrupt();
      };
      control.stop = interrupt;
      const emit = runner.emitter(store);

      const end = async (ending: Ending) => {
        await store.flush();
        await this.finish(claim, ending, redact);
      };
      const endEarly = async (status: 'failed' | 'cancelled', error?: string) => {
        await backend.release(store);
        store.writeTask({ ...store.readTask(), status: status === 'failed' ? 'failed' : 'rejected', error });
        emit({ type: 'task_finished', status, error });
        await end({ status, error });
      };

      if (store.readEvents().length === 0) {
        store.writeTask({ id: claim.id, request: claim.request, mode: claim.mode, createdAt: new Date().toISOString(), status: 'running' });
        emit({ type: 'task_created', request: claim.request });
      } else if (claim.crashes > 0) {
        emit({ type: 'task_resumed' });
      }
      const { status, error } = store.readTask();
      // 上次已经做完，只是没来得及更新任务表。
      if (status === 'completed' || status === 'failed' || status === 'rejected') return await end({ status: status === 'rejected' ? 'cancelled' : status, error });
      if (cancelled) return await endEarly('cancelled');
      if (claim.crashes >= MAX_CRASHES) return await endEarly('failed', `处理这个任务时后台连续 ${claim.crashes} 次意外中断，已停止重试`);

      const outcome = await this.advance(claim, runner, store, () => halted);
      if (outcome.status === 'interrupted' && cancelled) return await endEarly('cancelled');
      if (outcome.status === 'completed' || outcome.status === 'failed') await this.savePatch(store);
      await end(toEnding(outcome, store));
    });
  }

  /** 带上用户已经给出的答复继续推进。 */
  private async advance(claim: Claim, runner: TaskRunner, store: PgTaskStore, isHalted: () => boolean): Promise<TaskOutcome> {
    const config = configSchema.parse(JSON.parse(claim.config));
    const answers = new Map(
      (await this.options.db.asSystem(query => query<{ id: string; answer: string }>(`select id, answer from prompts where task_id = $1 and status = 'answered'`, [claim.id]))).map(row => [row.id, JSON.parse(row.answer) as unknown]),
    );
    for (;;) {
      const pause = store.readPause();
      if (pause && answers.has(pause.requestId)) store.decide(answers.get(pause.requestId) as ApprovalAnswer | BudgetAnswer);
      const promptId = store.pendingPrompt()?.promptId;
      const answer = promptId !== undefined && answers.has(promptId) ? { promptId, response: answers.get(promptId) as UserResponse } : undefined;
      // 停止的要求可能在推进开始之前就到了，那时还没有可以中止的工作。
      if (isHalted()) return { taskId: claim.id, status: 'interrupted' };
      const outcome = await runner.advance(store, config, answer);
      // 上次在处理答复的途中失联时，流程会先回到原来的问题，这时再带上答复推进一次。
      if (answer || outcome.status !== 'waiting' || !answers.has(outcome.prompt.promptId)) return outcome;
    }
  }

  private checkedSource(claim: Claim, github: Pick<GitHub, 'source'>): CodeSource {
    const source = github.source(claim.repository, claim.user);
    return {
      ...source,
      fetchInto: async gitDir => {
        if (!claim.repository.authorized) throw new Error('仓库的授权已经撤销，请重新登录并授权');
        return source.fetchInto(gitDir);
      },
    };
  }

  /**
   * 定期续期，同时查看用户有没有取消。
   * 一直续不上时，在租约到期之前就主动停下，保证不会和接手的进程同时工作。
   */
  private keepLease(claim: Claim, store: PgTaskStore, onCancel: () => void): NodeJS.Timeout {
    const interval = this.leaseMs / 6;
    let renewedAt = Date.now();
    let renewing = false;
    return setInterval(() => {
      if (Date.now() - renewedAt > this.leaseMs * 0.7) store.abandon(new LeaseLostError(claim.id, '长时间无法续期'));
      if (renewing) return;
      renewing = true;
      const sentAt = Date.now();
      this.options.db
        .asSystem(query =>
          query<{ cancel_requested: boolean }>(`update tasks set lease_until = now() + $3 * interval '1 millisecond' where id = $1 and lease_token = $2 returning cancel_requested`, [claim.id, claim.token, this.leaseMs]),
        )
        .then(([row]) => {
          if (!row) return store.abandon(new LeaseLostError(claim.id));
          renewedAt = sentAt;
          if (row.cancel_requested) onCancel();
        })
        .catch(() => undefined)
        .finally(() => (renewing = false));
    }, interval);
  }

  private async ownsLease(claim: Claim): Promise<boolean> {
    const rows = await this.options.db.asSystem(query => query('select 1 from tasks where id = $1 and lease_token = $2', [claim.id, claim.token]));
    return rows.length > 0;
  }

  /** 更新任务状态并交还租约。待处理事项在同一个事务里出现，所以用户能答复时，沙箱一定已经暂停。 */
  private async finish(claim: Claim, ending: Ending, redact: (text: string) => string): Promise<void> {
    await this.options.db.asSystem(async query => {
      await assertLease(query, claim.id, claim.token);
      if (ending.status === 'waiting') await query('insert into prompts (task_id, user_id, id, kind, payload) values ($1, $2, $3, $4, $5) on conflict do nothing', [claim.id, claim.userId, ending.prompt.id, ending.prompt.kind, redact(JSON.stringify(ending.prompt.payload))]);
      else if (ending.status !== 'queued') await query(`update prompts set status = 'cancelled' where task_id = $1 and status = 'pending'`, [claim.id]);
      await query(`update tasks set status = $2, error = $3, lease_token = null, lease_until = null, crashes = 0, updated_at = now() where id = $1`, [claim.id, ending.status, 'error' in ending && ending.error ? redact(ending.error) : null]);
    });
  }

  private async openKeys(userId: string): Promise<Map<string, string>> {
    const rows = await this.options.db.asSystem(query =>
      query<{ provider: string; wrapped_key: Buffer; ciphertext: Buffer }>('select provider, wrapped_key, ciphertext from model_keys where user_id = $1', [userId]),
    );
    const keys = new Map<string, string>();
    for (const { provider, wrapped_key: wrappedKey, ciphertext } of rows) {
      try {
        keys.set(provider, this.options.vault.open(userId, provider, { wrappedKey, ciphertext }));
      } catch {
        // 主密钥换过或数据损坏。当作没有这个密钥，任务会停下来请用户重新填写。
        this.log(`无法解密用户 ${userId} 的 ${provider} 密钥`);
      }
    }
    return keys;
  }

  /** 保存完整的代码改动，用户不用等推送就能查看。 */
  private async savePatch(store: PgTaskStore): Promise<void> {
    const record = store.readWorktree();
    if (!record) return;
    const patch = await git(record.gitDir, ['diff', '--no-ext-diff', '--no-textconv', '--binary', record.base, `refs/heads/${record.branch}`], { GIT_DIR: record.gitDir }).catch(() => undefined);
    if (patch !== undefined) store.writePatch(patch.length > MAX_PATCH_CHARS ? '（改动过大，没有保存）' : patch);
  }

  private log(message: string, error?: unknown): void {
    const detail = error === undefined ? '' : `：${error instanceof Error ? error.message : String(error)}`;
    (this.options.log ?? console.error)(this.filter(message + detail));
  }
}

function toEnding(outcome: TaskOutcome, store: PgTaskStore): Ending {
  switch (outcome.status) {
    case 'waiting':
      return { status: 'waiting', prompt: { id: outcome.prompt.promptId, kind: 'gate', payload: outcome.prompt } };
    case 'paused': {
      const { requestId, approval } = outcome.request;
      if (approval) return { status: 'waiting', prompt: { id: requestId, kind: 'approval', payload: approval } };
      const event = store.readEvents().findLast(e => e.type === 'budget_exceeded' && e.requestId === requestId);
      return { status: 'waiting', prompt: { id: requestId, kind: 'budget', payload: event?.type === 'budget_exceeded' ? event.status : {} } };
    }
    case 'interrupted':
      // 有错误说明是模型接口出问题，例如余额不足，要由用户处理后再继续；否则是后台正在停机。
      return outcome.error ? { status: 'waiting', prompt: { id: `retry-${randomUUID()}`, kind: 'retry', payload: { error: outcome.error } } } : { status: 'queued' };
    case 'completed':
      return { status: 'completed' };
    case 'rejected':
      return { status: 'cancelled' };
    case 'failed':
      return { status: 'failed', error: outcome.error };
  }
}
