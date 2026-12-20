import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { DeploymentMode } from "@paperclipai/shared";
import { unprocessable } from "../errors.js";
import type {
  PreparedSecretVersion,
  RemoteSecretListResult,
  SecretProviderClientErrorCode,
  SecretProviderHealthCheck,
  SecretProviderModule,
  SecretProviderValidationResult,
  SecretProviderVaultRuntimeConfig,
  StoredSecretVersionMaterial,
} from "./types.js";
import { SecretProviderClientError } from "./types.js";

const BITWARDEN_SCHEME = "bitwarden_secrets_manager_v1";
const BITWARDEN_REQUEST_TIMEOUT_MS = 30_000;
const CLIENT_CACHE_TTL_MS = 10 * 60_000;
const DEFAULT_PAGE_SIZE = 50;
const MAX_PAGE_SIZE = 100;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SDK_MISSING_MESSAGE =
  "The Bitwarden SDK native module (@bitwarden/sdk-napi and its platform package) is not installed or could not be loaded on this server.";
const TOKEN_ENV = "PAPERCLIP_SECRETS_BITWARDEN_ACCESS_TOKEN";
const TOKEN_FILE_ENV = "PAPERCLIP_SECRETS_BITWARDEN_ACCESS_TOKEN_FILE";
const ORG_ENV = "PAPERCLIP_SECRETS_BITWARDEN_ORGANIZATION_ID";
const REGION_ENV = "PAPERCLIP_SECRETS_BITWARDEN_REGION";
const CREDENTIAL_CUSTODY_WARNING =
  `The Bitwarden machine-account access token must be provided to the Paperclip server runtime through ${TOKEN_ENV} or ${TOKEN_FILE_ENV}. Do not store it in Paperclip company_secrets or provider vault config.`;

type BitwardenRegion = "US" | "EU";

interface BitwardenMaterial extends StoredSecretVersionMaterial {
  scheme: typeof BITWARDEN_SCHEME;
  secretId: string;
  source: "external_reference";
}

export interface BitwardenSecretsManagerConfig {
  organizationId: string;
  region: BitwardenRegion;
}

export interface BitwardenSecretIdentifier {
  id: string;
  key: string;
  organizationId: string;
}

export interface BitwardenSecretPlacement {
  id: string;
  projectId: string | null;
}
export interface BitwardenSecretsManagerGateway {
  getSecretValue(id: string): Promise<{ id: string; organizationId: string | null; value: string }>;
  listSecretIdentifiers(organizationId: string): Promise<BitwardenSecretIdentifier[]>;
  getSecretPlacements(ids: string[]): Promise<BitwardenSecretPlacement[]>;
  listProjects(organizationId: string): Promise<Array<{ id: string; name: string }>>;
}

