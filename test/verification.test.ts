import { describe, expect, it } from 'vitest';
import { evidenceProblem } from '../src/engine/execution/command-policy.js';
import { conclude, type ConclusionInput } from '../src/engine/verification/conclusion.js';
import { isTestFile } from '../src/engine/verification/test-files.js';
import { findTestCommandChange, findWeakenedTests } from '../src/engine/verification/test-weakening.js';

describe('哪些命令的退出码能作为证据', () => {
  it.each(['npm test', 'cd app && npm test', 'npm run build && npm test', 'node -e "process.exit(1)"', 'grep -q x a.txt', 'test -f a.txt', 'npm test 2>&1', 'git diff --exit-code', 'npm test > log.txt;'])(
    '可以：%s',
    command => expect(evidenceProblem(command)).toBeUndefined(),
  );
  it.each([
    'npm test | tail -5',
    'npm test; echo done',
    'npm test\necho done',
    'npm test || true',
    'npm test & wait',
    'npm test; echo "EXIT=$?"',
    'bash -c "npm test; true"',
    'if npm test; then echo ok; fi',
    '! npm test',
    'cat a.js',
    'ls && cat a.js',
    'echo 全部通过',
    'true',
    'git log',
    'node --version',
    '',
  ])('不可以：%s', command => expect(evidenceProblem(command)).toBeTruthy());
});

describe('测试削弱检测', () => {
  const kinds = (path: string, before: string, after: string | undefined) => findWeakenedTests([{ path, before, after }]).map(w => w.kind);
  const js = `test('a', () => {\n  expect(f()).toBe(1);\n  expect(g()).toBe(2);\n});\ntest('b', () => {\n  assert.equal(1, 1);\n});\n`;

  it('找出删除、跳过、减少用例和减少断言', () => {
    expect(kinds('a.test.js', js, undefined)).toEqual(['deleted']);
    expect(findWeakenedTests([{ path: 'a.test.js', before: js, after: js.replace("test('b'", "test.skip('b'") }])).toMatchObject([{ kind: 'skipped', line: 5 }]);
    expect(kinds('a.test.js', js, js.replace("test('b'", "test.only('b'"))).toEqual(['skipped']);
    expect(kinds('a.test.js', js, js.replace("test('b'", "xtest('b'"))).toContain('skipped');
    expect(findWeakenedTests([{ path: 'a.test.js', before: js, after: js.replace('  expect(g()).toBe(2);\n', '') }])).toMatchObject([{ kind: 'fewer-assertions', line: 3 }]);
    expect(kinds('a.test.js', js, js.slice(0, js.indexOf("test('b'")))).toEqual(['fewer-tests', 'fewer-assertions']);
  });
  it('支持 Python、Go 和 Rust 的写法', () => {
    const py = 'def test_a():\n    assert f() == 1\n';
    expect(kinds('test_a.py', py, `@pytest.mark.skip\n${py}`)).toEqual(['skipped']);
    expect(kinds('test_a.py', py, 'def test_a():\n    pass\n')).toEqual(['fewer-assertions']);
    const go = 'func TestA(t *testing.T) {\n\tt.Fatal("x")\n}\n';
    expect(kinds('a_test.go', go, go.replace('{\n', '{\n\tt.Skip()\n'))).toEqual(['skipped']);
    const rs = '#[test]\nfn a() { assert_eq!(1, 1); }\n';
    expect(kinds('tests/a.rs', rs, rs.replace('#[test]', '#[test]\n#[ignore]'))).toEqual(['skipped']);
  });
  it('正常新增和改写测试不误报', () => {
    expect(kinds('a.test.js', js, `${js}test('c', () => { expect(1).toBe(1); });\n`)).toEqual([]);
    expect(kinds('a.test.js', js, js.replace('toBe(1)', 'toBe(3)'))).toEqual([]);
  });
  it('找出被改掉的测试命令', () => {
    const pkg = (test?: string) => JSON.stringify({ scripts: { test } }, null, 2);
    expect(findTestCommandChange({ path: 'package.json', before: pkg('vitest'), after: pkg('true') })).toMatchObject([{ kind: 'test-command', line: 3 }]);
    expect(findTestCommandChange({ path: 'package.json', before: pkg('vitest'), after: pkg('vitest') })).toEqual([]);
    expect(findTestCommandChange({ path: 'package.json', before: pkg(), after: pkg('vitest') })).toEqual([]);
  });
});

it('按命名习惯识别测试文件', () => {
  for (const path of ['a.test.ts', 'src/a.spec.js', 'test/x.js', 'src/__tests__/a.ts', 'test_a.py', 'pkg/a_test.go', 'src/FooTest.java']) expect(isTestFile(path), path).toBe(true);
  for (const path of ['src/a.ts', 'latest.js', 'src/testing.ts', 'contest/a.js', 'attest.py', 'Contest.java']) expect(isTestFile(path), path).toBe(false);
});

describe('结论规则', () => {
  const passed = { status: 'passed' as const };
  const base: ConclusionInput = { finished: true, criteria: [passed], confirmedDefects: 0, unconfirmedDefects: 0, weakenedTests: 0, tampered: false, unknownCommits: 0, commits: 1 };
  it.each<[string, Partial<ConclusionInput>, string, string]>([
    ['全部通过', {}, 'merge', 'all-passed'],
    ['任一失败', { criteria: [passed, { status: 'failed' }, { status: 'unverified' }] }, 'reject', 'failed'],
    ['任一未验证', { criteria: [passed, { status: 'unverified' }] }, 'review', 'unverified'],
    ['标准有争议', { criteria: [passed, { status: 'disputed' }] }, 'review', 'disputed'],
    ['有争议也不能掩盖失败', { criteria: [{ status: 'failed' }, { status: 'disputed' }] }, 'reject', 'failed'],
    ['标准之外有已复现的缺陷', { confirmedDefects: 1 }, 'reject', 'defects'],
    ['标准之外有没能复现的缺陷', { unconfirmedDefects: 1 }, 'review', 'possible-defects'],
    ['没有标准', { criteria: [] }, 'review', 'unverified'],
    ['没有完成', { finished: false }, 'reject', 'incomplete'],
    ['测试被削弱', { weakenedTests: 1 }, 'review', 'weakened'],
    ['测试员改过文件', { tampered: true }, 'review', 'tampered'],
    ['有来源不明的提交', { unknownCommits: 1 }, 'review', 'unknown-commits'],
    ['没有改动', { commits: 0 }, 'review', 'no-changes'],
    ['失败优先于其他原因', { criteria: [{ status: 'failed' }], weakenedTests: 1, finished: false }, 'reject', 'failed'],
  ])('%s', (_name, patch, verdict, reason) => expect(conclude({ ...base, ...patch })).toEqual({ verdict, reason }));
});
