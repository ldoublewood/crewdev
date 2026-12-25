/** 返回第 page 页（从 1 开始）的数据。 */
export function paginate(items, page, size) {
  const totalPages = Math.floor(items.length / size);
  const current = Math.min(page, totalPages);
  const start = (current - 1) * size;
  return {
    items: items.splice(start, size),
    page,
    totalPages,
    hasNext: page <= totalPages,
    hasPrev: page > 1,
  };
}
