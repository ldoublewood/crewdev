import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { z } from 'zod';
import { PRODUCT } from '../product.js';
import { CrewError } from '../engine/errors.js';
import { silence } from '../engine/silence.js';
import { git } from '../engine/git/repository.js';
import { commitMessage, NEVER_COMMIT, TaskRepository } from '../engine/git/task-repository.js';
import type { TaskStore, WorktreeRecord } from '../engine/store/task-store.js';
import { INLINE_OUTPUT_BYTES, quote } from './exec.js';
import { SANDBOX_ROOT, type Sandbox } from './types.js';

/**
 * 后台与沙箱交换中间文件的目录。不用 /tmp：E2B 用 root 写文件，
 * 而 Linux 禁止 root 覆盖 /tmp 里属于其他用户的文件。
 */
const EXCHANGE_DIR = '/home/node/.crew';
const MAX_FILES = 50_000;
const MAX_CHANGED_FILES = 5_000;
const MAX_FILE_BYTES = 10 * 1024 * 1024;
const MAX_TOTAL_BYTES = 50 * 1024 * 1024;
const PARALLEL_TRANSFERS = 8;
/** 一次往返最多取回的内容。 */
const BATCH_BYTES = 400_000;
const IDENTITY = ['-c', `user.name=${PRODUCT.name}`, '-c', `user.email=${PRODUCT.name}@localhost`];

/** 沙箱返回的文件清单：路径、模式、内容的 Git 编号、大小、符号链接目标。 */
const listingSchema = z.array(z.tuple([z.string(), z.enum(['100644', '100755', '120000']), z.string().regex(/^[0-9a-f]{40}$/), z.number(), z.string()])).max(MAX_FILES);

interface Entry {
  mode: string;
  sha: string;
}

/**
 * 提交历史保存在后台的可信仓库里，工作内容在沙箱里。
 *
 * 沙箱里的代码能修改沙箱里的一切，包括 .git，所以不使用那里的任何 Git 状态：
 * 每次都取回文件清单，与可信的提交比较，再把改动作为数据写进可信仓库。
 * 可信仓库没有工作目录，也从不检出文件，因此特殊的文件名、符号链接或钩子都不会在后台生效。
 */
export class SandboxRepository extends TaskRepository {
  constructor(
    private readonly store: TaskStore,
    record: WorktreeRecord,
    /** 需要文件时才启动沙箱；只查历史时不会。 */
    private readonly sandbox: () => Promise<Sandbox>,
  ) {
    super(store.id, record);
    this.gitDir = record.gitDir;
  }

  private readonly gitDir: string;
  private preparedFor = '';

  get path(): string {
    return SANDBOX_ROOT;
  }

  async isDirty(): Promise<boolean> {
    return (await this.snapshot()) !== (await this.headTree());
  }

  async trackedChanges(): Promise<string[]> {
    return this.compare('MDT');
  }

  async untrackedFiles(): Promise<string[]> {
    return this.compare('A');
  }

  async commitTask(taskId: string, title: string, summary: string): Promise<string> {
    return this.commitTree(await this.snapshot(), commitMessage(this.store.id, taskId, silence(title), silence(summary)));
  }

  async setAside(): Promise<string | undefined> {
    const tree = await this.snapshot();
    if (tree === (await this.headTree())) return undefined;
    const commit = (await this.git([...IDENTITY, 'commit-tree', tree, '-p', 'HEAD', '-m', `backup ${this.store.id}`])).trim();
    const ref = `refs/${PRODUCT.branchPrefix}/backup/${this.store.id}/${Date.now()}`;
    await this.git(['update-ref', ref, commit, '']);
    await this.discardChanges();
    return ref;
  }

  async keepOnlyNewFiles(allowed: (path: string) => boolean): Promise<{ kept: string[]; tampered: string[]; ref?: string }> {
    const [tampered, untracked] = [await this.trackedChanges(), await this.untrackedFiles()];
    const kept = untracked.filter(allowed);
    if (tampered.length === 0 && kept.length === untracked.length) return { kept, tampered };
    const ref = await this.setAside();
    if (ref) {
      const saved = await this.entries(ref);
      await this.writeEntries(kept.map(path => [path, saved.get(path)!]));
    }
    return { kept, tampered, ref };
  }

  /** 让沙箱里的文件与最近的可信提交完全一致。依赖目录保留，免得重新安装。 */
  async discardChanges(): Promise<void> {
    await this.restore('HEAD');
  }

  /** 让沙箱里的文件与可信仓库中的某个提交完全一致。 */
  async restore(commit: string): Promise<void> {
    const [wanted, current] = [await this.entries(commit), await this.list()];
    const extra = [...current.keys()].filter(path => !wanted.has(path));
    if (extra.length > 0) await this.removeFiles(extra);
    await this.writeEntries([...wanted].filter(([path, entry]) => !isSubmodule(entry) && !sameEntry(current.get(path), entry)));
  }

