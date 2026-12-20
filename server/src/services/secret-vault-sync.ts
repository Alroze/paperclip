import { and, eq, inArray, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { companySecretProviderConfigs, companySecrets } from "@paperclipai/db";
import type {
  RemoteSecretImportCandidate,
  RemoteSecretImportPreviewResult,
  RemoteSecretImportResult,
} from "@paperclipai/shared";
import { conflict, HttpError, tooManyRequests } from "../errors.js";
import { isSecretProviderClientError } from "../secrets/types.js";
import { secretService } from "./secrets.js";

export const SECRET_VAULT_SYNC_INTERVAL_MS = 5 * 60_000;
export const SECRET_VAULT_SYNC_MIN_INTERVAL_MINUTES = 5;
const MANUAL_SYNC_MIN_SPACING_MS = 30_000;
const runningVaults = new Set<string>();
const PAGE_SIZE = 100;
const MAX_PAGES = 200;
const MAX_REPORTED_CONFLICTS = 20;
const SYNC_METADATA_KEY = "vaultSync";

export interface SecretVaultSyncState {
  lastAttemptAt: string;
  lastSuccessAt: string | null;
  lastError: string | null;
  complete: boolean;
  imported: number;
  renamed: number;
  archived: number;
  conflicts: number;
  conflictNames: string[];
  missing: string[];
}

export interface SyncVault {
  id: string;
  companyId: string;
  provider: string;
  intervalMinutes: number;
  state: SecretVaultSyncState | null;
}

export interface SyncedSecretRow {
  id: string;
  name: string;
  externalRef: string | null;
  remoteName: string | null;
}

export interface SecretVaultSyncStore {
  listEnabledVaults(): Promise<SyncVault[]>;
  getEnabledVault(id: string): Promise<SyncVault | null>;
  listSyncedSecrets(vault: SyncVault): Promise<SyncedSecretRow[]>;
  markSyncOrigin(secretId: string, remoteName: string): Promise<void>;
  saveState(vault: SyncVault, state: SecretVaultSyncState): Promise<void>;
}

export interface SecretVaultSyncSecrets {
  previewRemoteImport(
    companyId: string,
    input: { providerConfigId: string; nextToken?: string | null; pageSize?: number },
  ): Promise<RemoteSecretImportPreviewResult>;
  importRemoteSecrets(
    companyId: string,
    input: { providerConfigId: string; secrets: Array<{ externalRef: string; name: string; key: string }> },
  ): Promise<RemoteSecretImportResult>;
  update(secretId: string, patch: { name?: string; status?: "archived" }): Promise<unknown>;
}

function toSyncVault(row: typeof companySecretProviderConfigs.$inferSelect): SyncVault {
  const interval = Number((row.config?.sync as { intervalMinutes?: unknown } | undefined)?.intervalMinutes);
  return {
    id: row.id,
    companyId: row.companyId,
    provider: row.provider,
    intervalMinutes: Number.isInteger(interval) && interval >= SECRET_VAULT_SYNC_MIN_INTERVAL_MINUTES
      ? interval
      : SECRET_VAULT_SYNC_MIN_INTERVAL_MINUTES,
    state: (row.config?.syncState as SecretVaultSyncState | undefined) ?? null,
  };
}

const enabledVaultFilter = and(
  inArray(companySecretProviderConfigs.status, ["ready", "warning"]),
  sql`${companySecretProviderConfigs.config} -> 'sync' ->> 'enabled' = 'true'`,
);

export function drizzleSecretVaultSyncStore(db: Db): SecretVaultSyncStore {
  return {
    async listEnabledVaults() {
      const rows = await db.select().from(companySecretProviderConfigs).where(enabledVaultFilter);
      return rows.map(toSyncVault);
    },
    async getEnabledVault(id) {
      const row = await db
        .select()
        .from(companySecretProviderConfigs)
        .where(and(eq(companySecretProviderConfigs.id, id), enabledVaultFilter))
        .then((rows) => rows[0] ?? null);
      return row ? toSyncVault(row) : null;
    },
    async listSyncedSecrets(vault) {
      const rows = await db
        .select({
          id: companySecrets.id,
          name: companySecrets.name,
          externalRef: companySecrets.externalRef,
          providerMetadata: companySecrets.providerMetadata,
        })
        .from(companySecrets)
        .where(and(
          eq(companySecrets.companyId, vault.companyId),
          eq(companySecrets.providerConfigId, vault.id),
          eq(companySecrets.managedMode, "external_reference"),
          eq(companySecrets.status, "active"),
        ));
      return rows.flatMap((row) => {
        const marker = (row.providerMetadata as Record<string, unknown> | null)?.[SYNC_METADATA_KEY] as
          | { remoteName?: unknown }
          | undefined;
        return marker && typeof marker.remoteName === "string"
          ? [{ id: row.id, name: row.name, externalRef: row.externalRef, remoteName: marker.remoteName }]
          : [];
      });
    },
    async markSyncOrigin(secretId, remoteName) {
      await db
        .update(companySecrets)
        .set({ providerMetadata: { [SYNC_METADATA_KEY]: { remoteName } } })
        .where(eq(companySecrets.id, secretId));
    },
    async saveState(vault, state) {
      await db
        .update(companySecretProviderConfigs)
        .set({
          config: sql`jsonb_set(${companySecretProviderConfigs.config}, '{syncState}', ${JSON.stringify(state)}::jsonb, true)`,
        })
        .where(eq(companySecretProviderConfigs.id, vault.id));
    },
  };
}

function safeErrorMessage(error: unknown): string {
  if (isSecretProviderClientError(error)) return error.message;
  if (error instanceof HttpError && error.status < 500) return error.message;
  return "Sync failed. Check the vault connection.";
}

function isNameOrKeyConflict(candidate: RemoteSecretImportCandidate) {
  return candidate.conflicts.some((conflict) => conflict.type === "name" || conflict.type === "key");
}

export function createSecretVaultSync(deps: {
  store: SecretVaultSyncStore;
  secrets: SecretVaultSyncSecrets;
  now?: () => Date;
  intervalMs?: number;
}) {
  const now = deps.now ?? (() => new Date());
  const intervalMs = deps.intervalMs ?? SECRET_VAULT_SYNC_INTERVAL_MS;

  function dueAt(vault: SyncVault): number {
    if (!vault.state) return 0;
    const interval = Math.max(vault.intervalMinutes * 60_000, intervalMs);
    return Date.parse(vault.state.lastAttemptAt) + interval;
  }

  async function syncVault(vault: SyncVault): Promise<SecretVaultSyncState> {
    if (runningVaults.has(vault.id)) throw conflict("A sync is already running for this vault");
    runningVaults.add(vault.id);
    try {
      return await syncVaultUnguarded(vault);
    } finally {
      runningVaults.delete(vault.id);
    }
  }

  async function syncVaultUnguarded(vault: SyncVault): Promise<SecretVaultSyncState> {
    const attemptedAt = now().toISOString();
    const previous = vault.state;
    const state: SecretVaultSyncState = {
      lastAttemptAt: attemptedAt,
      lastSuccessAt: previous?.lastSuccessAt ?? null,
      lastError: null,
      complete: false,
      imported: 0,
      renamed: 0,
      archived: 0,
      conflicts: 0,
      conflictNames: [],
      missing: previous?.missing ?? [],
    };

    const candidates: RemoteSecretImportCandidate[] = [];
    try {
      let nextToken: string | null = null;
      let pages = 0;
      do {
        const page: RemoteSecretImportPreviewResult = await deps.secrets.previewRemoteImport(vault.companyId, {
          providerConfigId: vault.id,
          nextToken,
          pageSize: PAGE_SIZE,
        });
        candidates.push(...page.candidates);
        nextToken = page.nextToken;
        pages += 1;
        if (nextToken && pages >= MAX_PAGES) throw new Error("Remote listing exceeded the sync page limit");
      } while (nextToken);
      state.complete = true;
    } catch (error) {
      state.lastError = safeErrorMessage(error);
      await deps.store.saveState(vault, state);
      return state;
    }

    try {
      const remoteRefs = new Set(candidates.map((candidate) => candidate.externalRef));
      const remoteNames = new Map(candidates.map((candidate) => [candidate.externalRef, candidate.remoteName]));

      const ready = candidates.filter((candidate) => candidate.status === "ready" && candidate.importable);
      for (const candidate of candidates) {
        if (candidate.status === "conflict" && isNameOrKeyConflict(candidate)) {
          state.conflicts += 1;
          if (state.conflictNames.length < MAX_REPORTED_CONFLICTS) state.conflictNames.push(candidate.remoteName);
        }
      }
      if (ready.length > 0) {
        const result = await deps.secrets.importRemoteSecrets(vault.companyId, {
          providerConfigId: vault.id,
          secrets: ready.map((candidate) => ({
            externalRef: candidate.externalRef,
            name: candidate.name,
            key: candidate.key,
          })),
        });
        const byRef = new Map(ready.map((candidate) => [candidate.externalRef, candidate]));
        for (const row of result.results) {
          if (row.status === "imported" && row.secretId) {
            state.imported += 1;
            await deps.store.markSyncOrigin(row.secretId, byRef.get(row.externalRef)?.remoteName ?? row.name);
          } else if (row.status === "skipped") {
            state.conflicts += 1;
            if (state.conflictNames.length < MAX_REPORTED_CONFLICTS) state.conflictNames.push(row.name);
          }
        }
      }

      const synced = await deps.store.listSyncedSecrets(vault);
      const previouslyMissing = new Set(previous?.missing ?? []);
      const stillMissing: string[] = [];
      for (const secret of synced) {
        if (!secret.externalRef) continue;
        if (remoteRefs.has(secret.externalRef)) {
          const remoteName = remoteNames.get(secret.externalRef);
          if (remoteName && remoteName !== secret.remoteName && secret.name === secret.remoteName) {
            try {
              await deps.secrets.update(secret.id, { name: remoteName });
              await deps.store.markSyncOrigin(secret.id, remoteName);
              state.renamed += 1;
            } catch {
              state.conflicts += 1;
              if (state.conflictNames.length < MAX_REPORTED_CONFLICTS) state.conflictNames.push(remoteName);
            }
          }
          continue;
        }
        if (previouslyMissing.has(secret.externalRef)) {
          await deps.secrets.update(secret.id, { status: "archived" });
          state.archived += 1;
        } else {
          stillMissing.push(secret.externalRef);
        }
      }
      state.missing = stillMissing;
      state.lastSuccessAt = attemptedAt;
    } catch (error) {
      state.lastError = safeErrorMessage(error);
      state.complete = false;
    }
    await deps.store.saveState(vault, state);
    return state;
  }

  return {
    syncVault,
    async runDueVaults(signal?: AbortSignal) {
      const vaults = await deps.store.listEnabledVaults();
      for (const vault of vaults) {
        if (signal?.aborted) return;
        if (dueAt(vault) > now().getTime() || runningVaults.has(vault.id)) continue;
        await syncVault(vault);
      }
    },
    async syncNow(vaultId: string): Promise<SecretVaultSyncState | null> {
      const vault = await deps.store.getEnabledVault(vaultId);
      if (!vault) return null;
      if (runningVaults.has(vault.id)) throw conflict("A sync is already running for this vault");
      if (vault.state && now().getTime() - Date.parse(vault.state.lastAttemptAt) < MANUAL_SYNC_MIN_SPACING_MS) {
        throw tooManyRequests("This vault was synced a moment ago. Try again shortly.");
      }
      return syncVault(vault);
    },
    async nextDeadline(): Promise<number | null> {
      const vaults = await deps.store.listEnabledVaults();
      if (vaults.length === 0) return null;
      const earliest = Math.min(...vaults.map(dueAt));
      return earliest === 0 ? 0 : Math.ceil(earliest / intervalMs) * intervalMs;
    },
  };
}

export function secretVaultSyncService(db: Db) {
  return createSecretVaultSync({
    store: drizzleSecretVaultSyncStore(db),
    secrets: secretService(db) as unknown as SecretVaultSyncSecrets,
  });
}
