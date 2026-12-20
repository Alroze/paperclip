import { and, eq } from "drizzle-orm";
import { issues, type Db } from "@paperclipai/db";
import type { PluginGitCredentialRequest, PluginGitCredentialResult } from "@paperclipai/plugin-sdk";
import { logger } from "../middleware/logger.js";
import { buildPluginGitAuthInvocation, type GitAuthInvocation, type PluginGitAuthMaterial } from "./git-credentials.js";
import {
  findGitProviderClaimForHost,
  listReadyGitProviderClaims,
  parsePluginGitHttpsUrl,
} from "./plugin-git-providers.js";
import { getRegisteredPluginWorkerManager } from "./plugin-worker-registry.js";

const CREDENTIAL_CALL_TIMEOUT_MS = 15_000;
const MAX_TOKEN_LENGTH = 4096;
const MAX_HEADER_LENGTH = 8192;
const MAX_USERNAME_LENGTH = 256;
const DEFAULT_USERNAME = "git";
const EXPIRY_SAFETY_MS = 30_000;

export interface PluginGitCredentialContext {
  issueId?: string | null;
  heartbeatRunId?: string | null;
  agentId?: string | null;
  purpose?: "workspace_prepare";
}

export interface PluginGitCredentialLease {
  invocation: GitAuthInvocation;
  expiresAtMs: number | null;
}

const CONTROL_CHARACTERS = /[\0\r\n]/;

export function parsePluginGitCredentialResult(
  result: PluginGitCredentialResult | null | undefined,
  now = Date.now(),
): { material: PluginGitAuthMaterial; expiresAtMs: number | null } | null {
  if (!result || typeof result !== "object") return null;
  const token = typeof result.token === "string" ? result.token : "";
  const header = typeof result.authorizationHeader === "string" ? result.authorizationHeader : "";
  if ((token ? 1 : 0) + (header ? 1 : 0) !== 1) return null;
  let expiresAtMs: number | null = null;
  if (result.expiresAt != null) {
    expiresAtMs = Date.parse(result.expiresAt);
    if (!Number.isFinite(expiresAtMs) || expiresAtMs <= now) return null;
  }
  if (token) {
    const username = typeof result.username === "string" && result.username ? result.username : DEFAULT_USERNAME;
    if (
      token.length > MAX_TOKEN_LENGTH || CONTROL_CHARACTERS.test(token) || token.startsWith("secret://") ||
      username.length > MAX_USERNAME_LENGTH || CONTROL_CHARACTERS.test(username)
    ) return null;
    return { material: { kind: "token", username, token }, expiresAtMs };
  }
  if (header.length > MAX_HEADER_LENGTH || CONTROL_CHARACTERS.test(header)) return null;
  return { material: { kind: "header", authorizationHeader: header }, expiresAtMs };
}

export function createPluginGitCredentialResolver(
  db: Db,
  companyId: string,
  context: PluginGitCredentialContext | undefined,
  getWorkerManager = () => getRegisteredPluginWorkerManager(db),
) {
  const leases = new Map<string, Promise<PluginGitCredentialLease | null>>();

  async function projectScope() {
    if (!context?.issueId) return { projectId: null, projectWorkspaceId: null };
    const [row] = await db
      .select({ projectId: issues.projectId, projectWorkspaceId: issues.projectWorkspaceId })
      .from(issues)
      .where(and(eq(issues.id, context.issueId), eq(issues.companyId, companyId)));
    return { projectId: row?.projectId ?? null, projectWorkspaceId: row?.projectWorkspaceId ?? null };
  }

  async function lease(remoteUrl: string): Promise<PluginGitCredentialLease | null> {
    const parsed = parsePluginGitHttpsUrl(remoteUrl);
    if (!parsed) return null;
    const claim = findGitProviderClaimForHost(await listReadyGitProviderClaims(db, companyId), parsed.host);
    if (!claim || !claim.capabilities.includes("git.credentials.provide")) return null;
    const workerManager = getWorkerManager();
    if (!workerManager?.isRunning(claim.pluginId)) {
      logger.warn({ pluginKey: claim.pluginKey, host: parsed.host }, "git credential provider plugin is not running");
      return null;
    }
    const scope = await projectScope();
    const request: PluginGitCredentialRequest = {
      companyId,
      providerKey: claim.providerKey,
      host: parsed.host,
      remoteUrl: `${parsed.url.origin}${parsed.url.pathname}`,
      operation: context?.heartbeatRunId && context.agentId && context.purpose !== "workspace_prepare" ? "write" : "read",
      projectId: scope.projectId,
      projectWorkspaceId: scope.projectWorkspaceId,
      issueId: context?.issueId ?? null,
      agentId: context?.agentId ?? null,
      runId: context?.heartbeatRunId ?? null,
    };
    let raw: PluginGitCredentialResult | null;
    try {
      raw = await workerManager.call(claim.pluginId, "resolveGitCredential", request, CREDENTIAL_CALL_TIMEOUT_MS);
    } catch (err) {
      logger.warn(
        { pluginKey: claim.pluginKey, host: parsed.host, error: err instanceof Error ? err.message : "unknown" },
        "git credential provider plugin failed",
      );
      return null;
    }
    const parsedResult = parsePluginGitCredentialResult(raw);
    if (!parsedResult) {
      if (raw) logger.warn({ pluginKey: claim.pluginKey, host: parsed.host }, "git credential provider returned an unusable credential");
      return null;
    }
    return {
      invocation: buildPluginGitAuthInvocation(parsed.host, parsedResult.material),
      expiresAtMs: parsedResult.expiresAtMs,
    };
  }

  return async (remoteUrl: string): Promise<GitAuthInvocation | null> => {
    const parsed = parsePluginGitHttpsUrl(remoteUrl);
    if (!parsed) return null;
    const cached = leases.get(parsed.host);
    if (cached) {
      const existing = await cached;
      if (!existing || existing.expiresAtMs === null || existing.expiresAtMs - EXPIRY_SAFETY_MS > Date.now()) {
        return existing?.invocation ?? null;
      }
      leases.delete(parsed.host);
    }
    const pending = lease(remoteUrl);
    leases.set(parsed.host, pending);
    try {
      const resolved = await pending;
      if (!resolved) leases.delete(parsed.host);
      return resolved?.invocation ?? null;
    } catch (err) {
      leases.delete(parsed.host);
      throw err;
    }
  };
}
