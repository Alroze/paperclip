// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { Project } from "@paperclipai/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { projectsApi } from "@/api/projects";
import { ProjectGitSources, projectGitSourceWorkspaces } from "./ProjectGitSources";

vi.mock("@/api/projects", () => ({ projectsApi: { gitSourceProviders: vi.fn(), setGitSources: vi.fn() } }));
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const workspace = (overrides: Record<string, unknown>) => ({ id: "w", projectId: "p", companyId: "c", name: "repo", repoUrl: null, metadata: null, ...overrides });
const project = {
  id: "p", urlKey: "p", companyId: "c",
  workspaces: [
    workspace({ id: "a", name: "repo", repoUrl: "https://git.example.com/org/repo", metadata: { gitSourceId: "https://git.example.com/org/repo", gitSourceProvider: "example-git" } }),
    workspace({ id: "b", repoUrl: "https://github.com/o/r", metadata: { githubRepositoryId: "1" } }),
  ],
} as unknown as Project;

const clients: QueryClient[] = [];
afterEach(() => { clients.forEach((client) => client.clear()); clients.length = 0; vi.clearAllMocks(); document.body.innerHTML = ""; });

async function render() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  clients.push(client);
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => { root.render(<QueryClientProvider client={client}><ProjectGitSources project={project} /></QueryClientProvider>); });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  return { container, cleanup: () => act(async () => root.unmount()) };
}

describe("ProjectGitSources", () => {
  it("selects only workspaces linked through git sources", () => {
    expect(projectGitSourceWorkspaces(project.workspaces).map((entry) => entry.id)).toEqual(["a"]);
  });

  it("lists linked repositories with their provider and removes one through the git-sources endpoint", async () => {
    vi.mocked(projectsApi.gitSourceProviders).mockResolvedValue([{ providerKey: "example-git", displayName: "Example Git", hosts: ["git.example.com"], pluginKey: "x" }]);
    vi.mocked(projectsApi.setGitSources).mockResolvedValue(project);
    const view = await render();
    try {
      expect(view.container.textContent).toContain("Example Git");
      expect(view.container.textContent).toContain("https://git.example.com/org/repo");
      const remove = [...view.container.querySelectorAll("button")].find((button) => button.textContent === "Remove")!;
      await act(async () => { remove.click(); });
      expect(projectsApi.setGitSources).toHaveBeenCalledWith("p", []);
    } finally {
      await view.cleanup();
    }
  });
});
