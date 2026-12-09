/** A strict SemVer 2.0.0 version: three numbers, an optional prerelease and optional build metadata. Throws on anything else. */
export function versionParts(version: string): { core: bigint[]; pre?: string[] } {
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.exec(version);
  if (!match || match[4]?.split('.').some((part) => /^0\d+$/.test(part))) throw new Error(`Invalid package version: ${version}`);
  return { core: match.slice(1, 4).map(BigInt), pre: match[4]?.split('.') };
}

/** SemVer precedence, including numeric prerelease identifiers; build metadata does not affect order. */
export function compareVersions(left: string, right: string): number {
  const a = versionParts(left), b = versionParts(right);
  for (let i = 0; i < 3; i++) {
    if (a.core[i] !== b.core[i]) return a.core[i] > b.core[i] ? 1 : -1;
  }
  if (!a.pre || !b.pre) return a.pre ? -1 : b.pre ? 1 : 0;
  for (let i = 0; i < Math.max(a.pre.length, b.pre.length); i++) {
    const x = a.pre[i], y = b.pre[i];
    if (x === y) continue;
    if (x === undefined || y === undefined) return x === undefined ? -1 : 1;
    const nx = /^\d+$/.test(x), ny = /^\d+$/.test(y);
    if (nx && ny) return BigInt(x) > BigInt(y) ? 1 : -1;
    if (nx !== ny) return nx ? -1 : 1;
    return x > y ? 1 : -1;
  }
  return 0;
}

/** A plain release `x.y.z`: no prerelease part and no build metadata. */
export const isStableVersion = (version: string): boolean => /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version);

/** Whether `candidate` is a stable release strictly newer than `current`; anything unparseable is not. */
export function isNewerStable(candidate: string, current: string): boolean {
  if (!isStableVersion(candidate)) return false;
  try {
    return compareVersions(candidate, current) > 0;
  } catch {
    return false;
  }
}
