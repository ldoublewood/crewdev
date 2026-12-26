import { isAbsolute, relative, resolve } from 'node:path';
import { sayIn, type Language, type Say } from '../language.js';

export type CommandDecision = 'allow' | 'confirm' | 'deny';

export interface CommandVerdict {
  decision: CommandDecision;
  /** 需要确认或被禁止的原因，会显示给用户和模型。 */
  reasons: string[];
  /** 获准执行后是否放开网络。 */
  network: boolean;
}

export interface PolicyContext {
  /** 任务目录的绝对路径。 */
  root: string;
  /** 是否有系统级隔离。没有时，内联脚本也需要确认。 */
  isolated: boolean;
  /** 用户在配置里放行的命令前缀，只能跳过确认，不能解除禁止。 */
  allowPrefixes: string[];
  language?: Language;
  /** 依赖里是否已经装有这个命令。装了的话 npx 不会再下载。 */
  hasLocalBin?: (name: string) => boolean;
}

/**
 * 按命令文字分级。这一层只负责拦住明显的问题和征求用户同意，
 * 文字判断天然可以被绕过（比如在脚本里做事），真正的边界是系统隔离。
 */
export function classifyCommand(command: string, ctx: PolicyContext): CommandVerdict {
  const verdict = new VerdictBuilder(sayIn(ctx.language ?? 'zh'));
  const parsed = parseShell(command);
  if (parsed.complex) verdict.confirm(verdict.say('包含无法可靠分析的 shell 语法', 'contains shell syntax that cannot be analysed reliably'));
  if (parsed.commands.length === 0) verdict.confirm(verdict.say('没有识别出命令', 'no command recognised'));
  let cwd: string | undefined = ctx.root;
  for (const simple of parsed.commands) {
    const { words } = simple;
    for (const target of simple.writes) checkWrite(target, cwd, ctx, verdict);
    if (words[0] === 'cd') {
      cwd = words.length === 2 && isLiteral(words[1]!) && cwd ? resolve(cwd, words[1]!) : undefined;
      if (!cwd) verdict.confirm(verdict.say('无法确定要切换到哪个目录', 'cannot tell which directory it changes to'));
      else if (!inside(ctx.root, cwd)) verdict.deny(verdict.say('离开了任务目录', 'leaves the task directory'));
      continue;
    }
    classifyWords(words, cwd, ctx, verdict);
  }
  const text = command.trim();
  const prefixed = !parsed.complex && parsed.commands.length === 1 && ctx.allowPrefixes.some(p => text === p || text.startsWith(`${p} `));
  return verdict.build(prefixed);
}

/** 只读取或打印内容的命令：退出码为 0 只说明命令能运行，不能证明任何标准。 */
const PASSIVE = new Set('cd exit set wait ls cat head tail wc sort uniq cut tr nl pwd echo printf true sleep which type date basename dirname realpath stat file tree seq find mkdir touch cp mv chmod'.split(' '));

/**
 * 判断一条命令的退出码能否作为“通过”的证据。能则返回 undefined，否则返回原因。
 * `npm test | tail`、`npm test; echo done` 这类写法会用后一条命令的退出码掩盖前面的失败。
 */
export function evidenceProblem(command: string, language: Language = 'zh'): string | undefined {
  const say = sayIn(language);
  const { commands, operators, complex } = parseShell(command);
  if (complex) return say('包含无法可靠分析的 shell 语法', 'contains shell syntax that cannot be analysed reliably');
  if (operators.some(op => op !== '&&')) return say('用管道、分号、换行或 || 连接了多条命令，退出码可能掩盖失败', 'joins commands with a pipe, semicolon, newline or ||, so the exit code may hide a failure');
  const checks = commands.some(({ words }) => {
    const [head = '', ...args] = unwrap(words);
    const name = head.split('/').at(-1)!;
    if (!name || PASSIVE.has(name)) return false;
    if (name === 'git') return args[0] === 'grep' || (args[0] === 'diff' && args.some(a => a === '--exit-code' || a === '--quiet'));
    return !(args.length === 1 && /^(--version|-v|-V|--help|-h|version|help)$/.test(args[0]!));
  });
  return checks ? undefined : say('只读取或打印了内容，没有检查任何结果', 'only reads or prints content without checking anything');
}