  /** 沙箱由后端负责销毁，提交历史保留在可信仓库。 */
  async remove(): Promise<void> {}

  protected async deleteBranch(): Promise<void> {
    await this.git(['update-ref', '-d', `refs/heads/${this.record.branch}`, this.record.base]);
  }

  protected git(args: string[], env: NodeJS.ProcessEnv = {}): Promise<string> {
    return git(this.gitDir, args, { GIT_DIR: this.gitDir, ...env });
  }

  /** 把最近的提交整体上传到新沙箱。 */
  async uploadHead(): Promise<void> {
    const sandbox = await this.sandbox();
    await sandbox.writeFile(`${EXCHANGE_DIR}/source.tar.gz`, await gitBuffer(this.gitDir, ['archive', '--format=tar.gz', 'HEAD']));
    // 里面的 .git 只是方便 agent 用 git diff 查看改动，后台不使用它。
    await this.run(
      `tar -xzf ${EXCHANGE_DIR}/source.tar.gz && rm ${EXCHANGE_DIR}/source.tar.gz && git init -q -b ${PRODUCT.branchPrefix} && git add -A -f && git ${IDENTITY.map(quote).join(' ')} commit -q --allow-empty -m start`,
    );
  }

  private async compare(filter: string): Promise<string[]> {
    return (await this.git(['diff', '--name-only', '--no-renames', '-z', `--diff-filter=${filter}`, 'HEAD', await this.snapshot()])).split('\0').filter(Boolean);
  }

  private async headTree(): Promise<string> {
    return (await this.git(['rev-parse', 'HEAD^{tree}'])).trim();
  }

  private async commitTree(tree: string, message: string): Promise<string> {
    const head = await this.head();
    const commit = (await this.git([...IDENTITY, 'commit-tree', tree, '-p', head, '-m', message])).trim();
    // 带上旧值：如果有别的进程已经移动了分支就失败，不会覆盖。
    await this.git(['update-ref', 'HEAD', commit, head]);
    return commit;
  }

  /** 把沙箱里当前的文件写成可信仓库里的一棵树，返回它的编号。不改变分支。 */
  private async snapshot(): Promise<string> {
    const [head, current] = [await this.entries('HEAD'), await this.list()];
    const changed = [...current].filter(([path, entry]) => !sameEntry(head.get(path), entry));
    const deleted = [...head].filter(([path, entry]) => !current.has(path) && !isSubmodule(entry)).map(([path]) => path);
    if (changed.length === 0 && deleted.length === 0) return this.headTree();
    if (changed.length > MAX_CHANGED_FILES) throw tooLarge(`改动的文件超过 ${MAX_CHANGED_FILES} 个`);
    if (changed.reduce((sum, [, entry]) => sum + entry.size, 0) > MAX_TOTAL_BYTES) throw tooLarge('改动的总大小超过 50 MB');
    const large = changed.find(([, entry]) => entry.size > MAX_FILE_BYTES);
    if (large) throw tooLarge(`${large[0]} 超过 10 MB`);

    const sandbox = await this.sandbox();
    const lines = deleted.map(path => `0 ${'0'.repeat(40)}\t${path}\0`);
    const contents = await this.readFiles(sandbox, changed.filter(([, { mode }]) => mode !== '120000').map(([path, { size }]) => ({ path, size })));
    await inParallel(changed, async ([path, { mode, link }]) => {
      const content = mode === '120000' ? Buffer.from(link) : contents.get(path)!;
      // 大小以实际取回的内容为准，清单可能是假的。
      if (content.length > MAX_FILE_BYTES) throw tooLarge(`${path} 超过 10 MB`);
      const sha = (await gitBuffer(this.gitDir, ['hash-object', '-w', '--stdin'], content)).toString().trim();
      lines.push(`${mode} ${sha}\t${path}\0`);
    });
    const index = { GIT_INDEX_FILE: join(this.store.dir, `snapshot-index-${process.pid}`) };
    await this.git(['read-tree', 'HEAD'], index);
    await gitBuffer(this.gitDir, ['update-index', '-z', '--index-info'], Buffer.from(lines.join('')), index);
    return (await this.git(['write-tree'], index)).trim();
  }

  private async entries(commit: string): Promise<Map<string, Entry>> {
    const found = new Map<string, Entry>();
    for (const line of (await this.git(['ls-tree', '-r', '-z', commit])).split('\0').filter(Boolean)) {
      const [meta, path] = [line.slice(0, line.indexOf('\t')), line.slice(line.indexOf('\t') + 1)];
      const [mode, , sha] = meta.split(' ');
      found.set(path, { mode: mode!, sha: sha! });
    }
    return found;
  }

