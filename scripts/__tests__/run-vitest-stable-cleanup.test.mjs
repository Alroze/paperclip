import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const script = path.join(repoRoot, "scripts", "run-vitest-stable.mjs");

// Makes every directory under `target` writable, then removes it. Used only to
// clean up a per-run root that the runner failed to remove, so a failed
// assertion never leaves a read-only tree behind.
function forceRemove(target) {
  if (!existsSync(target)) return;
  const stack = [target];
  while (stack.length > 0) {
    const current = stack.pop();
    if (!lstatSync(current).isDirectory()) continue;
    chmodSync(current, 0o755);
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      if (entry.isDirectory()) stack.push(path.join(current, entry.name));
    }
  }
  rmSync(target, { recursive: true, force: true });
}

// Fake `pnpm` on PATH. It records its TMPDIR and whether the runner's per-run
// root exists while the child runs. It then leaves a non-empty tree of
// read-only (0555) directories under TMPDIR and exits with FAKE_VITEST_EXIT_CODE.
const fakePnpmSource = `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const tmp = process.env.TMPDIR;
const testRoot = path.dirname(tmp);
fs.writeFileSync(process.env.FAKE_PNPM_RECEIPT, JSON.stringify({
  tmp,
  testRoot,
  rootExistedDuringRun: fs.existsSync(testRoot),
}));
const outer = path.join(tmp, "leftover");
const inner = path.join(outer, "inner");
if (!fs.existsSync(inner)) {
  fs.mkdirSync(inner, { recursive: true });
  fs.writeFileSync(path.join(inner, "file.txt"), "left behind\\n");
}
for (const dir of [inner, outer, tmp]) fs.chmodSync(dir, 0o555);
process.exit(Number(process.env.FAKE_VITEST_EXIT_CODE ?? "0"));
`;

// Runs the real runner with the fake pnpm on PATH. The shard below is a cheap
// combination: it builds one vitest invocation, so the runner creates one
// per-run root.
function runWithReadOnlyLeftover(exitCode) {
  const fixture = mkdtempSync(path.join(os.tmpdir(), "run-vitest-cleanup-fixture-"));
  const fakeBin = path.join(fixture, "bin");
  const receipt = path.join(fixture, "receipt.json");
  try {
    mkdirSync(fakeBin);
    const fakePnpm = path.join(fakeBin, "pnpm");
    writeFileSync(fakePnpm, fakePnpmSource);
    chmodSync(fakePnpm, 0o755);

    const env = { ...process.env };
    for (const key of [
      "GITHUB_WORKFLOW",
      "PAPERCLIP_CI_FULL",
      "PAPERCLIP_CI_EXCLUDE_NIGHTLY",
      "PAPERCLIP_CI_NIGHTLY_SUITES_FILE",
      "PAPERCLIP_CI_TEST_SELECTION",
      "PAPERCLIP_CI_SELECTION_HASH",
      "PAPERCLIP_VITEST_MAX_WORKERS",
      "PAPERCLIP_VITEST_CPU_COUNT",
      "PAPERCLIP_TEST_POSTGRES_ADMIN_URL",
    ]) {
      delete env[key];
    }
    Object.assign(env, {
      PATH: `${fakeBin}${path.delimiter}${process.env.PATH}`,
      PAPERCLIP_CI_PROFILE: "false",
      PAPERCLIP_TEST_POSTGRES_SHARED: "0",
      FAKE_PNPM_RECEIPT: receipt,
      FAKE_VITEST_EXIT_CODE: String(exitCode),
    });

    const result = spawnSync(
      process.execPath,
      [script, "--mode", "general", "--group", "general-server-without-chat-or-native-runner", "--shard-index", "0", "--shard-count", "12"],
      { cwd: repoRoot, encoding: "utf8", env },
    );
    const receipted = JSON.parse(readFileSync(receipt, "utf8"));
    return { result, ...receipted };
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
}

const skip = process.platform === "win32"
  ? "the runner uses os.tmpdir() on Windows, and POSIX mode bits are not enforced"
  : process.getuid?.() === 0
    ? "root bypasses read-only directory permissions"
    : false;

test("the pv-* root is removed when the child passes over a non-empty read-only directory", { skip }, () => {
  const { result, testRoot, tmp, rootExistedDuringRun } = runWithReadOnlyLeftover(0);
  try {
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.equal(rootExistedDuringRun, true, "the per-run root must exist while the child runs");
    assert.equal(path.dirname(testRoot), realpathSync("/tmp"));
    assert.ok(path.basename(testRoot).startsWith("pv-"), testRoot);
    assert.equal(path.basename(tmp), "t");
    assert.equal(existsSync(testRoot), false, `expected ${testRoot} to be removed`);
  } finally {
    forceRemove(testRoot);
  }
});

test("the pv-* root is removed and the runner still exits non-zero when the child fails over a read-only directory", { skip }, () => {
  const { result, testRoot, rootExistedDuringRun } = runWithReadOnlyLeftover(1);
  try {
    assert.notEqual(result.status, 0, result.stdout + result.stderr);
    assert.equal(rootExistedDuringRun, true, "the per-run root must exist while the child runs");
    assert.equal(existsSync(testRoot), false, `expected ${testRoot} to be removed`);
  } finally {
    forceRemove(testRoot);
  }
});