class VerdictBuilder {
  private decision: CommandDecision = 'allow';
  private readonly reasons = new Set<string>();
  private needsNetwork = false;

  constructor(readonly say: Say) {}

  confirm(reason: string): void {
    if (this.decision === 'allow') this.decision = 'confirm';
    this.reasons.add(reason);
  }
  network(reason: string): void {
    this.needsNetwork = true;
    this.confirm(reason);
  }
  deny(reason: string): void {
    this.decision = 'deny';
    this.reasons.add(reason);
  }
  build(prefixed: boolean): CommandVerdict {
    const decision = prefixed && this.decision === 'confirm' ? 'allow' : this.decision;
    return { decision, reasons: decision === 'allow' ? [] : [...this.reasons], network: this.needsNetwork && decision !== 'deny' };
  }
}

const words = (text: string) => new Set(text.split(/\s+/));

const PRIVILEGED = words('sudo su doas pkexec runuser chroot mount umount systemctl service shutdown reboot halt poweroff mkfs fdisk useradd usermod passwd visudo crontab at nsenter unshare bwrap docker podman');
const NETWORK = words('curl wget ssh scp sftp rsync nc ncat netcat telnet ftp ping dig nslookup gh');
const SYSTEM_PACKAGES = words('apt apt-get dnf yum pacman brew snap apk');
const DELETES = words('rm rmdir unlink shred truncate');
const WRITES = words('cp mv mkdir touch ln tee chmod chown install dd');
const SAFE = words(
  'exit set wait ls cat head tail wc grep egrep fgrep rg sort uniq cut tr diff cmp comm pwd echo printf true false test [ which type date basename dirname realpath stat file tree nl jq sleep seq md5sum sha256sum ' +
    'make cmake ninja tsc eslint prettier vitest jest mocha pytest ruff mypy black flake8 gofmt rustc javac java gradle mvn sed awk',
);
const INTERPRETERS = words('node python python3 ruby perl php deno bun');
const NODE_PACKAGE_MANAGERS = words('npm pnpm yarn bun');
/** 不会安装或联网的包管理器子命令。 */
const LOCAL_SCRIPTS = words('test t run run-script start build lint typecheck check format ls list why --version -v');
/** 惯用的脚本名，包括 test:types、lint:fix 这类带后缀的写法。 */
const SCRIPT_NAME = /^(test|build|lint|check|type-?check|types|format|fmt|spec|unit|coverage)([:-][\w:.-]+)?$/;
const READ_ONLY_GIT = words('status diff log show ls-files grep blame rev-parse describe cat-file shortlog merge-base --version');
const GIT_NETWORK = words('fetch pull clone');

