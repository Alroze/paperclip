import { describe, expect, it, vi } from "vitest";
import type { RemoteSecretImportCandidate } from "@paperclipai/shared";
import {
  createSecretVaultSync,
  type SecretVaultSyncSecrets,
  type SecretVaultSyncState,
  type SecretVaultSyncStore,
  type SyncVault,
  type SyncedSecretRow,
} from "../services/secret-vault-sync.js";

const NOW = new Date("2026-01-01T12:00:00.000Z");

function candidate(ref: string, name: string, overrides: Partial<RemoteSecretImportCandidate> = {}): RemoteSecretImportCandidate {
  return {
    externalRef: ref,
    remoteName: name,
    name,
    key: name.toLowerCase(),
    providerVersionRef: null,
    providerMetadata: null,
    status: "ready",
    importable: true,
    conflicts: [],
    ...overrides,
  };
}

function harness(options: {
  pages: Array<RemoteSecretImportCandidate[] | Error>;
  synced?: SyncedSecretRow[];
  state?: SecretVaultSyncState | null;
  importSkip?: Set<string>;
  intervalMinutes?: number;
  nowDate?: Date;
  gate?: Promise<void>;
}) {
  const vault: SyncVault = { id: "vault-1", companyId: "company-1", provider: "bitwarden_secrets_manager", intervalMinutes: options.intervalMinutes ?? 5, state: options.state ?? null };
  const saved: SecretVaultSyncState[] = [];
  const origins: Array<[string, string]> = [];
  const store: SecretVaultSyncStore = {
    listEnabledVaults: async () => [vault],
    getEnabledVault: async (id) => (id === vault.id ? vault : null),
    listSyncedSecrets: async () => options.synced ?? [],
    markSyncOrigin: async (id, remoteName) => {
      origins.push([id, remoteName]);
    },
    saveState: async (_vault, state) => {
      saved.push(state);
    },
  };
  let call = 0;
  const update = vi.fn(async () => ({}));
  const importRemoteSecrets = vi.fn(async (_company: string, input: { secrets: Array<{ externalRef: string; name: string; key: string }> }) => ({
    providerConfigId: "vault-1",
    provider: "bitwarden_secrets_manager" as const,
    importedCount: 0,
    skippedCount: 0,
    errorCount: 0,
    results: input.secrets.map((secret) =>
      options.importSkip?.has(secret.externalRef)
        ? { ...secret, status: "skipped" as const, reason: "name_or_key_conflict", secretId: null, conflicts: [] }
        : { ...secret, status: "imported" as const, reason: null, secretId: `secret-${secret.externalRef}`, conflicts: [] },
    ),
  }));
  const secrets: SecretVaultSyncSecrets = {
    previewRemoteImport: async () => {
      await options.gate;
      const page = options.pages[call++];
      if (page instanceof Error) throw page;
      return {
        providerConfigId: "vault-1",
        provider: "bitwarden_secrets_manager",
        nextToken: call < options.pages.length ? String(call) : null,
        candidates: page ?? [],
      };
    },
    importRemoteSecrets: importRemoteSecrets as unknown as SecretVaultSyncSecrets["importRemoteSecrets"],
    update,
  };
  const sync = createSecretVaultSync({ store, secrets, now: () => options.nowDate ?? NOW });
  return { sync, vault, saved, origins, update, importRemoteSecrets };
}

