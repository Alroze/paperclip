// @vitest-environment jsdom

import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { pluginAppDefinition, setPluginAppDefinitions } from "@paperclipai/shared";
import { ConnectionSetupFlow } from "./ConnectionSetupFlow";

const fixture = vi.hoisted(() => ({
  companyId: "company-1",
  search: "",
  params: {} as Record<string, string | undefined>,
  navigate: vi.fn(),
  breadcrumbs: vi.fn(),
  pushToast: vi.fn(),
  listGallery: vi.fn(),
  listApplications: vi.fn(),
  listConnections: vi.fn(),
  connectApp: vi.fn(),
  startOAuth: vi.fn(),
  getConnection: vi.fn(),
  putConnectionInstalls: vi.fn(),
  listAgents: vi.fn(),
}));

vi.mock("@/context/CompanyContext", () => ({
  useCompany: () => ({
    selectedCompanyId: fixture.companyId,
    selectedCompany: { id: fixture.companyId, name: "Acme", issuePrefix: "ACM" },
  }),
}));
vi.mock("@/context/BreadcrumbContext", () => ({
  useBreadcrumbs: () => ({ setBreadcrumbs: fixture.breadcrumbs }),
}));
vi.mock("@/context/ToastContext", () => ({
  useToast: () => ({ pushToast: fixture.pushToast }),
}));
vi.mock("@/hooks/useCloudInstance", () => ({
  useCloudInstance: () => false,
}));
vi.mock("@/hooks/useChatConnectorsEnabled", () => ({
  useChatConnectorsEnabled: () => ({ enabled: false }),
  chatProviderVisible: () => true,
}));
vi.mock("@/hooks/useMemoryConnectorsEnabled", () => ({
  useMemoryConnectorsEnabled: () => ({ loaded: true, enabled: false }),
}));
vi.mock("@/hooks/useConnectorAvailability", () => ({
  useConnectorAvailability: () => ({ loaded: true, failed: false, enabled: () => true }),
}));
vi.mock("@/lib/router", () => ({
  Link: ({ to, children, ...props }: { to: string; children: React.ReactNode }) => <a href={to} {...props}>{children}</a>,
  useNavigate: () => fixture.navigate,
  useParams: () => fixture.params,
  useSearchParams: () => [new URLSearchParams(fixture.search), vi.fn()],
}));
vi.mock("@/api/tools", () => ({
  toolsApi: {
    listGallery: (...args: unknown[]) => fixture.listGallery(...args),
    listApplications: (...args: unknown[]) => fixture.listApplications(...args),
    listConnections: (...args: unknown[]) => fixture.listConnections(...args),
    connectApp: (...args: unknown[]) => fixture.connectApp(...args),
    startOAuth: (...args: unknown[]) => fixture.startOAuth(...args),
    putConnectionInstalls: (...args: unknown[]) => fixture.putConnectionInstalls(...args),
    getConnection: (...args: unknown[]) => fixture.getConnection(...args),
    getCloudConnectorEnrollment: vi.fn(),
    startCloudConnectorEnrollment: vi.fn(),
  },
}));
vi.mock("@/api/agents", () => ({
  agentsApi: {
    list: (...args: unknown[]) => fixture.listAgents(...args),
  },
}));
vi.mock("@/api/connection-intents", () => ({
  connectionIntentsApi: {
    setPhase: vi.fn(),
    setupOptions: vi.fn(),
  },
}));
vi.mock("@/pages/apps/AppLogo", () => ({
  AppLogo: () => null,
}));

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;
let queryClient: QueryClient;

const PLUGIN_KEY = "example.boards";

function method(key: string, label: string, extra: Record<string, unknown> = {}) {
  return {
    key, label, transport: "plugin", auth: "api_key", ownershipModes: ["customer"], whenToUse: `${label} when to use`,
    guidanceMd: "Guidance.", riskTier: "S2", tools: { kind: "dynamic" },
    credentialFields: [{ key: `${key}_token`, label: `${label} token`, type: "password", required: false, secret: true, placeholder: "token" }],
    settingsSchema: {
      type: "object",
      properties: { roles: { type: "string", title: "Roles", enum: ["both", "author", "reviewer"], default: "both" } },
      required: ["roles"], additionalProperties: false,
    },
    ...extra,
  };
}