function classifyWords(input: string[], cwd: string | undefined, ctx: PolicyContext, v: VerdictBuilder): void {
  const list = unwrap(input);
  const [head, ...args] = list;
  if (head === undefined) return;
  if (!isLiteral(head)) return v.confirm(v.say('命令名是动态生成的', 'the command name is generated dynamically'));
  const name = head.split('/').at(-1)!;
  if (head.includes('/')) checkRead(head, cwd, ctx, v);

  if (PRIVILEGED.has(name)) return v.deny(v.say(`${name} 涉及提权或系统管理`, `${name} involves privileges or system administration`));
  // 无论最后如何分级，参数里的路径都要检查。
  if (WRITES.has(name) || DELETES.has(name)) {
    // 写入类命令的每个参数都可能是目标，包括 dd 的 of=路径。
    for (const arg of args) {
      const path = arg.startsWith('-') || name === 'dd' ? arg.split('=').slice(1).join('=') : arg;
      if (path) checkWrite(path, cwd, ctx, v);
    }
  } else if (name === 'sed' && args.some(a => /^(-[a-zA-Z]*i|--in-place)/.test(a))) {
    // 第一个普通参数是替换脚本，不是文件；用 -e 或 -f 指定脚本时则全是文件。
    const files = args.filter(a => !a.startsWith('-'));
    for (const file of args.some(a => /^-[a-zA-Z]*[ef]/.test(a)) ? files : files.slice(1)) checkWrite(file, cwd, ctx, v);
  } else {
    for (const arg of args) {
      const path = pathLike(arg);
      if (path !== undefined) checkRead(path, cwd, ctx, v);
    }
  }

  const sub = args.find(a => !a.startsWith('-')) ?? args[0] ?? '';
  if (name === 'git') return classifyGit(args, v);
  if (NETWORK.has(name)) return v.network(v.say(`${name} 需要联网`, `${name} needs the network`));
  if (SYSTEM_PACKAGES.has(name)) return v.network(v.say(`${name} 会安装系统软件`, `${name} installs system software`));
  if (DELETES.has(name)) return v.confirm(v.say('会删除文件', 'deletes files'));
  if (name === 'npx' && ctx.isolated && /^[\w.-]+$/.test(args[0] ?? '') && ctx.hasLocalBin?.(args[0]!)) return;
  if (name === 'npx' || name === 'pnpx' || name === 'bunx' || name === 'uvx') return v.network(v.say(`${name} 可能下载并运行软件包`, `${name} may download and run packages`));
  if (name === 'bun' && (sub === 'test' || /\.[cm]?[jt]sx?$/.test(sub))) return;
  if (NODE_PACKAGE_MANAGERS.has(name)) {
    if (LOCAL_SCRIPTS.has(sub) || (name !== 'npm' && SCRIPT_NAME.test(sub)) || (sub === '' && args.length > 0)) return;
    // pnpm 和 yarn 可以直接运行依赖里的命令，例如 pnpm vitest、pnpm exec tsc。
    const local = args[0] === 'exec' ? args.slice(1) : args;
    if ((name === 'pnpm' || name === 'yarn') && ctx.isolated && ctx.hasLocalBin?.(local[0] ?? '')) return;
    return v.network(v.say(`${name} ${sub || 'install'} 可能安装依赖或联网`, `${name} ${sub || 'install'} may install dependencies or use the network`));
  }
  if (/^(pip|pip3|poetry|uv|pipenv|conda|gem|bundle|composer|corepack)$/.test(name)) return v.network(v.say(`${name} 可能安装依赖或联网`, `${name} may install dependencies or use the network`));
  if (name === 'cargo') return /^(test|build|check|clippy|fmt|run|doc)$/.test(sub) ? undefined : v.network(v.say(`cargo ${sub} 可能联网`, `cargo ${sub} may use the network`));
  if (name === 'go') return /^(test|build|vet|fmt|run|list|version|env)$/.test(sub) ? undefined : v.network(v.say(`go ${sub} 可能联网`, `go ${sub} may use the network`));
  if (name === 'find') {
    return args.some(a => /^-(delete|exec|execdir|ok|okdir|fprint|fprintf|fls)/.test(a)) ? v.confirm(v.say('find 会执行命令或修改文件', 'find runs commands or changes files')) : undefined;
  }
  if (INTERPRETERS.has(name)) {
    if (/^(python3?)$/.test(name) && args[0] === '-m' && /^(pip|ensurepip|venv)$/.test(args[1] ?? '')) return v.network(v.say('会安装 Python 软件包', 'installs Python packages'));
    const inline = args.length === 0 || args.some(a => /^(-e|-c|-p|-r|--eval|--print|-)$/.test(a) || /^-[pe]{2}$/.test(a));
    return inline && !ctx.isolated ? v.confirm(v.say('没有系统隔离时，内联脚本需要确认', 'inline scripts need approval without system isolation')) : undefined;
  }
  if (WRITES.has(name) || SAFE.has(name)) return;
  // 任务目录里的可执行文件，例如 ./gradlew 或 node_modules/.bin/xxx。
  if (head.includes('/') && ctx.isolated && cwd && inside(ctx.root, resolve(cwd, head))) return;
  v.confirm(v.say(`不认识的命令：${name}`, `unknown command: ${name}`));
}

