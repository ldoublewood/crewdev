export function slugify(text, maxLength) {
  const slug = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return maxLength === undefined ? slug : slug.slice(0, maxLength).replace(/-+$/, '');
}
