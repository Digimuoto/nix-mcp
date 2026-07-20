import assert from "node:assert/strict";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { CommandCatalog, parseNixVersion } from "../dist/catalog.js";
import { Executor, RunStore, extractDiagnostics, redactCommand } from "../dist/execution.js";
import { Policy } from "../dist/policy.js";
import { createServer } from "../dist/server.js";
import { V1_COMPATIBILITY } from "../dist/tools.js";

function withEnv(values, callback) {
  const previous = {};
  for (const [name, value] of Object.entries(values)) {
    previous[name] = process.env[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  return Promise.resolve(callback()).finally(() => {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
}

function executable(name) {
  const found = (process.env.PATH ?? "").split(delimiter).map((directory) => join(directory, name)).find(existsSync);
  if (!found) throw new Error(`${name} is not on PATH`);
  return found;
}

test("safe policy confines working directories and denies mutations", () => {
  const root = mkdtempSync(join(tmpdir(), "nix-mcp-policy-"));
  process.env.NIX_MCP_PROFILE = "safe";
  process.env.NIX_MCP_ROOTS = root;
  process.env.NIX_MCP_ALLOW_STORE_MAINTENANCE = "1";
  delete process.env.NIX_MCP_ALLOW_SIGNING;
  const policy = new Policy(root);
  assert.equal(policy.assertCwd(root), root);
  assert.throws(() => policy.assertCwd("/"), /outside configured MCP roots/);
  assert.equal(policy.allows(["workspace.read"]), true);
  assert.equal(policy.allows(["workspace.write"]), false);
  assert.equal(policy.allows(["remote.activate"]), false);
  assert.equal(policy.allows(["store.delete"]), true);
  assert.equal(policy.allows(["store.sign"]), false);
  assert.equal(policy.allows(["secret"]), false);
  delete process.env.NIX_MCP_ALLOW_STORE_MAINTENANCE;
});

test("runtime command catalog discovers and validates installed Nix operations", () => {
  const root = mkdtempSync(join(tmpdir(), "nix-mcp-catalog-"));
  process.env.NIX_MCP_PROFILE = "safe";
  process.env.NIX_MCP_ROOTS = root;
  delete process.env.NIX_MCP_ALLOW_SIGNING;
  const catalog = new CommandCatalog(new Policy(root));
  assert.ok(catalog.nixVersion === "nix unavailable" || parseNixVersion(catalog.nixVersion));
  assert.deepEqual(parseNixVersion("nix (Determinate Nix 3.21.7) 2.34.8"), {
    version: "2.34.8",
    major: 2,
    minor: 34,
    patch: 8,
  });
  assert.ok(catalog.operations.size >= 40);
  assert.equal(catalog.get("repl")?.availability, "unsupported-interactive");
  assert.equal(catalog.get("flake update")?.availability, "policy-disabled");
  assert.equal(catalog.get("store sign")?.availability, "policy-disabled");
  const args = catalog.buildArgs("build", [".#default"], { "no-link": true, "print-out-paths": true });
  assert.deepEqual(args, ["build", "--no-link", "--print-out-paths", ".#default"]);
  assert.deepEqual(catalog.buildArgs("build", [".#default"], { "override-input": ["nixpkgs", "github:NixOS/nixpkgs"] }), ["build", "--override-input", "nixpkgs", "github:NixOS/nixpkgs", ".#default"]);
  assert.throws(() => catalog.buildArgs("build", [], { "override-input": ["nixpkgs"] }), /groups of 2/);
  assert.throws(() => catalog.buildArgs("build", [], { "definitely-not-a-real-option": true }), /Unsupported option/);
});

test("executor preserves arguments literally and never invokes a shell", async () => {
  const root = mkdtempSync(join(tmpdir(), "nix-mcp-exec-"));
  const marker = join(root, "injected");
  process.env.NIX_MCP_PROFILE = "safe";
  process.env.NIX_MCP_ROOTS = root;
  const executor = new Executor(new Policy(root));
  const printf = executable("printf");
  const result = await executor.execute({
    operation: "literal-argv",
    executable: printf,
    args: ["%s", `$(touch ${marker})`],
    cwd: root,
    heavy: false,
    effects: ["process.exec"],
    nextActions: [{ tool: "run_inspect", reason: "inspect", arguments: { runId: "<returned runId>", view: "stdout" } }],
  }, { signal: new AbortController().signal });
  assert.equal(result.status, "succeeded");
  assert.equal(existsSync(marker), false);
  assert.equal(executor.store.read(result.runId, "stdout"), `$(touch ${marker})`);
  assert.equal(result.nextActions[0]?.arguments?.runId, result.runId);
});

test("executor cancels process groups and enforces timeouts", async () => {
  const root = mkdtempSync(join(tmpdir(), "nix-mcp-cancel-"));
  process.env.NIX_MCP_PROFILE = "safe";
  process.env.NIX_MCP_ROOTS = root;
  const executor = new Executor(new Policy(root));
  const sleep = executable("sleep");
  const controller = new AbortController();
  const cancelled = executor.execute({ operation: "cancel", executable: sleep, args: ["30"], cwd: root, effects: ["process.exec"] }, { signal: controller.signal });
  setTimeout(() => controller.abort(), 30);
  assert.equal((await cancelled).status, "cancelled");
  const timedOut = await executor.execute({ operation: "timeout", executable: sleep, args: ["30"], cwd: root, timeoutSeconds: 1, effects: ["process.exec"] }, { signal: new AbortController().signal });
  assert.equal(timedOut.status, "timed_out");
});

test("run retention, redaction, and Nix JSON diagnostics are bounded and structured", () => {
  const store = new RunStore();
  for (let index = 0; index < 55; index += 1) store.create(`op-${index}`, "printf", [], process.cwd());
  assert.equal(store.list().length, 50);
  assert.equal(redactCommand("nix", ["copy", "--token", "super-secret", "https://user:pass@example.test/x"]), 'nix copy --token <redacted> "https://user:<redacted>@example.test/x"');
  const diagnostics = extractDiagnostics('@nix {"action":"result","type":"build-failed","fields":["builder for /nix/store/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-demo.drv failed"]}');
  assert.equal(diagnostics[0]?.severity, "error");
  assert.equal(diagnostics[0]?.phase, "build");
  assert.match(diagnostics[0]?.drvPath ?? "", /demo\.drv/);
});

test("MCP surface is compact, structured, and exposes resources and prompts", async () => {
  await withEnv({ NIX_MCP_PROFILE: "safe", NIX_MCP_ROOTS: process.cwd() }, async () => {
    const runtime = createServer(process.cwd());
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "nix-mcp-test", version: "1.0.0" }, { capabilities: {} });
    await Promise.all([runtime.server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      const listed = await client.listTools();
      assert.equal(listed.tools.length, 14);
      const names = listed.tools.map((tool) => tool.name);
      for (const required of ["workspace_inspect", "discover", "build", "check", "run_inspect", "command"]) assert.ok(names.includes(required));
      assert.ok(JSON.stringify(listed.tools).length < 24_000, "default tool catalog must stay below the 6k-token proxy budget");
      assert.ok(listed.tools.every((tool) => tool.outputSchema && tool.annotations));
      assert.equal(listed.tools.find((tool) => tool.name === "build")?.execution?.taskSupport, "optional");
      assert.match(client.getInstructions() ?? "", /workspace_inspect/);

      const discovery = await client.callTool({ name: "discover", arguments: { query: "build the default flake package", limit: 5 } });
      assert.equal(discovery.isError, undefined);
      assert.equal(discovery.structuredContent?.matches?.[0]?.id, "build");

      const workspace = await client.callTool({ name: "workspace_inspect", arguments: { cwd: process.cwd(), includeOutputs: false } });
      assert.equal(workspace.structuredContent?.root, process.cwd());

      const resources = await client.listResources();
      assert.ok(resources.resources.some((resource) => resource.uri === "nix://catalog"));
      const templates = await client.listResourceTemplates();
      assert.ok(templates.resourceTemplates.some((resource) => resource.uriTemplate === "nix://run/{runId}/{stream}"));
      const prompts = await client.listPrompts();
      assert.ok(prompts.prompts.some((prompt) => prompt.name === "diagnose-failure"));
    } finally {
      await client.close();
      await runtime.server.close();
    }
  });
});

test("v1 compatibility profile covers every former tool name", async () => {
  await withEnv({ NIX_MCP_PROFILE: "v1-compat", NIX_MCP_ROOTS: process.cwd() }, async () => {
    const names = new Set(createServer(process.cwd()).registry.contracts.map((contract) => contract.id));
    assert.equal(Object.keys(V1_COMPATIBILITY).length, 48);
    assert.deepEqual(Object.keys(V1_COMPATIBILITY).filter((name) => !names.has(name)), []);
  });
});

test("spawned Nix operations advertise process execution effects", () => {
  return withEnv({ NIX_MCP_PROFILE: "developer", NIX_MCP_ROOTS: process.cwd() }, () => {
    const registry = createServer(process.cwd()).registry;
    const contracts = new Map(registry.contracts.map((contract) => [contract.id, contract]));
    for (const id of ["workspace_inspect", "eval", "search", "flake_inspect", "derivation_inspect", "closure_inspect", "flake_lock"]) {
      assert.ok(contracts.get(id)?.effects.includes("process.exec"), `${id} must advertise process.exec`);
    }
    assert.ok([...registry.catalog.operations.values()].every((operation) => operation.effects.includes("process.exec")));
  });
});

test("eval returns a structured run and run_inspect retrieves it", { skip: process.env.NIX_MCP_SKIP_REAL_NIX === "1" }, async () => {
  await withEnv({ NIX_MCP_PROFILE: "safe", NIX_MCP_ROOTS: process.cwd() }, async () => {
    const runtime = createServer(process.cwd());
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "nix-mcp-test", version: "1.0.0" }, { capabilities: {} });
    await Promise.all([runtime.server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      const evaluated = await client.callTool({ name: "eval", arguments: { expression: "1 + 2", json: true, raw: false, cwd: process.cwd() } });
      assert.equal(evaluated.structuredContent?.status, "succeeded");
      assert.equal(evaluated.structuredContent?.value, 3);
      const runId = evaluated.structuredContent?.runId;
      assert.equal(typeof runId, "string");
      const inspected = await client.callTool({ name: "run_inspect", arguments: { runId, view: "stdout" } });
      assert.match(inspected.structuredContent?.text ?? "", /3/);
    } finally {
      await client.close();
      await runtime.server.close();
    }
  });
});
