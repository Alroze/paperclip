import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { Project, ProjectWorkspace } from "@paperclipai/shared";
import { projectsApi } from "@/api/projects";
import { describeError } from "@/api/errors";
import { queryKeys } from "@/lib/queryKeys";
import { Button } from "./ui/button";
import { Input } from "./ui/input";

type GitSource = { url: string; name: string; providerKey: string };

export function projectGitSourceWorkspaces(workspaces: ProjectWorkspace[]): ProjectWorkspace[] {
  return workspaces.filter((workspace) => typeof workspace.metadata?.gitSourceId === "string" && workspace.repoUrl);
}

export function ProjectGitSources({ project }: { project: Project }) {
  const client = useQueryClient();
  const [url, setUrl] = useState("");
  const providers = useQuery({
    queryKey: ["project-git-source-providers", project.companyId],
    queryFn: () => projectsApi.gitSourceProviders(project.companyId),
  });
  const saved = projectGitSourceWorkspaces(project.workspaces);
  const savedSources: GitSource[] = saved.map((workspace) => ({
    url: workspace.repoUrl!,
    name: workspace.name,
    providerKey: typeof workspace.metadata?.gitSourceProvider === "string" ? workspace.metadata.gitSourceProvider : "git",
  }));
  const providerName = (key: string) => providers.data?.find((provider) => provider.providerKey === key)?.displayName ?? "Git";
  const save = useMutation({
    mutationFn: (next: GitSource[]) =>
      projectsApi.setGitSources(project.id, next.map((source) => ({
        url: source.url,
        ...(source.name ? { name: source.name } : {}),
        ...(source.providerKey ? { providerKey: source.providerKey } : {}),
      }))),
    onSuccess: (updated) => {
      for (const ref of new Set([project.id, project.urlKey])) {
        client.setQueriesData({ queryKey: queryKeys.projects.detail(ref) }, updated);
        void client.invalidateQueries({ queryKey: queryKeys.projects.detail(ref) });
      }
      void client.invalidateQueries({ queryKey: queryKeys.projects.all(project.companyId) });
      setUrl("");
    },
  });
  const supportedHosts = (providers.data ?? []).flatMap((provider) => provider.hosts);
  return <section aria-label="Other git repositories" className="flex min-w-0 flex-col gap-2">
    <span className="text-xs text-muted-foreground">Other git repositories</span>
    {savedSources.map((source) => <div key={source.url} className="flex min-w-0 items-center gap-3 rounded-md border border-border px-3 py-2">
      <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-xs text-muted-foreground">{providerName(source.providerKey)}</span>
      <span className="min-w-0 flex-1 break-all text-sm">{source.url}</span>
      <Button type="button" variant="ghost" size="sm" disabled={save.isPending}
        onClick={() => save.mutate(savedSources.filter((other) => other.url !== source.url))}>Remove</Button>
    </div>)}
    <form className="flex min-w-0 flex-wrap items-center gap-2" onSubmit={(event) => {
      event.preventDefault();
      const next = url.trim();
      if (next && !save.isPending) save.mutate([...savedSources, { url: next, name: "", providerKey: "" }]);
    }}>
      <Input aria-label="Git repository URL" type="url" className="min-w-0 flex-1" placeholder="https://git.example.com/org/repo" value={url}
        disabled={save.isPending} onChange={(event) => { setUrl(event.target.value); save.reset(); }} />
      <Button type="submit" disabled={save.isPending || !url.trim()}>{save.isPending ? "Saving…" : "Add repository"}</Button>
    </form>
    {supportedHosts.length > 0 && <p className="text-xs text-muted-foreground">Authenticated hosts: {supportedHosts.join(", ")}</p>}
    {save.status === "error" && <p role="alert" className="text-sm text-destructive">{describeError(save.error).body}</p>}
  </section>;
}
