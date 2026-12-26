import type { ExecOptions, ExecResult } from './types.js';

/** 每个输出流最多保留的字节数，保留末尾。 */
export const MAX_OUTPUT_BYTES = 1024 * 1024;

/**
 * 在沙箱内部计时。只在外面计时不够：断开连接后，沙箱里的命令还会继续运行。
 * 超时先请求退出，5 秒后强制结束。
 */
export function withTimeout(timeoutMs: number): string[] {
  return ['timeout', '--kill-after=5', `${Math.max(1, Math.ceil(timeoutMs / 1000))}`, 'bash', '-c'];
}

export function toResult(exitCode: number, stdout: string, stderr: string, startedAt: number, { timeoutMs }: ExecOptions): ExecResult {
  // timeout 用 124 表示超时，强制结束时是 137。命令自己也可能返回这些值，所以同时看时间。
  const timedOut = (exitCode === 124 || exitCode === 137) && Date.now() - startedAt >= timeoutMs - 500;
  return { exitCode: timedOut ? 124 : exitCode, stdout, stderr, timedOut };
}

/** 能直接放进一条命令里的内容大小。Linux 限制单个参数不超过 128 KB，base64 会变大三分之一。 */
export const INLINE_BYTES = 80_000;
/** 能直接从命令输出取回的内容大小。 */
export const INLINE_OUTPUT_BYTES = 700_000;

/** 单引号包裹，用于把不可信的路径放进 shell 命令。 */
export function quote(text: string): string {
  return `'${text.replaceAll("'", `'\\''`)}'`;
}
