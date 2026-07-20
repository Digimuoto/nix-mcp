import { fileURLToPath } from "node:url";
import { z } from "zod/v4";
import { McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import { completable } from "@modelcontextprotocol/sdk/server/completable.js";
import { InMemoryTaskStore } from "@modelcontextprotocol/sdk/experimental/tasks/stores/in-memory.js";
import { CommandCatalog } from "./catalog.js";
import { DeploymentManager } from "./deployment.js";
import { Executor } from "./execution.js";
import { Policy } from "./policy.js";
import { ToolRegistry } from "./tools.js";

const workflows: Record<string, string> = {
  "inspect-build-debug": "Call workspace_inspect. Use build for one target or check for all gates. On failure call run_inspect with the returned runId and view=diagnostics, then request a filtered stream only if needed.",
  "update-input": "Inspect flake metadata, use flake_lock action=update with named inputs under developer policy, then run check. Use build overrideInputs for a temporary test that must not rewrite flake.lock.",
  "derivation-analysis": "Use eval for one attribute value, derivation_inspect for the build recipe, and closure_inspect for runtime dependency chains and size.",
  deployment: "Use workspace_inspect to detect adapters. Under operator policy call deploy_plan, review its exact command and warnings, then pass only planId to deploy_apply before the plan expires.",
};

export interface NixMcpRuntime {
  server: McpServer;
  policy: Policy;
  catalog: CommandCatalog;
  executor: Executor;
  deployments: DeploymentManager;
  registry: ToolRegistry;
}

export function createServer(cwd = process.cwd()): NixMcpRuntime {
  const policy = new Policy(cwd);
  const catalog = new CommandCatalog(policy);
  const executor = new Executor(policy);
  const deployments = new DeploymentManager(policy, executor);
  const registry = new ToolRegistry(policy, catalog, executor, deployments);
  const server = new McpServer(
    {
      name: "nix-mcp",
      version: "2.0.0",
      websiteUrl: "https://github.com/Digimuoto/nix-mcp",
    },
    {
      instructions:
        "Start with workspace_inspect when the target is unknown. Use focused build/check/run/develop tools before command. Call discover for advanced operations; discovery never grants authority. Every execution returns a runId: use run_inspect for diagnostics and bounded logs. Deployment always requires deploy_plan followed by deploy_apply. Never replace a policy denial with raw shell execution.",
      capabilities: { logging: {} },
      taskStore: new InMemoryTaskStore(),
      defaultTaskPollInterval: 250,
    },
  );

  registry.register(server);
  registerResources(server, registry, executor, deployments, policy);
  registerPrompts(server, registry, deployments);

  server.server.oninitialized = () => {
    const capabilities = server.server.getClientCapabilities();
    if (!capabilities?.roots) return;
    void server.server.listRoots().then(({ roots }) => {
      const paths = roots.flatMap((root) => {
        try { return root.uri.startsWith("file:") ? [fileURLToPath(root.uri)] : []; } catch { return []; }
      });
      if (policy.addRoots(paths)) server.sendResourceListChanged();
    }).catch(() => undefined);
  };

  return { server, policy, catalog, executor, deployments, registry };
}

function registerResources(
  server: McpServer,
  registry: ToolRegistry,
  executor: Executor,
  deployments: DeploymentManager,
  policy: Policy,
): void {
  server.registerResource("Nix capability catalog", "nix://catalog", {
    title: "Nix MCP capability catalog", mimeType: "application/json",
    description: "First-class tools, manuals, installed Nix operations, effects, and policy availability.",
  }, async (uri) => ({ contents: [{ uri: uri.href, mimeType: "application/json", text: JSON.stringify(registry.catalogDocument(), null, 2) }] }));

  server.registerResource("Nix tool manual", new ResourceTemplate("nix://manual/{tool}", {
    list: async () => ({ resources: registry.contracts.map((contract) => ({ uri: `nix://manual/${contract.id}`, name: contract.title, description: contract.description, mimeType: "application/json" })) }),
    complete: { tool: (value) => registry.contracts.map((contract) => contract.id).filter((id) => id.startsWith(value)).slice(0, 100) },
  }), { title: "Nix tool manual", mimeType: "application/json" }, async (uri, variables) => {
    const id = String(variables.tool); const manual = registry.manual(id);
    if (!manual) throw new Error(`Unknown tool manual: ${id}`);
    return { contents: [{ uri: uri.href, mimeType: "application/json", text: JSON.stringify({ tool: id, ...manual }, null, 2) }] };
  });

  server.registerResource("Nix workflow", new ResourceTemplate("nix://workflow/{name}", {
    list: async () => ({ resources: Object.keys(workflows).map((name) => ({ uri: `nix://workflow/${name}`, name, mimeType: "text/markdown" })) }),
    complete: { name: (value) => Object.keys(workflows).filter((name) => name.startsWith(value)) },
  }), { title: "Nix workflow", mimeType: "text/markdown" }, async (uri, variables) => {
    const name = String(variables.name); const text = workflows[name];
    if (!text) throw new Error(`Unknown workflow: ${name}`);
    return { contents: [{ uri: uri.href, mimeType: "text/markdown", text: `# ${name}\n\n${text}` }] };
  });

  server.registerResource("Nix workspace", new ResourceTemplate("nix://workspace/{id}", {
    list: async () => ({ resources: policy.roots.map((root) => ({ uri: `nix://workspace/${encodeURIComponent(root)}`, name: root, mimeType: "application/json" })) }),
    complete: { id: (value) => policy.roots.map(encodeURIComponent).filter((root) => root.startsWith(value)) },
  }), { title: "Nix workspace", mimeType: "application/json" }, async (uri, variables) => {
    const root = policy.assertCwd(decodeURIComponent(String(variables.id)));
    const value = { root, profile: policy.level, nixVersion: registry.catalog.nixVersion, deploymentAdapters: deployments.detect(root) };
    return { contents: [{ uri: uri.href, mimeType: "application/json", text: JSON.stringify(value, null, 2) }] };
  });

  server.registerResource("Nix run", new ResourceTemplate("nix://run/{runId}", {
    list: async () => ({ resources: executor.store.list().map((run) => ({ uri: `nix://run/${run.id}`, name: `${run.operation} (${run.status})`, mimeType: "application/json" })) }),
    complete: { runId: (value) => executor.store.list().map((run) => run.id).filter((id) => id.startsWith(value)) },
  }), { title: "Nix run metadata", mimeType: "application/json" }, async (uri, variables) => {
    const run = executor.store.get(String(variables.runId)); if (!run) throw new Error("Unknown runId");
    return { contents: [{ uri: uri.href, mimeType: "application/json", text: JSON.stringify(run, null, 2) }] };
  });

  server.registerResource("Nix run stream", new ResourceTemplate("nix://run/{runId}/{stream}", {
    list: undefined,
    complete: {
      runId: (value) => executor.store.list().map((run) => run.id).filter((id) => id.startsWith(value)),
      stream: (value) => ["stdout", "stderr"].filter((stream) => stream.startsWith(value)),
    },
  }), { title: "Nix run output", mimeType: "text/plain" }, async (uri, variables) => {
    const stream = String(variables.stream); if (stream !== "stdout" && stream !== "stderr") throw new Error("stream must be stdout or stderr");
    return { contents: [{ uri: uri.href, mimeType: "text/plain", text: executor.store.read(String(variables.runId), stream) }] };
  });
}

function registerPrompts(server: McpServer, registry: ToolRegistry, deployments: DeploymentManager): void {
  const tool = completable(z.string(), (value) => registry.contracts.map((contract) => contract.id).filter((id) => id.startsWith(value)).slice(0, 100));
  const installable = completable(z.string(), (value) => registry.installableCompletions(value));
  const target = completable(z.string(), (value) => [...registry.policy.deployTargets].filter((name) => name.startsWith(value)).slice(0, 100));
  const adapter = completable(z.string(), (value) => ["deploy-rs", "nixos-rebuild", "nixos-anywhere"].filter((name) => name.startsWith(value)));
  server.registerPrompt("inspect-and-build", { title: "Inspect and build a Nix target", description: "Explore a workspace and build the most relevant requested output.", argsSchema: { request: z.string() } }, async ({ request }) => prompt(`Inspect the workspace, select the narrowest output for this request, build it, and diagnose any failure: ${request}`));
  server.registerPrompt("diagnose-failure", { title: "Diagnose a Nix run", description: "Inspect structured diagnostics and then only the relevant log region.", argsSchema: { runId: z.string() } }, async ({ runId }) => prompt(`Call run_inspect for ${runId} with view=diagnostics. Explain the primary cause, then inspect a bounded stdout/stderr region only if necessary.`));
  server.registerPrompt("inspect-derivation", { title: "Inspect derivation and closure", description: "Analyze a derivation recipe and its runtime closure.", argsSchema: { installable } }, async ({ installable }) => prompt(`Use derivation_inspect and closure_inspect to explain the inputs, builder, outputs, closure size, and surprising dependencies of ${installable}.`));
  server.registerPrompt("update-flake-input", { title: "Update one flake input", description: "Update one lock input and verify the result.", argsSchema: { input: z.string() } }, async ({ input }) => prompt(`Inspect flake metadata, update only the ${input} input with flake_lock, then run check and summarize the lock change.`));
  server.registerPrompt("plan-deployment", { title: "Plan NixOS deployment", description: "Create, review, and optionally apply a fingerprinted deployment plan.", argsSchema: { target, adapter: adapter.optional() } }, async ({ target, adapter }) => prompt(`Create a deploy_plan for ${target}${adapter ? ` using ${adapter}` : " using the detected adapter"}. Review warnings and do not call deploy_apply without explicit user authorization.`));
  server.registerPrompt("use-nix-tool", { title: "Use a specific Nix tool", description: "Apply one tool according to its manual.", argsSchema: { tool, request: z.string() } }, async ({ tool: toolId, request }) => prompt(`Read nix://manual/${toolId}, then use ${toolId} for this request if it matches: ${request}`));
  void deployments;
}

function prompt(text: string) {
  return { messages: [{ role: "user" as const, content: { type: "text" as const, text } }] };
}
