import { randomUUID } from "node:crypto";
import { mkdirSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import {
  activityLog,
  companies,
  companySecretBindings,
  companySecretProviderConfigs,
  companySecretVersions,
  companySecrets,
  createDb,
  secretAccessEvents,
} from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { awsSecretsManagerProvider } from "../secrets/aws-secrets-manager-provider.js";
import { bitwardenSecretsManagerProvider } from "../secrets/bitwarden-secrets-manager-provider.js";
import { secretService } from "../services/secrets.js";
import { createSecretVaultSync } from "../services/secret-vault-sync.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

const ORG = "11111111-2222-4333-8444-555555555555";
const PROJECT = "99999999-aaaa-4bbb-8ccc-dddddddddddd";
const REMOTE_ID = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";

describeEmbeddedPostgres("secret move between vaults", () => {
  let stopDb: (() => Promise<void>) | null = null;
  let db!: ReturnType<typeof createDb>;
  const previousKeyFile = process.env.PAPERCLIP_SECRETS_MASTER_KEY_FILE;
  const tmp = path.join(os.tmpdir(), `paperclip-secret-move-${randomUUID()}`);

  beforeAll(async () => {
    mkdirSync(tmp, { recursive: true });
    process.env.PAPERCLIP_SECRETS_MASTER_KEY_FILE = path.join(tmp, "master.key");
    const started = await startEmbeddedPostgresTestDatabase("secret-move");
    stopDb = started.cleanup;
    db = createDb(started.connectionString);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await db.delete(activityLog);
    await db.delete(secretAccessEvents);
    await db.delete(companySecretBindings);
    await db.delete(companySecretVersions);
    await db.delete(companySecrets);
    await db.delete(companySecretProviderConfigs);
    await db.delete(companies);
  });

  afterAll(async () => {
    await stopDb?.();
    if (previousKeyFile === undefined) delete process.env.PAPERCLIP_SECRETS_MASTER_KEY_FILE;
    else process.env.PAPERCLIP_SECRETS_MASTER_KEY_FILE = previousKeyFile;
    rmSync(tmp, { recursive: true, force: true });
  });

  async function seedCompany() {
    const companyId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Acme",
      issuePrefix: `T${companyId.slice(0, 7)}`.toUpperCase(),
      status: "active",
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    return companyId;
  }

  function bitwardenPrepared(secretId = REMOTE_ID) {
    return {
      material: { scheme: "bitwarden_secrets_manager_v1", secretId, source: "managed" },
      valueSha256: "sha-bw",
      fingerprintSha256: "sha-bw",
      externalRef: secretId,
      providerVersionRef: null,
    };
  }

  async function bitwardenVault(svc: ReturnType<typeof secretService>, companyId: string, withProject = true) {
    return svc.createProviderConfig(companyId, {
      provider: "bitwarden_secrets_manager",
      displayName: "Bitwarden",
      config: { organizationId: ORG, ...(withProject ? { projectId: PROJECT } : {}), sync: { enabled: true } },
    });
  }

  async function localSecret(svc: ReturnType<typeof secretService>, companyId: string, name = "OpenAI key") {
    return svc.create(companyId, { name, provider: "local_encrypted", value: "plain-secret-value" });
  }

  it("moves a local secret to Bitwarden keeping id, bindings and key, and destroys old material", async () => {
    const companyId = await seedCompany();
    const svc = secretService(db);
    const vault = await bitwardenVault(svc, companyId);
    const secret = await localSecret(svc, companyId);
    await db.insert(companySecretBindings).values({
      companyId, secretId: secret.id, targetType: "agent", targetId: randomUUID(), configPath: "env.OPENAI", versionSelector: "latest", required: true,
    });
    const created = vi.spyOn(bitwardenSecretsManagerProvider, "createSecret").mockResolvedValue(bitwardenPrepared());

    const result = await svc.moveSecretsToVault(companyId, {
      secretIds: [secret.id], targetProvider: "bitwarden_secrets_manager", targetProviderConfigId: vault.id,
    });

    expect(result).toMatchObject({ movedCount: 1, skippedCount: 0, failedCount: 0 });
    expect(created).toHaveBeenCalledWith(expect.objectContaining({ value: "plain-secret-value", externalRef: null }));
    expect(JSON.stringify(result)).not.toContain("plain-secret-value");
    const row = await db.select().from(companySecrets).where(eq(companySecrets.id, secret.id)).then((r) => r[0]!);
    expect(row).toMatchObject({
      id: secret.id, key: secret.key, name: secret.name, provider: "bitwarden_secrets_manager",
      providerConfigId: vault.id, externalRef: REMOTE_ID, managedMode: "paperclip_managed", latestVersion: 2,
    });
    const versions = await db.select().from(companySecretVersions).where(eq(companySecretVersions.secretId, secret.id));
    expect(versions.find((v) => v.version === 1)).toMatchObject({ status: "destroyed", material: { scheme: "moved_v1", fromProvider: "local_encrypted" } });
    expect(versions.find((v) => v.version === 2)).toMatchObject({ status: "current" });
    expect(JSON.stringify(versions)).not.toContain("plain-secret-value");
    const bindings = await db.select().from(companySecretBindings).where(eq(companySecretBindings.secretId, secret.id));
    expect(bindings).toHaveLength(1);
  });

  it("moves a local secret to AWS and back to the Paperclip vault", async () => {
    const companyId = await seedCompany();
    const svc = secretService(db);
    const awsVault = await svc.createProviderConfig(companyId, {
      provider: "aws_secrets_manager", displayName: "AWS", config: { region: "us-east-1" },
    });
    const secret = await localSecret(svc, companyId);
    vi.spyOn(awsSecretsManagerProvider, "createSecret").mockResolvedValue({
      material: { scheme: "aws_secrets_manager_v1", secretId: "arn:aws:x", versionId: "v1", source: "managed" },
      valueSha256: "sha-aws", fingerprintSha256: "sha-aws", externalRef: "arn:aws:x", providerVersionRef: "v1",
    });
    const resolve = vi.spyOn(awsSecretsManagerProvider, "resolveVersion").mockResolvedValue("plain-secret-value");
    const remoteDelete = vi.spyOn(awsSecretsManagerProvider, "deleteOrArchive").mockResolvedValue();

    const out = await svc.moveSecretsToVault(companyId, {
      secretIds: [secret.id], targetProvider: "aws_secrets_manager", targetProviderConfigId: awsVault.id,
    });
    expect(out.movedCount).toBe(1);

    const back = await svc.moveSecretsToVault(companyId, {
      secretIds: [secret.id], targetProvider: "local_encrypted", targetProviderConfigId: null, sourceCleanup: "delete",
    });
    expect(back).toMatchObject({ movedCount: 1 });
    expect(back.results[0]!.warning).toBeNull();
    expect(resolve).toHaveBeenCalled();
    expect(remoteDelete).toHaveBeenCalledWith(expect.objectContaining({ mode: "delete" }));
    const row = await db.select().from(companySecrets).where(eq(companySecrets.id, secret.id)).then((r) => r[0]!);
    expect(row).toMatchObject({ provider: "local_encrypted", providerConfigId: null, latestVersion: 3 });
    const value = await svc.resolveSecretValue(companyId, secret.id, "latest");
    expect(value).toBe("plain-secret-value");
  });

  it("keeps the remote copy by default and reports it, deletes it when asked, and tolerates cleanup failure", async () => {
    const companyId = await seedCompany();
    const svc = secretService(db);
    const awsVault = await svc.createProviderConfig(companyId, {
      provider: "aws_secrets_manager", displayName: "AWS", config: { region: "us-east-1" },
    });
    const prepared = {
      material: { scheme: "aws_secrets_manager_v1", secretId: "arn:aws:x", versionId: "v1", source: "managed" },
      valueSha256: "sha-aws", fingerprintSha256: "sha-aws", externalRef: "arn:aws:x", providerVersionRef: "v1",
    };
    vi.spyOn(awsSecretsManagerProvider, "createSecret").mockResolvedValue(prepared);
    vi.spyOn(awsSecretsManagerProvider, "resolveVersion").mockResolvedValue("plain-secret-value");
    const remoteDelete = vi.spyOn(awsSecretsManagerProvider, "deleteOrArchive");

    for (const [cleanup, deleteFails] of [["keep", false], ["delete", true]] as const) {
      const secret = await localSecret(svc, companyId, `s-${cleanup}`);
      await svc.moveSecretsToVault(companyId, { secretIds: [secret.id], targetProvider: "aws_secrets_manager", targetProviderConfigId: awsVault.id });
      remoteDelete.mockReset();
      if (deleteFails) remoteDelete.mockRejectedValue(new Error("boom"));
      const out = await svc.moveSecretsToVault(companyId, { secretIds: [secret.id], targetProvider: "local_encrypted", sourceCleanup: cleanup });
      expect(out.results[0]!.status).toBe("moved");
      if (cleanup === "keep") {
        expect(remoteDelete).not.toHaveBeenCalled();
        expect(out.results[0]!.warning).toMatch(/left in the old vault/);
      } else {
        expect(remoteDelete).toHaveBeenCalledTimes(1);
        expect(out.results[0]!.warning).toMatch(/could not be deleted/);
        const row = await db.select().from(companySecrets).where(eq(companySecrets.id, secret.id)).then((r) => r[0]!);
        expect(row.provider).toBe("local_encrypted");
      }
    }
  });

  it("refuses linked sources, same-vault moves, pinned bindings and ineligible targets", async () => {
    const companyId = await seedCompany();
    const svc = secretService(db);
    const linkOnly = await bitwardenVault(svc, companyId, false);
    const local = await localSecret(svc, companyId);
    const awsVault = await svc.createProviderConfig(companyId, {
      provider: "aws_secrets_manager", displayName: "AWS", config: { region: "us-east-1" },
    });
    const linked = await svc.create(companyId, {
      name: "linked", provider: "aws_secrets_manager", providerConfigId: awsVault.id, managedMode: "external_reference", externalRef: "arn:aws:linked",
    });
    const pinned = await localSecret(svc, companyId, "pinned");
    await db.insert(companySecretBindings).values({
      companyId, secretId: pinned.id, targetType: "agent", targetId: randomUUID(), configPath: "env.X", versionSelector: "1", required: true,
    });

    const out = await svc.moveSecretsToVault(companyId, {
      secretIds: [linked.id, local.id], targetProvider: "local_encrypted",
    });
    expect(out.results.map((r) => r.status)).toEqual(["skipped", "skipped"]);
    const pinnedOut = await svc.moveSecretsToVault(companyId, {
      secretIds: [pinned.id], targetProvider: "bitwarden_secrets_manager", targetProviderConfigId: (await bitwardenVault(svc, companyId)).id,
    });
    expect(pinnedOut.results[0]!.reason).toMatch(/pins this secret/);
    expect(out.results[0]!.reason).toMatch(/Linked secrets/);
    expect(out.results[1]!.reason).toMatch(/already in this vault/);

    const noProject = await svc.moveSecretsToVault(companyId, {
      secretIds: [local.id], targetProvider: "bitwarden_secrets_manager", targetProviderConfigId: linkOnly.id,
    });
    expect(noProject.results[0]!.status).toBe("skipped");
    expect(noProject.results[0]!.reason).toMatch(/link-only/);
    const unchanged = await db.select().from(companySecrets).where(eq(companySecrets.id, local.id)).then((r) => r[0]!);
    expect(unchanged).toMatchObject({ provider: "local_encrypted", latestVersion: 1 });

    await expect(
      svc.moveSecretsToVault(companyId, { secretIds: [local.id], targetProvider: "gcp_secret_manager", targetProviderConfigId: randomUUID() }),
    ).rejects.toThrow();
  });

  it("aborts and deletes the target copy when a concurrent rotation wins", async () => {
    const companyId = await seedCompany();
    const svc = secretService(db);
    const vault = await bitwardenVault(svc, companyId);
    const secret = await localSecret(svc, companyId);
    vi.spyOn(bitwardenSecretsManagerProvider, "createSecret").mockImplementation(async () => {
      await db.update(companySecrets).set({ latestVersion: 5 }).where(eq(companySecrets.id, secret.id));
      return bitwardenPrepared();
    });
    const rollback = vi.spyOn(bitwardenSecretsManagerProvider, "deleteOrArchive").mockResolvedValue();

    const out = await svc.moveSecretsToVault(companyId, {
      secretIds: [secret.id], targetProvider: "bitwarden_secrets_manager", targetProviderConfigId: vault.id,
    });
    expect(out.results[0]).toMatchObject({ status: "failed" });
    expect(rollback).toHaveBeenCalledWith(expect.objectContaining({ mode: "delete", externalRef: REMOTE_ID }));
    const row = await db.select().from(companySecrets).where(eq(companySecrets.id, secret.id)).then((r) => r[0]!);
    expect(row.provider).toBe("local_encrypted");
    const versions = await db.select().from(companySecretVersions).where(eq(companySecretVersions.secretId, secret.id));
    expect(versions).toHaveLength(1);
  });

  it("processes a bulk request independently so one failure does not stop the rest", async () => {
    const companyId = await seedCompany();
    const svc = secretService(db);
    const vault = await bitwardenVault(svc, companyId);
    const a = await localSecret(svc, companyId, "a");
    const b = await localSecret(svc, companyId, "b");
    const spy = vi.spyOn(bitwardenSecretsManagerProvider, "createSecret");
    spy.mockRejectedValueOnce(new Error("remote down"));
    spy.mockResolvedValueOnce(bitwardenPrepared());
    const out = await svc.moveSecretsToVault(companyId, {
      secretIds: [a.id, b.id], targetProvider: "bitwarden_secrets_manager", targetProviderConfigId: vault.id,
    });
    expect(out).toMatchObject({ movedCount: 1, failedCount: 1 });
    expect(out.results[0]!.reason).not.toContain("remote down");
  });

  it("does not import a secret moved into a synced vault as a duplicate", async () => {
    const companyId = await seedCompany();
    const svc = secretService(db);
    const vault = await bitwardenVault(svc, companyId);
    const secret = await localSecret(svc, companyId);
    vi.spyOn(bitwardenSecretsManagerProvider, "createSecret").mockResolvedValue(bitwardenPrepared());
    await svc.moveSecretsToVault(companyId, {
      secretIds: [secret.id], targetProvider: "bitwarden_secrets_manager", targetProviderConfigId: vault.id,
    });
    vi.spyOn(bitwardenSecretsManagerProvider, "linkExternalSecret").mockResolvedValue({
      material: { scheme: "bitwarden_secrets_manager_v1", secretId: REMOTE_ID, source: "external_reference" },
      valueSha256: "x", fingerprintSha256: "x", externalRef: REMOTE_ID, providerVersionRef: null,
    });
    vi.spyOn(bitwardenSecretsManagerProvider, "listRemoteSecrets").mockResolvedValue({
      secrets: [{ externalRef: REMOTE_ID, name: "paperclip/x/y/z", providerVersionRef: null, metadata: { paperclipManaged: true } }],
      nextToken: null,
    });
    const imported = vi.fn();
    const sync = createSecretVaultSync({
      store: {
        listEnabledVaults: async () => [],
        getEnabledVault: async () => null,
        listSyncedSecrets: async () => [],
        markSyncOrigin: async () => {},
        saveState: async () => {},
      },
      secrets: {
        previewRemoteImport: (id, input) => svc.previewRemoteImport(id, input),
        importRemoteSecrets: async (...args) => {
          imported(...args);
          return svc.importRemoteSecrets(...args);
        },
        update: async () => ({}),
      },
    });
    const state = await sync.syncVault({ id: vault.id, companyId, provider: "bitwarden_secrets_manager", intervalMinutes: 5, state: null });
    expect(imported).not.toHaveBeenCalled();
    expect(state.imported).toBe(0);
    const all = await db.select().from(companySecrets).where(eq(companySecrets.companyId, companyId));
    expect(all).toHaveLength(1);
  });
});
