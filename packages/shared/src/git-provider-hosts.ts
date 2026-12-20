const HOSTNAME_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export const RESERVED_GIT_PROVIDER_KEYS = ["github"] as const;

export const BUILT_IN_GIT_HOSTS = ["github.com", "www.github.com"] as const;

export type GitHostPattern =
  | { kind: "exact"; host: string }
  | { kind: "suffix"; domain: string };

export function normalizeGitHostname(value: string): string | null {
  const host = value.trim().toLowerCase().replace(/\.$/, "");
  if (!host || host.length > 253) return null;
  const labels = host.split(".");
  return labels.every((label) => HOSTNAME_LABEL.test(label)) ? host : null;
}

export function parseGitHostPattern(value: string): GitHostPattern | null {
  const trimmed = value.trim().toLowerCase();
  if (trimmed.startsWith("*.")) {
    const domain = normalizeGitHostname(trimmed.slice(2));
    if (!domain || domain.split(".").length < 2) return null;
    return { kind: "suffix", domain };
  }
  const host = normalizeGitHostname(trimmed);
  return host ? { kind: "exact", host } : null;
}

export function gitHostMatchesPattern(hostname: string, pattern: GitHostPattern): boolean {
  const host = normalizeGitHostname(hostname);
  if (!host) return false;
  if (pattern.kind === "exact") return host === pattern.host;
  return host.endsWith(`.${pattern.domain}`);
}

export function gitHostPatternsOverlap(left: GitHostPattern, right: GitHostPattern): boolean {
  if (left.kind === "exact") return gitHostMatchesPattern(left.host, right);
  if (right.kind === "exact") return gitHostMatchesPattern(right.host, left);
  return left.domain === right.domain
    || left.domain.endsWith(`.${right.domain}`)
    || right.domain.endsWith(`.${left.domain}`);
}

export function gitHostPatternClaimsBuiltInHost(pattern: GitHostPattern): boolean {
  return BUILT_IN_GIT_HOSTS.some((host) => gitHostMatchesPattern(host, pattern));
}

export function gitHostPatternToString(pattern: GitHostPattern): string {
  return pattern.kind === "exact" ? pattern.host : `*.${pattern.domain}`;
}
