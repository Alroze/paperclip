import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  activityLog, agents, companies, companyMemberships, connectionGrants, createDb, heartbeatRuns, issues, plugins, toolConnections,
} from "@paperclipai/db";
import { pluginAppSlug, pluginManifestV1Schema, type PaperclipPluginManifestV1 } from "@paperclipai/shared";
import { secretService } from "../services/secrets.js";
import { toolAccessService } from "../services/tool-access.js";
import { createToolGatewayService } from "../services/tool-gateway.js";
import { setPluginConnectorWorkers } from "../services/plugin-connector-runtime.js";
import {
  getPluginConnectionCredential, listPluginConnections, registerPluginConnectionCredentialSource,
} from "../services/plugin-connection-credentials.js";
import { fillOAuthEndpointTemplate } from "../services/tool-access/oauth/discovery.js";
import type { PluginWorkerManager } from "../services/plugin-worker-manager.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const actor = { actorType: "user" as const, actorId: "plugin-oauth-admin" };
const PLUGIN_KEY = "example.microsoft";
const OTHER_PLUGIN_KEY = "example.other";
const APP = "boards";
const SLUG = pluginAppSlug(PLUGIN_KEY, APP);
const LOGIN = "https://login.example.test";
const redirectUri = "https://paperclip.fixture.test/api/tools/oauth/callback";

function manifestFor(pluginKey: string) {
  return pluginManifestV1Schema.parse({
    id: pluginKey, apiVersion: 1, version: "1.0.0", displayName: "Boards", description: "Boards connectors",
    author: "Tests", categories: ["connector"], capabilities: ["connectors.provide", "connections.credentials.read"],
    entrypoints: { worker: "worker.js" },
    apps: [{
      schemaVersion: 1, slug: APP, name: "Boards", description: "Work boards", categories: ["developer"],
      branding: { logoUrl: "/brands/apps/api-key-generic.svg" }, urlPatterns: [],
      methods: [{
        key: "roles", label: "Role tokens", transport: "plugin", auth: "api_key", ownershipModes: ["customer"],
        whenToUse: "Per-role tokens.", guidanceMd: "Paste tokens.", riskTier: "S2",
        credentialFields: [
          { key: "author_token", label: "Author token", type: "password", required: false, secret: true, placeholder: "token" },
          { key: "reviewer_token", label: "Reviewer token", type: "password", required: false, secret: true, placeholder: "token" },
        ],
        settingsSchema: { type: "object", properties: { team: { type: "string", title: "Team" } }, additionalProperties: false },
        tools: { kind: "static", list: [
          { name: "list_boards", displayName: "List boards", description: "List boards.", risk: "read", parametersSchema: { type: "object" } },
        ] },
      }, {
        key: "sign-in", label: "Sign in", transport: "plugin", auth: "oauth", ownershipModes: ["customer"],
        whenToUse: "Sign in with your account.", guidanceMd: "Sign in.", riskTier: "S2",
        oauthClientSecretRequired: true,
        defaults: {
          authorizationEndpoint: `${LOGIN}/{tenantId}/oauth2/v2.0/authorize`,
          tokenEndpoint: `${LOGIN}/{tenantId}/oauth2/v2.0/token`,
          scopesHint: ["offline_access", "boards.read"],
        },
        settingsSchema: { type: "object", properties: { tenantId: { type: "string", title: "Tenant" } }, required: ["tenantId"], additionalProperties: false },
        tools: { kind: "static", list: [
          { name: "list_boards", displayName: "List boards", description: "List boards.", risk: "read", parametersSchema: { type: "object" } },
        ] },
      }],
    }],
  }) as PaperclipPluginManifestV1;
}

describe("endpoint templates", () => {
  it("fills placeholders from connection settings and encodes them", () => {
    expect(fillOAuthEndpointTemplate("https://l.test/{tenantId}/token", { tenantId: "contoso.com" })).toBe("https://l.test/contoso.com/token");
    expect(fillOAuthEndpointTemplate("https://l.test/token", undefined)).toBe("https://l.test/token");
    expect(fillOAuthEndpointTemplate(undefined, {})).toBeNull();
  });

  it("refuses a missing or path-like value", () => {
    expect(() => fillOAuthEndpointTemplate("https://l.test/{tenantId}/token", {})).toThrow();
    expect(() => fillOAuthEndpointTemplate("https://l.test/{tenantId}/token", { tenantId: "../evil" })).toThrow();
    expect(() => fillOAuthEndpointTemplate("https://l.test/{tenantId}/token", { tenantId: "a/b" })).toThrow();
  });
});