  /** 沙箱里当前的文件，不含依赖、缓存和 .gitignore 忽略的内容。 */
  private async list(): Promise<Map<string, Entry & { size: number; link: string }>> {
    const sandbox = await this.sandbox();
    await this.prepare(sandbox);
    const { exitCode, stdout, stderr } = await sandbox.exec(`node ${EXCHANGE_DIR}/list.cjs`, { timeoutMs: 120_000 });
    if (exitCode !== 0) throw sandboxFailed(stderr, exitCode);
    // 清单太长时脚本会改为写进文件。
    const listing = listingSchema.safeParse(parseJson(stdout === 'FILE' ? await sandbox.readFile(`${EXCHANGE_DIR}/list.json`) : Buffer.from(stdout)));
    if (!listing.success) throw new CrewError('GIT_FAILED', '沙箱返回的文件清单格式不正确');
    const found = new Map<string, Entry & { size: number; link: string }>();
    for (const [path, mode, sha, size, link] of listing.data) {
      if (!isSafePath(path)) throw new CrewError('GIT_FAILED', `不安全的文件路径：${JSON.stringify(path)}`);
      found.set(path, { mode, sha, size, link });
    }
    return found;
  }

  /** 上传清单脚本和已提交的文件名。提交没有变化时不重复上传。 */
  private async prepare(sandbox: Sandbox): Promise<void> {
    const key = `${sandbox.id}:${await this.head()}`;
    if (this.preparedFor === key) return;
    const known = [...(await this.entries('HEAD'))].filter(([, entry]) => !isSubmodule(entry)).map(([path]) => path);
    await sandbox.writeFile(`${EXCHANGE_DIR}/list.cjs`, Buffer.from(`const known = ${JSON.stringify(known)};\n${LIST_SCRIPT}`));
    this.preparedFor = key;
  }

  /** 小文件合并成一次往返，大文件逐个读取。 */
  private async readFiles(sandbox: Sandbox, files: { path: string; size: number }[]): Promise<Map<string, Buffer>> {
    const found = new Map<string, Buffer>();
    const batches: string[][] = [];
    let room = 0;
    for (const { path, size } of files.filter(f => f.size <= BATCH_BYTES)) {
      if (size + path.length > room || batches.at(-1)!.length >= 200) {
        batches.push([]);
        room = BATCH_BYTES;
      }
      batches.at(-1)!.push(path);
      room -= size + path.length;
    }
    await inParallel(batches, async paths => {
      const script = `process.stdout.write(JSON.stringify(process.argv.slice(1).map(p=>require("fs").readFileSync(p).toString("base64"))))`;
      const { exitCode, stdout, stderr } = await sandbox.exec(`node -e ${quote(script)} -- ${paths.map(path => quote(`./${path}`)).join(' ')}`, { timeoutMs: 60_000 });
      const contents = z.array(z.string()).length(paths.length).safeParse(parseJson(Buffer.from(stdout)));
      if (exitCode !== 0 || !contents.success) throw sandboxFailed(stderr, exitCode);
      paths.forEach((path, i) => found.set(path, Buffer.from(contents.data[i]!, 'base64')));
    });
    await inParallel(files.filter(f => !found.has(f.path)), async ({ path }) => void found.set(path, await sandbox.readFile(path)));
    return found;
  }

  private async writeEntries(entries: [string, Entry][]): Promise<void> {
    if (entries.length === 0) return;
    const files: [string, string, string][] = [];
    await inParallel(entries, async ([path, { mode, sha }]) => void files.push([path, mode, (await gitBuffer(this.gitDir, ['cat-file', 'blob', sha])).toString('base64')]));
    await (await this.sandbox()).writeFile(`${EXCHANGE_DIR}/write.json`, Buffer.from(JSON.stringify(files)));
    await this.run(`node -e ${quote(WRITE_SCRIPT)}`);
  }

  private async removeFiles(paths: string[]): Promise<void> {
    await (await this.sandbox()).writeFile(`${EXCHANGE_DIR}/remove`, Buffer.from(paths.map(path => `./${path}\0`).join('')));
    await this.run(`xargs -0 rm -rf -- < ${EXCHANGE_DIR}/remove && find . -mindepth 1 -type d -empty -not -path "./.git/*" -not -path "*/node_modules/*" -delete`);
  }

  private async run(command: string): Promise<void> {
    const { exitCode, stderr } = await (await this.sandbox()).exec(command, { timeoutMs: 120_000 });
    if (exitCode !== 0) throw sandboxFailed(stderr, exitCode);
  }
}

