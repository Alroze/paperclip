import type { Db } from "@paperclipai/db";
import { DELIVERY_QUEUES } from "./delivery-work-notifications.js";
import { registerDeadlineWork } from "./deadline-work.js";
import type { createDeliveryWorkCoordinator } from "./delivery-work-coordinator.js";
import { registerIdleLocalWorkProbe } from "./idle-local-work.js";
import { secretVaultSyncService } from "./secret-vault-sync.js";

export function registerSecretVaultSyncWork(
  db: Db,
  coordinator: ReturnType<typeof createDeliveryWorkCoordinator>,
  canRun: () => boolean,
) {
  const sync = secretVaultSyncService(db);
  let deadline: number | null | undefined;

  const unregister = registerIdleLocalWorkProbe(() => {
    if (deadline === undefined) return "unknown";
    return deadline === null ? "none" : "present";
  });
  const worker = registerDeadlineWork(coordinator, DELIVERY_QUEUES.secretVaultSync, {
    canRun,
    retryMs: 30_000,
    onSettled: () => {
      deadline = undefined;
    },
    run: (signal) => sync.runDueVaults(signal),
    next: async () => {
      deadline = await sync.nextDeadline();
      return deadline;
    },
  });
  return {
    ...worker,
    stop: async () => {
      unregister();
      await worker.stop();
    },
  };
}
