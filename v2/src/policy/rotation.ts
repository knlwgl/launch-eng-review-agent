/** True when two GitHub logins name the same account. */
export const sameLogin = (a: string) => (b: string) => a.toLowerCase() === b.toLowerCase();

/**
 * The team member who reviews next: the first member after `last` in list order, wrapping at the end, who is not in
 * `exclude`. Logins compare case-insensitively, as GitHub treats them. A `last` that is not in the list (no pick yet,
 * or the member left) starts at the top. Null when the list is empty or every member is excluded.
 */
export function nextReviewer(members: string[], exclude: string[], last: string | null): string | null {
  const out = new Set(exclude.map((l) => l.toLowerCase()));
  const start = last === null ? -1 : members.findIndex((m) => m.toLowerCase() === last.toLowerCase());
  for (let i = 1; i <= members.length; i++) {
    const m = members[(start + i + members.length) % members.length]!;
    if (!out.has(m.toLowerCase())) return m;
  }
  return null;
}
