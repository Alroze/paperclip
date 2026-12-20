import { and, asc, eq, exists, not } from "drizzle-orm";
import { plugins, pluginCompanySettings, type Db } from "@paperclipai/db";
import {
  gitHostMatchesPattern,
  gitHostPatternsOverlap,
  gitHostPatternToString,
  normalizeGitHostname,
  parseGitHostPattern,
  type GitHostPattern,
  type PaperclipPluginManifestV1,
} from "@paperclipai/shared";

export interface PluginGitProviderClaim {
  pluginId: string;
  pluginKey: string;
  providerKey: string;
  displayName: string;
  patterns: GitHostPattern[];
  capabilities: readonly string[];
}

export function gitProviderPatternsOf(manifest: Pick<PaperclipPluginManifestV1, "gitProviders">) {
  return (manifest.gitProviders ?? []).map((provider) => ({
    providerKey: provider.providerKey,
    displayName: provider.displayName,
    patterns: provider.hosts.flatMap((host) => {
      const pattern = parseGitHostPattern(host);
      return pattern ? [pattern] : [];
    }),
  }));
}

export function assertGitHostsAvailable(
  manifest: PaperclipPluginManifestV1,
  installed: ReadonlyArray<{ pluginKey: string; manifestJson: PaperclipPluginManifestV1 | null }>,
): void {
  const requested = gitProviderPatternsOf(manifest);
  if (requested.length === 0) return;
  for (const other of installed) {
    if (other.pluginKey === manifest.id || !other.manifestJson) continue;
    for (const claimed of gitProviderPatternsOf(other.manifestJson)) {
      for (const mine of requested) {
        for (const left of mine.patterns) {
          const clash = claimed.patterns.find((right) => gitHostPatternsOverlap(left, right));
          if (clash) {
            throw new Error(
              `Plugin ${manifest.id} git host "${gitHostPatternToString(left)}" conflicts with ` +
                `"${gitHostPatternToString(clash)}" served by installed plugin ${other.pluginKey}`,
            );
          }
        }
      }
    }
  }
  const providerKeys = new Set(requested.map((entry) => entry.providerKey));
  for (const other of installed) {
    if (other.pluginKey === manifest.id || !other.manifestJson) continue;
    const clash = gitProviderPatternsOf(other.manifestJson).find((entry) => providerKeys.has(entry.providerKey));
    if (clash) {
      throw new Error(
        `Plugin ${manifest.id} git provider key "${clash.providerKey}" is already declared by installed plugin ${other.pluginKey}`,
      );
    }
  }
}

export async function listReadyGitProviderClaims(db: Db, companyId: string): Promise<PluginGitProviderClaim[]> {
  const rows = await db
    .select({ id: plugins.id, pluginKey: plugins.pluginKey, manifestJson: plugins.manifestJson })
    .from(plugins)
    .where(and(
      eq(plugins.status, "ready"),
      not(exists(db.select({ id: pluginCompanySettings.id }).from(pluginCompanySettings).where(and(
        eq(pluginCompanySettings.pluginId, plugins.id),
        eq(pluginCompanySettings.companyId, companyId),
        eq(pluginCompanySettings.enabled, false),
      )))),
    ))
    .orderBy(asc(plugins.installOrder));
  return rows.flatMap((row) => {
    const manifest = row.manifestJson as PaperclipPluginManifestV1 | null;
    if (!manifest?.gitProviders?.length) return [];
    return gitProviderPatternsOf(manifest).map((provider) => ({
      pluginId: row.id,
      pluginKey: row.pluginKey,
      providerKey: provider.providerKey,
      displayName: provider.displayName,
      patterns: provider.patterns,
      capabilities: manifest.capabilities,
    }));
  });
}

export function findGitProviderClaimForHost(
  claims: readonly PluginGitProviderClaim[],
  hostname: string,
): PluginGitProviderClaim | null {
  const host = normalizeGitHostname(hostname);
  if (!host) return null;
  return claims.find((claim) => claim.patterns.some((pattern) => gitHostMatchesPattern(host, pattern))) ?? null;
}

export function parsePluginGitHttpsUrl(remoteUrl: string): { host: string; url: URL } | null {
  let parsed: URL;
  try {
    parsed = new URL(remoteUrl);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:" || parsed.username || parsed.password || parsed.port) return null;
  const host = normalizeGitHostname(parsed.hostname);
  return host ? { host, url: parsed } : null;
}
