import { load, save } from './store.js';
import { addTodo, completeTodo, formatTodo, sortTodos } from './todo.js';

const [command, ...args] = process.argv.slice(2);

function add() {
  const at = args.indexOf('--priority');
  const priority = at < 0 ? 'normal' : (args[at + 1] ?? '');
  const text = args.filter((_, i) => at < 0 || (i !== at && i !== at + 1)).join(' ');
  if (!text) throw new Error('内容不能为空');
  save(addTodo(load(), text, priority));
}

try {
  if (command === 'add' && args.length > 0) add();
  else if (command === 'done' && args.length === 1) save(completeTodo(load(), Number(args[0])));
  else if (command === 'list') for (const todo of sortTodos(load())) console.log(formatTodo(todo));
  else throw new Error('用法：add 内容 [--priority high|normal|low] | done 编号 | list');
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
