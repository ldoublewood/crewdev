#!/usr/bin/env node
import { loadConfig } from './config.js';
import { startServer, stopOnSignal } from './start.js';

/** 用法：server [all|api|worker]。 */
const role = process.argv[2] ?? 'all';
if (role !== 'all' && role !== 'api' && role !== 'worker') {
  console.error('用法：server [all|api|worker]');
  process.exit(2);
}
process.umask(0o077);
const { stop } = await startServer(loadConfig(), { role });
stopOnSignal(stop);