describe("secret vault sync", () => {
  it("imports new remote secrets across pages and records their origin", async () => {
    const h = harness({ pages: [[candidate("a", "ALPHA")], [candidate("b", "BETA")]] });
    const state = await h.sync.syncVault(h.vault);
    expect(h.importRemoteSecrets).toHaveBeenCalledWith("company-1", {
      providerConfigId: "vault-1",
      secrets: [
        { externalRef: "a", name: "ALPHA", key: "alpha" },
        { externalRef: "b", name: "BETA", key: "beta" },
      ],
    });
    expect(state).toMatchObject({ imported: 2, complete: true, lastError: null, lastSuccessAt: NOW.toISOString() });
    expect(h.origins).toEqual([["secret-a", "ALPHA"], ["secret-b", "BETA"]]);
    expect(h.saved).toHaveLength(1);
  });

  it("skips name conflicts, reports them, and does not import or rename", async () => {
    const conflict = candidate("c", "TAKEN", {
      status: "conflict",
      importable: false,
      conflicts: [{ type: "name", message: "exists" }],
    });
    const h = harness({ pages: [[conflict, candidate("a", "ALPHA")]], importSkip: new Set(["a"]) });
    const state = await h.sync.syncVault(h.vault);
    expect(h.importRemoteSecrets).toHaveBeenCalledTimes(1);
    expect(state.conflicts).toBe(2);
    expect(state.conflictNames).toEqual(["TAKEN", "ALPHA"]);
    expect(h.update).not.toHaveBeenCalled();
  });

  it("does not import managed, guardrail-blocked or already linked secrets", async () => {
    const managed = candidate("m", "paperclip/x", {
      status: "conflict",
      importable: false,
      conflicts: [{ type: "provider_guardrail", message: "managed" }],
    });
    const duplicate = candidate("d", "DUP", {
      status: "duplicate",
      importable: false,
      conflicts: [{ type: "exact_reference", message: "dup" }],
    });
    const h = harness({ pages: [[managed, duplicate]] });
    const state = await h.sync.syncVault(h.vault);
    expect(h.importRemoteSecrets).not.toHaveBeenCalled();
    expect(state).toMatchObject({ imported: 0, conflicts: 0 });
  });

  it("renames only sync-created secrets that were not renamed in Paperclip", async () => {
    const h = harness({
      pages: [[candidate("a", "ALPHA_V2", { status: "duplicate", importable: false }), candidate("b", "BETA_V2", { status: "duplicate", importable: false })]],
      synced: [
        { id: "s-a", name: "ALPHA", externalRef: "a", remoteName: "ALPHA" },
        { id: "s-b", name: "My custom BETA", externalRef: "b", remoteName: "BETA" },
      ],
    });
    const state = await h.sync.syncVault(h.vault);
    expect(h.update).toHaveBeenCalledTimes(1);
    expect(h.update).toHaveBeenCalledWith("s-a", { name: "ALPHA_V2" });
    expect(h.origins).toContainEqual(["s-a", "ALPHA_V2"]);
    expect(state.renamed).toBe(1);
  });

  it("archives a missing secret only after two consecutive complete listings", async () => {
    const synced = [{ id: "s-a", name: "ALPHA", externalRef: "a", remoteName: "ALPHA" }];
    const first = harness({ pages: [[]], synced });
    const afterFirst = await first.sync.syncVault(first.vault);
    expect(first.update).not.toHaveBeenCalled();
    expect(afterFirst.missing).toEqual(["a"]);

    const second = harness({ pages: [[]], synced, state: afterFirst });
    const afterSecond = await second.sync.syncVault(second.vault);
    expect(second.update).toHaveBeenCalledWith("s-a", { status: "archived" });
    expect(afterSecond).toMatchObject({ archived: 1, missing: [] });
  });

  it("resets the missing streak when the secret reappears", async () => {
    const synced = [{ id: "s-a", name: "ALPHA", externalRef: "a", remoteName: "ALPHA" }];
    const state = { lastAttemptAt: NOW.toISOString(), lastSuccessAt: null, lastError: null, complete: true, imported: 0, renamed: 0, archived: 0, conflicts: 0, conflictNames: [], missing: ["a"] };
    const h = harness({ pages: [[candidate("a", "ALPHA", { status: "duplicate", importable: false })]], synced, state });
    const result = await h.sync.syncVault(h.vault);
    expect(h.update).not.toHaveBeenCalled();
    expect(result.missing).toEqual([]);
  });

  it("never archives or advances the missing streak when a listing fails or is incomplete", async () => {
    const synced = [{ id: "s-a", name: "ALPHA", externalRef: "a", remoteName: "ALPHA" }];
    const state = { lastAttemptAt: NOW.toISOString(), lastSuccessAt: null, lastError: null, complete: true, imported: 0, renamed: 0, archived: 0, conflicts: 0, conflictNames: [], missing: ["a"] };
    const h = harness({ pages: [[candidate("b", "BETA")], new Error("secret-token-value exploded")], synced, state });
    const result = await h.sync.syncVault(h.vault);
    expect(h.update).not.toHaveBeenCalled();
    expect(h.importRemoteSecrets).not.toHaveBeenCalled();
    expect(result.complete).toBe(false);
    expect(result.missing).toEqual(["a"]);
    expect(result.lastError).toBe("Sync failed. Check the vault connection.");
    expect(result.lastError).not.toContain("secret-token-value");
  });

  it("only touches sync-created secrets, never manually linked ones", async () => {
    const h = harness({ pages: [[]], synced: [] });
    const state = await h.sync.syncVault(h.vault);
    expect(h.update).not.toHaveBeenCalled();
    expect(state.archived).toBe(0);
  });

  it("only syncs vaults that are due and reports a quiet deadline when none are enabled", async () => {
    const h = harness({ pages: [[]], state: { lastAttemptAt: NOW.toISOString(), lastSuccessAt: null, lastError: null, complete: true, imported: 0, renamed: 0, archived: 0, conflicts: 0, conflictNames: [], missing: [] } });
    await h.sync.runDueVaults();
    expect(h.saved).toHaveLength(0);
    expect(await h.sync.nextDeadline()).toBe(NOW.getTime() + 5 * 60_000);

    const none = createSecretVaultSync({
      store: { listEnabledVaults: async () => [], getEnabledVault: async () => null, listSyncedSecrets: async () => [], markSyncOrigin: async () => {}, saveState: async () => {} },
      secrets: h.sync as never,
      now: () => NOW,
    });
    expect(await none.nextDeadline()).toBeNull();
  });

  const doneState = (at: Date): SecretVaultSyncState => ({
    lastAttemptAt: at.toISOString(), lastSuccessAt: null, lastError: null, complete: true,
    imported: 0, renamed: 0, archived: 0, conflicts: 0, conflictNames: [], missing: [],
  });

  it("honors a per-vault interval and rounds the next deadline up to the 5 minute tick", async () => {
    const lastAttempt = new Date(NOW.getTime() - 2 * 60_000);
    const slow = harness({ pages: [[]], intervalMinutes: 30, state: doneState(lastAttempt) });
    await slow.sync.runDueVaults();
    expect(slow.saved).toHaveLength(0);
    const expected = Math.ceil((lastAttempt.getTime() + 30 * 60_000) / 300_000) * 300_000;
    expect(await slow.sync.nextDeadline()).toBe(expected);

    const due = harness({
      pages: [[]], intervalMinutes: 30,
      state: doneState(new Date(NOW.getTime() - 31 * 60_000)),
    });
    await due.sync.runDueVaults();
    expect(due.saved).toHaveLength(1);
  });

  it("runs a manual sync immediately, rate limits repeats and refuses overlapping runs", async () => {
    const stale = harness({ pages: [[candidate("a", "ALPHA")]], state: doneState(new Date(NOW.getTime() - 60_000)) });
    const state = await stale.sync.syncNow("vault-1");
    expect(state?.imported).toBe(1);

    const recent = harness({ pages: [[]], state: doneState(new Date(NOW.getTime() - 5_000)) });
    await expect(recent.sync.syncNow("vault-1")).rejects.toThrow(/moments? ago|a moment ago/);

    expect(await recent.sync.syncNow("missing")).toBeNull();

    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const overlap = harness({ pages: [[]], gate });
    const first = overlap.sync.syncVault({ ...overlap.vault });
    await expect(overlap.sync.syncNow("vault-1")).rejects.toThrow(/already running/);
    await overlap.sync.runDueVaults();
    expect(overlap.saved).toHaveLength(0);
    release();
    await first;
    expect(overlap.saved).toHaveLength(1);
  });
});
