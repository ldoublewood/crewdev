export default async (load, assert) => {
  const { slugify } = await load('slugify.js');
  return {
    '不传参数时行为不变': () => assert.equal(slugify('  Hello, World! '), 'hello-world'),
    '超长时截断': () => assert.equal(slugify('hello world', 8), 'hello-wo'),
    '截断后不以连字符结尾': () => assert.equal(slugify('hello world', 6), 'hello'),
    '没有超长时不变': () => assert.equal(slugify('hello world', 11), 'hello-world'),
  };
};
