export function addTodo(todos, text) {
  const id = todos.reduce((max, t) => Math.max(max, t.id), 0) + 1;
  return [...todos, { id, text, done: false }];
}

export function completeTodo(todos, id) {
  if (!todos.some(t => t.id === id)) throw new Error(`没有编号为 ${id} 的待办`);
  return todos.map(t => (t.id === id ? { ...t, done: true } : t));
}

export function formatTodo(todo) {
  return `${todo.id} [${todo.done ? 'x' : ' '}] ${todo.text}`;
}
