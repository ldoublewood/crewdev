import { afterAll, expect, it } from 'vitest';
import { destroyAll, shortLivedE2B as e2b } from './providers.js';

const labels = { 'crew.task': `refresh-${process.pid}` };
afterAll(async () => {
  if (e2b) await destroyAll(e2b, labels);
});

/** 用很短的上限代替真实的 1 小时。 */
it.skipIf(!e2b)('接近连续运行上限时自动暂停再恢复：文件和联网状态保留，正在运行的命令不受影响', async () => {
  const sandbox = await e2b!.create({ labels });
  await sandbox.exec('echo 1 > kept.txt; nohup sleep 300 >/dev/null 2>&1 &', { timeoutMs: 5000 });
  const running = () => sandbox.exec('pgrep -f "^sleep 300" | wc -l', { timeoutMs: 5000 });
  expect((await running()).stdout.trim()).toBe('1');
  await sandbox.setNetwork('packages');
  // 有命令在运行时不会暂停
  const long = sandbox.exec('sleep 12; echo done', { timeoutMs: 20_000 });
  await new Promise(done => setTimeout(done, 1000));
  const parallel = await sandbox.exec('cat kept.txt', { timeoutMs: 60_000 });
  expect(parallel.stdout.trim()).toBe('1');
  expect((await long).stdout.trim()).toBe('done');
  // 空闲后，下一条可能超过上限的命令会先触发暂停和恢复
  const after = await sandbox.exec('cat kept.txt; pgrep -f "^sleep 300" | wc -l; curl -s -o /dev/null -w "%{http_code}" https://registry.npmjs.org/is-odd', { timeoutMs: 40_000 });
  expect(after.stdout.trim().split('\n')).toEqual(['1', '0', '200']);
}, 90_000);
