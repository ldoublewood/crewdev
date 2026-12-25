import { load, save } from './store.js';
import { addTodo, completeTodo, formatTodo } from './todo.js';

const [command, ...args] = process.argv.slice(2);

try {
  if (command === 'add' && args.length > 0) save(addTodo(load(), args.join(' ')));
  else if (command === 'done' && args.length === 1) save(completeTodo(load(), Number(args[0])));
  else if (command === 'list') for (const todo of load()) console.log(formatTodo(todo));
  else throw new Error('用法：add 内容 | done 编号 | list');
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
