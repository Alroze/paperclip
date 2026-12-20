import type { Db } from "@paperclipai/db";
import type { PluginPullRequestRecord } from "@paperclipai/plugin-sdk";
import { logger } from "../middleware/logger.js";
import {
  createGitHubWorkspaceDeliveryResolver,
  type GitHubWorkspaceDeliveryInput,
  type GitHubWorkspaceDeliveryResolver,
  type GitHubWorkspaceDeliveryResult,
} from "./github-workspace-delivery.js";
import type { PullRequestMergeDetails } from "./github-pull-request-merge.js";
import {
  findGitProviderClaimForHost,
  listReadyGitProviderClaims,
  parsePluginGitHttpsUrl,
  type PluginGitProviderClaim,
} from "./plugin-git-providers.js";
import { getRegisteredPluginWorkerManager } from "./plugin-worker-registry.js";

const CALL_TIMEOUT_MS = 20_000;
const MAX_URLS_PER_VALUE = 20;
const URL_PATTERN = /https:\/\/[^\s"'<>)\]]+/gi;
const TRAILING_PUNCTUATION = /[.,;:!?]+$/;
const COMMIT_SHA = /^[a-f0-9]{40}$/i;

export interface PluginPullRequestReference {
  url: string;
  host: string;
  providerKey: string;
  pluginId: string;
  key: string;
}

export function pullRequestClaims(claims: readonly PluginGitProviderClaim[]): PluginGitProviderClaim[] {
  return claims.filter((claim) => claim.capabilities.includes("git.pull-requests.resolve"));
}

export function extractPluginPullRequestReferences(
  claims: readonly PluginGitProviderClaim[],
  values: readonly unknown[],
): PluginPullRequestReference[] {
  if (claims.length === 0) return [];
  const references = new Map<string, PluginPullRequestReference>();
  for (const value of values) {
    if (typeof value !== "string" || value.length === 0) continue;
    let count = 0;
    for (const match of value.matchAll(URL_PATTERN)) {
      if (++count > MAX_URLS_PER_VALUE) break;
      const parsed = parsePluginGitHttpsUrl(match[0].replace(TRAILING_PUNCTUATION, ""));
      if (!parsed) continue;
      const claim = findGitProviderClaimForHost(claims, parsed.host);
      if (!claim) continue;
      const url = `https://${parsed.host}${parsed.url.pathname.replace(/\/+$/, "")}`;
      const key = url.toLowerCase();
      if (!references.has(key)) {
        references.set(key, { url, host: parsed.host, providerKey: claim.providerKey, pluginId: claim.pluginId, key });
      }
    }
  }
  return [...references.values()];
}

function toMergeDetails(record: PluginPullRequestRecord | null): PullRequestMergeDetails {
  if (!record) return { state: "unknown", headRef: null, headSha: null };
  const additions = typeof record.additions === "number" ? record.additions : null;
  return {
    state: record.state === "merged" ? "merged" : "open",
    headRef: record.headRef ?? null,
    headSha: record.headSha ?? null,
    workProductState: record.state,
    draft: record.state === "draft",
    baseRef: record.baseRef ?? null,
    additions,
    deletions: typeof record.deletions === "number" ? record.deletions : null,
    changedFiles: typeof record.changedFiles === "number" ? record.changedFiles : null,
  };
}

export function createPluginPullRequestResolver(
  db: Db,
  getWorkerManager = () => getRegisteredPluginWorkerManager(db),
) {
  async function claimsFor(companyId: string) {
    return pullRequestClaims(await listReadyGitProviderClaims(db, companyId));
  }

  async function resolveDetails(companyId: string, reference: PluginPullRequestReference): Promise<PullRequestMergeDetails> {
    const workerManager = getWorkerManager();
    if (!workerManager?.isRunning(reference.pluginId)) return toMergeDetails(null);
    try {
      return toMergeDetails(await workerManager.call(reference.pluginId, "resolvePullRequest", {
        companyId, providerKey: reference.providerKey, host: reference.host, url: reference.url,
      }, CALL_TIMEOUT_MS));
    } catch (err) {
      logger.warn({ providerKey: reference.providerKey, error: err instanceof Error ? err.message : "unknown" }, "git provider plugin failed to resolve a pull request");
      return toMergeDetails(null);
    }
  }

  async function find(companyId: string, claim: PluginGitProviderClaim, host: string, repoUrl: string, headSha: string, baseRef: string | null) {
    const workerManager = getWorkerManager();
    if (!workerManager?.isRunning(claim.pluginId)) return null;
    try {
      return await workerManager.call(claim.pluginId, "findPullRequests", {
        companyId, providerKey: claim.providerKey, host, repoUrl, headSha, baseRef,
      }, CALL_TIMEOUT_MS);
    } catch (err) {
      logger.warn({ providerKey: claim.providerKey, error: err instanceof Error ? err.message : "unknown" }, "git provider plugin failed to find pull requests");
      return null;
    }
  }

  return { claimsFor, resolveDetails, find };
}

export function normalizeDeliveryDestinationBranch(ref: string | null | undefined): string | null {
  let value = ref?.trim() ?? "";
  if (!value || value === "HEAD" || COMMIT_SHA.test(value)) return null;
  if (value.startsWith("refs/remotes/origin/")) value = value.slice("refs/remotes/origin/".length);
  else if (value.startsWith("origin/")) value = value.slice("origin/".length);
  else if (value.startsWith("refs/heads/")) value = value.slice("refs/heads/".length);
  else if (value.startsWith("refs/")) return null;
  return value && !/[\s\0]/.test(value) ? value : null;
}

export function createPluginWorkspaceDeliveryResolver(db: Db, resolver = createPluginPullRequestResolver(db)): GitHubWorkspaceDeliveryResolver {
  return async (input: GitHubWorkspaceDeliveryInput): Promise<GitHubWorkspaceDeliveryResult> => {
    const parsed = input.repoUrl ? parsePluginGitHttpsUrl(input.repoUrl) : null;
    const headSha = input.headSha?.trim().toLowerCase() ?? "";
    const branch = normalizeDeliveryDestinationBranch(input.destinationRef);
    if (!parsed || !COMMIT_SHA.test(headSha) || !branch) return { status: "unknown", reason: "unsupported_source_or_destination" };
    const claim = findGitProviderClaimForHost(await resolver.claimsFor(input.companyId), parsed.host);
    if (!claim) return { status: "unknown", reason: "unsupported_source_or_destination" };
    const result = await resolver.find(input.companyId, claim, parsed.host, `https://${parsed.host}${parsed.url.pathname}`, headSha, branch);
    if (!result || !Array.isArray(result.pullRequests)) return { status: "unknown", reason: "provider_unavailable" };
    for (const pr of result.pullRequests) {
      const mergeCommitSha = typeof pr.mergeCommitSha === "string" && COMMIT_SHA.test(pr.mergeCommitSha) ? pr.mergeCommitSha.toLowerCase() : null;
      if (
        pr.state === "merged" && mergeCommitSha && pr.headSha?.toLowerCase() === headSha &&
        normalizeDeliveryDestinationBranch(pr.baseRef) === branch && Number.isSafeInteger(pr.number) && (pr.number as number) > 0
      ) {
        return {
          status: "delivered",
          headSha,
          destinationRef: `refs/heads/${branch}`,
          destinationTipSha: mergeCommitSha,
          evidence: { kind: "merged_pr", number: pr.number as number, mergeCommitSha },
        };
      }
    }
    return result.complete === true ? { status: "not_delivered" } : { status: "unknown", reason: "provider_incomplete" };
  };
}

export function createWorkspaceDeliveryResolver(db: Db): GitHubWorkspaceDeliveryResolver {
  const github = createGitHubWorkspaceDeliveryResolver(db);
  const plugin = createPluginWorkspaceDeliveryResolver(db);
  return async (input) => {
    const parsed = input.repoUrl ? parsePluginGitHttpsUrl(input.repoUrl) : null;
    if (!parsed || parsed.host === "github.com" || parsed.host === "www.github.com") return github(input);
    return plugin(input);
  };
}
