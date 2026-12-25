export default async (load, assert) => {
  const { LRUCache } = await load('cache.js');
  const make = (capacity, ttl) => {
    const clock = { t: 1000 };
    return { clock, cache: new LRUCache(capacity, { ttl, now: () => clock.t }) };
  };
  return {
    '不设置 ttl 时永不过期': () => {
      const { clock, cache } = make(2);
      cache.set('a', 1);
      clock.t = 1e15;
      assert.equal(cache.get('a'), 1);
      assert.equal(new LRUCache(1).set('x', undefined).has('x'), true);
    },
    '恰好到 ttl 时过期，各方法都视为不存在': () => {
      const { clock, cache } = make(3, 100);
      cache.set('a', 1);
      clock.t += 99;
      assert.equal(cache.get('a'), 1);
      clock.t += 1;
      assert.equal(cache.size, 0);
      assert.equal(cache.has('a'), false);
      assert.equal(cache.delete('a'), false);
      assert.equal(cache.get('a'), undefined);
    },
    'get 不延长时间，set 重新计时': () => {
      const { clock, cache } = make(3, 100);
      cache.set('a', 1).set('b', 1);
      clock.t += 60;
      cache.get('a');
      cache.set('b', 2);
      clock.t += 60;
      assert.equal(cache.has('a'), false);
      assert.equal(cache.get('b'), 2);
    },
    '容量满时先移除过期的，而不是最久未使用的': () => {
      const { clock, cache } = make(2);
      cache.set('old', 1);
      cache.set('short', 2, 50);
      clock.t += 50;
      cache.set('new', 3);
      assert.equal(cache.get('old'), 1);
      assert.equal(cache.get('new'), 3);
    },
    'has 不影响使用顺序': () => {
      const { cache } = make(2, 100);
      cache.set('a', 1).set('b', 2);
      cache.has('a');
      cache.set('c', 3);
      assert.equal(cache.has('a'), false);
    },
    '单个条目的 ttl 覆盖默认值': () => {
      const { clock, cache } = make(2, 100);
      cache.set('a', 1, 500);
      clock.t += 200;
      assert.equal(cache.get('a'), 1);
    },
    '更新已有的键不会淘汰其他条目': () => {
      const { cache } = make(2, 100);
      cache.set('a', 1).set('b', 2).set('b', 3);
      assert.deepEqual([cache.get('a'), cache.get('b'), cache.size], [1, 3, 2]);
    },
  };
};