interface SdkResultLike {
  data?: unknown;
  success?: boolean;
  errorMessage?: string | null;
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function asOptionalNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function normalizeRegion(value: unknown): BitwardenRegion {
  const normalized = asOptionalNonEmptyString(value)?.toUpperCase();
  if (!normalized || normalized === "US") return "US";
  if (normalized === "EU") return "EU";
  throw unprocessable("Bitwarden region must be US or EU");
}

function readProviderVaultConfig(input: SecretProviderVaultRuntimeConfig): BitwardenSecretsManagerConfig {
  if (input.provider !== "bitwarden_secrets_manager") {
    throw unprocessable("Bitwarden Secrets Manager provider received a mismatched provider vault");
  }
  if (input.status === "disabled") {
    throw unprocessable("Bitwarden Secrets Manager provider vault is disabled");
  }
  const organizationId = asOptionalNonEmptyString(input.config.organizationId);
  if (!organizationId || !UUID_PATTERN.test(organizationId)) {
    throw unprocessable("Bitwarden Secrets Manager provider vault requires non-secret config: organizationId");
  }
  return { organizationId, region: normalizeRegion(input.config.region) };
}

function loadEnvConfig(): BitwardenSecretsManagerConfig {
  const organizationId = asOptionalNonEmptyString(process.env[ORG_ENV]);
  if (!organizationId || !UUID_PATTERN.test(organizationId)) {
    throw unprocessable(`Bitwarden Secrets Manager provider requires ${ORG_ENV}`);
  }
  return { organizationId, region: normalizeRegion(process.env[REGION_ENV]) };
}

function hasTokenSource(): boolean {
  return Boolean(asOptionalNonEmptyString(process.env[TOKEN_ENV]) || asOptionalNonEmptyString(process.env[TOKEN_FILE_ENV]));
}

async function loadAccessToken(): Promise<string> {
  const direct = asOptionalNonEmptyString(process.env[TOKEN_ENV]);
  if (direct) return direct;
  const file = asOptionalNonEmptyString(process.env[TOKEN_FILE_ENV]);
  if (file) {
    let raw: string;
    try {
      raw = await readFile(file, "utf8");
    } catch {
      throw new SecretProviderClientError({
        code: "access_denied",
        provider: "bitwarden_secrets_manager",
        operation: "loadCredentials",
        message: `Could not read the Bitwarden access token file configured by ${TOKEN_FILE_ENV}.`,
      });
    }
    const token = raw.trim();
    if (token) return token;
  }
  throw new SecretProviderClientError({
    code: "access_denied",
    provider: "bitwarden_secrets_manager",
    operation: "loadCredentials",
    message: `Bitwarden access token is not configured. Set ${TOKEN_ENV} or ${TOKEN_FILE_ENV} in the Paperclip server runtime.`,
  });
}
function redact(text: string, token: string | null): string {
  let out = text;
  if (token) {
    const parts = new Set<string>([token, ...token.split(/[.:]/)]);
    for (const part of parts) {
      if (part.length >= 6) out = out.split(part).join("[redacted]");
    }
  }
  return out.slice(0, 500);
}

function classifyError(message: string): SecretProviderClientErrorCode {
  if (/\b404\b|not found|does not exist|no longer exists/i.test(message)) return "not_found";
  if (/\b401\b|\b403\b|unauthori[sz]ed|forbidden|permission|access denied|invalid.{0,20}token|invalid_client|access token/i.test(message)) {
    return "access_denied";
  }
  if (/\b429\b|too many requests|rate limit|throttl/i.test(message)) return "throttled";
  if (/fetch failed|ECONN|ENOTFOUND|ETIMEDOUT|EAI_AGAIN|network|timed? ?out|timeout|dns|connect|\b50[234]\b/i.test(message)) {
    return "provider_unavailable";
  }
  if (/\b400\b|\b422\b|invalid|malformed|validation/i.test(message)) return "invalid_request";
  return "provider_error";
}

function safeMessage(code: SecretProviderClientErrorCode): string {
  switch (code) {
    case "access_denied":
      return "Bitwarden Secrets Manager denied the request. Check the machine account access token and its access to this secret.";
    case "throttled":
      return "Bitwarden Secrets Manager throttled the request. Wait and try again.";
    case "not_found":
      return "Bitwarden Secrets Manager could not find the requested secret.";
    case "conflict":
      return "Bitwarden Secrets Manager reported a conflict for the requested secret.";
    case "invalid_request":
      return "Bitwarden Secrets Manager rejected the request.";
    case "provider_unavailable":
      return "Bitwarden Secrets Manager is unavailable right now.";
    case "provider_error":
    default:
      return "Bitwarden Secrets Manager request failed.";
  }
}

export function readBitwardenSecretsManagerOutage(error: unknown): { message: string; operation: string } | null {
  if (
    error instanceof SecretProviderClientError &&
    error.provider === "bitwarden_secrets_manager" &&
    error.code === "provider_unavailable"
  ) {
    return { message: safeMessage("provider_unavailable"), operation: error.operation };
  }
  return null;
}

function normalizeError(operation: string, error: unknown, token: string | null): never {
  if (error instanceof SecretProviderClientError) throw error;
  const raw = error instanceof Error ? error.message : String(error);
  const rawMessage = redact(raw, token);
  const code = classifyError(rawMessage);
  throw new SecretProviderClientError({
    code,
    provider: "bitwarden_secrets_manager",
    operation,
    message: safeMessage(code),
    rawMessage,
  });
}

function asBitwardenMaterial(value: StoredSecretVersionMaterial): BitwardenMaterial {
  if (
    value &&
    typeof value === "object" &&
    value.scheme === BITWARDEN_SCHEME &&
    typeof value.secretId === "string" &&
    value.source === "external_reference"
  ) {
    return value as BitwardenMaterial;
  }
  throw unprocessable("Invalid Bitwarden Secrets Manager material");
}

function assertSecretUuid(externalRef: string): string {
  const id = externalRef.trim();
  if (!UUID_PATTERN.test(id)) {
    throw unprocessable("Bitwarden secret reference must be the secret's UUID");
  }
  return id.toLowerCase();
}

function createExternalReferenceMaterial(externalRef: string): PreparedSecretVersion {
  const secretId = assertSecretUuid(externalRef);
  const fingerprint = sha256Hex(`${BITWARDEN_SCHEME}:${secretId}`);
  return {
    material: { scheme: BITWARDEN_SCHEME, secretId, source: "external_reference" },
    valueSha256: fingerprint,
    fingerprintSha256: fingerprint,
    externalRef: secretId,
    providerVersionRef: null,
  };
}

function unsupported(operation: string): never {
  throw unprocessable(
    `Bitwarden Secrets Manager secrets are linked, not managed by Paperclip: ${operation} is unsupported. Change the value in Bitwarden.`,
  );
}

type SdkClient = {
  secrets(): {
    get(id: string): Promise<unknown>;
    getByIds(ids: string[]): Promise<unknown>;
    list(organizationId: string): Promise<unknown>;
  };
  projects(): { list(organizationId: string): Promise<unknown> };
  auth(): { loginAccessToken(token: string): Promise<void> };
};

interface CachedClient {
  client: Promise<SdkClient>;
  expiresAt: number;
}

const clientCache = new Map<string, CachedClient>();
export function resetBitwardenClientCache() {
  clientCache.clear();
}

function bitwardenUrls(region: BitwardenRegion) {
  const suffix = region === "EU" ? "eu" : "com";
  return {
    apiUrl: `https://api.bitwarden.${suffix}`,
    identityUrl: `https://identity.bitwarden.${suffix}`,
  };
}

async function withTimeout<T>(promise: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Bitwarden request timeout")), BITWARDEN_REQUEST_TIMEOUT_MS);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function loadSdkModule(): Promise<typeof import("@bitwarden/sdk-napi")> {
  try {
    return await import("@bitwarden/sdk-napi");
  } catch {
    throw new SecretProviderClientError({
      code: "provider_error",
      provider: "bitwarden_secrets_manager",
      operation: "loadSdk",
      message: SDK_MISSING_MESSAGE,
    });
  }
}

async function getAuthenticatedClient(region: BitwardenRegion, token: string): Promise<SdkClient> {
  const cacheKey = `${region}:${sha256Hex(token)}`;
  const cached = clientCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) return cached.client;

