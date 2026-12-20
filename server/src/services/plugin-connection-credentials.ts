import { and, eq } from "drizzle-orm";
import { toolConnections, type Db } from "@paperclipai/db";
import type { ConnectionCredential, PluginConnectionSummary } from "@paperclipai/plugin-sdk";
import { logActivity } from "./activity-log.js";
import { pluginConnectionIdentity } from "./plugin-connector-runtime.js";

export type PluginConnectionCredentialSource = (input: {
  pluginKey: string;
  pluginId: string;
  companyId: string;
  connectionId: string;
}) => Promise<ConnectionCredential | null>;

let credentialSource: PluginConnectionCredentialSource | null = null;

export function registerPluginConnectionCredentialSource(source: PluginConnectionCredentialSource | null) {
  credentialSource = source;
}

export class PluginConnectionCredentialError extends Error {
  constructor(message: string, readonly code: string) {
    super(message);
  }
}

export async function listPluginConnections(
  db: Db,
  pluginKey: string,
  companyId: string,
): Promise<PluginConnectionSummary[]> {
  const rows = await db.select().from(toolConnections).where(and(
    eq(toolConnections.companyId, companyId),
    eq(toolConnections.transport, "plugin"),
  ));
  const summaries: PluginConnectionSummary[] = [];
  for (const row of rows) {
    const identity = pluginConnectionIdentity(row);
    if (!identity || identity.pluginKey !== pluginKey || row.status === "archived") continue;
    summaries.push({
      id: row.id,
      name: row.name,
      appSlug: identity.appSlug,
      methodKey: identity.methodKey,
      ownership: row.credentialPolicy === "shared" ? "company" : "personal",
      health: row.healthStatus,
      enabled: row.enabled,
      settings: identity.settings,
    });
  }
  return summaries;
}

export async function getPluginConnectionCredential(
  db: Db,
  plugin: { id: string; key: string },
  input: { companyId: string; connectionId: string },
): Promise<ConnectionCredential | null> {
  if (!credentialSource) {
    throw new PluginConnectionCredentialError("Connection credentials are not available", "credentials_unavailable");
  }
  let outcome: "granted" | "denied" = "denied";
  try {
    const credential = await credentialSource({
      pluginKey: plugin.key,
      pluginId: plugin.id,
      companyId: input.companyId,
      connectionId: input.connectionId,
    });
    outcome = "granted";
    return credential;
  } finally {
    await logActivity(db, {
      companyId: input.companyId,
      actorType: "plugin",
      actorId: plugin.id,
      action: "plugin.connection_credential_read",
      entityType: "tool_connection",
      entityId: input.connectionId,
      details: { pluginKey: plugin.key, outcome },
    });
  }
}
