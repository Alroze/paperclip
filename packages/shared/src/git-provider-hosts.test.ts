import { describe, expect, it } from "vitest";
import { pluginManifestV1Schema } from "./validators/plugin.js";
import {
  gitHostMatchesPattern,
  gitHostPatternClaimsBuiltInHost,
  gitHostPatternsOverlap,
  parseGitHostPattern,
} from "./git-provider-hosts.js";

function manifest(gitProviders: unknown, capabilities: string[] = ["git.credentials.provide"]) {
  return {
    id: "example.git-host",
    apiVersion: 1,
    version: "1.0.0",
    displayName: "Git host",
    description: "Git host",
    author: "Tests",
    categories: ["connector"],
    capabilities,
    entrypoints: { worker: "worker.js" },
    gitProviders,
  };
}

const provider = (hosts: string[], providerKey = "example-git") => ({ providerKey, displayName: "Example", hosts });

describe("git host patterns", () => {
  it("parses exact hosts and suffix patterns", () => {
    expect(parseGitHostPattern("Dev.Azure.com")).toEqual({ kind: "exact", host: "dev.azure.com" });
    expect(parseGitHostPattern("*.visualstudio.com")).toEqual({ kind: "suffix", domain: "visualstudio.com" });
    for (const bad of ["*.com", "*", "https://dev.azure.com", "a b", "host:8080", "-bad.example.com", ""]) {
      expect(parseGitHostPattern(bad)).toBeNull();
    }
  });

  it("matches only subdomains for suffix patterns", () => {
    const suffix = parseGitHostPattern("*.visualstudio.com")!;
    expect(gitHostMatchesPattern("org.visualstudio.com", suffix)).toBe(true);
    expect(gitHostMatchesPattern("visualstudio.com", suffix)).toBe(false);
    expect(gitHostMatchesPattern("evilvisualstudio.com", suffix)).toBe(false);
  });

  it("detects overlap between exact and suffix patterns", () => {
    const a = parseGitHostPattern("*.example.com")!;
    expect(gitHostPatternsOverlap(a, parseGitHostPattern("git.example.com")!)).toBe(true);
    expect(gitHostPatternsOverlap(a, parseGitHostPattern("*.git.example.com")!)).toBe(true);
    expect(gitHostPatternsOverlap(a, parseGitHostPattern("*.example.org")!)).toBe(false);
  });

  it("flags patterns that cover GitHub", () => {
    expect(gitHostPatternClaimsBuiltInHost(parseGitHostPattern("github.com")!)).toBe(true);
    expect(gitHostPatternClaimsBuiltInHost(parseGitHostPattern("*.github.com")!)).toBe(true);
    expect(gitHostPatternClaimsBuiltInHost(parseGitHostPattern("github.example.com")!)).toBe(false);
  });
});

describe("gitProviders manifest validation", () => {
  it("accepts a provider with hosts and the credentials capability", () => {
    expect(pluginManifestV1Schema.safeParse(manifest([provider(["dev.azure.com", "*.visualstudio.com"])])).success).toBe(true);
  });

  it("requires a git provider capability", () => {
    expect(pluginManifestV1Schema.safeParse(manifest([provider(["dev.azure.com"])], ["jobs.schedule"])).success).toBe(false);
    expect(pluginManifestV1Schema.safeParse(manifest([provider(["dev.azure.com"])], ["git.pull-requests.resolve"])).success).toBe(true);
  });

  it("rejects github hosts and the reserved github provider key", () => {
    expect(pluginManifestV1Schema.safeParse(manifest([provider(["github.com"])])).success).toBe(false);
    expect(pluginManifestV1Schema.safeParse(manifest([provider(["*.github.com"])])).success).toBe(false);
    expect(pluginManifestV1Schema.safeParse(manifest([provider(["git.example.com"], "github")])).success).toBe(false);
  });

  it("rejects overlapping hosts across providers and duplicate provider keys", () => {
    expect(pluginManifestV1Schema.safeParse(manifest([
      provider(["*.example.com"], "one"),
      provider(["git.example.com"], "two"),
    ])).success).toBe(false);
    expect(pluginManifestV1Schema.safeParse(manifest([
      provider(["a.example.com"], "one"),
      provider(["b.example.com"], "one"),
    ])).success).toBe(false);
  });

  it("rejects malformed host entries", () => {
    expect(pluginManifestV1Schema.safeParse(manifest([provider(["http://dev.azure.com"])])).success).toBe(false);
    expect(pluginManifestV1Schema.safeParse(manifest([provider(["*.com"])])).success).toBe(false);
    expect(pluginManifestV1Schema.safeParse(manifest([provider([])])).success).toBe(false);
  });
});
