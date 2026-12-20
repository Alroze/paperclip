import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";
import type { PaperclipPluginManifestV1 } from "@paperclipai/shared";
import { buildPluginGitAuthInvocation, createGitRemoteAuthProvider } from "../services/git-credentials.ts";
import { parsePluginGitCredentialResult } from "../services/plugin-git-credential-broker.ts";
import {
  assertGitHostsAvailable,
  findGitProviderClaimForHost,
  parsePluginGitHttpsUrl,
  type PluginGitProviderClaim,
} from "../services/plugin-git-providers.ts";

function manifest(id: string, hosts: string[], providerKey = "example-git"): PaperclipPluginManifestV1 {
  return {
    id,
    apiVersion: 1,
    version: "1.0.0",
    displayName: id,
    description: id,
    author: "Tests",
    categories: ["connector"],
    capabilities: ["git.credentials.provide"],
    entrypoints: { worker: "worker.js" },
    gitProviders: [{ providerKey, displayName: "Example", hosts }],
  } as PaperclipPluginManifestV1;
}

describe("assertGitHostsAvailable", () => {
  const installed = [{ pluginKey: "one.plugin", manifestJson: manifest("one.plugin", ["dev.azure.com", "*.visualstudio.com"], "azure") }];

  it("rejects a host already served by another plugin", () => {
    expect(() => assertGitHostsAvailable(manifest("two.plugin", ["dev.azure.com"], "other"), installed)).toThrow(/conflicts/);
    expect(() => assertGitHostsAvailable(manifest("two.plugin", ["org.visualstudio.com"], "other"), installed)).toThrow(/conflicts/);
    expect(() => assertGitHostsAvailable(manifest("two.plugin", ["*.visualstudio.com"], "other"), installed)).toThrow(/conflicts/);
  });

  it("rejects a provider key already declared by another plugin", () => {
    expect(() => assertGitHostsAvailable(manifest("two.plugin", ["git.example.com"], "azure"), installed)).toThrow(/already declared/);
  });

  it("allows disjoint hosts and an upgrade of the same plugin", () => {
    expect(() => assertGitHostsAvailable(manifest("two.plugin", ["git.example.com"], "other"), installed)).not.toThrow();
    expect(() => assertGitHostsAvailable(manifest("one.plugin", ["dev.azure.com"], "azure"), installed)).not.toThrow();
  });
});

describe("findGitProviderClaimForHost", () => {
  const claim = (hosts: string[]): PluginGitProviderClaim => {
    const m = manifest("one.plugin", hosts);
    return {
      pluginId: "id",
      pluginKey: "one.plugin",
      providerKey: "example-git",
      displayName: "Example",
      patterns: hosts.map((host) => host.startsWith("*.")
        ? { kind: "suffix" as const, domain: host.slice(2) }
        : { kind: "exact" as const, host }),
      capabilities: m.capabilities,
    };
  };

  it("matches exact and suffix hosts and nothing else", () => {
    const claims = [claim(["dev.azure.com", "*.visualstudio.com"])];
    expect(findGitProviderClaimForHost(claims, "dev.azure.com")?.providerKey).toBe("example-git");
    expect(findGitProviderClaimForHost(claims, "Org.VisualStudio.com")?.providerKey).toBe("example-git");
    expect(findGitProviderClaimForHost(claims, "github.com")).toBeNull();
    expect(findGitProviderClaimForHost(claims, "evil-dev.azure.com")).toBeNull();
  });
});

describe("parsePluginGitHttpsUrl", () => {
  it("accepts plain https remotes and rejects credentials, ports, and other schemes", () => {
    expect(parsePluginGitHttpsUrl("https://dev.azure.com/org/proj/_git/repo")?.host).toBe("dev.azure.com");
    expect(parsePluginGitHttpsUrl("https://user:pw@dev.azure.com/org/repo")).toBeNull();
    expect(parsePluginGitHttpsUrl("https://dev.azure.com:8443/org/repo")).toBeNull();
    expect(parsePluginGitHttpsUrl("http://dev.azure.com/org/repo")).toBeNull();
    expect(parsePluginGitHttpsUrl("git@dev.azure.com:v3/org/proj/repo")).toBeNull();
  });
});

