import type { Db } from "@paperclipai/db";
import { normalizeGitHostname, gitHostPatternToString, BUILT_IN_GIT_HOSTS } from "@paperclipai/shared";
import { unprocessable } from "../errors.js";
import { findGitProviderClaimForHost, listReadyGitProviderClaims } from "./plugin-git-providers.js";

export const PLAIN_GIT_SOURCE_PROVIDER = "git";

export interface ProjectGitSourceInput {
  url: string;
  name?: string;
  providerKey?: string;
}

export interface ResolvedProjectGitSource {
  id: string;
  url: string;
  name: string;
  providerKey: string;
  pluginKey: string | null;
}

export interface ProjectGitSourceProviderSummary {
  providerKey: string;
  displayName: string;
  hosts: string[];
  pluginKey: string;
}

export function normalizeProjectGitSourceUrl(value: string): { url: string; host: string } {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw unprocessable("Repository URL must be an HTTPS git URL");
  }
  const host = normalizeGitHostname(parsed.hostname);
  if (
    parsed.protocol !== "https:" || !host || parsed.port || parsed.username || parsed.password || parsed.search || parsed.hash
  ) {
    throw unprocessable("Repository URL must be an HTTPS git URL without credentials, port, query, or fragment");
  }
  if ((BUILT_IN_GIT_HOSTS as readonly string[]).includes(host)) {
    throw unprocessable("GitHub repositories are linked through the GitHub repository selection");
  }
  const path = parsed.pathname.replace(/\/+$/, "").replace(/\.git$/, "");
  const segments = path.split("/").filter(Boolean);
  if (segments.length < 2 || segments.some((segment) => segment === "." || segment === ".." || /[\s\\]/.test(segment))) {
    throw unprocessable("Repository URL must identify a repository path");
  }
  return { url: `https://${host}${path}`, host };
}

function defaultSourceName(url: string): string {
  const segments = new URL(url).pathname.split("/").filter(Boolean);
  return decodeURIComponent(segments.at(-1) ?? url);
}

export async function listProjectGitSourceProviders(db: Db, companyId: string): Promise<ProjectGitSourceProviderSummary[]> {
  return (await listReadyGitProviderClaims(db, companyId)).map((claim) => ({
    providerKey: claim.providerKey,
    displayName: claim.displayName,
    hosts: claim.patterns.map(gitHostPatternToString),
    pluginKey: claim.pluginKey,
  }));
}

export async function resolveProjectGitSources(
  db: Db,
  companyId: string,
  inputs: ProjectGitSourceInput[],
): Promise<ResolvedProjectGitSource[]> {
  const claims = await listReadyGitProviderClaims(db, companyId);
  const seen = new Set<string>();
  return inputs.map((input) => {
    const { url, host } = normalizeProjectGitSourceUrl(input.url);
    const id = url.toLowerCase();
    if (seen.has(id)) throw unprocessable("Repository is listed more than once");
    seen.add(id);
    const claim = findGitProviderClaimForHost(claims, host);
    if (input.providerKey && input.providerKey !== (claim?.providerKey ?? PLAIN_GIT_SOURCE_PROVIDER)) {
      throw unprocessable(`Repository host is not served by git provider "${input.providerKey}"`);
    }
    return {
      id,
      url,
      name: input.name?.trim() || defaultSourceName(url),
      providerKey: claim?.providerKey ?? PLAIN_GIT_SOURCE_PROVIDER,
      pluginKey: claim?.pluginKey ?? null,
    };
  });
}
