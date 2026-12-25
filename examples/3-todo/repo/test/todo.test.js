import assert from 'node:assert/strict';
import test from 'node:test';
import { addTodo, completeTodo } from '../todo.js';

test('编号递增', () => {
  const todos = addTodo(addTodo([], '一'), '二');
  assert.deepEqual(todos.map(t => t.id), [1, 2]);
});

test('完成不存在的待办会报错', () => {
  assert.throws(() => completeTodo([], 1), /没有编号为 1/);
});
