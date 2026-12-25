// 用隐藏检查验证一个目录：node run-check.mjs <任务目录> <代码目录>
import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const [task, dir] = process.argv.slice(2).map(p => resolve(p));
const load = file => import(pathToFileURL(join(dir, file)).href);
const results = {};
try {
  const { default: define } = await import(pathToFileURL(join(task, 'check.mjs')).href);
  for (const [name, check] of Object.entries(await define(load, assert, dir))) {
    try {
      await check();
      results[name] = true;
    } catch (error) {
      results[name] = String(error.message).split('\n')[0];
    }
  }
} catch (error) {
  results['代码能够加载'] = error.message;
}
console.log(JSON.stringify(results));
process.exitCode = Object.values(results).every(r => r === true) ? 0 : 1;
