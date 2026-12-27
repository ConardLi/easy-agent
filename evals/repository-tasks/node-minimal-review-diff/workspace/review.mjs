export function changes(before, after) {
  if (before.length === after.length && before.every((line,i)=>line===after[i])) return [];
  return [{ at:0, remove:before.length, insert:after.slice() }];
}
