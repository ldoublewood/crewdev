import type { Role } from '../config/config.js';
import type { ApprovalAnswer, ApprovalRequest } from '../approvals.js';
import type { EngineEventBody } from '../events.js';
import type { CommandRecord, TaskStore } from '../store/task-store.js';
import { classifyCommand, evidenceProblem } from './command-policy.js';
import { sayIn, type Language } from '../language.js';
import type { ExecutionEnvironment } from './environment.js';

const MODEL_OUTPUT_CHARS = 12_000;
const LOG_OUTPUT_CHARS = 64_000;
/** 联网的命令通常是安装依赖，网络慢时要给够时间。 */
const MIN_NETWORK_TIMEOUT_MS = 15 * 60_000;

export interface CommandRunnerOptions {
  env: ExecutionEnvironment;
  store: TaskStore;
  allowPrefixes: string[];
  language: Language;
  timeoutMs: number;
  signal: AbortSignal;
  /** 当前提交，记进日志，用来说明命令是针对哪一版代码运行的。 */
  currentCommit: () => Promise<string>;
  requestApproval: (request: Omit<ApprovalRequest, 'approvalId'>) => Promise<ApprovalAnswer>;
  /** 验证结束后会被还原的新文件。测试员的命令依赖它们时，程序复核一定失败。 */
  temporaryFiles: () => Promise<string[]>;
  emit: (event: EngineEventBody) => void;
  /** 去掉文本中的密钥。 */
  redact: (text: string) => string;
}

/** 命令的唯一入口：分级、征求同意、执行、记日志。任何角色都不能绕过它。 */
export class CommandRunner {
  private queue: Promise<unknown> = Promise.resolve();
  /** 当前验证轮次，写进测试员的执行记录。 */
  round = 0;

  constructor(private readonly options: CommandRunnerOptions) {}

  /** 返回给模型看的文字。命令逐条执行，避免同一轮里的多个命令互相影响。 */
  async run(role: Role, command: string, timeoutSeconds?: number): Promise<string> {
    return (await this.enqueue(() => this.execute(role, command, { timeoutSeconds }))).message;
  }

  /** 由程序重新执行测试员执行过的命令。权限规则不变，需要确认的仍会询问用户。 */
  async recheck(original: CommandRecord): Promise<CommandRecord> {
    return (await this.enqueue(() => this.execute('tester', original.command, { recheckOf: original.id }))).record;
  }

  private enqueue<T>(work: () => Promise<T>): Promise<T> {
    const next = this.queue.then(work);
    this.queue = next.catch(() => undefined);
    return next;
  }

  /** 删除文件也需要用户同意，走同一套确认和记录。 */
  async approveDelete(role: Role, path: string): Promise<string | undefined> {
    const answer = await this.approve(role, 'delete', `delete ${path}`, [sayIn(this.options.language)('会删除文件', 'deletes files')], { network: false });
    return answer.allowed ? undefined : answer.message;
  }

