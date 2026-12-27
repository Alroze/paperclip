import fs from "node:fs/promises";
import path from "node:path";

/**
 * The package that bundles the qualified ACP bridges. `@paperclipai/server`
 * lists `@agentclientprotocol/codex-acp` and `@agentclientprotocol/claude-agent-acp`
 * in `bundleDependencies`, so an npm install keeps its pinned, Paperclip-patched
 * copies in its own nested `node_modules`. A copy that npm hoists to the install
 * root comes from a looser range elsewhere and carries none of the pnpm patches.
 */
export const ACP_BRIDGE_BUNDLE_PACKAGE = "@paperclipai/server";

async function pathExists(candidate: string): Promise<boolean> {
  try {
    await fs.access(candidate);
    return true;
  } catch {
    return false;
  }
}

async function isExecutable(candidate: string): Promise<boolean> {
  try {
    await fs.access(candidate, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Walk up from `startDir` the way Node resolves a package, without exports. */
async function findAncestorPackageDir(startDir: string, packageName: string): Promise<string | null> {
  let current = path.resolve(startDir);
  while (true) {
    const candidate = path.join(current, "node_modules", ...packageName.split("/"));
    if (await pathExists(path.join(candidate, "package.json"))) return candidate;
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

async function readBinPath(packageDir: string, binName: string): Promise<string | null> {
  try {
    const manifest = JSON.parse(await fs.readFile(path.join(packageDir, "package.json"), "utf8")) as {
      name?: unknown;
      bin?: unknown;
    };
    const bin = manifest.bin;
    const relative = typeof bin === "string"
      ? bin
      : bin && typeof bin === "object" && typeof (bin as Record<string, unknown>)[binName] === "string"
        ? (bin as Record<string, string>)[binName]
        : null;
    return relative ? path.resolve(packageDir, relative) : null;
  } catch {
    return null;
  }
}

/**
 * The bridge executable that `@paperclipai/server` bundles, found from a
 * package installed next to it (an adapter or adapter-utils). Only the
 * bundle package's own nested copy qualifies; a hoisted copy never does.
 * Returns null when no bundle package or no nested copy exists, for example
 * in the pnpm workspace, where the caller's own dependency is already the
 * patched copy.
 */
export async function resolveBundledAcpBridgeBin(input: {
  startDir: string;
  packageName: string;
  binName: string;
  bundlePackage?: string;
  platform?: NodeJS.Platform;
}): Promise<string | null> {
  const platform = input.platform ?? process.platform;
  const bundleDir = await findAncestorPackageDir(input.startDir, input.bundlePackage ?? ACP_BRIDGE_BUNDLE_PACKAGE);
  if (!bundleDir) return null;
  const nestedModules = path.join(bundleDir, "node_modules");
  const bridgeDir = path.join(nestedModules, ...input.packageName.split("/"));
  if (!(await pathExists(path.join(bridgeDir, "package.json")))) return null;
  // Prefer the bin link npm created for the bundled copy: it keeps the
  // command's usual name. The package's own bin file is the fallback.
  const binLink = path.join(nestedModules, ".bin", platform === "win32" ? `${input.binName}.cmd` : input.binName);
  if (await pathExists(binLink)) return binLink;
  if (platform === "win32") return null;
  const binPath = await readBinPath(bridgeDir, input.binName);
  if (binPath && (await isExecutable(binPath))) return binPath;
  return null;
}
