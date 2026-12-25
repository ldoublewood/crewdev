import { readdirSync, readFileSync } from 'node:fs';

/** 传给每个子进程的标记，值是任务目录。 */
export const TASK_MARKER = 'CREW_TASK_DIR';

/**
 * 结束上次遗留的命令。没有系统隔离时，引擎被强杀后它启动的命令不会跟着结束，会继续修改任务目录。
 * （bubblewrap 里的命令会随引擎一起结束。）
 * 只处理带有本任务标记的进程；调用前必须已取得任务锁，保证没有别的引擎在使用它们。
 * 依赖 /proc，只在 Linux 上有效，其他系统上什么也不做。
 */
export function killLeftovers(taskDir: string): number {
  if (process.platform !== 'linux') return 0;
  const marker = `${TASK_MARKER}=${taskDir}`;
  let killed = 0;
  for (const pid of readdirSync('/proc').filter(name => /^\d+$/.test(name))) {
    if (Number(pid) === process.pid) continue;
    try {
      if (!readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0').includes(marker)) continue;
      process.kill(Number(pid), 'SIGKILL');
      killed += 1;
    } catch {
      // 进程已经退出，或者属于其他用户。
    }
  }
  return killed;
}
