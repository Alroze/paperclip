import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { companies, createDb } from "@paperclipai/db";
import { projectService } from "../services/projects.js";
import { normalizeProjectGitSourceUrl, resolveProjectGitSources } from "../services/project-git-sources.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const claims = vi.hoisted(() => ({
  list: vi.fn(),
}));
vi.mock("../services/plugin-git-providers.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../services/plugin-git-providers.js")>()),
  listReadyGitProviderClaims: claims.list,
}));

const azureClaim = {
  pluginId: "p1",
  pluginKey: "azure.plugin",
  providerKey: "azure-devops",
  displayName: "Azure DevOps",
  patterns: [{ kind: "exact" as const, host: "dev.azure.com" }, { kind: "suffix" as const, domain: "visualstudio.com" }],
  capabilities: ["git.credentials.provide"],
};

describe("normalizeProjectGitSourceUrl", () => {
  it("normalizes plain https repository URLs", () => {
    expect(normalizeProjectGitSourceUrl("https://Dev.Azure.com/org/proj/_git/repo.git/").url).toBe("https://dev.azure.com/org/proj/_git/repo");
    expect(normalizeProjectGitSourceUrl("https://git.example.com/team/repo").host).toBe("git.example.com");
  });

  it("rejects non-https, credentialed, ported, query, github, and pathless URLs", () => {
    for (const bad of [
      "http://git.example.com/a/b",
      "ssh://git@git.example.com/a/b",
      "https://user:pw@git.example.com/a/b",
      "https://git.example.com:8443/a/b",
      "https://git.example.com/a/b?token=1",
      "https://git.example.com/a/b#frag",
      "https://github.com/a/b",
      "https://www.github.com/a/b",
      "https://git.example.com/onlyone",
      "https://git.example.com/a/../b",
      "not a url",
    ]) {
      expect(() => normalizeProjectGitSourceUrl(bad), bad).toThrow();
    }
  });
});

describe("resolveProjectGitSources", () => {
  it("attributes hosts served by a plugin and falls back to plain git", async () => {
    claims.list.mockResolvedValue([azureClaim]);
    const resolved = await resolveProjectGitSources({} as never, "company", [
      { url: "https://dev.azure.com/org/proj/_git/repo" },
      { url: "https://org.visualstudio.com/proj/_git/other", name: "Other" },
      { url: "https://git.example.com/team/lib" },
    ]);
    expect(resolved.map((source) => [source.providerKey, source.name, source.pluginKey])).toEqual([
      ["azure-devops", "repo", "azure.plugin"],
      ["azure-devops", "Other", "azure.plugin"],
      ["git", "lib", null],
    ]);
  });

  it("rejects a mismatched provider key and duplicate repositories", async () => {
    claims.list.mockResolvedValue([azureClaim]);
    await expect(resolveProjectGitSources({} as never, "company", [
      { url: "https://git.example.com/team/lib", providerKey: "azure-devops" },
    ])).rejects.toThrow(/not served/);
    await expect(resolveProjectGitSources({} as never, "company", [
      { url: "https://git.example.com/team/lib" },
      { url: "https://git.example.com/Team/Lib.git" },
    ])).rejects.toThrow(/more than once/);
  });
});

const support = await getEmbeddedPostgresTestSupport();
(support.supported ? describe : describe.skip)("project git source persistence", () => {
  let temp: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  let companyId: string;
  const source = (name: string, providerKey = "azure-devops") => ({
    id: `https://dev.azure.com/org/proj/_git/${name}`,
    url: `https://dev.azure.com/org/proj/_git/${name}`,
    name,
    providerKey,
  });

  beforeAll(async () => {
    temp = await startEmbeddedPostgresTestDatabase("paperclip-git-sources-");
    db = createDb(temp.connectionString);
    [companyId] = (await db.insert(companies).values({ name: "Git sources", issuePrefix: "GSRC" }).returning()).map((company) => company.id);
  }, 20_000);
  afterAll(async () => { await temp?.cleanup(); });

  it("links, updates, promotes, and detaches provider-keyed sources without touching other workspaces", async () => {
    const svc = projectService(db);
    const created = await svc.create(companyId, { name: "Mixed" });
    const github = await svc.createWorkspace(created.id, { repoUrl: "https://github.com/o/r", metadata: { githubRepositoryId: "7" } });
    const local = await svc.createWorkspace(created.id, { cwd: "/tmp/ado-local", repoUrl: source("keep").url, remoteProvider: "azure-devops", metadata: { gitSourceId: source("keep").id, gitSourceProvider: "azure-devops", retained: true } });

    const linked = await svc.replaceGitSources(created.id, [source("one"), source("two")], source("two").id);
    const byUrl = new Map(linked!.workspaces.map((workspace) => [workspace.repoUrl, workspace]));
    expect(byUrl.get(source("one").url)).toMatchObject({ remoteProvider: "azure-devops", metadata: { gitSourceId: source("one").id, gitSourceProvider: "azure-devops" } });
    expect(byUrl.get(source("two").url)?.isPrimary).toBe(true);
    expect(linked!.workspaces.find((workspace) => workspace.id === github!.id)?.repoUrl).toBe("https://github.com/o/r");
    expect(linked!.workspaces.find((workspace) => workspace.id === local!.id)).toMatchObject({ cwd: "/tmp/ado-local", repoUrl: null, remoteProvider: null, metadata: { retained: true } });

    const renamed = await svc.replaceGitSources(created.id, [{ ...source("one"), name: "Renamed" }]);
    expect(renamed!.workspaces.filter((workspace) => workspace.metadata?.gitSourceId).map((workspace) => workspace.name)).toEqual(["Renamed"]);
    expect(renamed!.workspaces.find((workspace) => workspace.id === github!.id)).toBeTruthy();

    const repeated = await svc.replaceGitSources(created.id, [{ ...source("one"), name: "Renamed" }]);
    expect(repeated!.workspaces).toHaveLength(renamed!.workspaces.length);
  });
});
