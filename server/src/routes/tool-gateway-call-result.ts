export interface McpToolCallResult {
  content: Array<{ type: "text"; text: string }>;
  structuredContent?: Record<string, unknown>;
  isError: boolean;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function unwrapPluginEnvelope(value: unknown): unknown {
  if (isPlainRecord(value) && "pluginId" in value && "result" in value) return value.result;
  return value;
}

export function toMcpToolCallResult(raw: unknown): McpToolCallResult {
  const inner = unwrapPluginEnvelope(raw);
  const record = isPlainRecord(inner) ? inner : null;
  const pluginError = typeof record?.error === "string" && record.error.length > 0 ? record.error : null;
  const data = record?.data;
  let text: string;
  if (typeof record?.content === "string") {
    text = pluginError ? `error ${pluginError}: ${record.content}` : record.content;
  } else if (pluginError) {
    text = `error ${pluginError}`;
  } else {
    text = JSON.stringify(data ?? inner ?? null) ?? "null";
  }
  return {
    content: [{ type: "text", text }],
    ...(isPlainRecord(data) ? { structuredContent: data } : {}),
    isError: pluginError !== null,
  };
}
