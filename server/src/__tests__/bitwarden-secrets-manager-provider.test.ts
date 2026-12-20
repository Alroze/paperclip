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
      return { id, organizationId: ORG, value: VALUE };
    },
    async listSecretIdentifiers() {
      return [
        { id: SECRET_ID, key: "OPENAI_API_KEY", organizationId: ORG },
        { id: "bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeeeee", key: "DB_PASSWORD", organizationId: ORG },
        { id: "cccccccc-bbbb-4ccc-8ddd-eeeeeeeeeeee", key: "OTHER_ORG", organizationId: "other" },
      ];
    },
    async getSecretPlacements(ids) {
      return ids.map((id) => ({ id, projectId: "proj-1" }));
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
          return { id, organizationId: "99999999-2222-4333-8444-555555555555", value: VALUE };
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
    expect(listed.secrets[0].metadata).toEqual({ projectName: null });
  });

  it("marks writes as unsupported", async () => {
    const provider = createBitwardenSecretsManagerProvider({ gateway: gateway() });
    expect(provider.descriptor()).toMatchObject({
      id: "bitwarden_secrets_manager",
      requiresExternalRef: true,
      supportsManagedValues: false,
      supportsExternalReferences: true,
    });
    await expect(provider.createSecret({ value: "x" })).rejects.toThrow(/unsupported/);
    await expect(provider.createVersion({ value: "x" })).rejects.toThrow(/unsupported/);
    await expect(
      provider.deleteOrArchive({ externalRef: SECRET_ID, mode: "delete", providerConfig: vaultConfig() }),
    ).resolves.toBeUndefined();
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
