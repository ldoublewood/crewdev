import assert from 'node:assert/strict';
import test from 'node:test';
import { slugify } from '../slugify.js';

test('转换为小写并用连字符连接', () => {
  assert.equal(slugify('Hello, World!'), 'hello-world');
});