  private async execute(role: Role, command: string, options: { timeoutSeconds?: number; recheckOf?: string }): Promise<{ record: CommandRecord; message: string }> {
    const { timeoutSeconds, recheckOf } = options;
    const { env, store, signal, emit, redact } = this.options;
    signal.throwIfAborted();
    const installed = await env.installedCommands();
    const verdict = classifyCommand(command, { root: env.root, isolated: env.isolation !== 'none', allowPrefixes: this.options.allowPrefixes, language: this.options.language, hasLocalBin: name => installed.has(name) });
    const base = {
      role,
      command: redact(command),
      reasons: verdict.reasons,
      startedAt: new Date().toISOString(),
      commit: await this.options.currentCommit(),
      ...(role === 'tester' ? { round: this.round } : {}),
      ...(recheckOf ? { recheckOf } : {}),
    };

    if (verdict.decision === 'deny') {
      const record = store.appendCommand({ ...base, outcome: 'denied' });
      emit({ type: 'command_blocked', role, commandId: record.id, command: record.command, reasons: verdict.reasons });
      return { record, message: `命令被禁止，没有执行：${verdict.reasons.join('；')}。请换一种做法。` };
    }
    if (verdict.decision === 'confirm') {
      const answer = await this.approve(role, 'command', command, verdict.reasons, { network: verdict.network, timeoutSeconds, recheckOf });
      if (!answer.allowed) {
        const record = store.appendCommand({ ...base, outcome: 'rejected' });
        emit({ type: 'command_blocked', role, commandId: record.id, command: record.command, reasons: [sayIn(this.options.language)('用户没有同意', 'not approved by the user')] });
        return { record, message: answer.message };
      }
    }

    emit({ type: 'command_started', role, command: base.command });
    const limit = verdict.network ? Math.max(this.options.timeoutMs, MIN_NETWORK_TIMEOUT_MS) : this.options.timeoutMs;
    // 安装依赖时忽略模型自己定的时限，它不了解用户的网速。
    const timeoutMs = Math.min(timeoutSeconds && !verdict.network ? timeoutSeconds * 1000 : Infinity, limit);
    const result = await env.run(command, { timeoutMs, network: verdict.network, signal });
    // 被 Ctrl+C 打断的命令没有真实的结果，不能当成执行记录。
    signal.throwIfAborted();
    const [stdout, stderr] = [redact(result.stdout), redact(result.stderr)];
    const record: CommandRecord = store.appendCommand({
      ...base,
      outcome: 'executed',
      exitCode: result.exitCode,
      timedOut: result.timedOut,
      durationMs: result.durationMs,
      stdout: shorten(stdout, LOG_OUTPUT_CHARS),
      stderr: shorten(stderr, LOG_OUTPUT_CHARS),
    });
    emit({ type: 'command_finished', role, commandId: record.id, command: record.command, exitCode: result.exitCode, durationMs: result.durationMs });
    const weak = role === 'tester' && result.exitCode === 0 ? evidenceProblem(command) : undefined;
    const temporary = role === 'tester' && !recheckOf ? (await this.options.temporaryFiles()).filter(path => command.includes(path)) : [];
    const message = [
      `执行日志编号：${record.id}`,
      `退出码：${result.exitCode}${result.timedOut ? '（超时，已被终止）' : ''}`,
      stdout && `标准输出：\n${shorten(stdout, MODEL_OUTPUT_CHARS)}`,
      stderr && `标准错误：\n${shorten(stderr, MODEL_OUTPUT_CHARS)}`,
      weak && `注意：这条命令不能作为“通过”的证据：${weak}。`,
      temporary.length > 0 &&
        `注意：${temporary.join('、')} 不是测试文件，验证后会被还原，程序重新执行时会找不到它，所以依赖它的命令不能作为证据。请把检查放进测试目录或按测试文件命名（如 xxx.test.js、test_xxx.py），再重新执行。`,
    ]
      .filter(Boolean)
      .join('\n');
    return { record, message };
  }

  private async approve(role: Role, kind: ApprovalRequest['kind'], command: string, reasons: string[], details: Pick<ApprovalRequest, 'network' | 'timeoutSeconds' | 'recheckOf'>): Promise<{ allowed: true } | { allowed: false; message: string }> {
    const { store } = this.options;
    if (store.isApproved(command)) return { allowed: true };
    const answer = await this.options.requestApproval({ role, kind, command, reasons, ...details });
    if (answer.decision === 'deny') {
      return { allowed: false, message: `用户没有同意，没有执行。${answer.feedback ? `用户说：${answer.feedback}` : '请换一种做法。'}` };
    }
    if (answer.decision === 'always') store.rememberApproval(command);
    return { allowed: true };
  }
}

/** 保留开头和结尾，错误信息通常在结尾。 */
function shorten(text: string, max: number): string {
  if (text.length <= max) return text;
  const head = Math.floor(max / 4);
  return `${text.slice(0, head)}\n……省略 ${text.length - max} 个字符……\n${text.slice(text.length - (max - head))}`;
}
