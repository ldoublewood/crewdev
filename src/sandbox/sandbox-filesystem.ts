import { posix } from 'node:path';
import { DirectoryNotFoundError, FileExistsError, FileNotFoundError, MastraFilesystem, WorkspaceReadOnlyError } from '@mastra/core/workspace';
import type { CopyOptions, FileContent, FileEntry, FileStat, FilesystemGrepOptions, FilesystemGrepResult, ListOptions, ProviderStatus, ReadOptions, RemoveOptions, WriteOptions } from '@mastra/core/workspace';
import { quote } from './exec.js';
import { SANDBOX_ROOT, type Sandbox } from './types.js';

const TIMEOUT_MS = 60_000;

/**
 * 让 agent 的文件工具操作沙箱里的文件。
 * 沙箱本身就是边界，这里的检查是为了约束角色权限，例如测试员只能写测试文件；
 * 即使被绕过，后台取回改动时还会再检查一次。
 */
export class SandboxFilesystem extends MastraFilesystem {
  readonly id: string;
  readonly name = 'SandboxFilesystem';
  readonly provider = 'crew-sandbox';
  status: ProviderStatus = 'ready';

  constructor(
    private readonly sandbox: Sandbox,
    readonly readOnly: boolean,
    private readonly allowPath: (path: string) => boolean = () => true,
  ) {
    super({ name: 'SandboxFilesystem' });
    this.id = `sandbox-${sandbox.id}`;
  }

  getInstructions(): string {
    return `文件位于 ${SANDBOX_ROOT}，请使用相对路径。`;
  }

  async readFile(path: string, options?: ReadOptions): Promise<string | Buffer> {
    const target = this.locate(path);
    await this.requireType(path, target, 'file');
    const content = await this.sandbox.readFile(target);
    return options?.encoding ? content.toString(options.encoding) : content;
  }

  async writeFile(path: string, content: FileContent, options?: WriteOptions): Promise<void> {
    const target = await this.writable(path);
    if (options?.overwrite === false && (await this.exists(path))) throw new FileExistsError(path);
    await this.sandbox.writeFile(target, toBuffer(content));
  }

  async appendFile(path: string, content: FileContent): Promise<void> {
    const target = await this.writable(path);
    const existing = (await this.exists(path)) ? await this.sandbox.readFile(target) : Buffer.alloc(0);
    await this.sandbox.writeFile(target, Buffer.concat([existing, toBuffer(content)]));
  }

  async deleteFile(path: string, options?: RemoveOptions): Promise<void> {
    const target = await this.writable(path, true);
    if (!options?.force) await this.requireType(path, target, 'file');
    await this.run(`rm -f -- ${quote(target)}`);
  }

  async copyFile(from: string, to: string, options?: CopyOptions): Promise<void> {
    const target = await this.writable(to);
    if (options?.overwrite === false && (await this.exists(to))) throw new FileExistsError(to);
    await this.run(`mkdir -p -- ${quote(posix.dirname(target))} && cp ${options?.recursive ? '-r ' : ''}-- ${quote(this.locate(from))} ${quote(target)}`);
  }

  async moveFile(from: string, to: string, options?: CopyOptions): Promise<void> {
    const [source, target] = [await this.writable(from, true), await this.writable(to)];
    if (options?.overwrite === false && (await this.exists(to))) throw new FileExistsError(to);
    await this.run(`mkdir -p -- ${quote(posix.dirname(target))} && mv -f -- ${quote(source)} ${quote(target)}`);
  }

  async mkdir(path: string): Promise<void> {
    await this.run(`mkdir -p -- ${quote(await this.writable(path, false, false))}`);
  }

  async rmdir(path: string, options?: RemoveOptions): Promise<void> {
    const target = await this.writable(path, true);
    await this.run(options?.recursive ? `rm -rf -- ${quote(target)}` : `rmdir -- ${quote(target)}`);
  }

  async readdir(path: string, options?: ListOptions): Promise<FileEntry[]> {
    const target = this.locate(path);
    await this.requireType(path, target, 'directory');
    const depth = options?.recursive ? (options.maxDepth ?? 100) : 1;
    const { stdout } = await this.run(`find ${quote(target)} -mindepth 1 -maxdepth ${Math.trunc(depth)} -printf '%Y\\t%s\\t%l\\t%P\\0'`);
    const extensions = options?.extension === undefined ? undefined : [options.extension].flat().map(e => (e.startsWith('.') ? e : `.${e}`));
    return stdout.split('\0').filter(Boolean).flatMap((line): FileEntry[] => {
      const [kind, size, link, ...name] = line.split('\t');
      const entry: FileEntry = { name: name.join('\t'), type: kind === 'd' ? 'directory' : 'file', size: Number(size), ...(link ? { isSymlink: true, symlinkTarget: link } : {}) };
      return entry.type === 'file' && extensions && !extensions.includes(posix.extname(entry.name)) ? [] : [entry];
    });
  }

  async exists(path: string): Promise<boolean> {
    return (await this.sandbox.exec(`test -e ${quote(this.locate(path))}`, { timeoutMs: TIMEOUT_MS })).exitCode === 0;
  }

