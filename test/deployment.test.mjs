import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createServer } from "../dist/server.js";

const context = () => ({ signal: new AbortController().signal });

function fixture({ sleep = false, provisioning = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), "nix-mcp-deploy-"));
  writeFileSync(join(root, "flake.nix"), "{ outputs = _: {}; }\n");
  writeFileSync(join(root, "flake.lock"), "{}\n");
  const executable = join(root, provisioning ? "nixos-anywhere" : "deploy");
  writeFileSync(executable, `#!/bin/sh\n${sleep ? "sleep 0.3\n" : ""}printf '%s\\n' "$@"\n`);
  chmodSync(executable, 0o755);
  if (provisioning) {
    const nix = join(root, "nix");
    writeFileSync(nix, "#!/bin/sh\nprintf '%s\\n' \"$@\"\n");
    chmodSync(nix, 0o755);
  }
  process.env.NIX_MCP_PROFILE = "operator";
  process.env.NIX_MCP_ROOTS = root;
  process.env.NIX_MCP_DEPLOY_TARGETS = "host,root@example";
  process.env.NIX_MCP_DEPLOY_PATH = provisioning ? "" : executable;
  process.env.NIX_MCP_NIXOS_ANYWHERE_PATH = provisioning ? executable : "";
  process.env.PATH = provisioning ? `${root}:${process.env.PATH}` : process.env.PATH;
  delete process.env.NIX_MCP_ALLOW_PROVISIONING;
  return { root, runtime: createServer(root) };
}

test("deploy-rs plan records exact dry command and applies only by plan id", async () => {
  const { root, runtime } = fixture();
  const plan = await runtime.deployments.createPlan({ adapter: "deploy-rs", target: "host", cwd: root }, context());
  assert.equal(plan.planResult.status, "succeeded");
  assert.deepEqual(plan.planArgs, ["--dry-activate", ".#host"]);
  assert.deepEqual(plan.applyArgs, [".#host"]);
  assert.equal(plan.planResult.nextActions[0]?.arguments?.planId, plan.planId);
  const result = await runtime.deployments.apply(plan.planId, context());
  assert.equal(result.status, "succeeded");
});

test("deployment rejects a stale source fingerprint and a denied target", async () => {
  const { root, runtime } = fixture();
  const stale = await runtime.deployments.createPlan({ adapter: "deploy-rs", target: "host", cwd: root }, context());
  writeFileSync(join(root, "configuration.nix"), "{ boot.isContainer = true; }\n");
  await assert.rejects(runtime.deployments.apply(stale.planId, context()), /changed after planning/);

  writeFileSync(join(root, "configuration.nix"), "{ boot.isContainer = false; }\n");
  await assert.rejects(runtime.deployments.createPlan({ adapter: "deploy-rs", target: "not-allowed", cwd: root }, context()), /not allowlisted/);
});

test("deployment serializes one workspace/target", async () => {
  const { root, runtime } = fixture({ sleep: true });
  const plan = await runtime.deployments.createPlan({ adapter: "deploy-rs", target: "host", cwd: root }, context());
  const first = runtime.deployments.apply(plan.planId, context());
  await assert.rejects(runtime.deployments.apply(plan.planId, context()), /already active/);
  assert.equal((await first).status, "succeeded");
});

test("nixos-anywhere planning works but apply needs provisioning opt-in", async () => {
  const { root, runtime } = fixture({ provisioning: true });
  const plan = await runtime.deployments.createPlan({ adapter: "nixos-anywhere", target: "host", host: "root@example", cwd: root }, context());
  assert.equal(plan.planResult.status, "succeeded");
  const result = await runtime.deployments.apply(plan.planId, context());
  assert.equal(result.status, "denied");
  assert.match(result.summary, /Provisioning requires/);
});
