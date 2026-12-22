/** A short name for a text (32-bit FNV-1a), to tell versions apart; not for secrets. */
export function textHash(value: string): string {
  let hash = 2166136261;
  for (const character of value) hash = Math.imul(hash ^ character.charCodeAt(0), 16777619);
  return (hash >>> 0).toString(36);
}
