import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { DeploymentMode } from "@paperclipai/shared";
import { HttpError, unprocessable } from "../errors.js";
import type {
  PreparedSecretVersion,
  SecretProviderWriteContext,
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
const PROJECT_ENV = "PAPERCLIP_SECRETS_BITWARDEN_PROJECT_ID";
const DEPLOYMENT_ENV = "PAPERCLIP_SECRETS_BITWARDEN_DEPLOYMENT_ID";
const MANAGED_KEY_PREFIX = "paperclip";
const MAX_KEY_LENGTH = 400;
const MANAGED_NOTE_MARKER = "paperclip:managed-by=paperclip";
const CREDENTIAL_CUSTODY_WARNING =
  `The Bitwarden machine-account access token must be provided to the Paperclip server runtime through ${TOKEN_ENV} or ${TOKEN_FILE_ENV}. Do not store it in Paperclip company_secrets or provider vault config.`;

type BitwardenRegion = "US" | "EU";

interface BitwardenMaterial extends StoredSecretVersionMaterial {
  scheme: typeof BITWARDEN_SCHEME;
  secretId: string;
  source: "managed" | "external_reference";
}

export interface BitwardenSecretsManagerConfig {
  organizationId: string;
  region: BitwardenRegion;
  projectId: string | null;
  deploymentId: string;
}

export interface BitwardenSecretIdentifier {
  id: string;
  key: string;
  organizationId: string;
}

export interface BitwardenSecretPlacement {
  id: string;
  projectId: string | null;
  note: string;
}

export interface BitwardenSecretRecord {
  id: string;
  organizationId: string | null;
  key: string;
  note: string;
  projectId: string | null;
  value: string;
}
export interface BitwardenSecretsManagerGateway {
  getSecretValue(id: string): Promise<BitwardenSecretRecord>;
  createSecret(input: {
    organizationId: string;
    key: string;
    value: string;
    note: string;
    projectIds: string[];
  }): Promise<{ id: string }>;
  updateSecret(input: {
    organizationId: string;
    id: string;
    key: string;
    value: string;
    note: string;
    projectIds: string[];
  }): Promise<void>;
  deleteSecret(id: string): Promise<void>;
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
  const projectId = asOptionalNonEmptyString(input.config.projectId);
  if (projectId && !UUID_PATTERN.test(projectId)) {
    throw unprocessable("Bitwarden Secrets Manager provider vault projectId must be a UUID");
  }
  return {
    organizationId,
    region: normalizeRegion(input.config.region),
    projectId: projectId?.toLowerCase() ?? null,
    deploymentId: sanitizeKeySegment(input.id),
  };
}

function loadEnvConfig(): BitwardenSecretsManagerConfig {
  const organizationId = asOptionalNonEmptyString(process.env[ORG_ENV]);
  if (!organizationId || !UUID_PATTERN.test(organizationId)) {
    throw unprocessable(`Bitwarden Secrets Manager provider requires ${ORG_ENV}`);
  }
  const projectId = asOptionalNonEmptyString(process.env[PROJECT_ENV]);
  if (projectId && !UUID_PATTERN.test(projectId)) {
    throw unprocessable(`${PROJECT_ENV} must be a UUID`);
  }
  return {
    organizationId,
    region: normalizeRegion(process.env[REGION_ENV]),
    projectId: projectId?.toLowerCase() ?? null,
    deploymentId: sanitizeKeySegment(asOptionalNonEmptyString(process.env[DEPLOYMENT_ENV]) ?? "default"),
  };
}

function sanitizeKeySegment(input: string): string {
  return input.trim().replace(/[^A-Za-z0-9_+=.@-]+/g, "-").replace(/^-+|-+$/g, "");
}

function buildManagedSecretKey(
  config: BitwardenSecretsManagerConfig,
  context: Pick<SecretProviderWriteContext, "companyId" | "secretKey"> | undefined,
): string {
  if (!context) {
    throw unprocessable("Bitwarden Secrets Manager provider requires secret context for managed values");
  }
  const key = [MANAGED_KEY_PREFIX, config.deploymentId, sanitizeKeySegment(context.companyId), sanitizeKeySegment(context.secretKey)]
    .filter(Boolean)
    .join("/");
  if (key.length <= MAX_KEY_LENGTH) return key;
  return `${key.slice(0, MAX_KEY_LENGTH - 17)}-${sha256Hex(key).slice(0, 16)}`;
}

function buildManagedNote(
  config: BitwardenSecretsManagerConfig,
  context: Pick<SecretProviderWriteContext, "companyId" | "secretKey">,
): string {
  return [
    MANAGED_NOTE_MARKER,
    `paperclip:deployment-id=${config.deploymentId}`,
    `paperclip:company-id=${context.companyId}`,
    `paperclip:secret-key=${context.secretKey}`,
  ].join("\n");
}

function parseManagedNote(note: string | null | undefined): Map<string, string> | null {
  if (!note || !note.includes(MANAGED_NOTE_MARKER)) return null;
  const fields = new Map<string, string>();
  for (const line of note.split(/\r?\n/)) {
    const index = line.indexOf("=");
    if (index > 0) fields.set(line.slice(0, index).trim(), line.slice(index + 1).trim());
  }
  return fields.get("paperclip:managed-by") === "paperclip" ? fields : null;
}

function isManagedForScope(
  note: string | null | undefined,
  config: BitwardenSecretsManagerConfig,
  context?: Pick<SecretProviderWriteContext, "companyId" | "secretKey">,
): boolean {
  const fields = parseManagedNote(note);
  if (!fields || fields.get("paperclip:deployment-id") !== config.deploymentId) return false;
  if (!context) return true;
  return (
    fields.get("paperclip:company-id") === context.companyId &&
    fields.get("paperclip:secret-key") === context.secretKey
  );
}

const managedNoteCache = new Map<string, { managed: boolean; expiresAt: number }>();
const MANAGED_NOTE_CACHE_TTL_MS = 60_000;

function rememberManagedFlag(id: string, note: string | null | undefined) {
  managedNoteCache.set(id.toLowerCase(), {
    managed: parseManagedNote(note) !== null,
    expiresAt: Date.now() + MANAGED_NOTE_CACHE_TTL_MS,
  });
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

function safeMessage(code: SecretProviderClientErrorCode, operation?: string): string {
  switch (code) {
    case "access_denied":
      if (operation && WRITE_OPERATIONS.has(operation)) {
        return "Bitwarden Secrets Manager denied the write. The machine account needs write access to the project that holds this secret.";
      }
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
  if (error instanceof SecretProviderClientError || error instanceof HttpError) throw error;
  const raw = error instanceof Error ? error.message : String(error);
  const rawMessage = redact(raw, token);
  const code = classifyError(rawMessage);
  throw new SecretProviderClientError({
    code,
    provider: "bitwarden_secrets_manager",
    operation,
    message: safeMessage(code, operation),
    rawMessage,
  });
}

function asBitwardenMaterial(value: StoredSecretVersionMaterial): BitwardenMaterial {
  if (
    value &&
    typeof value === "object" &&
    value.scheme === BITWARDEN_SCHEME &&
    typeof value.secretId === "string" &&
    (value.source === "external_reference" || value.source === "managed")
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

const WRITE_OPERATIONS = new Set(["createSecret", "createVersion", "updateExternalSecretValue", "deleteSecret"]);

type SdkClient = {
  secrets(): {
    get(id: string): Promise<unknown>;
    getByIds(ids: string[]): Promise<unknown>;
    list(organizationId: string): Promise<unknown>;
    create(organizationId: string, key: string, value: string, note: string, projectIds: string[]): Promise<unknown>;
    update(organizationId: string, id: string, key: string, value: string, note: string, projectIds: string[]): Promise<unknown>;
    delete(ids: string[]): Promise<unknown>;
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
  managedNoteCache.clear();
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
        key: typeof row.key === "string" ? row.key : "",
        note: typeof row.note === "string" ? row.note : "",
        projectId: typeof row.projectId === "string" ? row.projectId : null,
        value: row.value,
      };
    },
    async createSecret(input) {
      const row = unwrapOne(
        await guarded((c) =>
          c.secrets().create(input.organizationId, input.key, input.value, input.note, input.projectIds),
        ),
      );
      if (typeof row.id !== "string") throw new Error("Bitwarden returned an unexpected response");
      return { id: row.id };
    },
    async updateSecret(input) {
      unwrapOne(
        await guarded((c) =>
          c.secrets().update(input.organizationId, input.id, input.key, input.value, input.note, input.projectIds),
        ),
      );
    },
    async deleteSecret(id) {
      const rows = unwrapRows(await guarded((c) => c.secrets().delete([id])));
      const failed = rows.find((row) => (row as { error?: unknown }).error);
      if (failed) throw new Error(String((failed as { error?: unknown }).error));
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
          ? [{
              id: r.id,
              projectId: typeof r.projectId === "string" ? r.projectId : null,
              note: typeof r.note === "string" ? r.note : "",
            }]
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

function requireProject(config: BitwardenSecretsManagerConfig): string {
  if (!config.projectId) {
    throw unprocessable(
      "This Bitwarden vault is link-only. Set a Bitwarden project on the vault to let Paperclip create secrets there.",
    );
  }
  return config.projectId;
}

function requireContext(context: SecretProviderWriteContext | undefined) {
  if (!context) {
    throw unprocessable("Bitwarden Secrets Manager provider requires secret context for managed values");
  }
  return context;
}

function preparedManaged(secretId: string, valueSha256: string): PreparedSecretVersion {
  const id = secretId.toLowerCase();
  return {
    material: { scheme: BITWARDEN_SCHEME, secretId: id, source: "managed" },
    valueSha256,
    fingerprintSha256: valueSha256,
    externalRef: id,
    providerVersionRef: null,
  };
}

function assertSameOrganization(
  record: BitwardenSecretRecord,
  config: BitwardenSecretsManagerConfig,
  operation: string,
) {
  if (record.organizationId && record.organizationId.toLowerCase() !== config.organizationId.toLowerCase()) {
    throw new SecretProviderClientError({
      code: "access_denied",
      provider: "bitwarden_secrets_manager",
      operation,
      message: safeMessage("access_denied"),
      rawMessage: "Secret belongs to a different Bitwarden organization than the configured vault",
    });
  }
}

function assertManagedRecord(
  record: BitwardenSecretRecord,
  config: BitwardenSecretsManagerConfig,
  context: Pick<SecretProviderWriteContext, "companyId" | "secretKey"> | undefined,
) {
  assertSameOrganization(record, config, "managedWrite");
  if (!isManagedForScope(record.note, config, context)) {
    throw unprocessable(
      "Bitwarden managed secret is not marked as Paperclip-managed for this deployment/company scope",
    );
  }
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
        supportsManagedValues: true,
        supportsExternalReferences: true,
        supportsExternalValueWrites: true,
        configured,
      };
    },
    validateConfig,
    async createSecret(input) {
      const config = resolveConfig(input.providerConfig);
      const projectId = requireProject(config);
      const context = requireContext(input.context);
      const key = buildManagedSecretKey(config, context);
      const valueSha256 = sha256Hex(input.value);
      return withGateway("createSecret", config, async (gateway) => {
        const note = buildManagedNote(config, context);
        const sameKey = (await gateway.listSecretIdentifiers(config.organizationId)).filter(
          (entry) => entry.key === key && entry.organizationId === config.organizationId,
        );
        if (sameKey.length > 0) {
          const placements = await gateway.getSecretPlacements(sameKey.map((entry) => entry.id));
          const existing = placements.find((entry) => isManagedForScope(entry.note, config, context));
          if (existing) {
            await gateway.updateSecret({
              organizationId: config.organizationId,
              id: existing.id,
              key,
              value: input.value,
              note,
              projectIds: [existing.projectId ?? projectId],
            });
            return preparedManaged(existing.id, valueSha256);
          }
        }
        const created = await gateway.createSecret({
          organizationId: config.organizationId,
          key,
          value: input.value,
          note,
          projectIds: [projectId],
        });
        return preparedManaged(created.id, valueSha256);
      });
    },
    async createVersion(input) {
      const config = resolveConfig(input.providerConfig);
      const context = requireContext(input.context);
      const secretId = assertSecretUuid(input.externalRef ?? "");
      const valueSha256 = sha256Hex(input.value);
      return withGateway("createVersion", config, async (gateway) => {
        const existing = await gateway.getSecretValue(secretId);
        assertManagedRecord(existing, config, context);
        await gateway.updateSecret({
          organizationId: config.organizationId,
          id: secretId,
          key: existing.key,
          value: input.value,
          note: existing.note,
          projectIds: existing.projectId ? [existing.projectId] : config.projectId ? [config.projectId] : [],
        });
        return preparedManaged(secretId, valueSha256);
      });
    },
    async linkExternalSecret(input) {
      const config = resolveConfig(input.providerConfig);
      const prepared = createExternalReferenceMaterial(input.externalRef);
      const secretId = prepared.externalRef ?? "";
      const cached = managedNoteCache.get(secretId);
      let managed: boolean;
      if (cached && cached.expiresAt > Date.now()) {
        managed = cached.managed;
      } else {
        const record = await withGateway("linkExternalSecret", config, (gateway) => gateway.getSecretValue(secretId));
        rememberManagedFlag(secretId, record.note);
        managed = isManagedForScope(record.note, config) || parseManagedNote(record.note) !== null;
      }
      if (managed) {
        throw unprocessable("Paperclip-managed Bitwarden secrets cannot be imported as external references");
      }
      return prepared;
    },
    async updateExternalSecretValue(input) {
      const config = resolveConfig(input.providerConfig);
      const secretId = assertSecretUuid(input.externalRef);
      const valueSha256 = sha256Hex(input.value);
      return withGateway("updateExternalSecretValue", config, async (gateway) => {
        const existing = await gateway.getSecretValue(secretId);
        if (parseManagedNote(existing.note)) {
          throw unprocessable("Paperclip-managed Bitwarden secrets cannot be written as external references");
        }
        assertSameOrganization(existing, config, "updateExternalSecretValue");
        await gateway.updateSecret({
          organizationId: config.organizationId,
          id: secretId,
          key: existing.key,
          value: input.value,
          note: existing.note,
          projectIds: existing.projectId ? [existing.projectId] : [],
        });
        const prepared = createExternalReferenceMaterial(secretId);
        return { ...prepared, valueSha256, fingerprintSha256: valueSha256 };
      });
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
        let placements = new Map<string, { projectId: string | null; note: string }>();
        if (page.length > 0) {
          const [projects, found] = await Promise.all([
            gateway.listProjects(config.organizationId).catch(() => []),
            gateway.getSecretPlacements(page.map((entry) => entry.id)).catch(() => []),
          ]);
          projectNames = new Map(projects.map((project) => [project.id.toLowerCase(), project.name]));
          placements = new Map(found.map((entry) => [entry.id.toLowerCase(), { projectId: entry.projectId, note: entry.note }]));
          for (const entry of found) rememberManagedFlag(entry.id, entry.note);
        }

        const nextOffset = offset + page.length;
        return {
          nextToken: nextOffset < matching.length ? String(nextOffset) : null,
          secrets: page.map((entry) => {
            const placement = placements.get(entry.id.toLowerCase());
            const projectId = placement?.projectId ?? null;
            const projectName = projectId ? projectNames.get(projectId.toLowerCase()) ?? null : null;
            const managed =
              parseManagedNote(placement?.note) !== null ||
              entry.key.startsWith(`${MANAGED_KEY_PREFIX}/${config.deploymentId}/`);
            return {
              externalRef: entry.id,
              name: entry.key,
              providerVersionRef: null,
              metadata: { projectName: projectName || null, paperclipManaged: managed },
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
    async deleteOrArchive(input) {
      const material =
        input.material && typeof input.material === "object" ? asBitwardenMaterial(input.material) : null;
      if (material?.source !== "managed" || input.mode !== "delete") return;
      const config = resolveConfig(input.providerConfig);
      const secretId = assertSecretUuid(input.externalRef ?? material.secretId);
      await withGateway("deleteSecret", config, async (gateway) => {
        const existing = await gateway.getSecretValue(secretId);
        assertManagedRecord(existing, config, input.context);
        await gateway.deleteSecret(secretId);
      });
    },
    healthCheck,
  };
}

export const bitwardenSecretsManagerProvider = createBitwardenSecretsManagerProvider();