describe("parsePluginGitCredentialResult", () => {
  const future = new Date(Date.now() + 600_000).toISOString();

  it("accepts a token with an optional username and a future expiry", () => {
    expect(parsePluginGitCredentialResult({ token: "t", expiresAt: future })?.material).toEqual({ kind: "token", username: "git", token: "t" });
    expect(parsePluginGitCredentialResult({ token: "t", username: "me" })?.material).toEqual({ kind: "token", username: "me", token: "t" });
  });

  it("accepts an authorization header value", () => {
    expect(parsePluginGitCredentialResult({ authorizationHeader: "Bearer abc" })?.material).toEqual({ kind: "header", authorizationHeader: "Bearer abc" });
  });

  it("rejects ambiguous, empty, expired, multi-line, and secret-reference values", () => {
    expect(parsePluginGitCredentialResult(null)).toBeNull();
    expect(parsePluginGitCredentialResult({})).toBeNull();
    expect(parsePluginGitCredentialResult({ token: "t", authorizationHeader: "Bearer abc" })).toBeNull();
    expect(parsePluginGitCredentialResult({ token: "t", expiresAt: new Date(Date.now() - 1000).toISOString() })).toBeNull();
    expect(parsePluginGitCredentialResult({ token: "a\nb" })).toBeNull();
    expect(parsePluginGitCredentialResult({ token: "t", username: "a\nb" })).toBeNull();
    expect(parsePluginGitCredentialResult({ authorizationHeader: "Bearer a\r\nX: y" })).toBeNull();
    expect(parsePluginGitCredentialResult({ token: "secret://abc" })).toBeNull();
    expect(parsePluginGitCredentialResult({ token: "t", expiresAt: "not a date" })).toBeNull();
  });
});

describe("buildPluginGitAuthInvocation", () => {
  it("keeps the token out of argv and scopes the helper to the host", () => {
    const invocation = buildPluginGitAuthInvocation("dev.azure.com", { kind: "token", username: "me", token: "plugin-secret" });
    expect(invocation.source).toBe("plugin_provider");
    expect(invocation.configArgs.join(" ")).not.toContain("plugin-secret");
    expect(invocation.configArgs).toContain("credential.https://dev.azure.com.helper=" + invocation.configArgs[3]!.split("helper=")[1]);
    expect(invocation.env.PAPERCLIP_GIT_TOKEN).toBe("plugin-secret");
    expect(invocation.env.PAPERCLIP_GIT_USERNAME).toBe("me");
    expect(invocation.env.GIT_TERMINAL_PROMPT).toBe("0");
  });

  it("carries a header only in the environment", () => {
    const invocation = buildPluginGitAuthInvocation("dev.azure.com", { kind: "header", authorizationHeader: "Bearer hdr-secret" });
    expect(invocation.configArgs.join(" ")).not.toContain("hdr-secret");
    const values = Object.entries(invocation.env).filter(([key]) => key.startsWith("GIT_CONFIG_VALUE_")).map(([, value]) => value);
    expect(values).toContain("Authorization: Bearer hdr-secret");
  });

  it("refuses a host that is not a plain hostname", () => {
    expect(() => buildPluginGitAuthInvocation("evil.com;rm", { kind: "token", username: "a", token: "b" })).toThrow();
  });
});

describe("plugin credential helper execution (real git, no network)", () => {
  async function fill(description: string) {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-plugin-git-cred-"));
    try {
      const invocation = buildPluginGitAuthInvocation("dev.azure.com", { kind: "token", username: "me", token: "abc123" });
      return await new Promise<{ code: number | null; stdout: string }>((resolve, reject) => {
        const child = spawn("git", [...invocation.configArgs, "credential", "fill"], {
          cwd,
          env: { ...process.env, ...invocation.env },
          stdio: ["pipe", "pipe", "pipe"],
        });
        let stdout = "";
        child.stdout.on("data", (chunk) => { stdout += String(chunk); });
        child.on("error", reject);
        child.on("close", (code) => resolve({ code, stdout }));
        child.stdin.write(description);
        child.stdin.end();
      });
    } finally {
      await fs.rm(cwd, { recursive: true, force: true });
    }
  }

  it("answers only the scoped host over https", async () => {
    const ok = await fill("protocol=https\nhost=dev.azure.com\n\n");
    expect(ok.code).toBe(0);
    expect(ok.stdout).toContain("username=me");
    expect(ok.stdout).toContain("password=abc123");
    for (const description of ["protocol=https\nhost=github.com\n\n", "protocol=http\nhost=dev.azure.com\n\n", "protocol=https\nhost=evil.example\n\n"]) {
      const denied = await fill(description);
      expect(denied.code).not.toBe(0);
      expect(denied.stdout).not.toContain("abc123");
    }
  });
});

describe("createGitRemoteAuthProvider plugin delegation", () => {
  it("does not consult plugins for GitHub remotes or without a database", async () => {
    const secrets = {
      getByName: vi.fn(async () => ({ id: "s" })),
      resolveSecretValue: vi.fn(async () => "gh-token"),
    };
    const provider = createGitRemoteAuthProvider(null as unknown as Db, "company-1", undefined, { secrets, env: {} });
    expect(await provider("https://dev.azure.com/org/proj/_git/repo")).toBeNull();
    const github = await provider("https://github.com/example/repo.git");
    expect(github?.env.PAPERCLIP_GIT_TOKEN).toBe("gh-token");
    expect(github?.configArgs.join(" ")).toContain("credential.https://github.com.helper");
  });
});