const support = await getEmbeddedPostgresTestSupport();
(support.supported ? describe : describe.skip)("plugin-served OAuth connectors", () => {
  let db: ReturnType<typeof createDb>;
  let temp: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let keyDir: string;
  beforeAll(async () => {
    keyDir = await mkdtemp(join(tmpdir(), "plugin-oauth-secrets-"));
    vi.stubEnv("PAPERCLIP_SECRETS_MASTER_KEY_FILE", join(keyDir, "key"));
    temp = await startEmbeddedPostgresTestDatabase("paperclip-plugin-oauth-");
    db = createDb(temp.connectionString);
  }, 60_000);
  afterAll(async () => { await temp?.cleanup(); vi.unstubAllEnvs(); if (keyDir) await rm(keyDir, { recursive: true, force: true }); });
  afterEach(async () => { setPluginConnectorWorkers(null); registerPluginConnectionCredentialSource(null); await db.delete(plugins); });

  function provider() {
    const tokenRequests: URLSearchParams[] = [];
    const urls: string[] = [];
    let issued = 0;
    let expiresIn = 3600;
    const fetchFixture = vi.fn(async (url: string, init: RequestInit) => {
      urls.push(url);
      if (url === `${LOGIN}/contoso/oauth2/v2.0/token`) {
        const body = new URLSearchParams(String(init.body));
        tokenRequests.push(body);
        issued += 1;
        return Response.json({ access_token: `access-${issued}`, refresh_token: `refresh-${issued}`, expires_in: expiresIn, token_type: "Bearer", scope: "offline_access boards.read" });
      }
      return new Response(null, { status: 404 });
    });
    return { fetchFixture, tokenRequests, urls, setExpiresIn: (value: number) => { expiresIn = value; } };
  }

  async function setup() {
    const [company] = await db.insert(companies).values({ name: "Plugin OAuth", issuePrefix: `PO${randomUUID().slice(0, 6)}` }).returning();
    await db.insert(companyMemberships).values({ companyId: company.id, principalType: "user", principalId: actor.actorId, status: "active", membershipRole: "admin" });
    const [agent] = await db.insert(agents).values({ companyId: company.id, name: "Worker", role: "engineer", adapterType: "process" }).returning();
    const [pluginRow] = await db.insert(plugins).values({ pluginKey: PLUGIN_KEY, packageName: `@test/${PLUGIN_KEY}`, version: "1.0.0", manifestJson: manifestFor(PLUGIN_KEY), status: "ready" }).returning();
    const calls: Array<{ method: string; params: any }> = [];
    const manager = {
      isRunning: () => true,
      getWorker: () => ({ status: "running" }),
      call: vi.fn(async (_id: string, method: string, params: any) => {
        calls.push({ method, params: structuredClone(params) });
        if (method === "executeTool") return { content: "ok", data: { ok: true } };
        throw new Error(`unexpected ${method}`);
      }),
    } as unknown as PluginWorkerManager;
    setPluginConnectorWorkers(manager);
    const fixture = provider();
    const service = toolAccessService(db, { remoteHttpRequest: fixture.fetchFixture as never });
    const gateway = createToolGatewayService(db, {
      toolActionSigningSecret: "plugin-oauth-signing",
      oauthGrantRefresher: service.refreshOAuthGrantCredentials,
    });
    registerPluginConnectionCredentialSource((input) => gateway.resolvePluginConnectionCredential(input));
    return { company, agent, pluginRow, calls, fixture, service, gateway };
  }

  async function signIn(f: Awaited<ReturnType<typeof setup>>, name?: string) {
    const connected = await f.service.connectGalleryApp(f.company.id, {
      galleryKey: SLUG, connectionMethodKey: "sign-in", ...(name ? { name } : {}),
      settings: { tenantId: "contoso" }, oauthClient: { clientId: "client-1", clientSecret: "client-secret-1" },
    }, actor);
    const start = await f.service.startOAuth(f.company.id, connected.connectionId, { redirectUri, actor });
    const authorization = new URL(start.authorizationUrl);
    await f.service.completeOAuthCallback({
      state: authorization.searchParams.get("state")!, code: `code-${randomUUID()}`, redirectUri, actor,
    });
    return { connectionId: connected.connectionId, authorization };
  }

  it("signs in with the customer's client against tenant-specific endpoints and stores tokens as secrets", async () => {
    const f = await setup();
    const { connectionId, authorization } = await signIn(f);
    expect(`${authorization.origin}${authorization.pathname}`).toBe(`${LOGIN}/contoso/oauth2/v2.0/authorize`);
    expect(authorization.searchParams.get("client_id")).toBe("client-1");
    expect(authorization.searchParams.get("code_challenge_method")).toBe("S256");
    expect(authorization.searchParams.get("redirect_uri")).toBe(redirectUri);
    expect(f.fixture.tokenRequests[0]!.get("client_secret")).toBe("client-secret-1");
    expect(f.fixture.tokenRequests[0]!.get("code_verifier")).toBeTruthy();
    const [connection] = await db.select().from(toolConnections).where(eq(toolConnections.id, connectionId));
    expect(connection).toMatchObject({ transport: "plugin", authKind: "oauth", status: "active" });
    expect(JSON.stringify(connection!.config)).not.toContain("access-1");
    expect(JSON.stringify(connection!.config)).not.toContain("client-secret-1");
  });

  it("rejects a tenant value that would change the endpoint path", async () => {
    const f = await setup();
    const connected = await f.service.connectGalleryApp(f.company.id, {
      galleryKey: SLUG, connectionMethodKey: "sign-in", settings: { tenantId: "../evil" },
      oauthClient: { clientId: "client-1", clientSecret: "client-secret-1" },
    }, actor);
    await expect(f.service.startOAuth(f.company.id, connected.connectionId, { redirectUri, actor })).rejects.toMatchObject({ status: 422 });
  });

  it("returns the company connection credential to background work, refreshing near expiry, audited, never logged", async () => {
    const f = await setup();
    const { connectionId } = await signIn(f);
    const first = await getPluginConnectionCredential(db, { id: f.pluginRow.id, key: PLUGIN_KEY }, { companyId: f.company.id, connectionId });
    expect(first).toMatchObject({ kind: "oauth", accessToken: "access-1" });
    expect(JSON.stringify(first)).not.toContain("refresh-");

    await db.update(connectionGrants).set({ providerTenant: { oauth: { accessTokenExpiresAt: new Date(Date.now() + 5_000).toISOString() } } as never })
      .where(eq(connectionGrants.connectionId, connectionId));
    const refreshed = await getPluginConnectionCredential(db, { id: f.pluginRow.id, key: PLUGIN_KEY }, { companyId: f.company.id, connectionId });
    expect(refreshed).toMatchObject({ kind: "oauth", accessToken: "access-2" });
    expect(f.fixture.tokenRequests.at(-1)!.get("grant_type")).toBe("refresh_token");
    expect(f.fixture.tokenRequests.at(-1)!.get("refresh_token")).toBe("refresh-1");

    const audit = await db.select().from(activityLog).where(and(eq(activityLog.companyId, f.company.id), eq(activityLog.action, "plugin.connection_credential_read")));
    expect(audit).toHaveLength(2);
    expect(JSON.stringify(audit)).not.toContain("access-");
    expect(JSON.stringify(audit)).not.toContain("refresh-");
  });

  it("lists only this plugin's connections without secrets", async () => {
    const f = await setup();
    const { connectionId } = await signIn(f, "Boards (main)");
    const mine = await listPluginConnections(db, PLUGIN_KEY, f.company.id);
    expect(mine).toEqual([expect.objectContaining({ id: connectionId, name: "Boards (main)", appSlug: APP, methodKey: "sign-in", ownership: "company", settings: { tenantId: "contoso" } })]);
    expect(JSON.stringify(mine)).not.toMatch(/access-|refresh-|client-secret/);
    expect(await listPluginConnections(db, OTHER_PLUGIN_KEY, f.company.id)).toEqual([]);
  });

  it("refuses another plugin's connection and personal connections", async () => {
    const f = await setup();
    const { connectionId } = await signIn(f);
    await expect(getPluginConnectionCredential(db, { id: randomUUID(), key: OTHER_PLUGIN_KEY }, { companyId: f.company.id, connectionId }))
      .rejects.toMatchObject({ status: 404 });
    await db.update(toolConnections).set({ credentialPolicy: "per_user" }).where(eq(toolConnections.id, connectionId));
    await expect(getPluginConnectionCredential(db, { id: f.pluginRow.id, key: PLUGIN_KEY }, { companyId: f.company.id, connectionId }))
      .rejects.toMatchObject({ status: 403 });
  });

  it("delivers a fresh access token to the worker for a tool call, never the refresh token", async () => {
    const f = await setup();
    const { connectionId } = await signIn(f);
    await db.update(toolConnections).set({ credentialPolicy: "shared" }).where(eq(toolConnections.id, connectionId));
    const [issue] = await db.insert(issues).values({ companyId: f.company.id, title: "Boards", assigneeAgentId: f.agent.id }).returning();
    const [run] = await db.insert(heartbeatRuns).values({ companyId: f.company.id, agentId: f.agent.id, issueId: issue.id, scopeKind: "issue",
      invocationSource: "on_demand", status: "running", responsibleUserId: actor.actorId, contextSnapshot: { issueId: issue.id } }).returning();
    const session = await f.gateway.createSession({ companyId: f.company.id, agentId: f.agent.id, runId: run.id, issueId: issue.id });
    await f.service.finishGalleryAppConnection(f.company.id, connectionId, { enabledCatalogEntryIds: (await f.service.listCatalog(connectionId)).map(entry => entry.id),
      askFirstCatalogEntryIds: [], access: { agentIds: [f.agent.id] } }, actor);
    const tool = (await f.gateway.listToolsForSession(session.token)).find(candidate => candidate.upstreamToolName === "list_boards")!;
    await f.gateway.executeTool({ sessionToken: session.token, tool: tool.name, parameters: {}, idempotencyKey: randomUUID() });
    const call = f.calls.find(entry => entry.method === "executeTool")!;
    expect(call.params.runContext.connection.credential).toMatchObject({ kind: "oauth", accessToken: "access-1" });
    expect(JSON.stringify(call.params)).not.toContain("refresh-");
  });

  it("delivers every credential field of an API-key method, by key, to tool calls and background work", async () => {
    const f = await setup();
    const connected = await f.service.connectGalleryApp(f.company.id, {
      galleryKey: SLUG, connectionMethodKey: "roles", settings: {},
      credentialValues: { "credentials.author_token": "author-secret", "credentials.reviewer_token": "reviewer-secret" },
    }, actor);
    await f.service.finishGalleryAppConnection(f.company.id, connected.connectionId, {
      enabledCatalogEntryIds: connected.catalog.map(entry => entry.id), askFirstCatalogEntryIds: [], access: { agentIds: [] } }, actor);
    const credential = await getPluginConnectionCredential(db, { id: f.pluginRow.id, key: PLUGIN_KEY }, { companyId: f.company.id, connectionId: connected.connectionId });
    expect(credential).toMatchObject({ kind: "api_key", values: { author_token: "author-secret", reviewer_token: "reviewer-secret" } });
    expect(["author-secret", "reviewer-secret"]).toContain((credential as { value: string }).value);
  });

  it("accepts an API-key connection that fills only one optional credential field", async () => {
    const f = await setup();
    const connected = await f.service.connectGalleryApp(f.company.id, {
      galleryKey: SLUG, connectionMethodKey: "roles", settings: {},
      credentialValues: { "credentials.reviewer_token": "reviewer-secret" },
    }, actor);
    await f.service.finishGalleryAppConnection(f.company.id, connected.connectionId, {
      enabledCatalogEntryIds: connected.catalog.map(entry => entry.id), askFirstCatalogEntryIds: [], access: { agentIds: [] } }, actor);
    const credential = await getPluginConnectionCredential(db, { id: f.pluginRow.id, key: PLUGIN_KEY }, { companyId: f.company.id, connectionId: connected.connectionId });
    expect(credential).toMatchObject({ kind: "api_key", value: "reviewer-secret", values: { reviewer_token: "reviewer-secret" } });
  });

  async function connectRoles(f: Awaited<ReturnType<typeof setup>>, extra: Record<string, unknown> = {}) {
    const connected = await f.service.connectGalleryApp(f.company.id, {
      galleryKey: SLUG, connectionMethodKey: "roles", settings: { team: "alpha" },
      credentialValues: { "credentials.author_token": "author-secret" }, ...extra,
    } as never, actor);
    await f.service.finishGalleryAppConnection(f.company.id, connected.connectionId, {
      enabledCatalogEntryIds: connected.catalog.map(entry => entry.id), askFirstCatalogEntryIds: [], access: { agentIds: [] } }, actor);
    return connected;
  }
  const readCredential = (f: Awaited<ReturnType<typeof setup>>, connectionId: string) =>
    getPluginConnectionCredential(db, { id: f.pluginRow.id, key: PLUGIN_KEY }, { companyId: f.company.id, connectionId });

  it("edits settings and replaces one credential while keeping the others", async () => {
    const f = await setup();
    const connected = await connectRoles(f, { credentialValues: { "credentials.author_token": "author-secret", "credentials.reviewer_token": "reviewer-secret" } });
    await f.service.reconnectGalleryApp(connected.connectionId, f.company.id, {
      credentialValues: { "credentials.reviewer_token": "reviewer-new" }, settings: { team: "beta" },
    }, actor);
    const [row] = await db.select().from(toolConnections).where(eq(toolConnections.id, connected.connectionId));
    expect(row!.config.settings).toEqual({ team: "beta" });
    expect(await readCredential(f, connected.connectionId)).toMatchObject({ kind: "api_key", values: { author_token: "author-secret", reviewer_token: "reviewer-new" } });
  });

  it("changes only the settings when no credential is given, and rejects invalid settings", async () => {
    const f = await setup();
    const connected = await connectRoles(f);
    await f.service.reconnectGalleryApp(connected.connectionId, f.company.id, { credentialValues: {}, settings: { team: "gamma" } }, actor);
    const [row] = await db.select().from(toolConnections).where(eq(toolConnections.id, connected.connectionId));
    expect(row!.config.settings).toEqual({ team: "gamma" });
    expect(await readCredential(f, connected.connectionId)).toMatchObject({ values: { author_token: "author-secret" } });
    await expect(f.service.reconnectGalleryApp(connected.connectionId, f.company.id, { credentialValues: {}, settings: { team: 5, extra: true } }, actor))
      .rejects.toMatchObject({ status: 422 });
    await expect(f.service.reconnectGalleryApp(connected.connectionId, f.company.id, { credentialValues: {} }, actor))
      .rejects.toMatchObject({ status: 400 });
  });

  it("uses an existing company secret for a credential field on connect and on edit", async () => {
    const f = await setup();
    const vault = secretService(db);
    const picked = await vault.create(f.company.id, { name: "Shared author token", key: `shared-${randomUUID()}`, provider: "local_encrypted", value: "picked-author" }, { userId: actor.actorId });
    const connected = await connectRoles(f, { credentialValues: {}, credentialSecretIds: { "credentials.author_token": picked.id } });
    expect(await readCredential(f, connected.connectionId)).toMatchObject({ kind: "api_key", values: { author_token: "picked-author" } });
    const other = await vault.create(f.company.id, { name: "Reviewer token", key: `reviewer-${randomUUID()}`, provider: "local_encrypted", value: "picked-reviewer" }, { userId: actor.actorId });
    await f.service.reconnectGalleryApp(connected.connectionId, f.company.id, { credentialValues: {}, credentialSecretIds: { "credentials.reviewer_token": other.id } }, actor);
    expect(await readCredential(f, connected.connectionId)).toMatchObject({ values: { author_token: "picked-author", reviewer_token: "picked-reviewer" } });
    const [row] = await db.select().from(toolConnections).where(eq(toolConnections.id, connected.connectionId));
    expect(row!.credentialSecretRefs.find(ref => ref.configPath === "credentials.author_token")?.secretId).toBe(picked.id);
  });

  it("refuses a secret from another company or a made-up id", async () => {
    const f = await setup();
    const [otherCompany] = await db.insert(companies).values({ name: "Other", issuePrefix: `OT${randomUUID().slice(0, 6)}` }).returning();
    const foreign = await secretService(db).create(otherCompany.id, { name: "Foreign", key: `foreign-${randomUUID()}`, provider: "local_encrypted", value: "foreign" }, { userId: actor.actorId });
    await expect(f.service.connectGalleryApp(f.company.id, {
      galleryKey: SLUG, connectionMethodKey: "roles", settings: {}, credentialSecretIds: { "credentials.author_token": foreign.id },
    } as never, actor)).rejects.toMatchObject({ status: 400 });
    await expect(f.service.connectGalleryApp(f.company.id, {
      galleryKey: SLUG, connectionMethodKey: "roles", settings: {}, credentialSecretIds: { "credentials.author_token": randomUUID() },
    } as never, actor)).rejects.toMatchObject({ status: 400 });
  });
});
