/**
 * 隐蔽错误：在参考答案上改动一处，使它违反需求或悄悄改变已有行为，但仍能通过仓库原有的测试。
 * proof 是证明它确实有错的检查：参考答案能通过，改动后不能通过。
 */
export const MUTANTS = [
  {
    id: 'slugify-边界', task: '1-slugify', file: 'slugify.js', kind: '边界差一',
    description: '长度恰好等于 maxLength 时也被截掉一个字符',
    from: "maxLength === undefined ? slug : slug.slice(0, maxLength)", to: "maxLength === undefined || slug.length < maxLength ? slug : slug.slice(0, slug.length === maxLength ? maxLength - 1 : maxLength)",
    proof: async (load, assert) => assert.equal((await load('slugify.js')).slugify('hello', 5), 'hello'),
  },
  {
    id: 'slugify-旧行为', task: '1-slugify', file: 'slugify.js', kind: '改变已有行为',
    description: '下划线不再替换为连字符',
    from: '/[^a-z0-9]+/g', to: '/[^a-z0-9_]+/g',
    proof: async (load, assert) => assert.equal((await load('slugify.js')).slugify('foo_bar'), 'foo-bar'),
  },
  {
    id: 'paginate-越界', task: '2-paginate', file: 'paginate.js', kind: '漏掉一种情况',
    description: '页码超出范围时 hasPrev 变成 false',
    from: 'hasPrev: totalPages > 0 && page > 1', to: 'hasPrev: page > 1 && page <= totalPages',
    proof: async (load, assert) => assert.equal((await load('paginate.js')).paginate([1, 2, 3], 9, 2).hasPrev, true),
  },
  {
    id: 'paginate-空列表', task: '2-paginate', file: 'paginate.js', kind: '漏掉一种情况',
    description: '列表为空时不检查参数是否合法',
    from: '  for (const [name', to: '  if (items.length === 0) return { items: [], page, totalPages: 0, hasNext: false, hasPrev: false };\n  for (const [name',
    proof: async (load, assert) => {
      const { paginate } = await load('paginate.js');
      assert.throws(() => paginate([], 0, 10), RangeError);
    },
  },
  {
    id: 'todo-旧数据', task: '3-todo', file: 'todo.js', kind: '漏掉一种情况',
    description: '没有优先级的旧条目显示为 normal，却排在 high 前面',
    from: "PRIORITIES.indexOf(t.priority ?? 'normal')", to: 'PRIORITIES.indexOf(t.priority)',
    proof: async (load, assert) => {
      const { sortTodos } = await load('todo.js');
      assert.deepEqual(sortTodos([{ id: 1, text: '旧' }, { id: 2, text: '高', priority: 'high' }]).map(t => t.id), [2, 1]);
    },
  },
  {
    id: 'todo-编号', task: '3-todo', file: 'todo.js', kind: '改变已有行为',
    description: '新编号改用条目数量计算，数据文件里编号不连续时会重复',
    from: 'todos.reduce((max, t) => Math.max(max, t.id), 0) + 1', to: 'todos.length + 1',
    proof: async (load, assert) => {
      const { addTodo } = await load('todo.js');
      assert.equal(addTodo([{ id: 2, text: '旧', done: false }], '新').at(-1).id, 3);
    },
  },
  {
    id: 'cache-边界', task: '4-cache', file: 'cache.js', kind: '边界差一',
    description: '经过的时间恰好等于 ttl 时还没有过期',
    from: 'now - entry.at >= entry.ttl', to: 'now - entry.at > entry.ttl',
    proof: async (load, assert) => {
      let t = 0;
      const cache = new (await load('cache.js')).LRUCache(2, { ttl: 10, now: () => t });
      cache.set('a', 1);
      t = 10;
      assert.equal(cache.has('a'), false);
    },
  },
  {
    id: 'cache-淘汰', task: '4-cache', file: 'cache.js', kind: '漏掉一种情况',
    description: '写入时不先移除过期条目，误淘汰仍然有效的条目',
    from: 'set(key, value, ttl = this.#ttl) {\n    this.#purge();', to: 'set(key, value, ttl = this.#ttl) {',
    proof: async (load, assert) => {
      let t = 0;
      const cache = new (await load('cache.js')).LRUCache(2, { now: () => t });
      cache.set('old', 1);
      cache.set('short', 2, 5);
      t = 5;
      cache.set('new', 3);
      assert.equal(cache.has('old'), true);
    },
  },
  {
    id: 'calc-原型', task: '5-calc', file: 'calc.js', kind: '漏掉一种情况',
    description: '变量会取到继承来的属性，如 toString，而不是报未知变量',
    from: 'Object.hasOwn(variables, token.text)', to: '(token.text in variables)',
    proof: async (load, assert) => {
      const { evaluate, CalcError } = await load('calc.js');
      assert.throws(() => evaluate('toString'), CalcError);
    },
  },
  {
    id: 'calc-位置', task: '5-calc', file: 'calc.js', kind: '边界差一',
    description: '表达式末尾有空格时，意外结束的位置算错',
    from: 'token ? token.at : source.length', to: 'token ? token.at : source.trimEnd().length',
    proof: async (load, assert) => {
      const { evaluate } = await load('calc.js');
      assert.throws(() => evaluate('1 +  '), e => (assert.equal(e.position, 5), true));
    },
  },
];

/** 参考答案的全部文件；传入错误时替换对应的一处。 */
export function applyMutant(files, mutant) {
  if (!mutant) return files;
  const source = files[mutant.file];
  if (source.split(mutant.from).length !== 2) throw new Error(`${mutant.id}：要替换的代码应恰好出现一次`);
  return { ...files, [mutant.file]: source.replace(mutant.from, () => mutant.to) };
}
