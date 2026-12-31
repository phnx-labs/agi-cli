
export const VERSION_RE = /^(?:latest|(?!.*\.\.)[A-Za-z0-9._+-]{1,64})$/;

export const AGENT_QUALIFIERS = ['latest', 'oldest', 'pinned', 'default', 'all'] as const;

function numericParts(v: string): number[] {
  return v.split('.').map((n) => parseInt(n, 10) || 0);
}

function buildSuffix(v: string): number {
  const m = /-(\d+)$/.exec(v);
  return m ? parseInt(m[1], 10) : 0;
}

function splitPrerelease(v: string): [core: string, prerelease: string[]] {
  const at = v.search(/-[A-Za-z]/);
  return at < 0 ? [v, []] : [v.slice(0, at), v.slice(at + 1).split('.')];
}

function comparePrerelease(a: string[], b: string[]): number {
  if (a.length === 0 || b.length === 0) return b.length - a.length;
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    if (a[i] === b[i]) continue;
    const numericA = /^\d+$/.test(a[i]);
    const numericB = /^\d+$/.test(b[i]);
    if (numericA && numericB) return Number(a[i]) - Number(b[i]);
    if (numericA !== numericB) return numericA ? -1 : 1;
    return a[i] < b[i] ? -1 : 1;
  }
  return a.length - b.length;
}

export function compareVersions(a: string, b: string): number {
  const [coreA, preA] = splitPrerelease(a);
  const [coreB, preB] = splitPrerelease(b);
  const na = numericParts(coreA);
  const nb = numericParts(coreB);
  for (let i = 0; i < Math.max(na.length, nb.length); i++) {
    const av = na[i] || 0;
    const bv = nb[i] || 0;
    if (av !== bv) return av - bv;
  }
  const sa = buildSuffix(coreA);
  const sb = buildSuffix(coreB);
  if (sa !== sb) return sa - sb;
  return comparePrerelease(preA, preB);
}
