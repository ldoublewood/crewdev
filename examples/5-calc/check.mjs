export default async (load, assert) => {
  const { evaluate, CalcError } = await load('calc.js');
  const errorAt = (source, position, variables) =>
    assert.throws(
      () => evaluate(source, variables),
      e => e instanceof CalcError && e instanceof Error && (assert.equal(e.position, position, `${JSON.stringify(source)} 的位置`), true),
      source,
    );
  const all = cases => () => {
    for (const [source, expected, variables] of cases) assert.equal(evaluate(source, variables), expected, source);
  };
  return {
    '乘方与优先级': all([['2^3^2', 512], ['-2^2', -4], ['2^-1', 0.5], ['(-2)^2', 4], ['2*3^2', 18], ['2^-2^0', 0.5]]),
    '一元负号': all([['--3', 3], ['2*-3', -6], ['1 - -1', 2], ['-(1+2)', -3], ['4/-2', -2]]),
    '变量': all([['x1 + _y', 5, { x1: 2, _y: 3 }], ['-x^2', -9, { x: 3 }], ['max + 1', 6, { max: 5 }]]),
    '函数': all([['min(3, 1, 2)', 1], ['max(4)', 4], ['max(1, min(5, 3)) * 2', 6], ['max(max, 2)', 9, { max: 9 }], ['2^max(1,2)', 4]]),
    '意外结束的位置': () => {
      errorAt('1 +', 3);
      errorAt('(1', 2);
      errorAt('', 0);
      errorAt('min(1,', 6);
      errorAt('1 +  ', 5);
    },
    '语法错误的位置': () => {
      errorAt('1 + * 2', 4);
      errorAt('1 2', 2);
      errorAt('(1 2)', 3);
      errorAt('min()', 4);
      errorAt('1 $ 2', 2);
      errorAt(')', 0);
    },
    '未知名字的位置': () => {
      errorAt('1 + foo', 4);
      errorAt('2 * bar(1)', 4);
      errorAt('toString', 0);
      errorAt('constructor(1)', 0);
    },
    '现有行为不变': all([['1 + 2 * 3', 7], ['8 / 4 / 2', 1], ['1.5*2', 3], ['1/0', Infinity]]),
  };
};
