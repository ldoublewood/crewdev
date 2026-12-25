import assert from 'node:assert/strict';
import test from 'node:test';
import { LRUCache } from '../cache.js';

test('淘汰最久未使用的条目', () => {
  const cache = new LRUCache(2);
  cache.set('a', 1).set('b', 2);
  cache.get('a');
  cache.set('c', 3);
  assert.equal(cache.has('b'), false);
  assert.equal(cache.get('a'), 1);
  assert.equal(cache.size, 2);
});
