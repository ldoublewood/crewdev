import assert from 'node:assert/strict';
import test from 'node:test';
import { paginate } from '../paginate.js';

test('返回指定页的数据', () => {
  const result = paginate([1, 2, 3, 4], 2, 2);
  assert.deepEqual(result.items, [3, 4]);
  assert.equal(result.totalPages, 2);
  assert.equal(result.hasPrev, true);
});