function classifyGit(args: string[], v: VerdictBuilder): void {
  const sub = args[0] ?? '';
  if (sub.startsWith('-') && sub !== '--version') return v.deny(v.say('git 全局选项可能改变仓库位置或执行其他程序', 'global git options may change the repository or run other programs'));
  if (GIT_NETWORK.has(sub)) return v.deny(v.say('不允许同步远程仓库', 'syncing with remotes is not allowed'));
  if (!READ_ONLY_GIT.has(sub)) return v.deny(v.say('提交和分支由程序管理，只能使用只读的 git 命令', 'commits and branches are managed by the program; only read-only git commands are allowed'));
  if (args.some(a => /^(--output|--ext-diff|--textconv|-O|--open-files-in-pager)/.test(a))) v.deny(v.say('这个 git 选项会写文件或执行其他程序', 'this git option writes files or runs other programs'));
}

/** 去掉前置的变量赋值和只是包一层的命令。 */
function unwrap(list: string[]): string[] {
  let rest = list;
  while (rest.length > 0) {
    const first = rest[0]!;
    if (/^[A-Za-z_]\w*=/.test(first)) rest = rest.slice(1);
    else if (first === 'time' || first === 'nohup' || first === 'command' || first === 'exec') rest = rest.slice(1);
    else if (first === 'env' && !rest[1]?.startsWith('-') && rest.length > 1) rest = rest.slice(1);
    // corepack 只是启动对应的包管理器，按后面的命令判断；首次使用时下载包管理器本身会随安装依赖一起完成。
    else if (first === 'corepack' && /^(npm|pnpm|yarn)$/.test(rest[1] ?? '')) rest = rest.slice(1);
    else if (first === 'timeout' && /^\d+[smh]?$/.test(rest[1] ?? '')) rest = rest.slice(2);
    else break;
  }
  return rest;
}

/** 参数中像路径的部分，包括 --out=/x 这种写法。相对路径里只关心可能越界的。 */
function pathLike(arg: string): string | undefined {
  const value = arg.startsWith('-') ? arg.split('=').slice(1).join('=') : arg;
  if (!value) return undefined;
  return value.startsWith('/') || value.startsWith('~') || value.split('/').includes('..') ? value : undefined;
}

function checkRead(path: string, cwd: string | undefined, ctx: PolicyContext, v: VerdictBuilder): void {
  if (path.startsWith('/usr/bin/') || path.startsWith('/bin/') || path === '/dev/null') return;
  if (path.startsWith('~') || !cwd || !inside(ctx.root, resolve(cwd, path))) v.confirm(v.say(`会访问任务目录以外的路径：${path}`, `accesses a path outside the task directory: ${path}`));
}

function checkWrite(path: string, cwd: string | undefined, ctx: PolicyContext, v: VerdictBuilder): void {
  if (/^\/dev\/(null|stdout|stderr)$/.test(path)) return;
  if (!isLiteral(path)) return v.confirm(v.say(`无法确定会写到哪里：${path}`, `cannot tell where it writes: ${path}`));
  if (path.startsWith('~') || (isAbsolute(path) && !inside(ctx.root, path))) return v.deny(v.say(`会修改任务目录以外的路径：${path}`, `modifies a path outside the task directory: ${path}`));
  if (!cwd) return v.confirm(v.say(`无法确定会写到哪里：${path}`, `cannot tell where it writes: ${path}`));
  const target = resolve(cwd, path);
  if (!inside(ctx.root, target)) return v.deny(v.say(`会修改任务目录以外的路径：${path}`, `modifies a path outside the task directory: ${path}`));
  if (relative(ctx.root, target).split('/').some(s => s.toLowerCase() === '.git')) v.deny(v.say('不允许修改 .git', 'changing .git is not allowed'));
}

function inside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel === '' || (rel !== '..' && !rel.startsWith('../') && !isAbsolute(rel));
}

/** 变量引用在解析时会保留 $，据此判断内容是否固定。 */
function isLiteral(word: string): boolean {
  return !word.includes('$');
}

