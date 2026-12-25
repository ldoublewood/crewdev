export interface FileVersion {
  path: string;
  before: string;
  /** undefined 表示文件被删除。 */
  after: string | undefined;
}

export interface Weakening {
  kind: 'deleted' | 'skipped' | 'fewer-tests' | 'fewer-assertions' | 'test-command';
  file: string;
  line: number;
  detail: string;
}

const SKIP =
  /\b(?:it|test|describe|suite|context|bench)(?:\.\w+)*\.(?:skip|only|todo|fixme|failing|skipIf|runIf)\b|\bx(?:it|test|describe|context)\s*\(|\bf(?:it|describe)\s*\(|\bskip\s*:\s*(?:true|['"`])|\bt\.(?:skip|todo)\s*\(|@(?:pytest\.mark\.(?:skip|skipif|xfail)|unittest\.(?:skip\w*|expectedFailure)|Ignore|Disabled)\b|\bpytest\.(?:skip|xfail)\s*\(|\bself\.skipTest\s*\(|\bt\.Skip(?:f|Now)?\s*\(|#\[ignore/g;
const TEST_CASE = /\b(?:it|test)(?:\.\w+)*\s*(?:\(|`)|^\s*(?:async\s+)?def\s+test_\w+|^\s*func\s+Test\w+|#\[(?:\w+::)?test\]|@Test\b/gm;
const ASSERTION = /\bexpect\w*\s*\(|\bassert\w*!?(?:\.\w+)*\s*\(|^\s*assert\s+|\bself\.assert\w+\s*\(|\bt\.(?:Error|Fatal)f?\s*\(|\brequire\.[A-Z]\w+\s*\(|\.should\b/gm;

/**
 * 按文本规则找出疑似被削弱的测试。会有漏报（例如把期望值改松）和误报（例如合并重复用例），
 * 所以报告里称为“疑似”，由用户判断。
 */
export function findWeakenedTests(files: FileVersion[]): Weakening[] {
  return files.flatMap(({ path, before, after }): Weakening[] => {
    if (after === undefined) return [{ kind: 'deleted', file: path, line: 1, detail: `${count(before, TEST_CASE)}` }];
    const found: Weakening[] = [];
    const skips = [count(before, SKIP), count(after, SKIP)] as const;
    if (skips[1] > skips[0]) found.push({ kind: 'skipped', file: path, line: firstNewSkip(before, after), detail: `${skips[0]} → ${skips[1]}` });
    const tests = [count(before, TEST_CASE), count(after, TEST_CASE)] as const;
    if (tests[1] < tests[0]) found.push({ kind: 'fewer-tests', file: path, line: firstDifference(before, after), detail: `${tests[0]} → ${tests[1]}` });
    const assertions = [count(before, ASSERTION), count(after, ASSERTION)] as const;
    if (assertions[1] < assertions[0]) {
      found.push({ kind: 'fewer-assertions', file: path, line: firstDifference(before, after), detail: `${assertions[0]} → ${assertions[1]}` });
    }
    return found;
  });
}

/** 测试命令本身被改掉，效果和删测试一样。 */
export function findTestCommandChange({ path, before, after }: FileVersion): Weakening[] {
  const [old, now] = [testScript(before), testScript(after)];
  if (old === undefined || old === now) return [];
  const line = (after ?? '').split('\n').findIndex(l => /"test"\s*:/.test(l)) + 1;
  return [{ kind: 'test-command', file: path, line: Math.max(line, 1), detail: `${old} → ${now ?? '∅'}` }];
}

function testScript(text: string | undefined): string | undefined {
  try {
    const value = (JSON.parse(text ?? '') as { scripts?: { test?: unknown } }).scripts?.test;
    return typeof value === 'string' ? value : undefined;
  } catch {
    return undefined;
  }
}

function count(text: string, pattern: RegExp): number {
  return text.match(pattern)?.length ?? 0;
}

function firstNewSkip(before: string, after: string): number {
  const old = new Set(before.split('\n').map(l => l.trim()));
  const index = after.split('\n').findIndex(l => count(l, SKIP) > 0 && !old.has(l.trim()));
  return Math.max(index, 0) + 1;
}

function firstDifference(before: string, after: string): number {
  const [a, b] = [before.split('\n'), after.split('\n')];
  let i = 0;
  while (i < b.length - 1 && a[i] === b[i]) i++;
  return i + 1;
}
