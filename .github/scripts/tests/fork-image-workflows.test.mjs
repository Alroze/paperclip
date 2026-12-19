import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import YAML from "yaml";

const workflow = (name) => YAML.parse(readFileSync(new URL(`../../workflows/${name}.yml`, import.meta.url), "utf8"));

function normalizedEnvironment(job, environment) {
  const step = job.steps.find((entry) => entry.name === "Normalize container image namespace");
  assert.ok(step);
  const directory = mkdtempSync(join(tmpdir(), "fork-image-workflow-"));
  try {
    const output = join(directory, "environment");
    execFileSync("bash", ["-euo", "pipefail", "-c", step.run], {
      env: { ...process.env, ...environment, GITHUB_ENV: output },
    });
    return readFileSync(output, "utf8").trim();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

test("Docker image builds, manifest merges and promotions normalize mixed-case fork names", () => {
  const docker = workflow("docker");
  for (const repository of ["Alroze/paperclip", "paperclipai/paperclip"]) {
    for (const name of ["build-and-push", "merge-and-push", "promote_canary_channel"]) {
      assert.equal(normalizedEnvironment(docker.jobs[name], { GITHUB_REPOSITORY: repository }),
        `IMAGE_NAME=ghcr.io/${repository.toLowerCase()}`);
    }
  }
  const contents = readFileSync(new URL("../../workflows/docker.yml", import.meta.url), "utf8");
  assert.doesNotMatch(contents, /ghcr\.io\/\$\{\{ github\.repository \}\}/);
});

test("Agent runtime images publish to the current owner's lowercase namespace", () => {
  const runtime = workflow("agent-runtime-images");
  assert.equal(runtime.env.REGISTRY, undefined);
  for (const owner of ["Alroze", "paperclipai"]) {
    assert.equal(normalizedEnvironment(runtime.jobs["build-and-sign"], { GITHUB_REPOSITORY_OWNER: owner }),
      `REGISTRY=ghcr.io/${owner.toLowerCase()}`);
  }
});

test("Upstream lockfile bot automation does not run on forks without its app installation", () => {
  assert.equal(workflow("refresh-lockfile").jobs.refresh.if, "github.repository == 'paperclipai/paperclip'");
});
