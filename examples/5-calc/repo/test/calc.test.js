import assert from 'node:assert/strict';
import test from 'node:test';
import { evaluate } from '../calc.js';

test('运算优先级和括号', () => {
  assert.equal(evaluate('1 + 2 * 3'), 7);
  assert.equal(evaluate('(1 + 2) * 3'), 9);
  assert.equal(evaluate('8 / 4 / 2'), 1);
});

test('语法错误会抛出异常', () => {
  assert.throws(() => evaluate('1 +'));
  assert.throws(() => evaluate('(1'));
});
