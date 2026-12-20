import { describe, expect, it } from "vitest";
import { toMcpToolCallResult } from "../routes/tool-gateway-call-result.js";

describe("toMcpToolCallResult", () => {
  it("unwraps the plugin dispatcher envelope and exposes object data as structuredContent", () => {
    const result = toMcpToolCallResult({
      pluginId: "p",
      toolName: "p:t",
      result: { content: "done", data: { id: 7 } },
    });
    expect(result).toEqual({
      content: [{ type: "text", text: "done" }],
      structuredContent: { id: 7 },
      isError: false,
    });
  });

  it("omits structuredContent instead of emitting null when there is no data", () => {
    const result = toMcpToolCallResult({ pluginId: "p", toolName: "t", result: { content: "ok" } });
    expect(result).toEqual({ content: [{ type: "text", text: "ok" }], isError: false });
    expect("structuredContent" in result).toBe(false);
  });

  it("omits structuredContent for array and scalar data and serialises it into text", () => {
    const array = toMcpToolCallResult({ pluginId: "p", result: { data: [1, 2] } });
    expect(array.structuredContent).toBeUndefined();
    expect(array.content[0]?.text).toBe("[1,2]");
    const scalar = toMcpToolCallResult({ pluginId: "p", result: { data: 5 } });
    expect(scalar.structuredContent).toBeUndefined();
    expect(scalar.content[0]?.text).toBe("5");
  });

  it("maps plugin errors to isError", () => {
    const result = toMcpToolCallResult({ pluginId: "p", toolName: "t", result: { error: "boom", content: "bad input" } });
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toBe("error boom: bad input");
    expect(toMcpToolCallResult({ pluginId: "p", result: { error: "boom" } }).content[0]?.text).toBe("error boom");
  });

  it("handles non-record and null results", () => {
    expect(toMcpToolCallResult(null)).toEqual({ content: [{ type: "text", text: "null" }], isError: false });
    expect(toMcpToolCallResult("hi").content[0]?.text).toBe('"hi"');
  });
});