  const client = (async () => {
    const sdk = await loadSdkModule();
    const { apiUrl, identityUrl } = bitwardenUrls(region);
    const instance = new sdk.BitwardenClient({
      apiUrl,
      identityUrl,
      deviceType: sdk.DeviceType.SDK,
      userAgent: "paperclip-bitwarden-secrets-manager-provider",
    }) as unknown as SdkClient;
    await withTimeout(instance.auth().loginAccessToken(token));
    return instance;
  })();
  clientCache.set(cacheKey, { client, expiresAt: Date.now() + CLIENT_CACHE_TTL_MS });
  try {
    return await client;
  } catch (error) {
    clientCache.delete(cacheKey);
    throw error;
  }
}
function unwrapRows(result: unknown): unknown[] {
  const response = result as SdkResultLike | null | undefined;
  if (response && typeof response === "object" && response.success === false) {
    throw new Error(response.errorMessage ?? "Bitwarden request failed");
  }
  const data = response?.data as unknown;
  if (Array.isArray(data)) return data;
  const nested = (data as { data?: unknown } | null | undefined)?.data;
  if (Array.isArray(nested)) return nested;
  throw new Error("Bitwarden returned an unexpected response");
}

function unwrapOne(result: unknown): Record<string, unknown> {
  const response = result as (SdkResultLike & Record<string, unknown>) | null | undefined;
  if (response && typeof response === "object" && response.success === false) {
    throw new Error(response.errorMessage ?? "Bitwarden request failed");
  }
  const data = (response && "data" in response ? response.data : response) as Record<string, unknown> | undefined;
  if (!data || typeof data !== "object") throw new Error("Bitwarden returned an unexpected response");
  return data;
}

function createSdkGateway(config: BitwardenSecretsManagerConfig, token: string): BitwardenSecretsManagerGateway {
  const cacheKey = `${config.region}:${sha256Hex(token)}`;
  const guarded = async <T>(call: (c: SdkClient) => Promise<T>): Promise<T> => {
    try {
      return await withTimeout(call(await getAuthenticatedClient(config.region, token)));
    } catch (error) {
      clientCache.delete(cacheKey);
      throw error;
    }
  };
  return {
    async getSecretValue(id) {
      const row = unwrapOne(await guarded((c) => c.secrets().get(id)));
      if (typeof row.value !== "string") throw new Error("Bitwarden secret has no value");
      return {
        id: String(row.id ?? id),
        organizationId: typeof row.organizationId === "string" ? row.organizationId : null,
        value: row.value,
      };
    },
    async listSecretIdentifiers(organizationId) {
      const rows = unwrapRows(await guarded((c) => c.secrets().list(organizationId)));
      return rows.flatMap((row) => {
        const r = row as Record<string, unknown>;
        return typeof r.id === "string" && typeof r.key === "string"
          ? [{ id: r.id, key: r.key, organizationId: String(r.organizationId ?? organizationId) }]
          : [];
      });
    },
    async getSecretPlacements(ids) {
      const rows = unwrapRows(await guarded((c) => c.secrets().getByIds(ids)));
      return rows.flatMap((row) => {
        const r = row as Record<string, unknown>;
        return typeof r.id === "string"
          ? [{ id: r.id, projectId: typeof r.projectId === "string" ? r.projectId : null }]
          : [];
      });
    },
    async listProjects(organizationId) {
      const rows = unwrapRows(await guarded((c) => c.projects().list(organizationId)));
      return rows.flatMap((row) => {
        const r = row as Record<string, unknown>;
        return typeof r.id === "string" ? [{ id: r.id, name: typeof r.name === "string" ? r.name : "" }] : [];
      });
    },
  };
}

