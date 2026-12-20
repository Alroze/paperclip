import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createBitwardenSecretsManagerProvider,
  resetBitwardenClientCache,
  type BitwardenSecretsManagerGateway,
} from "../secrets/bitwarden-secrets-manager-provider.js";
import { SecretProviderClientError } from "../secrets/types.js";

const ORG = "11111111-2222-4333-8444-555555555555";
const SECRET_ID = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const TOKEN = "0.11111111-aaaa-bbbb-cccc-222222222222.supersecretpart:abcdefghijklmnop";
const VALUE = "super-secret-plaintext-value";

function gateway(overrides: Partial<BitwardenSecretsManagerGateway> = {}): BitwardenSecretsManagerGateway {
  return {
    async getSecretValue(id) {
      return { id, organizationId: ORG, key: "K", note: "", projectId: null, value: VALUE };
    },
    async createSecret() {
      return { id: SECRET_ID };
    },
    async updateSecret() {},
    async deleteSecret() {},
    async listSecretIdentifiers() {
      return [
        { id: SECRET_ID, key: "OPENAI_API_KEY", organizationId: ORG },
        { id: "bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeeeee", key: "DB_PASSWORD", organizationId: ORG },
        { id: "cccccccc-bbbb-4ccc-8ddd-eeeeeeeeeeee", key: "OTHER_ORG", organizationId: "other" },
      ];
    },
    async getSecretPlacements(ids) {
      return ids.map((id) => ({ id, projectId: "proj-1", note: "" }));
    },
    async listProjects() {
      return [{ id: "proj-1", name: "Production" }];
    },
    ...overrides,
  };
}

const vaultConfig = (config: Record<string, unknown> = { organizationId: ORG, region: "EU" }) => ({
  id: "vault-1",
  provider: "bitwarden_secrets_manager" as const,
  status: "ready",
  config,
});

