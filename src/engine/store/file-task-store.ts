import { createHash, randomBytes } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { TaskMode } from '../config/config.js';
import { CrewError } from '../errors.js';
import { TASK_ID, TaskStore } from './task-store.js';

export function newTaskId(now = new Date()): string {
  return `${now.toISOString().slice(0, 10).replaceAll('-', '')}-${randomBytes(3).toString('hex')}`;
}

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

  create(request: string, mode: TaskMode): FileTaskStore {
    const now = new Date();
    const id = newTaskId(now);
    mkdirSync(join(this.tasksDir, id, 'documents'), { recursive: true, mode: 0o700 });
    const store = new FileTaskStore(id, join(this.tasksDir, id));
    store.writeTask({ id, request, mode, createdAt: now.toISOString(), status: 'running' });
    return store;
  }

  open(id: string): FileTaskStore {
    // 先检查格式，避免任务 ID 被当成路径使用。
    if (!TASK_ID.test(id) || !existsSync(join(this.tasksDir, id, 'task.json'))) throw new CrewError('TASK_NOT_FOUND', id);
    return new FileTaskStore(id, join(this.tasksDir, id));
  }

  list(): FileTaskStore[] {
    if (!existsSync(this.tasksDir)) return [];
    return readdirSync(this.tasksDir)
      .filter(id => TASK_ID.test(id) && existsSync(join(this.tasksDir, id, 'task.json')))
      .map(id => new FileTaskStore(id, join(this.tasksDir, id)));
  }
}

/** 把任务状态存成本机文件，每次写入立即落盘。 */
export class FileTaskStore extends TaskStore {
  /** 工作流进度的数据库。 */
  get databaseUrl(): string {
    return `file:${join(this.dir, 'progress.db')}`;
  }

  async flush(): Promise<void> {}

  locate(key: string): string {
    return join(this.dir, key.endsWith('.md') ? key : `${key}.json`);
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

  protected read(key: string): unknown {
    const path = this.locate(key);
    if (!existsSync(path)) return undefined;
    const text = readFileSync(path, 'utf8');
    if (key.endsWith('.md')) return text;
    try {
      return JSON.parse(text);
    } catch {
      throw new CrewError('STORE_CORRUPT', path);
    }
  }

  /** 先写临时文件再改名，进程中途被杀也不会留下半个文件。 */
  protected write(key: string, value: unknown): void {
    const path = this.locate(key);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(`${path}.tmp`, key.endsWith('.md') ? String(value) : `${JSON.stringify(value, null, 2)}\n`);
    renameSync(`${path}.tmp`, path);
  }

  protected remove(key: string): void {
    rmSync(this.locate(key), { force: true });
  }

  protected append(log: string, value: unknown): void {
    const path = join(this.dir, `${log}.jsonl`);
    // 上次可能只写了半行就被强杀，先补一个换行，避免新内容接在残行后面一起作废。
    const broken = existsSync(path) && !readFileSync(path, 'utf8').endsWith('\n');
    appendFileSync(path, `${broken ? '\n' : ''}${JSON.stringify(value)}\n`);
  }

  protected readLog<T>(log: string): T[] {
    const path = join(this.dir, `${log}.jsonl`);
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
}

function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}