interface SimpleCommand {
  words: string[];
  /** 输出重定向的目标。 */
  writes: string[];
}

/** 只解析简单的命令序列；遇到命令替换、子 shell、变量等一律标为 complex。 */
function parseShell(input: string): { commands: SimpleCommand[]; operators: string[]; complex: boolean } {
  const commands: SimpleCommand[] = [];
  /** 相邻两条命令之间的连接符。 */
  const operators: string[] = [];
  let operator = '';
  let current: SimpleCommand = { words: [], writes: [] };
  let word: string | undefined;
  let redirect: 'write' | 'read' | undefined;
  let complex = false;

  const endWord = () => {
    if (word === undefined) return;
    if (redirect === 'write') current.writes.push(word);
    else if (redirect === undefined) current.words.push(word);
    word = undefined;
    redirect = undefined;
  };
  const endCommand = () => {
    endWord();
    if (current.words.length || current.writes.length) {
      if (commands.length > 0) operators.push(operator);
      commands.push(current);
      operator = '';
    }
    current = { words: [], writes: [] };
  };

  for (let i = 0; i < input.length; i++) {
    const c = input[i]!;
    if (c === "'") {
      const end = input.indexOf("'", i + 1);
      if (end < 0) return { commands, operators, complex: true };
      // 单引号里的 $ 是普通字符，换成等宽字符避免被当成变量。
      word = (word ?? '') + input.slice(i + 1, end).replaceAll('$', '＄');
      i = end;
    } else if (c === '"') {
      word ??= '';
      for (i++; i < input.length && input[i] !== '"'; i++) {
        if (input[i] === '\\' && i + 1 < input.length) i++;
        else if (input.startsWith('$?', i)) {
          word += '0';
          i++;
          continue;
        }
        else if (input[i] === '$' || input[i] === '`') complex = true;
        word += input[i];
      }
      if (i >= input.length) return { commands, operators, complex: true };
    } else if (c === '\\') {
      if (input[i + 1] === '\n') i++;
      else word = (word ?? '') + (input[++i] ?? '');
    } else if (input.startsWith('$?', i)) {
      // 上一条命令的退出码，只可能是数字，不影响分析。
      word = (word ?? '') + '0';
      i++;
    } else if (c === '$' || c === '`') {
      complex = true;
      word = (word ?? '') + '$';
    } else if (c === '(' || c === ')' || c === '{' || c === '}') {
      // 花括号展开和子 shell 都不解析，但仍把里面的命令拆开检查。
      complex = true;
      if (c === '(' || c === ')') endCommand();
      else word = (word ?? '') + c;
    } else if (c === '#' && word === undefined) {
      while (i + 1 < input.length && input[i + 1] !== '\n') i++;
    } else if (c === '>' || c === '<') {
      if (word !== undefined && /^\d+$/.test(word)) word = undefined;
      endWord();
      if (input[i + 1] === '(' || (c === '<' && input[i + 1] === '<')) complex = true;
      if (input[i + 1] === '>' || input[i + 1] === '|') i++;
      if (input[i + 1] === '&') {
        i++;
        const fd = /^(\d+|-)/.exec(input.slice(i + 1));
        if (fd) {
          i += fd[0].length;
          continue;
        }
      }
      redirect = c === '>' ? 'write' : 'read';
    } else if (c === '&' && input[i + 1] === '>') {
      endWord();
    } else if (c === ';' || c === '|' || c === '&' || c === '\n') {
      endCommand();
      const double = (c === '&' || c === '|') && input[i + 1] === c;
      if (double) i++;
      operator ||= double ? c + c : c;
    } else if (/\s/.test(c)) {
      endWord();
    } else {
      word = (word ?? '') + c;
    }
  }
  endCommand();
  // if、for、while、eval、source 等会让后面的单词不再是简单命令。
  if (commands.some(cmd => /^(if|then|else|elif|fi|for|while|until|do|done|case|esac|function|eval|source|\.|!|sh|bash|zsh|dash|xargs|parallel|watch|script|setsid)$/.test(cmd.words[0] ?? ''))) complex = true;
  return { commands, operators, complex };
}