describe("bitwardenSecretsManagerProvider", () => {
  const savedEnv = { ...process.env };
  afterEach(() => {
    vi.restoreAllMocks();
    resetBitwardenClientCache();
    for (const key of Object.keys(process.env)) {
      if (key.startsWith("PAPERCLIP_SECRETS_BITWARDEN_")) delete process.env[key];
    }
    Object.assign(process.env, savedEnv);
  });

  it("links an external secret by UUID without storing a value", async () => {
    const provider = createBitwardenSecretsManagerProvider({ gateway: gateway() });
    const prepared = await provider.linkExternalSecret({
      externalRef: SECRET_ID.toUpperCase(),
      providerConfig: vaultConfig(),
    });
    expect(prepared.externalRef).toBe(SECRET_ID);
    expect(prepared.material).toEqual({
      scheme: "bitwarden_secrets_manager_v1",
      secretId: SECRET_ID,
      source: "external_reference",
    });
    expect(JSON.stringify(prepared)).not.toContain(VALUE);
    await expect(
      provider.linkExternalSecret({ externalRef: "not-a-uuid", providerConfig: vaultConfig() }),
    ).rejects.toThrow(/UUID/);
  });

  it("resolves the live value and rejects secrets from another organization", async () => {
    const provider = createBitwardenSecretsManagerProvider({ gateway: gateway() });
    const prepared = await provider.linkExternalSecret({ externalRef: SECRET_ID, providerConfig: vaultConfig() });
    await expect(
      provider.resolveVersion({
        material: prepared.material,
        externalRef: prepared.externalRef,
        providerConfig: vaultConfig(),
      }),
    ).resolves.toBe(VALUE);

    const foreign = createBitwardenSecretsManagerProvider({
      gateway: gateway({
        async getSecretValue(id) {
          return { id, organizationId: "99999999-2222-4333-8444-555555555555", key: "K", note: "", projectId: null, value: VALUE };
        },
      }),
    });
    const error = await foreign
      .resolveVersion({ material: prepared.material, externalRef: SECRET_ID, providerConfig: vaultConfig() })
      .catch((e) => e);
    expect(error).toBeInstanceOf(SecretProviderClientError);
    expect(error.code).toBe("access_denied");
    expect(String(error.message) + String(error.rawMessage)).not.toContain(VALUE);
  });

  it("lists organization secrets with project names, never values, and filters by key", async () => {
    const getSecretValue = vi.fn();
    const provider = createBitwardenSecretsManagerProvider({ gateway: gateway({ getSecretValue }) });
    const listed = await provider.listRemoteSecrets!({ providerConfig: vaultConfig() });
    expect(listed.secrets.map((s) => s.name)).toEqual(["DB_PASSWORD", "OPENAI_API_KEY"]);
    expect(listed.secrets[0]).toMatchObject({ metadata: { projectName: "Production" } });
    expect(listed.nextToken).toBeNull();
    expect(JSON.stringify(listed)).not.toContain(VALUE);
    expect(getSecretValue).not.toHaveBeenCalled();

    const filtered = await provider.listRemoteSecrets!({ providerConfig: vaultConfig(), query: "openai" });
    expect(filtered.secrets.map((s) => s.externalRef)).toEqual([SECRET_ID]);

    const paged = await provider.listRemoteSecrets!({ providerConfig: vaultConfig(), pageSize: 1 });
    expect(paged.secrets).toHaveLength(1);
    expect(paged.nextToken).toBe("1");
    const second = await provider.listRemoteSecrets!({ providerConfig: vaultConfig(), pageSize: 1, nextToken: "1" });
    expect(second.secrets[0].name).toBe("OPENAI_API_KEY");
    expect(second.nextToken).toBeNull();
  });

  it("still lists secrets when project lookups fail", async () => {
    const provider = createBitwardenSecretsManagerProvider({
      gateway: gateway({
        async listProjects() {
          throw new Error("denied");
        },
      }),
    });
    const listed = await provider.listRemoteSecrets!({ providerConfig: vaultConfig() });
    expect(listed.secrets).toHaveLength(2);
    expect(listed.secrets[0].metadata).toMatchObject({ projectName: null });
  });

  const PROJECT = "99999999-aaaa-4bbb-8ccc-dddddddddddd";
  const writeVault = () => vaultConfig({ organizationId: ORG, projectId: PROJECT });
  const ctx = { companyId: "company-1", secretKey: "openai-key", secretName: "OpenAI", version: 1 };
  const managedNote = (id = "vault-1", company = "company-1", key = "openai-key") =>
    `paperclip:managed-by=paperclip\npaperclip:deployment-id=${id}\npaperclip:company-id=${company}\npaperclip:secret-key=${key}`;

  it("describes managed and linked write support", () => {
    const provider = createBitwardenSecretsManagerProvider({ gateway: gateway() });
    expect(provider.descriptor()).toMatchObject({
      id: "bitwarden_secrets_manager",
      requiresExternalRef: true,
      supportsManagedValues: true,
      supportsExternalValueWrites: true,
      supportsExternalReferences: true,
    });
  });

  it("stays link-only for creates when the vault has no project", async () => {
    const createSecret = vi.fn();
    const provider = createBitwardenSecretsManagerProvider({ gateway: gateway({ createSecret }) });
    await expect(
      provider.createSecret({ value: "x", context: ctx, providerConfig: vaultConfig() }),
    ).rejects.toThrow(/link-only/);
    expect(createSecret).not.toHaveBeenCalled();
  });

  it("creates a managed secret in the configured project with an ownership note", async () => {
    const createSecret = vi.fn(async () => ({ id: SECRET_ID }));
    const provider = createBitwardenSecretsManagerProvider({ gateway: gateway({ createSecret }) });
    const prepared = await provider.createSecret({ value: VALUE, context: ctx, providerConfig: writeVault() });
    expect(createSecret).toHaveBeenCalledWith({
      organizationId: ORG,
      key: "paperclip/vault-1/company-1/openai-key",
      value: VALUE,
      note: managedNote(),
      projectIds: [PROJECT],
    });
    expect(prepared.material).toEqual({ scheme: "bitwarden_secrets_manager_v1", secretId: SECRET_ID, source: "managed" });
    expect(prepared.providerVersionRef).toBeNull();
    expect(JSON.stringify(prepared)).not.toContain(VALUE);
  });

  it("reuses an existing Paperclip-managed secret with the same key instead of creating a duplicate", async () => {
    const createSecret = vi.fn(async () => ({ id: "dddddddd-bbbb-4ccc-8ddd-eeeeeeeeeeee" }));
    const updateSecret = vi.fn(async () => {});
    const key = "paperclip/vault-1/company-1/openai-key";
    const provider = createBitwardenSecretsManagerProvider({
      gateway: gateway({
        createSecret,
        updateSecret,
        listSecretIdentifiers: async () => [
          { id: SECRET_ID, key, organizationId: ORG },
          { id: "bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeeeee", key, organizationId: ORG },
        ],
        getSecretPlacements: async () => [
          { id: "bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeeeee", projectId: PROJECT, note: "user note" },
          { id: SECRET_ID, projectId: PROJECT, note: managedNote() },
        ],
      }),
    });
    const prepared = await provider.createSecret({ value: VALUE, context: ctx, providerConfig: writeVault() });
    expect(createSecret).not.toHaveBeenCalled();
    expect(updateSecret).toHaveBeenCalledWith({
      organizationId: ORG, id: SECRET_ID, key, value: VALUE, note: managedNote(), projectIds: [PROJECT],
    });
    expect(prepared.externalRef).toBe(SECRET_ID);
  });

  it("creates a new secret when the same key belongs to someone else", async () => {
    const createSecret = vi.fn(async () => ({ id: SECRET_ID }));
    const updateSecret = vi.fn(async () => {});
    const key = "paperclip/vault-1/company-1/openai-key";
    const provider = createBitwardenSecretsManagerProvider({
      gateway: gateway({
        createSecret,
        updateSecret,
        listSecretIdentifiers: async () => [{ id: "bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeeeee", key, organizationId: ORG }],
        getSecretPlacements: async () => [{ id: "bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeeeee", projectId: PROJECT, note: "" }],
      }),
    });
    await provider.createSecret({ value: VALUE, context: ctx, providerConfig: writeVault() });
    expect(createSecret).toHaveBeenCalledTimes(1);
    expect(updateSecret).not.toHaveBeenCalled();
  });

  it("updates a managed secret in place only when it is marked for this scope", async () => {
    const updateSecret = vi.fn(async () => {});
    const record = (note: string) => async (id: string) => ({
      id, organizationId: ORG, key: "paperclip/vault-1/company-1/openai-key", note, projectId: PROJECT, value: "old",
    });
    const ok = createBitwardenSecretsManagerProvider({
      gateway: gateway({ getSecretValue: record(managedNote()), updateSecret }),
    });
    const prepared = await ok.createVersion({
      value: "new-value", externalRef: SECRET_ID, context: ctx, providerConfig: writeVault(),
    });
    expect(updateSecret).toHaveBeenCalledWith({
      organizationId: ORG, id: SECRET_ID, key: "paperclip/vault-1/company-1/openai-key",
      value: "new-value", note: managedNote(), projectIds: [PROJECT],
    });
    expect(prepared.material).toMatchObject({ source: "managed" });

    for (const note of ["", managedNote("other-vault"), managedNote("vault-1", "company-2")]) {
      updateSecret.mockClear();
      const bad = createBitwardenSecretsManagerProvider({
        gateway: gateway({ getSecretValue: record(note), updateSecret }),
      });
      await expect(
        bad.createVersion({ value: "x", externalRef: SECRET_ID, context: ctx, providerConfig: writeVault() }),
      ).rejects.toThrow(/not marked as Paperclip-managed/);
      expect(updateSecret).not.toHaveBeenCalled();
    }
  });

  it("deletes managed secrets, archives them as a no-op, and never touches linked secrets", async () => {
    const deleteSecret = vi.fn(async () => {});
    const getSecretValue = async (id: string) => ({
      id, organizationId: ORG, key: "k", note: managedNote(), projectId: PROJECT, value: "v",
    });
    const provider = createBitwardenSecretsManagerProvider({ gateway: gateway({ deleteSecret, getSecretValue }) });
    const managed = { scheme: "bitwarden_secrets_manager_v1", secretId: SECRET_ID, source: "managed" };
    const linked = { ...managed, source: "external_reference" };

    await provider.deleteOrArchive({ material: managed, externalRef: SECRET_ID, mode: "archive", context: ctx, providerConfig: writeVault() });
    await provider.deleteOrArchive({ material: linked, externalRef: SECRET_ID, mode: "delete", context: ctx, providerConfig: writeVault() });
    await provider.deleteOrArchive({ material: linked, externalRef: SECRET_ID, mode: "archive", context: ctx, providerConfig: writeVault() });
    expect(deleteSecret).not.toHaveBeenCalled();

    await provider.deleteOrArchive({ material: managed, externalRef: SECRET_ID, mode: "delete", context: ctx, providerConfig: writeVault() });
    expect(deleteSecret).toHaveBeenCalledWith(SECRET_ID);

    deleteSecret.mockClear();
    const unmarked = createBitwardenSecretsManagerProvider({ gateway: gateway({ deleteSecret }) });
    await expect(
      unmarked.deleteOrArchive({ material: managed, externalRef: SECRET_ID, mode: "delete", context: ctx, providerConfig: writeVault() }),
    ).rejects.toThrow(/not marked/);
    expect(deleteSecret).not.toHaveBeenCalled();
  });

  it("writes a new value to a linked secret keeping key, note and project", async () => {
    const updateSecret = vi.fn(async () => {});
    const provider = createBitwardenSecretsManagerProvider({
      gateway: gateway({
        async getSecretValue(id) {
          return { id, organizationId: ORG, key: "OPENAI_API_KEY", note: "human note", projectId: PROJECT, value: "old" };
        },
        updateSecret,
      }),
    });
    const prepared = await provider.updateExternalSecretValue!({
      externalRef: SECRET_ID, value: "rotated", providerConfig: vaultConfig(),
    });
    expect(updateSecret).toHaveBeenCalledWith({
      organizationId: ORG, id: SECRET_ID, key: "OPENAI_API_KEY", value: "rotated", note: "human note", projectIds: [PROJECT],
    });
    expect(prepared.material).toMatchObject({ source: "external_reference" });
    expect(JSON.stringify(prepared)).not.toContain("rotated");

    const managed = createBitwardenSecretsManagerProvider({
      gateway: gateway({
        async getSecretValue(id) {
          return { id, organizationId: ORG, key: "k", note: managedNote(), projectId: PROJECT, value: "old" };
        },
        updateSecret,
      }),
    });
    updateSecret.mockClear();
    await expect(
      managed.updateExternalSecretValue!({ externalRef: SECRET_ID, value: "x", providerConfig: vaultConfig() }),
    ).rejects.toThrow(/Paperclip-managed/);
    expect(updateSecret).not.toHaveBeenCalled();
  });

  it("refuses to link Paperclip-managed secrets and flags them in listings", async () => {
    const provider = createBitwardenSecretsManagerProvider({
      gateway: gateway({
        async listSecretIdentifiers() {
          return [{ id: SECRET_ID, key: "paperclip/vault-1/company-1/x", organizationId: ORG }];
        },
        async getSecretPlacements(ids) {
          return ids.map((id) => ({ id, projectId: PROJECT, note: managedNote() }));
        },
        async getSecretValue(id) {
          return { id, organizationId: ORG, key: "k", note: managedNote(), projectId: PROJECT, value: "v" };
        },
      }),
    });
    const listed = await provider.listRemoteSecrets!({ providerConfig: vaultConfig() });
    expect(listed.secrets[0].metadata).toMatchObject({ paperclipManaged: true });
    await expect(
      provider.linkExternalSecret({ externalRef: SECRET_ID, providerConfig: vaultConfig() }),
    ).rejects.toThrow(/Paperclip-managed/);
  });

  it("maps write denial to a clear access_denied message without leaking values", async () => {
    const provider = createBitwardenSecretsManagerProvider({
      gateway: gateway({
        async createSecret() {
          throw new Error(`403 Forbidden writing ${VALUE}`);
        },
      }),
    });
    const error = await provider
      .createSecret({ value: VALUE, context: ctx, providerConfig: writeVault() })
      .catch((e) => e);
    expect(error.code).toBe("access_denied");
    expect(error.message).toContain("write access");
    expect(error.message).not.toContain(VALUE);
  });

  it("redacts the access token and values from thrown errors", async () => {
    process.env.PAPERCLIP_SECRETS_BITWARDEN_ACCESS_TOKEN = TOKEN;
    const failing = createBitwardenSecretsManagerProvider({
      gateway: gateway({
        async getSecretValue() {
          throw new Error(`401 Unauthorized for token ${TOKEN}`);
        },
      }),
    });
    const error = await failing
      .resolveVersion({
        material: { scheme: "bitwarden_secrets_manager_v1", secretId: SECRET_ID, source: "external_reference" },
        externalRef: SECRET_ID,
        providerConfig: vaultConfig(),
      })
      .catch((e) => e);
    expect(error).toBeInstanceOf(SecretProviderClientError);
    expect(error.code).toBe("access_denied");
    expect(error.message).not.toMatch(/supersecretpart|abcdefghijklmnop/);
    expect(JSON.stringify({ m: error.message, r: error.rawMessage })).not.toContain("supersecretpart");
    expect(error.cause).toBeUndefined();
  });

  it("scrubs the token from raw messages when the SDK path fails", async () => {
    process.env.PAPERCLIP_SECRETS_BITWARDEN_ACCESS_TOKEN = TOKEN;
    const sdk = await import("@bitwarden/sdk-napi");
    vi.spyOn(sdk.AuthClient.prototype, "loginAccessToken").mockRejectedValue(
      new Error(`fetch failed while logging in with ${TOKEN}`),
    );
    const provider = createBitwardenSecretsManagerProvider();
    const error = await provider
      .listRemoteSecrets!({ providerConfig: vaultConfig() })
      .catch((e) => e);
    expect(error).toBeInstanceOf(SecretProviderClientError);
    expect(error.code).toBe("provider_unavailable");
    expect(`${error.message} ${error.rawMessage}`).not.toContain("supersecretpart");
    expect(`${error.message} ${error.rawMessage}`).not.toContain(TOKEN);
  });

  it("reports a clear health warning when config or credentials are missing", async () => {
    const provider = createBitwardenSecretsManagerProvider();
    const noOrg = await provider.healthCheck();
    expect(noOrg.status).toBe("warn");
    expect(noOrg.message).toContain("PAPERCLIP_SECRETS_BITWARDEN_ORGANIZATION_ID");

    const noToken = await provider.healthCheck({ providerConfig: vaultConfig() });
    expect(noToken.status).toBe("warn");
    expect(noToken.message).toContain("PAPERCLIP_SECRETS_BITWARDEN_ACCESS_TOKEN");
    expect(JSON.stringify(noToken)).not.toContain(TOKEN);
  });

  it("reports ok when the machine account can list secrets", async () => {
    const provider = createBitwardenSecretsManagerProvider({ gateway: gateway() });
    const health = await provider.healthCheck({ providerConfig: vaultConfig() });
    expect(health.status).toBe("ok");
    expect(health.details).toMatchObject({ region: "EU", secretCount: 3 });
  });

  it("surfaces a health warning, not a throw, when Bitwarden rejects the token", async () => {
    const provider = createBitwardenSecretsManagerProvider({
      gateway: gateway({
        async listSecretIdentifiers() {
          throw new Error("401 Unauthorized");
        },
      }),
    });
    const health = await provider.healthCheck({ providerConfig: vaultConfig() });
    expect(health.status).toBe("warn");
    expect(health.details).toMatchObject({ code: "access_denied" });
  });

  it("rejects vault configs without a valid organization id", async () => {
    const provider = createBitwardenSecretsManagerProvider({ gateway: gateway() });
    await expect(
      provider.linkExternalSecret({ externalRef: SECRET_ID, providerConfig: vaultConfig({ region: "US" }) }),
    ).rejects.toThrow(/organizationId/);
  });
});
