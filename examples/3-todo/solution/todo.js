export const PRIORITIES = ['high', 'normal', 'low'];

export function addTodo(todos, text, priority = 'normal') {
  if (!PRIORITIES.includes(priority)) throw new Error(`优先级不合法：${priority}，可用 ${PRIORITIES.join('、')}`);
  const id = todos.reduce((max, t) => Math.max(max, t.id), 0) + 1;
  return [...todos, { id, text, done: false, priority }];
}

export function completeTodo(todos, id) {
  if (!todos.some(t => t.id === id)) throw new Error(`没有编号为 ${id} 的待办`);
  return todos.map(t => (t.id === id ? { ...t, done: true } : t));
}

export function sortTodos(todos) {
  const rank = t => PRIORITIES.indexOf(t.priority ?? 'normal');
  return [...todos].sort((a, b) => rank(a) - rank(b));
}

export function formatTodo(todo) {
  return `${todo.id} [${todo.done ? 'x' : ' '}] (${todo.priority ?? 'normal'}) ${todo.text}`;
}
