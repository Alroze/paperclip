import { describe, expect, it } from "vitest";
import { bitwardenSetupHint } from "./BitwardenSetupGuide";

describe("bitwardenSetupHint", () => {
  it("maps each failing prerequisite to guidance", () => {
    expect(bitwardenSetupHint("Bitwarden access token is not configured. Set X in the Paperclip server runtime.")?.title).toMatch(/no access token/);
    expect(bitwardenSetupHint("The Bitwarden SDK native module (@bitwarden/sdk-napi and its platform package) is not installed or could not be loaded on this server.")?.title).toMatch(/SDK/);
    expect(bitwardenSetupHint("Bitwarden Secrets Manager denied the write. The machine account needs write access to the project that holds this secret.")?.title).toMatch(/write/);
    expect(bitwardenSetupHint("Bitwarden Secrets Manager denied access to this organization.")?.title).toMatch(/rejected/);
  });

  it("returns null for unrelated or empty messages", () => {
    expect(bitwardenSetupHint(null)).toBeNull();
    expect(bitwardenSetupHint("Working")).toBeNull();
  });
});
