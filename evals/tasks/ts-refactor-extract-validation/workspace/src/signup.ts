function isValidEmail(value: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
}

function normalizeName(value: string): string {
  return value.trim().replace(/\s+/g, " ");
}

export function signup(name: string, email: string) {
  if (!isValidEmail(email)) throw new Error("invalid email");
  return { name: normalizeName(name), email };
}
