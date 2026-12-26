/**
 * Plugin upgrades that add capabilities: an instance admin can approve them by
 * name, and a refused upgrade brings the previous runtime back.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const oldRecord = {
  id: "plugin-1",
  pluginKey: "example.plugin",
  status: "ready",
  manifestJson: { id: "example.plugin", version: "1.0.0", capabilities: ["jobs.schedule"] },
  packageName: "@example/plugin",
  version: "1.0.0",
  packagePath: "/tmp/example-plugin",
};
const newManifest = { id: "example.plugin", version: "1.1.0", capabilities: ["jobs.schedule", "ui.page.register"] };

const mockRegistry = vi.hoisted(() => ({
  getById: vi.fn(),
  getByKey: vi.fn(),
  update: vi.fn(),
  updateStatus: vi.fn(),
  upsertConfig: vi.fn(),
  getConfig: vi.fn(),
  list: vi.fn(),
  delete: vi.fn(),
}));

vi.mock("../services/plugin-registry.js", () => ({
  pluginRegistryService: () => mockRegistry,
}));

import { pluginLifecycleManager } from "../services/plugin-lifecycle.js";
import type { PluginLoader } from "../services/plugin-loader.js";
import type { PluginWorkerManager } from "../services/plugin-worker-manager.js";

const workerManager = {
  getWorker: vi.fn().mockReturnValue(undefined),
  isRunning: vi.fn().mockReturnValue(false),
  startWorker: vi.fn(),
  stopWorker: vi.fn(),
  restartWorker: vi.fn(),
} as unknown as PluginWorkerManager;

function makeLoader(upgradePlugin: PluginLoader["upgradePlugin"]) {
  return {
    hasRuntimeServices: vi.fn().mockReturnValue(true),
    loadSingle: vi.fn().mockResolvedValue({
      success: true,
      plugin: oldRecord,
      registered: { worker: true, eventSubscriptions: 0, jobs: 1, webhooks: 0, tools: 0 },
    }),
    unloadSingle: vi.fn().mockResolvedValue(undefined),
    upgradePlugin: vi.fn(upgradePlugin),
  } as unknown as PluginLoader & { loadSingle: ReturnType<typeof vi.fn>; upgradePlugin: ReturnType<typeof vi.fn> };
}

describe("pluginLifecycleManager.upgrade with new capabilities", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockRegistry.getById.mockResolvedValue(oldRecord);
    mockRegistry.updateStatus.mockImplementation(async (_id: string, patch: { status: string }) => ({ ...oldRecord, ...patch }));
  });

  it("reactivates the current version when the loader refuses the upgrade", async () => {
    const loader = makeLoader(async () => {
      throw new Error('Upgrade for "plugin-1" introduces new capabilities that require approval: ui.page.register.');
    });
    const lifecycle = pluginLifecycleManager({} as never, { loader, workerManager });

    await expect(lifecycle.upgrade("plugin-1")).rejects.toThrow(/require approval: ui\.page\.register/);
    expect(loader.unloadSingle).toHaveBeenCalledWith("plugin-1", "example.plugin");
    expect(loader.loadSingle).toHaveBeenCalledWith("plugin-1");
  });

  it("passes the approved capabilities to the loader and goes straight to ready", async () => {
    const loader = makeLoader(async () => ({
      oldManifest: oldRecord.manifestJson as never,
      newManifest: newManifest as never,
      discovered: { version: "1.1.0", manifest: newManifest, packageName: "@example/plugin" } as never,
    }));
    const lifecycle = pluginLifecycleManager({} as never, { loader, workerManager });
    const pending = vi.fn();
    lifecycle.on("plugin.upgrade_pending", pending);

    await lifecycle.upgrade("plugin-1", undefined, ["ui.page.register"]);

    expect(loader.upgradePlugin).toHaveBeenCalledWith("plugin-1", { version: undefined, approvedCapabilities: ["ui.page.register"] });
    expect(pending).not.toHaveBeenCalled();
    expect(mockRegistry.updateStatus.mock.calls.at(-1)?.[1]).toMatchObject({ status: "ready" });
    expect(loader.loadSingle).toHaveBeenCalledWith("plugin-1");
  });

  it("still waits for approval when an added capability is not approved", async () => {
    const loader = makeLoader(async () => ({
      oldManifest: oldRecord.manifestJson as never,
      newManifest: newManifest as never,
      discovered: { version: "1.1.0", manifest: newManifest, packageName: "@example/plugin" } as never,
    }));
    const lifecycle = pluginLifecycleManager({} as never, { loader, workerManager });
    const pending = vi.fn();
    lifecycle.on("plugin.upgrade_pending", pending);

    await lifecycle.upgrade("plugin-1", undefined, ["ui.sidebar.register"]);

    expect(pending).toHaveBeenCalledTimes(1);
  });
});