function appWith(methods: unknown[]) {
  return {
    schemaVersion: 1, slug: "boards", name: "Boards", description: "Boards", categories: ["developer"],
    branding: { logoUrl: "/brands/apps/api-key-generic.svg" }, urlPatterns: [], methods,
  };
}

async function settle() {
  for (let i = 0; i < 8; i += 1) {
    await new Promise((resolve) => window.setTimeout(resolve, 0));
  }
}

function renderFlow(props: Partial<Parameters<typeof ConnectionSetupFlow>[0]> = {}) {
  flushSync(() => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <ConnectionSetupFlow host="page" {...props} />
      </QueryClientProvider>,
    );
  });
}

function mountApp(methods: unknown[]) {
  const manifest = { id: PLUGIN_KEY, apiVersion: 1, version: "1.0.0", displayName: "Boards", description: "Boards", author: "T", categories: ["connector"], capabilities: ["connectors.provide"], entrypoints: { worker: "worker.js" } };
  const definition = pluginAppDefinition(manifest as never, appWith(methods) as never);
  setPluginAppDefinitions([definition]);
  fixture.listGallery.mockResolvedValue({
    apps: [definition],
    oauthCallbackUrl: "https://paperclip.example/api/tools/oauth/callback",
    capabilities: { canCreateOrganizationGrant: true, canSetCompanyInstall: true },
  });
  fixture.search = `source=${definition.slug}`;
  return definition;
}

beforeEach(() => {
  vi.clearAllMocks();
  fixture.companyId = "company-1";
  fixture.search = "";
  fixture.params = {};
  fixture.listApplications.mockResolvedValue({ applications: [] });
  fixture.listConnections.mockResolvedValue({ connections: [] });
  fixture.listAgents.mockResolvedValue([]);
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
});

afterEach(() => {
  flushSync(() => root.unmount());
  queryClient.clear();
  container.remove();
  setPluginAppDefinitions([]);
  vi.restoreAllMocks();
});

describe("ConnectionSetupFlow — plugin connector with several methods", () => {
  it("shows every method with its description, the first one selected, without opening Advanced", async () => {
    mountApp([method("first", "First method"), method("second", "Second method")]);
    renderFlow();
    await settle();

    const radios = Array.from(container.querySelectorAll('[role="radio"]'));
    expect(radios.map((radio) => radio.textContent)).toEqual([
      expect.stringContaining("First method"),
      expect.stringContaining("Second method"),
    ]);
    expect(container.textContent).toContain("First method when to use");
    expect(radios[0]!.getAttribute("aria-checked")).toBe("true");
  });

  it("selects another method when it is chosen", async () => {
    mountApp([method("first", "First method"), method("second", "Second method")]);
    renderFlow();
    await settle();

    const second = Array.from(container.querySelectorAll('[role="radio"]'))[1] as HTMLElement;
    flushSync(() => second.click());
    await settle();

    const radios = Array.from(container.querySelectorAll('[role="radio"]'));
    expect(radios[1]!.getAttribute("aria-checked")).toBe("true");
    expect(radios[0]!.getAttribute("aria-checked")).toBe("false");
    expect(container.textContent).toContain("both");
  });

  it("applies schema defaults and shows no required-field error before the user types", async () => {
    mountApp([method("first", "First method")]);
    renderFlow();
    await settle();

    expect(container.textContent).toContain("both");
    expect(container.textContent).not.toContain("This field is required");
  });

  it("does not show an inline picker for a connector with a single method", async () => {
    mountApp([method("only", "Only method")]);
    renderFlow();
    await settle();

    expect(container.querySelectorAll('[role="radio"]').length).toBe(0);
  });
});