function sandboxFailed(stderr: string, exitCode: number): CrewError {
  return new CrewError('GIT_FAILED', `沙箱：${stderr.trim().slice(-500) || `退出码 ${exitCode}`}`);
}

/**
 * 在沙箱里列出文件。使用全新的临时 Git 目录，不受任务目录里 .git 的配置影响。
 * 已提交过的文件即使符合 .gitignore 也要列出，否则会被误认为删除。
 */
const LIST_SCRIPT = `
const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const dir = fs.mkdtempSync('/tmp/crew-git-');
const env = { PATH: '/usr/local/bin:/usr/bin:/bin', HOME: dir, GIT_DIR: dir, GIT_WORK_TREE: '${SANDBOX_ROOT}', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };
const git = args => execFileSync('git', args, { env, cwd: '${SANDBOX_ROOT}', maxBuffer: 1 << 28 }).toString();
git(['init', '-q']);
const excludes = ${JSON.stringify(NEVER_COMMIT.map(name => `:(exclude,glob)**/${name}/**`))};
const others = git(['ls-files', '-z', '--others', '--exclude-standard', '--', '.', ...excludes]).split('\\0').filter(p => p && !p.endsWith('/'));
const result = [];
for (const path of new Set([...known, ...others])) {
  const stat = fs.lstatSync(path, { throwIfNoEntry: false });
  if (!stat || !(stat.isFile() || stat.isSymbolicLink())) continue;
  const link = stat.isSymbolicLink() ? fs.readlinkSync(path) : '';
  const content = stat.isSymbolicLink() ? Buffer.from(link) : fs.readFileSync(path);
  const mode = stat.isSymbolicLink() ? '120000' : stat.mode & 0o100 ? '100755' : '100644';
  result.push([path, mode, createHash('sha1').update('blob ' + content.length + '\\0').update(content).digest('hex'), content.length, link]);
}
fs.rmSync(dir, { recursive: true, force: true });
const output = JSON.stringify(result);
if (output.length < ${INLINE_OUTPUT_BYTES}) process.stdout.write(output);
else {
  fs.writeFileSync('${EXCHANGE_DIR}/list.json', output);
  process.stdout.write('FILE');
}
`;

/** 按可信仓库的内容写文件。先删除原有的，避免沿着符号链接写到别处。 */
const WRITE_SCRIPT = `
const fs = require("node:fs"), path = require("node:path");
for (const [name, mode, content] of JSON.parse(fs.readFileSync("${EXCHANGE_DIR}/write.json", "utf8"))) {
  const target = path.join("${SANDBOX_ROOT}", name), data = Buffer.from(content, "base64");
  fs.rmSync(target, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(target), { recursive: true });
  if (mode === "120000") fs.symlinkSync(data.toString(), target);
  else {
    fs.writeFileSync(target, data);
    fs.chmodSync(target, mode === "100755" ? 0o755 : 0o644);
  }
}
`;

function isSafePath(path: string): boolean {
  if (path === '' || path.length > 1000 || path.startsWith('/') || /[\0\n]/.test(path)) return false;
  return path.split('/').every(part => part !== '' && part !== '.' && part !== '..' && part.toLowerCase() !== '.git');
}

function isSubmodule(entry: Entry): boolean {
  return entry.mode === '160000';
}

function sameEntry(a: Entry | undefined, b: Entry): boolean {
  return a !== undefined && a.sha === b.sha && a.mode === b.mode;
}

function tooLarge(reason: string): CrewError {
  return new CrewError('GIT_FAILED', `任务的改动过大：${reason}`);
}

function parseJson(content: Buffer): unknown {
  try {
    return JSON.parse(content.toString());
  } catch {
    return undefined;
  }
}

async function inParallel<T>(items: T[], work: (item: T) => Promise<void>): Promise<void> {
  const queue = [...items];
  await Promise.all(
    Array.from({ length: Math.min(PARALLEL_TRANSFERS, queue.length) }, async () => {
      for (let item = queue.shift(); item !== undefined; item = queue.shift()) await work(item);
    }),
  );
}

/** 输入或输出是二进制内容的 git 命令。 */
export function gitBuffer(gitDir: string, args: string[], input?: Buffer, env: NodeJS.ProcessEnv = {}): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = execFile('git', args, { cwd: gitDir, env: { ...process.env, GIT_DIR: gitDir, ...env }, encoding: 'buffer', maxBuffer: 512 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) reject(new CrewError('GIT_FAILED', `git ${args[0]}: ${stderr.toString().trim() || error.message}`));
      else resolve(stdout);
    });
    child.stdin?.on('error', () => undefined);
    child.stdin?.end(input);
  });
}
