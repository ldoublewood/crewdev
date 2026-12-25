import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export default async (_load, assert, dir) => {
  const session = initial => {
    const file = join(mkdtempSync(join(tmpdir(), 'todo-')), 'todos.json');
    if (initial) writeFileSync(file, JSON.stringify(initial));
    const run = (...args) => {
      const r = spawnSync(process.execPath, [join(dir, 'cli.js'), ...args], { env: { ...process.env, TODO_FILE: file }, encoding: 'utf8' });
      return { code: r.status, lines: r.stdout.split('\n').filter(Boolean), err: r.stderr };
    };
    return { run, raw: () => (existsSync(file) ? readFileSync(file, 'utf8') : '') };
  };
  return {
    '排序和格式': () => {
      const { run } = session();
      run('add', '甲', '--priority', 'low');
      run('add', '乙');
      run('add', '--priority', 'high', '丙');
      run('add', '丁', '丁', '--priority', 'high');
      run('done', '3');
      assert.deepEqual(run('list').lines, ['3 [x] (high) 丙', '4 [ ] (high) 丁 丁', '2 [ ] (normal) 乙', '1 [ ] (low) 甲']);
    },
    '优先级不合法时报错且不写入': () => {
      const { run, raw } = session();
      run('add', '甲');
      const before = raw();
      for (const args of [['乙', '--priority', 'urgent'], ['乙', '--priority']]) {
        const r = run('add', ...args);
        assert.equal(r.code, 1);
        assert.ok(r.err.trim());
      }
      assert.equal(raw(), before);
    },
    '兼容旧数据': () => {
      const { run } = session([{ id: 1, text: '旧', done: true }]);
      run('add', '低', '--priority', 'low');
      run('add', '高', '--priority', 'high');
      assert.deepEqual(run('list').lines, ['3 [ ] (high) 高', '1 [x] (normal) 旧', '2 [ ] (low) 低']);
    },
    '原有错误处理不变': () => assert.equal(session().run('done', '9').code, 1),
  };
};
