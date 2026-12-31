export function auditScope(inputs: string[], extra: string[], current: string[],
  denied: string[], complete: boolean) {
  const target = new Set(inputs), seen = new Set(current), excluded = new Set(denied);
  const merged = new Set([...target, ...extra]);
  const blocked = [...merged].filter(u => excluded.has(u)).sort();
  const replaceAllowed = complete && target.size > 0 && !blocked.length;
  const scope = new Set([...merged, ...(replaceAllowed ? [] : current)]);
  return {
    analysis: [...scope].filter(u => !excluded.has(u)).sort(),
    manualOnly: [...new Set(extra)].filter(u => !target.has(u) && !excluded.has(u)).sort(),
    blocked, replaceAllowed,
    missing: [...target].filter(u => !seen.has(u)).sort(),
    unobserved: [...seen].filter(u => !target.has(u)).sort()
  };
}
