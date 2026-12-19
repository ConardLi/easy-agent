function isValidEmail(value: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
}

function normalizeName(value: string): string {
  return value.trim().replace(/\s+/g, " ");
}

export function invitation(name: string, email: string) {
  return isValidEmail(email) ? normalizeName(name) + " <" + email + ">" : null;
}
