import { createHash, randomBytes } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { z } from 'zod';
import type { Design, Requirements } from '../documents/schemas.js';
import { CrewError } from '../errors.js';
import type { DocumentName, EngineEvent } from '../events.js';
import type { GatePhase, UserPrompt } from '../prompts.js';

const taskSchema = z.object({
  id: z.string(),
  request: z.string(),
  createdAt: z.string(),
  status: z.enum(['running', 'waiting', 'completed', 'rejected', 'failed']),
  error: z.string().optional(),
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

const TASK_ID = /^\d{8}-[0-9a-f]{6}$/;

export class RepoStore {
  private readonly tasksDir: string;

  constructor(homeDir: string, repoRoot: string) {
    const hash = createHash('sha256').update(repoRoot).digest('hex').slice(0, 12);
    this.tasksDir = join(homeDir, 'repos', `${basename(repoRoot)}-${hash}`, 'tasks');
  }

  create(request: string): TaskStore {
    const now = new Date();
    const id = `${now.toISOString().slice(0, 10).replaceAll('-', '')}-${randomBytes(3).toString('hex')}`;
    mkdirSync(join(this.tasksDir, id, 'documents'), { recursive: true, mode: 0o700 });
    const store = new TaskStore(id, join(this.tasksDir, id));
    store.writeTask({ id, request, createdAt: now.toISOString(), status: 'running' });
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
    const file = `gate-${phase}.json`;
    return existsSync(join(this.dir, file)) ? (this.readJson(file) as GateState) : { dialogue: [] };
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
    appendFileSync(join(this.dir, 'events.jsonl'), JSON.stringify(event) + '\n');
  }

  readEvents(): EngineEvent[] {
    const path = join(this.dir, 'events.jsonl');
    if (!existsSync(path)) return [];
    return readFileSync(path, 'utf8')
      .split('\n')
      .flatMap(line => {
        // 强制结束进程可能留下写了一半的行，跳过即可。
        try {
          return [JSON.parse(line) as EngineEvent];
        } catch {
          return [];
        }
      });
  }

  totalTokens(): number {
    return this.readEvents().reduce((sum, e) => (e.type === 'usage' ? sum + e.inputTokens + e.outputTokens : sum), 0);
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
