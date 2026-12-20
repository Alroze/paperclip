import { describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";
import type { IssueWorkProduct } from "@paperclipai/shared";
import { nativePullRequestCompletionKey } from "../services/native-runtime/native-pull-request-completion.ts";
import {
  createPluginPullRequestResolver,
  createPluginWorkspaceDeliveryResolver,
  extractPluginPullRequestReferences,
  normalizeDeliveryDestinationBranch,
} from "../services/plugin-git-pull-requests.ts";
import { refreshPullRequestWorkProductMetadata } from "../services/work-products.ts";
import type { PluginGitProviderClaim } from "../services/plugin-git-providers.ts";

const claim: PluginGitProviderClaim = {
  pluginId: "plugin-1",
  pluginKey: "azure.plugin",
  providerKey: "azure-devops",
  displayName: "Azure DevOps",
  patterns: [{ kind: "exact", host: "dev.azure.com" }, { kind: "suffix", domain: "visualstudio.com" }],
  capabilities: ["git.pull-requests.resolve"],
};
const sha = "a".repeat(40);
const mergeSha = "b".repeat(40);

function fakeWorkerManager(handlers: { resolvePullRequest?: (params: unknown) => unknown; findPullRequests?: (params: unknown) => unknown }) {
  return {
    isRunning: () => true,
    call: vi.fn(async (_id: string, method: "resolvePullRequest" | "findPullRequests", params: unknown) => handlers[method]!(params)),
  };
}

function resolverWith(manager: ReturnType<typeof fakeWorkerManager>) {
  const resolver = createPluginPullRequestResolver({} as Db, () => manager as never);
  vi.spyOn(resolver, "claimsFor").mockResolvedValue([claim]);
  return resolver;
}

describe("extractPluginPullRequestReferences", () => {
  it("finds URLs on provider hosts only, trims punctuation, and dedupes", () => {
    const refs = extractPluginPullRequestReferences([claim], [
      "see https://dev.azure.com/org/proj/_git/repo/pullrequest/12.",
      "https://dev.azure.com/org/proj/_git/repo/pullrequest/12?_a=files",
      "https://github.com/o/r/pull/1",
      "https://evil-dev.azure.com/x/y",
      "https://org.visualstudio.com/proj/_git/repo/pullrequest/3",
      null,
    ]);
    expect(refs.map((ref) => ref.url)).toEqual([
      "https://dev.azure.com/org/proj/_git/repo/pullrequest/12",
      "https://org.visualstudio.com/proj/_git/repo/pullrequest/3",
    ]);
    expect(refs[0]).toMatchObject({ providerKey: "azure-devops", pluginId: "plugin-1", host: "dev.azure.com" });
  });

  it("returns nothing without claims", () => {
    expect(extractPluginPullRequestReferences([], ["https://dev.azure.com/org/proj/_git/repo/pullrequest/12"])).toEqual([]);
  });
});

describe("plugin pull request details", () => {
  const [reference] = extractPluginPullRequestReferences([claim], ["https://dev.azure.com/org/proj/_git/repo/pullrequest/12"]);

  it("maps a merged record to merged details", async () => {
    const manager = fakeWorkerManager({ resolvePullRequest: () => ({ url: reference!.url, state: "merged", headRef: "feat", headSha: sha, baseRef: "main", additions: 3 }) });
    const details = await createPluginPullRequestResolver({} as Db, () => manager as never).resolveDetails("company", reference!);
    expect(details).toMatchObject({ state: "merged", workProductState: "merged", headSha: sha, baseRef: "main", additions: 3 });
    expect(manager.call).toHaveBeenCalledWith("plugin-1", "resolvePullRequest", expect.objectContaining({ providerKey: "azure-devops", url: reference!.url }), expect.any(Number));
  });

  it("reports unknown when the plugin returns nothing or fails", async () => {
    const missing = fakeWorkerManager({ resolvePullRequest: () => null });
    expect((await createPluginPullRequestResolver({} as Db, () => missing as never).resolveDetails("c", reference!)).state).toBe("unknown");
    const failing = fakeWorkerManager({ resolvePullRequest: () => { throw new Error("boom"); } });
    expect((await createPluginPullRequestResolver({} as Db, () => failing as never).resolveDetails("c", reference!)).state).toBe("unknown");
  });

  it("treats open, draft, and closed as not merged", async () => {
    for (const state of ["open", "draft", "closed"] as const) {
      const manager = fakeWorkerManager({ resolvePullRequest: () => ({ url: reference!.url, state }) });
      const details = await createPluginPullRequestResolver({} as Db, () => manager as never).resolveDetails("c", reference!);
      expect(details.state).toBe("open");
      expect(details.workProductState).toBe(state);
    }
  });
});

describe("plugin workspace delivery", () => {
  const input = { companyId: "company", repoUrl: "https://dev.azure.com/org/proj/_git/repo", headSha: sha, destinationRef: "origin/main" };
  const merged = { url: "https://dev.azure.com/org/proj/_git/repo/pullrequest/12", number: 12, state: "merged", headSha: sha, baseRef: "refs/heads/main", mergeCommitSha: mergeSha };

  it("proves delivery from a merged pull request for the head into the destination branch", async () => {
    const manager = fakeWorkerManager({ findPullRequests: () => ({ pullRequests: [merged], complete: true }) });
    const result = await createPluginWorkspaceDeliveryResolver({} as Db, resolverWith(manager))(input);
    expect(result).toEqual({
      status: "delivered", headSha: sha, destinationRef: "refs/heads/main", destinationTipSha: mergeSha,
      evidence: { kind: "merged_pr", number: 12, mergeCommitSha: mergeSha },
    });
    expect(manager.call).toHaveBeenCalledWith("plugin-1", "findPullRequests",
      expect.objectContaining({ headSha: sha, baseRef: "main", repoUrl: "https://dev.azure.com/org/proj/_git/repo" }), expect.any(Number));
  });

  it("does not accept a merge into another branch, another head, or without a merge commit", async () => {
    for (const pr of [{ ...merged, baseRef: "release" }, { ...merged, headSha: "c".repeat(40) }, { ...merged, mergeCommitSha: null }, { ...merged, state: "open" }]) {
      const manager = fakeWorkerManager({ findPullRequests: () => ({ pullRequests: [pr], complete: true }) });
      expect((await createPluginWorkspaceDeliveryResolver({} as Db, resolverWith(manager))(input)).status).toBe("not_delivered");
    }
  });

  it("is unknown when the provider answer may be incomplete, fails, or the host is unclaimed", async () => {
    const incomplete = fakeWorkerManager({ findPullRequests: () => ({ pullRequests: [], complete: false }) });
    expect(await createPluginWorkspaceDeliveryResolver({} as Db, resolverWith(incomplete))(input)).toEqual({ status: "unknown", reason: "provider_incomplete" });
    const failing = fakeWorkerManager({ findPullRequests: () => { throw new Error("boom"); } });
    expect(await createPluginWorkspaceDeliveryResolver({} as Db, resolverWith(failing))(input)).toEqual({ status: "unknown", reason: "provider_unavailable" });
    expect((await createPluginWorkspaceDeliveryResolver({} as Db, resolverWith(incomplete))({ ...input, repoUrl: "https://git.example.com/a/b" })).status).toBe("unknown");
    expect((await createPluginWorkspaceDeliveryResolver({} as Db, resolverWith(incomplete))({ ...input, destinationRef: "HEAD" })).status).toBe("unknown");
  });
});

describe("normalizeDeliveryDestinationBranch", () => {
  it("accepts branch forms and rejects commits, tags, and HEAD", () => {
    expect(normalizeDeliveryDestinationBranch("origin/main")).toBe("main");
    expect(normalizeDeliveryDestinationBranch("refs/remotes/origin/release/1")).toBe("release/1");
    expect(normalizeDeliveryDestinationBranch("refs/heads/main")).toBe("main");
    expect(normalizeDeliveryDestinationBranch("main")).toBe("main");
    for (const bad of ["HEAD", sha, "refs/tags/v1", "", null]) expect(normalizeDeliveryDestinationBranch(bad as string | null)).toBeNull();
  });
});

describe("work product refresh for plugin pull requests", () => {
  const product = {
    id: "wp", companyId: "company", type: "pull_request", provider: "azure-devops",
    url: "https://dev.azure.com/org/proj/_git/repo/pullrequest/12", metadata: {},
  } as unknown as IssueWorkProduct;

  it("uses the plugin resolver when no GitHub reference is present", async () => {
    const github = vi.fn();
    const [refreshed] = await refreshPullRequestWorkProductMetadata([product], github, async () => ({
      url: product.url!,
      details: { state: "merged", headRef: "feat", headSha: sha, workProductState: "merged", baseRef: "main" },
    }));
    expect(github).not.toHaveBeenCalled();
    expect(refreshed!.metadata).toMatchObject({ state: "merged", baseRef: "main", headRef: "feat", draft: false });
  });

  it("leaves the product untouched without a plugin resolver", async () => {
    const [refreshed] = await refreshPullRequestWorkProductMetadata([product], vi.fn());
    expect(refreshed).toBe(product);
  });
});

describe("nativePullRequestCompletionKey", () => {
  it("keeps the GitHub key shape and namespaces plugin references", () => {
    expect(nativePullRequestCompletionKey({ host: "github.com", owner: "Org", repo: "Repo", number: 4 })).toBe("org/repo#4");
    const [reference] = extractPluginPullRequestReferences([claim], ["https://dev.azure.com/org/proj/_git/repo/pullrequest/12"]);
    expect(nativePullRequestCompletionKey(reference!)).toBe("azure-devops:https://dev.azure.com/org/proj/_git/repo/pullrequest/12");
  });
});
