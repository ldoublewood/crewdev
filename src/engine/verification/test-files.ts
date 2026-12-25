const TEST_DIRS = new Set(['test', 'tests', '__tests__', 'spec', 'specs', 'e2e']);
const TEST_NAME = /(\.(test|spec|e2e)\.[^.]+$)|(^test_.+\.py$)|(_test\.(py|go|rb|exs?|dart|c|cc|cpp)$)|(_spec\.rb$)|(Tests?\.(java|kt|cs|swift|php)$)|(^conftest\.py$)/;

/** 按常见命名习惯判断一个文件是不是测试。 */
export function isTestFile(path: string): boolean {
  const parts = path.split('/');
  const name = parts.pop()!;
  return TEST_NAME.test(name) || parts.some(dir => TEST_DIRS.has(dir.toLowerCase()));
}
