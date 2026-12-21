// @vitest-environment jsdom

import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { pluginAppDefinition, setPluginAppDefinitions, type ToolConnection } from "@paperclipai/shared";
import { EditConnectionDialog, editableConnectionMethod } from "./EditConnectionDialog";
import { splitCredentialInputs, secretRefInput } from "./credentialInputs";

const fixture = vi.hoisted(() => ({ reconnect: vi.fn(), push: vi.fn() }));

vi.mock("@/api/tools", () => ({ toolsApi: { reconnectConnection: (...args: unknown[]) => fixture.reconnect(...args) } }));
vi.mock("@/context/ToastContext", () => ({ useToast: () => ({ pushToast: fixture.push }) }));
vi.mock("@/components/SecretBindingPicker", () => ({ SecretBindingPicker: () => <div data-testid="secret-picker" /> }));

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const manifest = { id: "example.boards", apiVersion: 1, version: "1.0.0", displayName: "Boards", description: "Boards", author: "T", categories: ["connector"], capabilities: ["connectors.provide"], entrypoints: { worker: "worker.js" } };
const app = {
  schemaVersion: 1, slug: "boards", name: "Boards", description: "Boards", categories: ["developer"],
  branding: { logoUrl: "/brands/apps/api-key-generic.svg" }, urlPatterns: [],
  methods: [{
    key: "tokens", label: "Tokens", transport: "plugin", auth: "api_key", ownershipModes: ["customer"], whenToUse: "Tokens", guidanceMd: "Tokens.", riskTier: "S2", tools: { kind: "dynamic" },
    settingsSchema: { type: "object", properties: { team: { type: "string", title: "Team" } }, required: ["team"], additionalProperties: false },
    credentialFields: [{ key: "author_token", label: "Author token", type: "password", required: false, secret: true, placeholder: "token" }],
  }],
};

let container: HTMLDivElement;
let root: Root;
let definition: ReturnType<typeof pluginAppDefinition>;

function connection(): ToolConnection {
  return {
    id: "conn-1", companyId: "company-1", name: "Boards", status: "active", enabled: true, transport: "plugin", authKind: "api_key",
    credentialPolicy: "shared", credentialSource: "paperclip_vault",
    config: { sourceTemplateKey: definition.slug, connectionMethodKey: "tokens", settings: { team: "alpha" } },
  } as unknown as ToolConnection;
}

async function settle() {
  for (let i = 0; i < 6; i += 1) await new Promise((resolve) => window.setTimeout(resolve, 0));
}

beforeEach(() => {
  vi.clearAllMocks();
  definition = pluginAppDefinition(manifest as never, app as never);
  setPluginAppDefinitions([definition]);
  fixture.reconnect.mockResolvedValue({ connection: { healthStatus: "ok" } });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  flushSync(() => root.unmount());
  container.remove();
  setPluginAppDefinitions([]);
});

function renderDialog() {
  flushSync(() => {
    root.render(
      <QueryClientProvider client={new QueryClient()}>
        <EditConnectionDialog connection={connection()} open onOpenChange={() => undefined} />
      </QueryClientProvider>,
    );
  });
}

describe("EditConnectionDialog", () => {
  it("is offered for a connection whose method has settings or credentials", () => {
    expect(editableConnectionMethod(connection())?.key).toBe("tokens");
    expect(editableConnectionMethod({ ...connection(), credentialSource: "vercel_connect" } as ToolConnection)).toBeNull();
  });

  it("prefills settings, never shows stored secrets, and saves only the changed credential", async () => {
    renderDialog();
    await settle();
    const dialog = document.body;
    const team = dialog.querySelector("input[type=text], input:not([type])") as HTMLInputElement;
    expect(team.value).toBe("alpha");
    const token = dialog.querySelector('input[type="password"]') as HTMLInputElement;
    expect(token.value).toBe("");
    expect(token.placeholder).toMatch(/keep the current value/i);
    const save = Array.from(dialog.querySelectorAll("button")).find((button) => /Save and check/.test(button.textContent ?? ""))!;
    expect(save.disabled).toBe(true);

    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    flushSync(() => {
      setter.call(token, "new-token");
      token.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await settle();
    expect(save.disabled).toBe(false);
    flushSync(() => save.click());
    await settle();
    expect(fixture.reconnect).toHaveBeenCalledWith("conn-1", { "credentials.author_token": "new-token" }, { settings: { team: "alpha" } });
  });
});

describe("splitCredentialInputs", () => {
  it("separates typed values, picked secrets and empty fields", () => {
    expect(splitCredentialInputs({
      "credentials.a": "typed",
      "credentials.b": secretRefInput("11111111-1111-1111-1111-111111111111"),
      "credentials.c": "  ",
    })).toEqual({
      credentialValues: { "credentials.a": "typed" },
      credentialSecretIds: { "credentials.b": "11111111-1111-1111-1111-111111111111" },
    });
  });
});
