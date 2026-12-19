// Two suppliers may use the same part number; whitespace and case are not significant.
const key = row => JSON.stringify([row.supplier.trim().toLowerCase(), row.part.trim().toLowerCase()]);

export function dedupe(rows) {
  const kept = [];
  for (const row of rows) {
    if (!kept.some(other => key(other) === key(row))) kept.push(row);
  }
  return kept;
}