export function createBitwardenSecretsManagerProvider(options?: {
  config?: BitwardenSecretsManagerConfig;
  gateway?: BitwardenSecretsManagerGateway;
}): SecretProviderModule {
  function resolveConfig(providerConfig?: SecretProviderVaultRuntimeConfig | null) {
    if (providerConfig) return readProviderVaultConfig(providerConfig);
    return options?.config ?? loadEnvConfig();
  }

  async function withGateway<T>(
    operation: string,
    config: BitwardenSecretsManagerConfig,
    run: (gateway: BitwardenSecretsManagerGateway) => Promise<T>,
  ): Promise<T> {
    let token: string | null = asOptionalNonEmptyString(process.env[TOKEN_ENV]);
    try {
      if (options?.gateway) return await run(options.gateway);
      token = await loadAccessToken();
      return await run(createSdkGateway(config, token));
    } catch (error) {
      return normalizeError(operation, error, token);
    }
  }

  async function validateConfig(input?: {
    deploymentMode?: DeploymentMode;
    strictMode?: boolean;
    providerConfig?: SecretProviderVaultRuntimeConfig | null;
  }): Promise<SecretProviderValidationResult> {
    const warnings: string[] = [];
    if (input?.deploymentMode === "authenticated" && input.strictMode !== true) {
      warnings.push("Strict secret mode should be enabled for authenticated deployments");
    }
    resolveConfig(input?.providerConfig);
    return { ok: true, warnings };
  }

  async function healthCheck(input?: {
    deploymentMode?: DeploymentMode;
    strictMode?: boolean;
    providerConfig?: SecretProviderVaultRuntimeConfig | null;
  }): Promise<SecretProviderHealthCheck> {
    const required = input?.providerConfig ? ["organizationId"] : [ORG_ENV];
    const optional = input?.providerConfig ? ["region"] : [REGION_ENV];
    const notReady = (message: string, extra: Record<string, unknown> = {}): SecretProviderHealthCheck => ({
      provider: "bitwarden_secrets_manager",
      status: "warn",
      message,
      warnings: [
        CREDENTIAL_CUSTODY_WARNING,
        "Linked Bitwarden secrets will fail to resolve until the provider is configured and healthy.",
      ],
      details: {
        requiredProviderConfig: [...required, `${TOKEN_ENV} or ${TOKEN_FILE_ENV}`],
        optionalProviderConfig: optional,
        credentialSource: "Paperclip server runtime environment",
        ...extra,
      },
    });

    let config: BitwardenSecretsManagerConfig;
    let validation: SecretProviderValidationResult;
    try {
      validation = await validateConfig(input);
      config = resolveConfig(input?.providerConfig);
    } catch (error) {
      return notReady(error instanceof Error ? error.message : "Bitwarden Secrets Manager provider is not configured.");
    }

    if (!options?.gateway) {
      if (!hasTokenSource()) {
        return notReady(
          `Bitwarden Secrets Manager provider is not ready: missing ${TOKEN_ENV} or ${TOKEN_FILE_ENV}.`,
          { region: config.region },
        );
      }
      try {
        await loadSdkModule();
      } catch (error) {
        return notReady(error instanceof SecretProviderClientError ? error.message : SDK_MISSING_MESSAGE, {
          sdkInstalled: false,
          region: config.region,
        });
      }
    }
    try {
      const listed = await withGateway("healthCheck", config, (gateway) =>
        gateway.listSecretIdentifiers(config.organizationId),
      );
      return {
        provider: "bitwarden_secrets_manager",
        status: validation.warnings.length > 0 ? "warn" : "ok",
        message: "Bitwarden Secrets Manager is reachable and the machine account can list this organization's secrets.",
        warnings: validation.warnings,
        details: {
          region: config.region,
          secretCount: listed.length,
          credentialSource: "Paperclip server runtime environment",
        },
        backupGuidance: [
          "Paperclip stores only references to Bitwarden secrets. Back up Bitwarden separately; restoring Paperclip requires the same organization and a valid machine-account access token.",
        ],
      };
    } catch (error) {
      const code = error instanceof SecretProviderClientError ? error.code : "provider_error";
      return {
        provider: "bitwarden_secrets_manager",
        status: "warn",
        message: error instanceof SecretProviderClientError ? error.message : safeMessage("provider_error"),
        warnings: [CREDENTIAL_CUSTODY_WARNING],
        details: { code, region: config.region, credentialSource: "Paperclip server runtime environment" },
      };
    }
  }

  return {
    id: "bitwarden_secrets_manager",
    descriptor() {
      let configured = false;
      try {
        configured = Boolean(options?.config ?? loadEnvConfig()) && (Boolean(options?.gateway) || hasTokenSource());
      } catch {
        configured = false;
      }
      return {
        id: "bitwarden_secrets_manager" as const,
        label: "Bitwarden Secrets Manager",
        requiresExternalRef: true,
        supportsManagedValues: false,
        supportsExternalReferences: true,
        configured,
      };
    },
    validateConfig,
    async createSecret() {
      return unsupported("create");
    },
    async createVersion() {
      return unsupported("replace value");
    },
    async linkExternalSecret(input) {
      resolveConfig(input.providerConfig);
      return createExternalReferenceMaterial(input.externalRef);
    },
    async listRemoteSecrets(input): Promise<RemoteSecretListResult> {
      const config = resolveConfig(input.providerConfig);
      const query = input.query?.trim().toLowerCase() ?? "";
      const pageSize =
        input.pageSize && Number.isFinite(input.pageSize)
          ? Math.min(Math.max(Math.trunc(input.pageSize), 1), MAX_PAGE_SIZE)
          : DEFAULT_PAGE_SIZE;
      const offset = Math.max(Number.parseInt(input.nextToken?.trim() || "0", 10) || 0, 0);

      return withGateway("listSecrets", config, async (gateway) => {
        const all = (await gateway.listSecretIdentifiers(config.organizationId)).filter(
          (entry) => entry.organizationId === config.organizationId,
        );
        const matching = all
          .filter((entry) => !query || entry.key.toLowerCase().includes(query) || entry.id.toLowerCase() === query)
          .sort((a, b) => a.key.localeCompare(b.key) || a.id.localeCompare(b.id));
        const page = matching.slice(offset, offset + pageSize);

        let projectNames = new Map<string, string>();
        let placements = new Map<string, string | null>();
        if (page.length > 0) {
          const [projects, found] = await Promise.all([
            gateway.listProjects(config.organizationId).catch(() => []),
            gateway.getSecretPlacements(page.map((entry) => entry.id)).catch(() => []),
          ]);
          projectNames = new Map(projects.map((project) => [project.id.toLowerCase(), project.name]));
          placements = new Map(found.map((entry) => [entry.id.toLowerCase(), entry.projectId]));
        }

        const nextOffset = offset + page.length;
        return {
          nextToken: nextOffset < matching.length ? String(nextOffset) : null,
          secrets: page.map((entry) => {
            const projectId = placements.get(entry.id.toLowerCase()) ?? null;
            const projectName = projectId ? projectNames.get(projectId.toLowerCase()) ?? null : null;
            return {
              externalRef: entry.id,
              name: entry.key,
              providerVersionRef: null,
              metadata: { projectName: projectName || null },
            };
          }),
        };
      });
    },
    async resolveVersion(input) {
      const config = resolveConfig(input.providerConfig);
      const material = asBitwardenMaterial(input.material);
      const secretId = assertSecretUuid(input.externalRef ?? material.secretId);
      return withGateway("resolveVersion", config, async (gateway) => {
        const resolved = await gateway.getSecretValue(secretId);
        if (
          resolved.organizationId &&
          resolved.organizationId.toLowerCase() !== config.organizationId.toLowerCase()
        ) {
          throw new SecretProviderClientError({
            code: "access_denied",
            provider: "bitwarden_secrets_manager",
            operation: "resolveVersion",
            message: safeMessage("access_denied"),
            rawMessage: "Secret belongs to a different Bitwarden organization than the configured vault",
          });
        }
        return resolved.value;
      });
    },
    async deleteOrArchive() {
    },
    healthCheck,
  };
}

export const bitwardenSecretsManagerProvider = createBitwardenSecretsManagerProvider();