  async stat(path: string): Promise<FileStat> {
    const target = this.locate(path);
    const { exitCode, stdout } = await this.sandbox.exec(`stat -L -c '%F|%s|%W|%Y' -- ${quote(target)}`, { timeoutMs: TIMEOUT_MS });
    if (exitCode !== 0) throw new FileNotFoundError(path);
    const [kind, size, created, modified] = stdout.trim().split('|');
    const date = (seconds: string | undefined) => new Date(Number(seconds) * 1000);
    return { name: posix.basename(target), path: posix.relative(SANDBOX_ROOT, target) || '.', type: kind === 'directory' ? 'directory' : 'file', size: Number(size), createdAt: date(created), modifiedAt: date(modified) };
  }

  /** 在沙箱里直接搜索，避免把每个文件都传回后台。 */
  async grep(options: FilesystemGrepOptions): Promise<FilesystemGrepResult[]> {
    const flags = ['--json', '--max-columns=2000', ...(options.caseSensitive ? [] : ['--ignore-case']), ...(options.includeHidden ? ['--hidden'] : []), ...(options.maxCountPerFile ? [`--max-count=${Math.trunc(options.maxCountPerFile)}`] : []), ...(options.contextLines ? [`--context=${Math.trunc(options.contextLines)}`] : [])];
    const target = this.locate(options.path);
    const { exitCode, stdout, stderr } = await this.sandbox.exec(`rg ${flags.join(' ')} --glob '!.git' --regexp ${quote(options.pattern)} -- ${quote(target)}`, { timeoutMs: TIMEOUT_MS });
    if (exitCode > 1) throw new Error(stderr.trim() || '搜索失败');
    return parseMatches(stdout, options.maxTotalMatches ?? Infinity);
  }

  private async run(command: string) {
    const result = await this.sandbox.exec(command, { timeoutMs: TIMEOUT_MS });
    if (result.exitCode !== 0) throw new Error(result.stderr.trim() || `退出码 ${result.exitCode}`);
    return result;
  }

  private locate(path: string): string {
    // 模型有时把 / 当成任务目录，按相对路径理解；已经带上任务目录的绝对路径保持不变。
    const absolute = path === SANDBOX_ROOT || path.startsWith(`${SANDBOX_ROOT}/`) ? path : `${SANDBOX_ROOT}/${path}`;
    const target = posix.normalize(absolute);
    if (target !== SANDBOX_ROOT && !target.startsWith(`${SANDBOX_ROOT}/`)) throw new Error(`路径在任务目录之外：${path}`);
    return target.length > 1 && target.endsWith('/') ? target.slice(0, -1) : target;
  }

  private async writable(path: string, removes = false, checkAllowed = true): Promise<string> {
    if (this.readOnly) throw new WorkspaceReadOnlyError(`write ${path}`);
    const literal = this.locate(path);
    // 字面路径和解析符号链接之后的路径都要检查。
    const { stdout } = await this.run(`realpath -m -z -- ${quote(literal)}`);
    for (const target of [literal, stdout.replace(/\0$/, '')]) {
      const relative = posix.relative(SANDBOX_ROOT, target);
      if (relative.startsWith('..')) throw new Error(`路径在任务目录之外：${path}`);
      if (relative.split('/').some(part => part.toLowerCase() === '.git')) throw new Error(`不允许修改 .git：${path}`);
      if (checkAllowed && !this.allowPath(relative)) throw new Error(`没有权限修改这个文件：${path}`);
      if (removes && relative === '') throw new Error('不允许删除或移动任务目录本身');
    }
    return literal;
  }

  private async requireType(path: string, target: string, type: 'file' | 'directory'): Promise<void> {
    const { exitCode } = await this.sandbox.exec(`test -${type === 'file' ? 'f' : 'd'} ${quote(target)}`, { timeoutMs: TIMEOUT_MS });
    if (exitCode !== 0) throw type === 'file' ? new FileNotFoundError(path) : new DirectoryNotFoundError(path);
  }
}

function toBuffer(content: FileContent): Buffer {
  return typeof content === 'string' ? Buffer.from(content) : Buffer.from(content);
}

/** 解析 ripgrep 的 JSON 输出。它的列号按字节计算，要换算成字符位置。 */
function parseMatches(output: string, limit: number): FilesystemGrepResult[] {
  type Line = { type: string; data: { path: { text?: string }; lines: { text?: string }; line_number: number; submatches: { start: number }[] } };
  const files = new Map<string, FilesystemGrepResult>();
  let before: string[] = [];
  let total = 0;
  for (const raw of output.split('\n').filter(Boolean)) {
    let line: Line;
    try {
      line = JSON.parse(raw) as Line;
    } catch {
      continue; // 输出过长时开头可能被截断
    }
    const path = line.data?.path?.text;
    if (path === undefined || (line.type !== 'match' && line.type !== 'context')) {
      before = [];
      continue;
    }
    const text = (line.data.lines.text ?? '').replace(/\r?\n$/, '');
    const relative = posix.relative(SANDBOX_ROOT, path);
    const file = files.get(relative) ?? { path: relative, matches: [] };
    if (line.type === 'context') {
      const last = file.matches.at(-1);
      if (last && line.data.line_number > last.line) (last.after ??= []).push(text);
      before.push(text);
      continue;
    }
    if (total >= limit) break;
    total += 1;
    const column = Buffer.from(text).subarray(0, line.data.submatches[0]?.start ?? 0).toString().length;
    file.matches.push({ line: line.data.line_number, column, text, ...(before.length ? { before } : {}) });
    before = [];
    files.set(relative, file);
  }
  return [...files.values()];
}
