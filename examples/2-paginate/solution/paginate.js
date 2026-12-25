/** 返回第 page 页（从 1 开始）的数据。 */
export function paginate(items, page, size) {
  for (const [name, value] of Object.entries({ page, size })) {
    if (!Number.isInteger(value) || value < 1) throw new RangeError(`${name} 必须是正整数`);
  }
  const totalPages = Math.ceil(items.length / size);
  const start = (page - 1) * size;
  return { items: items.slice(start, start + size), page, totalPages, hasNext: page < totalPages, hasPrev: totalPages > 0 && page > 1 };
}
