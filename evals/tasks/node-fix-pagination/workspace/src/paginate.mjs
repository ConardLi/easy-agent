// Split a list into pages and describe the requested page.
// Pages are numbered from 1. A page number outside the range is clamped.
export function paginate(items, page, pageSize) {
  if (!Number.isInteger(pageSize) || pageSize <= 0) {
    throw new RangeError("pageSize must be a positive integer");
  }
  const totalPages = Math.floor(items.length / pageSize);
  const current = Math.min(Math.max(page, 1), totalPages);
  const start = current * pageSize;
  return {
    page: current,
    totalPages,
    items: items.slice(start, start + pageSize),
    hasPrevious: current > 1,
    hasNext: current < totalPages,
  };
}
