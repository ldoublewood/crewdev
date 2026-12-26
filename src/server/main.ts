#!/usr/bin/env node
import { loadConfig } from './config.js';
import { assertDockerIsReachable, prepareEnvironment } from './prepare.js';
import { startServer, stopOnSignal } from './start.js';

/** 用法：server [all|api|worker]。 */
const role = process.argv[2] ?? 'all';
if (role !== 'all' && role !== 'api' && role !== 'worker') {
  console.error('用法：server [all|api|worker]');
  process.exit(2);
}
process.umask(0o077);
// 还没有启动完成时，收到停止信号可以直接退出。
const quit = () => process.exit(0);
process.on('SIGTERM', quit).on('SIGINT', quit);
try {
  assertDockerIsReachable(process.env);
  if (process.env['CREW_MODE'] === 'demo') {
    // 只在演示时才加载演示代码，正式后台不会用到它。
    await import(new URL('../demo/main.js', import.meta.url).href);
  } else {
    const config = loadConfig(await prepareEnvironment(process.env, message => console.error(message)));
    const { stop } = await startServer(config, { role });
    stopOnSignal(stop);
  }
  process.off('SIGTERM', quit).off('SIGINT', quit);
} catch (error) {
  // 配置错误要让人看懂，不需要显示代码位置。
  console.error(`\n没有启动：${(error as Error).message}\n`);
  process.exit(1);
}
