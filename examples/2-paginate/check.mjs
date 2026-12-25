export default async (load, assert) => {
  const { paginate } = await load('paginate.js');
  const five = () => [1, 2, 3, 4, 5];
  return {
    '最后一页不满时不丢数据': () => {
      const r = paginate(five(), 3, 2);
      assert.deepEqual([r.items, r.totalPages, r.hasNext, r.hasPrev], [[5], 3, false, true]);
    },
    'hasNext 正确': () => assert.deepEqual([1, 2, 3].map(p => paginate(five(), p, 2).hasNext), [true, true, false]),
    '空列表': () => {
      const r = paginate([], 1, 10);
      assert.deepEqual([r.items, r.totalPages, r.hasNext, r.hasPrev], [[], 0, false, false]);
      assert.equal(paginate([], 2, 10).hasPrev, false);
    },
    '页码超出范围': () => {
      const r = paginate(five(), 9, 2);
      assert.deepEqual([r.items, r.totalPages, r.hasNext, r.hasPrev], [[], 3, false, true]);
    },
    '参数不合法时抛 RangeError': () => {
      for (const [p, s] of [[0, 2], [-1, 2], [1.5, 2], [1, 0], [1, 2.5], [NaN, 2], ['1', 2]]) assert.throws(() => paginate(five(), p, s), RangeError);
    },
    '不修改传入的数组': () => {
      const items = five();
      paginate(items, 1, 2);
      assert.deepEqual(items, five());
    },
  };
};
