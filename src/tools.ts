import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { promisify } from "node:util";
import { z } from "zod/v4";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { CommandCatalog, tokenize } from "./catalog.js";
import { DeploymentManager, type DeployAdapter } from "./deployment.js";
import { asToolResult, Executor, redactCommand } from "./execution.js";
import { Policy } from "./policy.js";
import { type Effect, type ToolManual, type ToolContext } from "./types.js";

const cwdField = z.string().optional().describe("Working directory under an MCP workspace root.");
const timeoutField = z.number().int().min(1).max(86_400).default(1_800);
const overridesField = z.array(z.object({ input: z.string().min(1), ref: z.string().min(1) })).default([]);
const execFileAsync = promisify(execFile);
const nixReadEffects: Effect[] = ["workspace.read", "process.exec", "store.write", "network"];
const withProcessExec = (effects: Effect[]): Effect[] => effects.includes("process.exec") ? effects : ["process.exec", ...effects];

export const V1_COMPATIBILITY: Record<string, string> = {
  build: "build", develop: "develop", run: "run", search: "search", eval: "eval",
  flake_init: "command", flake_new: "command", flake_show: "flake_inspect", flake_metadata: "flake_inspect",
  flake_update: "flake_lock", flake_check: "check", flake_lock: "flake_lock",
  profile_list: "profile_manage", profile_install: "profile_manage", profile_remove: "profile_manage", profile_upgrade: "profile_manage",
  profile_history: "profile_manage", profile_rollback: "profile_manage", profile_diff_closures: "profile_manage",
  store_gc: "store_maintain", store_path_info: "closure_inspect", store_ls: "command", store_cat: "command",
  store_diff_closures: "closure_inspect", store_delete: "store_maintain", fmt: "format", log: "command",
  why_depends: "closure_inspect", derivation_show: "derivation_inspect", hash_path: "command", hash_file: "command",
  hash_convert: "command", registry_list: "command", registry_add: "command", registry_pin: "command", registry_remove: "command",
  print_dev_env: "command", get_log: "run_inspect", list_logs: "nix://run resources", build_errors: "run_inspect",
  config_show: "command", config_check: "command", copy: "command", flake_archive: "command", flake_prefetch: "command",
  flake_prefetch_inputs: "command", flake_clone: "command", bundle: "command",
};

const commonShape = {
  cwd: cwdField,
  timeoutSeconds: timeoutField,
  printBuildLogs: z.boolean().default(true),
  showTrace: z.boolean().default(false),
  offline: z.boolean().default(false),
  refresh: z.boolean().default(false),
  impure: z.boolean().default(false),
  acceptFlakeConfig: z.boolean().default(false),
  builders: z.string().optional(),
  system: z.string().optional(),
  maxJobs: z.union([z.number().int().positive(), z.literal("auto")]).optional(),
  cores: z.number().int().positive().optional(),
  overrideInputs: overridesField,
};

type ToolHandler = (args: unknown, context: ToolContext) => Promise<CallToolResult>;

export interface ToolContract {
  id: string;
  title: string;
  description: string;
  inputSchema: z.ZodType;
  outputSchema: z.ZodType;
  annotations: {
    readOnlyHint: boolean;
    destructiveHint: boolean;
    idempotentHint: boolean;
    openWorldHint: boolean;
  };
  effects: string[];
  taskCapable?: boolean;
  manual: ToolManual;
  handler: ToolHandler;
}

const WorkspaceResultSchema = z.object({
  workspaceId: z.string(),
  root: z.string(),
  nixVersion: z.string(),
  catalogSource: z.enum(["runtime", "snapshot"]),
  catalogWarning: z.string().optional(),
  hasFlake: z.boolean(),
  hasLock: z.boolean(),
  systems: z.array(z.string()),
  commonTargets: z.array(z.string()),
  outputs: z.record(z.string(), z.unknown()).nullable(),
  deploymentAdapters: z.record(z.string(), z.boolean()),
  recommendedTools: z.array(z.string()),
  inspectionRunId: z.string().nullable(),
});

const DiscoverResultSchema = z.object({
  query: z.string(),
  matches: z.array(z.object({
    id: z.string(),
    kind: z.enum(["tool", "operation"]),
    description: z.string(),
    score: z.number(),
    effects: z.array(z.string()),
    availability: z.string(),
    example: z.record(z.string(), z.unknown()).optional(),
  })),
  workflow: z.array(z.object({ tool: z.string(), reason: z.string() })),
});

const RunInspectResultSchema = z.object({
  runId: z.string(),
  status: z.string(),
  operation: z.string(),
  exitCode: z.number().nullable(),
  summary: z.string(),
  diagnostics: z.array(z.unknown()),
  text: z.string(),
  resources: z.object({ stdout: z.string(), stderr: z.string() }),
});

// Keep the model-visible schema compact; the full envelope is validated internally
// by CommandResultSchema and returned in structuredContent. Extra fields are allowed
// so cwd, streams, command, duration, and nextActions remain available to clients.
const AdvertisedCommandResultSchema = z.looseObject({
  runId: z.string(),
  status: z.enum(["succeeded", "failed", "cancelled", "timed_out", "denied"]),
  summary: z.string(),
  outputs: z.array(z.string()),
  diagnostics: z.array(z.unknown()),
});

const DeploymentPlanResultSchema = z.object({
  planId: z.string(),
  adapter: z.string(),
  target: z.string(),
  host: z.string().optional(),
  action: z.string(),
  fingerprint: z.string(),
  flakeLockHash: z.string(),
  sourceFingerprint: z.string(),
  createdAt: z.string(),
  expiresAt: z.string(),
  command: z.string(),
  warnings: z.array(z.string()),
  closurePaths: z.array(z.string()),
  planResult: AdvertisedCommandResultSchema,
});

export class ToolRegistry {
  readonly contracts: ToolContract[];
  private readonly detectedInstallables = new Set<string>();

  constructor(
    readonly policy: Policy,
    readonly catalog: CommandCatalog,
    readonly executor: Executor,
    readonly deployments: DeploymentManager,
  ) {
    this.contracts = this.createContracts();
  }

  register(server: McpServer): void {
    for (const contract of this.contracts) {
      const config =
        {
          title: contract.title,
          description: contract.description,
          inputSchema: contract.inputSchema,
          outputSchema: contract.outputSchema,
          annotations: contract.annotations,
          _meta: { "com.digimuoto.nix/effects": contract.effects },
        };
      if (contract.taskCapable) {
        server.experimental.tasks.registerToolTask(
          contract.id,
          { ...config, execution: { taskSupport: "optional" } },
          {
            createTask: async (raw: unknown, extra: any) => {
              const task = await extra.taskStore.createTask({ ttl: extra.taskRequestedTtl ?? 24 * 60 * 60 * 1_000, pollInterval: 250 });
              void contract.handler(contract.inputSchema.parse(raw), toContext(extra)).then(
                (result) => extra.taskStore.storeTaskResult(task.taskId, result.isError ? "failed" : "completed", result),
                (error: unknown) => extra.taskStore.storeTaskResult(task.taskId, "failed", {
                  content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }], isError: true,
                }),
              );
              return { task };
            },
            getTask: async (_raw: unknown, extra: any) => extra.taskStore.getTask(extra.taskId),
            getTaskResult: async (_raw: unknown, extra: any) => extra.taskStore.getTaskResult(extra.taskId),
          },
        );
        continue;
      }
      server.registerTool(
        contract.id,
        config,
        async (raw: unknown, extra: any) => contract.handler(contract.inputSchema.parse(raw), toContext(extra)),
      );
    }
  }

  manual(id: string): ToolManual | undefined {
    return this.contracts.find((contract) => contract.id === id)?.manual;
  }

  installableCompletions(prefix: string): string[] {
    return [".#default", ...this.detectedInstallables].filter((value, index, values) => value.startsWith(prefix) && values.indexOf(value) === index).slice(0, 100);
  }

  catalogDocument(): Record<string, unknown> {
    return {
      version: "2.0.0",
      profile: this.policy.level,
      nixVersion: this.catalog.nixVersion,
      catalogSource: this.catalog.source,
      catalogWarning: this.catalog.uncertainty,
      bundledSnapshotRange: this.catalog.snapshotRange,
      tools: this.contracts.map(({ id, title, description, effects, annotations, manual }) => ({
        id, title, description, effects, annotations, manual,
      })),
      operations: [...this.catalog.operations.values()].map((operation) => ({
        id: operation.id,
        description: operation.description,
        category: operation.category,
        effects: operation.effects,
        availability: this.catalog.get(operation.id)?.availability ?? operation.availability,
      })),
    };
  }

  private createContracts(): ToolContract[] {
    const contracts: ToolContract[] = [];
    const add = (contract: ToolContract) => contracts.push(contract);
    const execute = async (request: Parameters<Executor["execute"]>[0], context: ToolContext) =>
      asToolResult(await this.executor.execute(request, context), this.executor.store) as unknown as CallToolResult;
    const executeStructured = async (request: Parameters<Executor["execute"]>[0], context: ToolContext, decorate: (stdout: string) => Record<string, unknown>) => {
      const result = await this.executor.execute(request, context);
      const toolResult = asToolResult(result, this.executor.store) as unknown as CallToolResult;
      if (result.status === "succeeded" && toolResult.structuredContent) {
        try { Object.assign(toolResult.structuredContent, decorate(this.executor.store.read(result.runId, "stdout"))); } catch { /* raw stream remains available */ }
      }
      return toolResult;
    };

    add({
      id: "workspace_inspect",
      title: "Inspect Nix Workspace",
      description: "Start here in a Nix repository. Detect the flake, outputs, Nix version, deployment adapters, and the most useful next tool.",
      inputSchema: z.object({ cwd: cwdField, includeOutputs: z.boolean().default(true) }),
      outputSchema: WorkspaceResultSchema,
      annotations: executeAnnotation(true),
      effects: nixReadEffects,
      manual: manual("Inspect the current Nix workspace before choosing a build, run, evaluation, or deployment operation.", ["inspect nix repo", "what can this flake do", "available outputs", "start nix task"], ["build a known target", "read a previous run"], { cwd: "." }),
      handler: async (raw, context) => {
        const input = raw as { cwd?: string; includeOutputs: boolean };
        const cwd = this.policy.assertCwd(input.cwd);
        const hasFlake = existsSync(join(cwd, "flake.nix"));
        let outputs: Record<string, unknown> | null = null;
        let inspectionRunId: string | null = null;
        if (hasFlake && input.includeOutputs) {
          const result = await this.executor.execute({ operation: "workspace-inspect", args: ["flake", "show", "--json"], cwd, effects: nixReadEffects, heavy: false }, context);
          inspectionRunId = result.runId;
          if (result.status === "succeeded") {
            try {
              outputs = JSON.parse(this.executor.store.read(result.runId, "stdout")) as Record<string, unknown>;
              for (const installable of collectFlakeInstallables(outputs)) this.detectedInstallables.add(installable);
            } catch { outputs = null; }
          }
        }
        return {
          content: [{ type: "text", text: hasFlake ? `Nix workspace ${cwd} inspected. Use build/check/run for known outputs or discover for advanced operations.` : `No flake.nix found under ${cwd}.` }],
          structuredContent: {
            workspaceId: basename(cwd), root: cwd, nixVersion: this.catalog.nixVersion,
            catalogSource: this.catalog.source, hasFlake, hasLock: existsSync(join(cwd, "flake.lock")),
            ...(this.catalog.uncertainty ? { catalogWarning: this.catalog.uncertainty } : {}),
            outputs, systems: collectSystems(outputs), commonTargets: outputs ? collectFlakeInstallables(outputs).slice(0, 100) : [], deploymentAdapters: this.deployments.detect(cwd),
            recommendedTools: hasFlake ? ["build", "check", "run", "eval", "flake_inspect"] : ["discover", "syntax_check"],
            inspectionRunId,
          },
        };
      },
    });

    add({
      id: "discover",
      title: "Discover Nix Capability",
      description: "Find the best MCP tool or version-supported Nix operation for an intent. Use before command when no first-class tool fits.",
      inputSchema: z.object({ query: z.string().min(2), limit: z.number().int().min(1).max(20).default(8) }),
      outputSchema: DiscoverResultSchema,
      annotations: readOnly(false),
      effects: ["workspace.read"],
      manual: manual("Rank first-class tools and installed Nix operations without granting execution authority.", ["find nix command", "how do I inspect", "advanced nix operation", "which tool"], ["known build target", "execute discovered operation"], { query: "verify store integrity" }),
      handler: async (raw) => {
        const { query, limit } = raw as { query: string; limit: number };
        const terms = tokenize(query);
        const tools = this.contracts.map((contract) => {
          const text = tokenize(`${contract.id} ${contract.description} ${contract.manual.triggers.join(" ")} ${contract.manual.purpose}`);
          const lexical = terms.reduce((sum, term) => sum + (tokenize(contract.id).includes(term) ? 10 : 0) + (text.includes(term) ? 4 : 0), 0);
          const positive = contract.manual.triggers.reduce((sum, phrase) => sum + phraseScore(terms, phrase, 12), 0);
          const negative = contract.manual.negativeTriggers.reduce((sum, phrase) => sum + phraseScore(terms, phrase, 16), 0);
          const score = lexical + positive - negative;
          return {
            id: contract.id, kind: "tool" as const, description: contract.description, score,
            effects: contract.effects, availability: "executable",
            example: contract.manual.examples[0]?.arguments,
          };
        });
        const operations = this.catalog.search(query, limit).map((operation) => ({
          id: operation.id, kind: "operation" as const, description: operation.description,
          score: operation.score, effects: operation.effects, availability: operation.availability,
        }));
        const ranked = [...tools, ...operations].filter((match) => match.score > 0).sort((a, b) => b.score - a.score || (a.kind === b.kind ? a.id.localeCompare(b.id) : a.kind === "tool" ? -1 : 1));
        const seen = new Set<string>();
        const matches = ranked.filter((match) => !seen.has(match.id) && Boolean(seen.add(match.id))).slice(0, limit);
        const workflow = recommendWorkflow(query, matches.map((match) => match.id));
        return { content: [{ type: "text", text: JSON.stringify({ matches, workflow }, null, 2) }], structuredContent: { query, matches, workflow } };
      },
    });

    add({
      id: "build",
      title: "Build Nix Installables",
      description: "Build one or more packages, NixOS systems, checks, or store paths. Returns output paths and a durable run ID for diagnostics.",
      inputSchema: z.object({
        installables: z.array(z.string()).default([]), dryRun: z.boolean().default(false), noLink: z.boolean().default(true),
        outLink: z.string().optional(), printOutPaths: z.boolean().default(true), json: z.boolean().default(false), rebuild: z.boolean().default(false),
        ...commonShape,
      }),
      outputSchema: AdvertisedCommandResultSchema,
      taskCapable: true,
      annotations: executeAnnotation(true), effects: ["process.exec", "store.write", "network"],
      manual: manual("Build focused Nix installables reproducibly.", ["nix build", "build package", "build nixos system", "compile flake output"], ["run all flake checks", "run an app", "enter dev shell"], { installables: [".#default"], noLink: true }),
      handler: async (raw, context) => {
        const input = raw as any;
        const args = ["build", ...input.installables];
        if (input.dryRun) args.push("--dry-run");
        if (input.noLink) args.push("--no-link");
        else if (input.outLink) args.push("--out-link", input.outLink);
        if (input.printOutPaths) args.push("--print-out-paths");
        if (input.json) args.push("--json");
        if (input.rebuild) args.push("--rebuild");
        appendCommon(args, input);
        return execute({ operation: "build", args, cwd: input.cwd, timeoutSeconds: input.timeoutSeconds, effects: ["process.exec", "store.write", "network"], nextActions: [{ tool: "run_inspect", reason: "Inspect diagnostics or full logs from this build.", arguments: { runId: "<returned runId>", view: "diagnostics" } }] }, context);
      },
    });

    add({
      id: "check",
      title: "Check Nix Flake",
      description: "Validate flake outputs and checks. Prefer this for repository-wide quality gates; use build for one focused output.",
      inputSchema: z.object({ flakeRef: z.string().default("."), noBuild: z.boolean().default(false), allSystems: z.boolean().default(false), keepGoing: z.boolean().default(false), ...commonShape }),
      outputSchema: AdvertisedCommandResultSchema,
      taskCapable: true,
      annotations: executeAnnotation(true), effects: ["process.exec", "store.write", "network"],
      manual: manual("Run repository-wide Nix flake checks.", ["flake check", "quality gates", "validate all outputs", "ci equivalent"], ["build one target", "run a filtered test app"], { flakeRef: ".", keepGoing: true }),
      handler: async (raw, context) => {
        const input = raw as any; const args = ["flake", "check", input.flakeRef];
        if (input.noBuild) args.push("--no-build"); if (input.allSystems) args.push("--all-systems"); if (input.keepGoing) args.push("--keep-going"); appendCommon(args, input);
        return execute({ operation: "check", args, cwd: input.cwd, timeoutSeconds: input.timeoutSeconds, effects: ["process.exec", "store.write", "network"], nextActions: [{ tool: "run_inspect", reason: "Inspect failing checks and derivations.", arguments: { runId: "<returned runId>", view: "diagnostics" } }] }, context);
      },
    });

    add({
      id: "run", title: "Run Nix Application",
      description: "Run a flake application without installing it. Application arguments are passed as an array after --, never through a shell.",
      inputSchema: z.object({ installable: z.string().min(1), arguments: z.array(z.string()).default([]), inputsFrom: z.string().optional(), ...commonShape }),
      outputSchema: AdvertisedCommandResultSchema, annotations: executeAnnotation(false), effects: ["process.exec", "store.write", "network"],
      manual: manual("Run a flake app or one-off package.", ["nix run", "run flake app", "run tests app", "start service app"], ["command inside dev shell", "build without running"], { installable: ".#tests", arguments: ["--match", "Parser"] }),
      handler: async (raw, context) => { const input = raw as any; const args = ["run", ...(input.inputsFrom ? ["--inputs-from", input.inputsFrom] : []), input.installable]; appendCommon(args, input); if (input.arguments.length) args.push("--", ...input.arguments); return execute({ operation: "run", args, cwd: input.cwd, timeoutSeconds: input.timeoutSeconds, effects: ["process.exec", "store.write", "network"] }, context); },
    });

    add({
      id: "develop", title: "Run in Nix Development Shell",
      description: "Execute an argument-array command in a project dev shell. Use run for a flake app and build for a derivation.",
      inputSchema: z.object({ installable: z.string().default("."), command: z.array(z.string()).min(1), ...commonShape }),
      outputSchema: AdvertisedCommandResultSchema, annotations: executeAnnotation(false), effects: ["process.exec", "store.write", "network"],
      manual: manual("Execute a tool with the dependencies and environment from a dev shell.", ["nix develop command", "inside dev shell", "run compiler in shell"], ["interactive shell", "flake app"], { installable: ".#ci", command: ["cabal", "test"] }),
      handler: async (raw, context) => { const input = raw as any; const args = ["develop", input.installable]; appendCommon(args, input); args.push("-c", ...input.command); return execute({ operation: "develop", args, cwd: input.cwd, timeoutSeconds: input.timeoutSeconds, effects: ["process.exec", "store.write", "network"] }, context); },
    });

    const EvalInput = z.object({
      installable: z.string().optional(), expression: z.string().optional(), file: z.string().optional(), json: z.boolean().default(true), raw: z.boolean().default(false),
      apply: z.string().optional(), arguments: z.record(z.string(), z.string()).default({}), stringArguments: z.record(z.string(), z.string()).default({}), ...commonShape,
    }).refine((value) => [value.installable, value.expression, value.file].filter(Boolean).length === 1, "Provide exactly one of installable, expression, or file.")
      .refine((value) => !(value.json && value.raw), "json and raw are mutually exclusive.");
    add({
      id: "eval", title: "Evaluate Nix Value",
      description: "Inspect a Nix value without building its result. Supports flake attributes, expressions, files, typed function arguments, raw text, and JSON.",
      inputSchema: EvalInput, outputSchema: AdvertisedCommandResultSchema, annotations: executeAnnotation(true), effects: nixReadEffects,
      manual: manual("Evaluate a specific attribute or expression.", ["nix eval", "inspect config option", "get attribute value", "evaluate expression"], ["full derivation recipe", "build output"], { installable: ".#nixosConfigurations.host.config.system.build.toplevel.drvPath", raw: true, json: false }),
      handler: async (raw, context) => { const input = raw as any; const args = ["eval"]; if (input.installable) args.push(input.installable); if (input.expression) args.push("--expr", input.expression); if (input.file) args.push("--file", input.file); if (input.json) args.push("--json"); if (input.raw) args.push("--raw"); if (input.apply) args.push("--apply", input.apply); for (const [name, value] of Object.entries(input.arguments)) args.push("--arg", name, String(value)); for (const [name, value] of Object.entries(input.stringArguments)) args.push("--argstr", name, String(value)); appendCommon(args, input); return executeStructured({ operation: "eval", args, cwd: input.cwd, timeoutSeconds: input.timeoutSeconds, effects: nixReadEffects, heavy: false }, context, (stdout) => ({ value: input.json ? JSON.parse(stdout) : stdout })); },
    });

    add({
      id: "syntax_check", title: "Check Nix Syntax", description: "Parse one or more Nix files without evaluating or building them. Uses nix-instantiate --parse for compatibility.",
      inputSchema: z.object({ files: z.array(z.string()).min(1), cwd: cwdField, timeoutSeconds: timeoutField }), outputSchema: AdvertisedCommandResultSchema,
      annotations: readOnly(false), effects: ["workspace.read", "process.exec"],
      manual: manual("Parse Nix source files to find syntax errors cheaply.", ["parse nix file", "syntax check", "nix-instantiate parse"], ["evaluate module", "run flake check"], { files: ["flake.nix"] }),
      handler: async (raw, context) => { const input = raw as any; return execute({ operation: "syntax-check", executable: "nix-instantiate", args: ["--parse", ...input.files], cwd: input.cwd, timeoutSeconds: input.timeoutSeconds, effects: ["workspace.read", "process.exec"], heavy: false }, context); },
    });

    add({
      id: "search", title: "Search Nix Packages", description: "Search nixpkgs or another flake for packages. Use flake_inspect to list a project's complete output tree.",
      inputSchema: z.object({ flakeRef: z.string().default("nixpkgs"), query: z.string().min(1), json: z.boolean().default(true), cwd: cwdField, timeoutSeconds: timeoutField }), outputSchema: AdvertisedCommandResultSchema,
      annotations: executeAnnotation(true), effects: nixReadEffects,
      manual: manual("Search packages by name or regular expression.", ["find nix package", "search nixpkgs", "package name"], ["list flake outputs", "inspect NixOS option"], { query: "ripgrep" }),
      handler: async (raw, context) => { const input = raw as any; return executeStructured({ operation: "search", args: ["search", input.flakeRef, input.query, ...(input.json ? ["--json"] : [])], cwd: input.cwd, timeoutSeconds: input.timeoutSeconds, effects: nixReadEffects, heavy: false }, context, (stdout) => ({ results: normalizeSearch(stdout) })); },
    });

    add({
      id: "flake_inspect", title: "Inspect Nix Flake", description: "Inspect flake outputs, locked inputs, revision metadata, or resolved flake information. Use eval for one exact value.",
      inputSchema: z.object({ view: z.enum(["show", "metadata", "info"]).default("show"), flakeRef: z.string().default("."), json: z.boolean().default(true), allSystems: z.boolean().default(false), cwd: cwdField, timeoutSeconds: timeoutField, offline: z.boolean().default(false) }), outputSchema: AdvertisedCommandResultSchema,
      annotations: executeAnnotation(true), effects: nixReadEffects,
      manual: manual("Explore a flake's output and input structure.", ["flake show", "flake metadata", "flake inputs", "available packages apps checks"], ["specific config value", "derivation internals"], { view: "show", flakeRef: "." }),
      handler: async (raw, context) => { const input = raw as any; const args = ["flake", input.view, input.flakeRef]; if (input.json) args.push("--json"); if (input.allSystems) args.push("--all-systems"); if (input.offline) args.push("--offline"); return executeStructured({ operation: `flake-${input.view}`, args, cwd: input.cwd, timeoutSeconds: input.timeoutSeconds, effects: nixReadEffects, heavy: false }, context, (stdout) => ({ view: input.view, data: input.json ? JSON.parse(stdout) : stdout })); },
    });

    add({
      id: "derivation_inspect", title: "Inspect Nix Derivation", description: "Show the build recipe for an installable or .drv path, optionally including the recursive derivation graph.",
      inputSchema: z.object({ installable: z.string().min(1), recursive: z.boolean().default(false), cwd: cwdField, timeoutSeconds: timeoutField }), outputSchema: AdvertisedCommandResultSchema,
      annotations: executeAnnotation(true), effects: nixReadEffects,
      manual: manual("Inspect builder, inputs, environment, outputs, and recursive derivation graph.", ["derivation show", "inspect drv", "build inputs", "builder environment"], ["why dependency is in closure", "attribute value"], { installable: ".#default", recursive: true }),
      handler: async (raw, context) => { const input = raw as any; const args = ["derivation", "show", ...(input.recursive ? ["--recursive"] : []), input.installable]; return executeStructured({ operation: "derivation-inspect", args, cwd: input.cwd, timeoutSeconds: input.timeoutSeconds, effects: nixReadEffects, heavy: false }, context, (stdout) => ({ derivations: normalizeDerivations(stdout) })); },
    });

    add({
      id: "closure_inspect", title: "Inspect Nix Closure", description: "Measure a closure, inspect references, explain a dependency chain, or compare two closures.",
      inputSchema: z.discriminatedUnion("view", [
        z.object({ view: z.literal("path-info"), paths: z.array(z.string()).min(1), recursive: z.boolean().default(false), closureSize: z.boolean().default(true), size: z.boolean().default(true), json: z.boolean().default(true), cwd: cwdField, timeoutSeconds: timeoutField }),
        z.object({ view: z.enum(["references", "requisites"]), paths: z.array(z.string()).min(1), cwd: cwdField, timeoutSeconds: timeoutField }),
        z.object({ view: z.literal("why-depends"), package: z.string(), dependency: z.string(), all: z.boolean().default(false), cwd: cwdField, timeoutSeconds: timeoutField }),
        z.object({ view: z.literal("diff"), before: z.string(), after: z.string(), cwd: cwdField, timeoutSeconds: timeoutField }),
      ]),
      outputSchema: AdvertisedCommandResultSchema, annotations: executeAnnotation(true), effects: nixReadEffects,
      manual: manual("Analyze store-path metadata, closure size, dependency chains, or changes between closures.", ["closure size", "why depends", "dependency chain", "diff closures", "path info"], ["derivation build inputs", "delete store path"], { view: "why-depends", package: ".#default", dependency: "nixpkgs#openssl" }),
      handler: async (raw, context) => { const input = raw as any; let args: string[]; let executable: string | undefined; if (input.view === "path-info") { args = ["path-info", ...input.paths]; if (input.recursive) args.push("--recursive"); if (input.closureSize) args.push("--closure-size"); if (input.size) args.push("--size"); if (input.json) args.push("--json"); } else if (input.view === "references" || input.view === "requisites") { executable = "nix-store"; args = ["--query", `--${input.view}`, ...input.paths]; } else if (input.view === "why-depends") args = ["why-depends", ...(input.all ? ["--all"] : []), input.package, input.dependency]; else args = ["store", "diff-closures", input.before, input.after]; return executeStructured({ operation: `closure-${input.view}`, executable, args, cwd: input.cwd, timeoutSeconds: input.timeoutSeconds, effects: nixReadEffects, heavy: false }, context, (stdout) => ({ view: input.view, data: input.view === "path-info" && input.json ? JSON.parse(stdout) : input.view === "references" || input.view === "requisites" ? stdout.split("\n").filter(Boolean) : stdout })); },
    });

    add({
      id: "run_inspect", title: "Inspect Nix MCP Run", description: "Read status, extracted diagnostics, or bounded stdout/stderr from an earlier MCP run. Use nix log through command for unrelated derivations.",
      inputSchema: z.object({ runId: z.string().min(1), view: z.enum(["summary", "diagnostics", "stdout", "stderr"]).default("summary"), head: z.number().int().positive().max(10_000).optional(), tail: z.number().int().positive().max(10_000).optional(), grep: z.string().max(256).optional(), context: z.number().int().min(0).max(20).default(3) }),
      outputSchema: RunInspectResultSchema, annotations: readOnly(false), effects: ["workspace.read"],
      manual: manual("Inspect durable output captured by this server process.", ["build errors", "previous command log", "run diagnostics", "grep build output"], ["nix log for external derivation"], { runId: "run-…", view: "diagnostics" }),
      handler: async (raw) => { const input = raw as any; const record = this.executor.store.get(input.runId); if (!record) throw new Error(`Unknown runId: ${input.runId}`); let text = ""; if (input.view === "stdout" || input.view === "stderr") text = this.executor.store.read(input.runId, input.view, input); else if (input.view === "diagnostics") text = JSON.stringify(record.diagnostics, null, 2); else text = record.summary; const value = { runId: record.id, status: record.status, operation: record.operation, exitCode: record.exitCode, summary: record.summary, diagnostics: record.diagnostics, text, resources: { stdout: `nix://run/${record.id}/stdout`, stderr: `nix://run/${record.id}/stderr` } }; return { content: [{ type: "text", text }], structuredContent: value }; },
    });

    add({
      id: "command", title: "Run Discovered Nix Operation", description: "Execute a non-interactive installed Nix operation returned by discover. Options are validated against the runtime command catalog and effect policy.",
      inputSchema: z.object({ operationId: z.string().min(1), positionals: z.array(z.string()).default([]), options: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.array(z.string())])).default({}), cwd: cwdField, timeoutSeconds: timeoutField }),
      outputSchema: AdvertisedCommandResultSchema, annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true }, effects: ["policy-classified"],
      manual: manual("Reach advanced, non-interactive Nix commands without raw shell execution.", ["execute discovered nix operation", "advanced nix command", "store verify", "registry resolve"], ["known build/check/run operation", "interactive repl", "arbitrary shell"], { operationId: "store verify", positionals: [], options: {} }),
      handler: async (raw, context) => { const input = raw as any; const operation = this.catalog.get(input.operationId); if (!operation) throw new Error(`Unknown operation ${input.operationId}; call discover first.`); const args = this.catalog.buildArgs(input.operationId, input.positionals, input.options); const effects = [...operation.effects]; if (input.operationId === "store verify" && input.options.repair) effects.push("store.delete", "store.write"); return execute({ operation: `command:${input.operationId}`, args, cwd: input.cwd, timeoutSeconds: input.timeoutSeconds, effects }, context); },
    });

    if (this.policy.level === "developer" || this.policy.level === "operator" || this.policy.level === "v1-compat") {
      add({
        id: "format", title: "Format Nix Workspace", description: "Run the formatter declared by the flake. This may rewrite workspace files and is unavailable in the safe profile.",
        inputSchema: z.object({ cwd: cwdField, arguments: z.array(z.string()).default([]), timeoutSeconds: timeoutField }), outputSchema: AdvertisedCommandResultSchema,
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false }, effects: ["workspace.write", "process.exec"],
        manual: manual("Format Nix and repository files through the flake formatter.", ["nix fmt", "format nix files"], ["check formatting without writes"], { cwd: "." }),
        handler: async (raw, context) => { const input = raw as any; const result = await this.executor.execute({ operation: "format", args: ["fmt", ...(input.arguments.length ? ["--", ...input.arguments] : [])], cwd: input.cwd, timeoutSeconds: input.timeoutSeconds, effects: ["workspace.write", "process.exec"] }, context); const toolResult = asToolResult(result, this.executor.store) as unknown as CallToolResult; if (toolResult.structuredContent) toolResult.structuredContent.changedPaths = await gitChangedPaths(result.cwd); return toolResult; },
      });
      add({
        id: "flake_lock", title: "Update Flake Lock", description: "Create or update flake.lock, optionally limiting updates to named inputs or applying explicit input overrides.",
        inputSchema: z.object({ action: z.enum(["lock", "update"]).default("lock"), flakeRef: z.string().default("."), inputs: z.array(z.string()).default([]), overrideInputs: overridesField, cwd: cwdField, timeoutSeconds: timeoutField }), outputSchema: AdvertisedCommandResultSchema,
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true }, effects: ["workspace.write", "process.exec", "store.write", "network"],
        manual: manual("Create or deliberately update the flake lock file.", ["flake update", "update input", "lock flake", "override input"], ["temporary input override for build", "inspect inputs"], { action: "update", inputs: ["nixpkgs"] }),
        handler: async (raw, context) => { const input = raw as any; const cwd = this.policy.assertCwd(input.cwd); const before = readLock(cwd); const args = input.action === "update" ? ["flake", "update", ...input.inputs] : ["flake", "lock", input.flakeRef]; appendOverrides(args, input.overrideInputs); const result = await this.executor.execute({ operation: "flake-lock", args, cwd, timeoutSeconds: input.timeoutSeconds, effects: ["workspace.write", "process.exec", "store.write", "network"] }, context); const toolResult = asToolResult(result, this.executor.store) as unknown as CallToolResult; if (toolResult.structuredContent) toolResult.structuredContent.lockDiff = diffLocks(before, readLock(cwd)); return toolResult; },
      });
    }

    if (this.policy.allowProfile) add(profileContract(execute));
    if (this.policy.allowStoreMaintenance || this.policy.allowSigning) add(storeContract(execute));

    if (this.policy.level === "operator") {
      add({
        id: "deploy_plan", title: "Plan Nix Deployment", description: "Dry-build or dry-activate an allowlisted Nix deployment and return a source-fingerprinted plan required by deploy_apply.",
        inputSchema: z.object({ adapter: z.enum(["deploy-rs", "nixos-rebuild", "nixos-anywhere"]), target: z.string().min(1), host: z.string().optional(), action: z.string().optional(), cwd: cwdField, timeoutSeconds: timeoutField }), outputSchema: DeploymentPlanResultSchema,
        taskCapable: true,
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true }, effects: ["process.exec", "store.write", "network"],
        manual: manual("Resolve and dry-run a deployment before activation.", ["deploy dry activate", "plan nixos deploy", "nixos rebuild dry build", "nixos anywhere plan"], ["apply deployment", "build system only"], { adapter: "deploy-rs", target: "host" }),
        handler: async (raw, context) => { const input = raw as any; const plan = await this.deployments.createPlan({ ...input, adapter: input.adapter as DeployAdapter }, context); const value = { planId: plan.planId, adapter: plan.adapter, target: plan.target, host: plan.host, action: plan.action, fingerprint: plan.fingerprint, flakeLockHash: plan.flakeLockHash, sourceFingerprint: plan.sourceFingerprint, createdAt: plan.createdAt, expiresAt: plan.expiresAt, command: redactCommand(plan.applyExecutable, plan.applyArgs), warnings: plan.warnings, closurePaths: plan.closurePaths, planResult: plan.planResult }; return { content: [{ type: "text", text: JSON.stringify(value, null, 2) }], structuredContent: value, ...(plan.planResult.status === "succeeded" ? {} : { isError: true }) }; },
      });
      add({
        id: "deploy_apply", title: "Apply Nix Deployment Plan", description: "Apply one reviewed, unexpired deployment plan. Rejects source changes, lock changes, denied targets, and concurrent deployment to the same target.",
        inputSchema: z.object({ planId: z.string().min(1) }), outputSchema: AdvertisedCommandResultSchema,
        taskCapable: true,
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true }, effects: ["remote.activate"],
        manual: manual("Apply the exact output of deploy_plan after review.", ["apply deployment plan", "activate planned nixos deploy"], ["deploy without plan", "changed source after plan"], { planId: "plan-…" }),
        handler: async (raw, context) => asToolResult(await this.deployments.apply((raw as any).planId, context), this.executor.store) as unknown as CallToolResult,
      });
    }

    if (this.policy.level === "v1-compat") contracts.push(...legacyContracts(execute, this.executor));
    return contracts;
  }
}

function phraseScore(queryTerms: string[], phrase: string, weight: number): number {
  const phraseTerms = tokenize(phrase);
  if (phraseTerms.length === 0) return 0;
  const overlap = phraseTerms.filter((term) => queryTerms.includes(term)).length / phraseTerms.length;
  return overlap >= 2 / 3 ? overlap * weight : 0;
}

function collectFlakeInstallables(outputs: Record<string, unknown>): string[] {
  const result: string[] = [];
  const visit = (value: unknown, path: string[]) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return;
    const record = value as Record<string, unknown>;
    if (typeof record.type === "string" || typeof record.name === "string") {
      if (path.length) result.push(`.#${path.join(".")}`);
      return;
    }
    for (const [name, child] of Object.entries(record)) visit(child, [...path, name]);
  };
  visit(outputs, []);
  return result;
}

function collectSystems(outputs: Record<string, unknown> | null): string[] {
  if (!outputs) return [];
  const systems = new Set<string>();
  const visit = (value: unknown) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return;
    for (const [name, child] of Object.entries(value as Record<string, unknown>)) {
      if (/^(?:x86_64|aarch64|armv7l|riscv64)-(?:linux|darwin|freebsd)$/.test(name)) systems.add(name);
      visit(child);
    }
  };
  visit(outputs);
  return [...systems].sort();
}

function normalizeSearch(stdout: string): Array<Record<string, unknown>> {
  const parsed = JSON.parse(stdout) as Record<string, any>;
  return Object.entries(parsed).slice(0, 200).map(([installable, value]) => ({
    installable,
    packageName: value?.pname ?? value?.packageName ?? value?.name,
    version: value?.version,
    description: value?.description,
  }));
}

function normalizeDerivations(stdout: string): Array<Record<string, unknown>> {
  const parsed = JSON.parse(stdout) as Record<string, any>;
  return Object.entries(parsed).slice(0, 500).map(([drvPath, value]) => ({
    drvPath,
    system: value?.system,
    builder: value?.builder,
    arguments: value?.args ?? [],
    outputs: value?.outputs ?? {},
    inputDerivations: value?.inputDrvs ?? {},
    inputSources: value?.inputSrcs ?? [],
    environment: value?.env ?? {},
  }));
}

async function gitChangedPaths(cwd: string): Promise<string[]> {
  try {
    const { stdout } = await execFileAsync("git", ["status", "--porcelain=v1", "-z"], { cwd, encoding: "utf8", timeout: 10_000, maxBuffer: 4 * 1024 * 1024 });
    return stdout.split("\0").filter(Boolean).map((entry) => entry.slice(3)).sort();
  } catch { return []; }
}

function readLock(cwd: string): Record<string, any> | null {
  try { return JSON.parse(readFileSync(join(cwd, "flake.lock"), "utf8")); } catch { return null; }
}

function diffLocks(before: Record<string, any> | null, after: Record<string, any> | null): Array<{ input: string; before: unknown; after: unknown }> {
  const oldNodes = before?.nodes ?? {};
  const newNodes = after?.nodes ?? {};
  return [...new Set([...Object.keys(oldNodes), ...Object.keys(newNodes)])].sort().flatMap((input) => {
    const oldLocked = oldNodes[input]?.locked ?? null;
    const newLocked = newNodes[input]?.locked ?? null;
    return JSON.stringify(oldLocked) === JSON.stringify(newLocked) ? [] : [{ input, before: oldLocked, after: newLocked }];
  });
}

function recommendWorkflow(query: string, ranked: string[]): Array<{ tool: string; reason: string }> {
  const text = query.toLowerCase();
  if (/syntax|parse.*nix/.test(text)) return [{ tool: "syntax_check", reason: "Parse source without evaluation or builds." }];
  if (/(?:update|change|refresh|create).*(?:flake )?(?:input|lock)|(?:input|lock).*(?:update|change|refresh)/.test(text)) return [
    { tool: "flake_inspect", reason: "Record the currently locked input revisions." },
    { tool: "flake_lock", reason: "Update only the requested persistent lock input." },
    { tool: "check", reason: "Verify the repository against the updated lock." },
  ];
  if (/deploy|activate|nixos-rebuild|nixos-anywhere/.test(text)) return [
    { tool: "workspace_inspect", reason: "Detect the configured deployment adapter and targets." },
    { tool: "deploy_plan", reason: "Create and review a dry, source-fingerprinted plan." },
    ...((/apply.*reviewed|reviewed.*apply/.test(text) || (!/dry|plan|before/.test(text) && /apply|execute|reviewed|switch|boot|install/.test(text))) ? [{ tool: "deploy_apply", reason: "Apply only the reviewed plan ID." }] : []),
  ];
  if (/derivation|\.drv/.test(text) && /closure|runtime|depend/.test(text)) return [
    { tool: "derivation_inspect", reason: "Inspect the build-time derivation graph first." },
    { tool: "closure_inspect", reason: "Then inspect runtime closure size and dependency chains." },
  ];
  if (/fail|error|diagnos|run ?id|previous.*(?:build|run)/.test(text)) return [
    { tool: "run_inspect", reason: "Read structured diagnostics before requesting bounded raw streams." },
  ];
  if (/inspect|explore|unknown|what.*flake/.test(text) && /build|check|run/.test(text)) return [
    { tool: "workspace_inspect", reason: "Resolve the workspace outputs before selecting a target." },
    { tool: ranked.includes("check") ? "check" : ranked.includes("run") ? "run" : "build", reason: "Execute the narrowest matching intent tool." },
  ];
  const firstTool = ranked.find((id) => !id.includes(" "));
  return firstTool ? [{ tool: firstTool, reason: "Best matching advertised capability." }] : [];
}

function profileContract(execute: (request: any, context: ToolContext) => Promise<CallToolResult>): ToolContract {
  return {
    id: "profile_manage", title: "Manage Nix Profile", description: "List or mutate an explicitly authorized Nix profile. Profile writes require NIX_MCP_ALLOW_PROFILE=1.",
    inputSchema: z.object({ action: z.enum(["list", "add", "remove", "upgrade", "history", "diff-closures", "rollback", "wipe-history"]), installables: z.array(z.string()).default([]), profile: z.string().optional(), generation: z.number().int().optional(), cwd: cwdField, timeoutSeconds: timeoutField }), outputSchema: AdvertisedCommandResultSchema,
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true }, effects: ["profile.write", "process.exec", "store.write"],
    manual: manual("Inspect or deliberately change an authorized Nix profile.", ["nix profile", "install package profile", "rollback profile"], ["temporary package", "dev shell"], { action: "list" }),
    handler: async (raw, context) => { const input = raw as any; const args = ["profile", input.action]; if (input.profile) args.push("--profile", input.profile); if (input.generation !== undefined && input.action === "rollback") args.push("--to", String(input.generation)); args.push(...input.installables); return execute({ operation: `profile-${input.action}`, args, cwd: input.cwd, timeoutSeconds: input.timeoutSeconds, effects: input.action === "list" || input.action === "history" || input.action === "diff-closures" ? ["workspace.read", "process.exec"] : ["profile.write", "process.exec", "store.write", "network"] }, context); },
  };
}

function storeContract(execute: (request: any, context: ToolContext) => Promise<CallToolResult>): ToolContract {
  return {
    id: "store_maintain", title: "Maintain Nix Store", description: "Run explicitly authorized store verification, repair, optimisation, GC, deletion, signing, log-copy, or prefetch operations.",
    inputSchema: z.object({ action: z.enum(["verify", "repair", "optimise", "gc", "delete", "copy-log", "copy-sigs", "prefetch-file", "sign"]), paths: z.array(z.string()).default([]), uri: z.string().optional(), keyFile: z.string().optional(), dryRun: z.boolean().default(false), cwd: cwdField, timeoutSeconds: timeoutField }), outputSchema: AdvertisedCommandResultSchema,
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true }, effects: ["store.delete", "process.exec", "store.write", "store.sign"],
    manual: manual("Perform an explicitly enabled Nix store maintenance action.", ["store gc", "repair nix store", "verify store", "optimise store", "delete store path"], ["inspect closure", "read store file"], { action: "verify" }),
    handler: async (raw, context) => { const input = raw as any; const args = ["store", input.action]; if (input.dryRun) args.push("--dry-run"); if (input.keyFile) args.push("--key-file", input.keyFile); if (input.uri) args.push(input.uri); args.push(...input.paths); const effects = withProcessExec(input.action === "sign" ? ["store.sign"] : input.action === "verify" && !input.repair ? ["workspace.read"] : ["store.delete", "store.write", "network"]); return execute({ operation: `store-${input.action}`, args, cwd: input.cwd, timeoutSeconds: input.timeoutSeconds, effects }, context); },
  };
}

function legacyContracts(execute: (request: any, context: ToolContext) => Promise<CallToolResult>, executor: Executor): ToolContract[] {
  const aliases: Array<[string, string[]]> = [
    ["flake_init", ["flake", "init"]], ["flake_new", ["flake", "new"]], ["flake_show", ["flake", "show"]],
    ["flake_metadata", ["flake", "metadata"]], ["flake_update", ["flake", "update"]], ["flake_check", ["flake", "check"]],
    ["profile_list", ["profile", "list"]], ["profile_install", ["profile", "add"]], ["profile_remove", ["profile", "remove"]],
    ["profile_upgrade", ["profile", "upgrade"]], ["profile_history", ["profile", "history"]], ["profile_rollback", ["profile", "rollback"]],
    ["profile_diff_closures", ["profile", "diff-closures"]], ["store_gc", ["store", "gc"]], ["store_path_info", ["path-info"]],
    ["store_ls", ["store", "ls"]], ["store_cat", ["store", "cat"]], ["store_diff_closures", ["store", "diff-closures"]],
    ["store_delete", ["store", "delete"]], ["derivation_show", ["derivation", "show"]], ["why_depends", ["why-depends"]],
    ["log", ["log"]], ["fmt", ["fmt"]], ["hash_path", ["hash", "path"]], ["hash_file", ["hash", "file"]],
    ["hash_convert", ["hash", "convert"]], ["registry_list", ["registry", "list"]], ["registry_add", ["registry", "add"]],
    ["registry_pin", ["registry", "pin"]], ["registry_remove", ["registry", "remove"]], ["print_dev_env", ["print-dev-env"]],
    ["config_show", ["config", "show"]], ["config_check", ["config", "check"]], ["copy", ["copy"]],
    ["flake_archive", ["flake", "archive"]], ["flake_prefetch", ["flake", "prefetch"]],
    ["flake_prefetch_inputs", ["flake", "prefetch-inputs"]], ["flake_clone", ["flake", "clone"]], ["bundle", ["bundle"]],
  ];
  const contracts = aliases.map(([id, prefix]): ToolContract => ({
    id, title: `Legacy ${id}`, description: `Deprecated v1 compatibility alias for nix ${prefix.join(" ")}. Migrate to the v2 intent-oriented tool.`,
    inputSchema: z.looseObject({ arguments: z.array(z.string()).default([]), cwd: cwdField, timeoutSeconds: timeoutField }), outputSchema: AdvertisedCommandResultSchema,
    annotations: legacyEffects(id).some((effect) => effect === "store.delete" || effect === "profile.write") ? { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true } : executeAnnotation(false), effects: legacyEffects(id),
    manual: manual("Temporary v1 compatibility alias.", [id], [], { arguments: [] }),
    handler: async (raw, context) => { const input = raw as any; return execute({ operation: `legacy:${id}`, args: legacyArguments(id, prefix, input), cwd: input.cwd, timeoutSeconds: input.timeoutSeconds, effects: legacyEffects(id) }, context); },
  }));
  const logSchema = z.looseObject({ runId: z.string().optional(), log_id: z.string().optional(), id: z.string().optional(), stream: z.enum(["stdout", "stderr"]).default("stderr"), head: z.number().int().positive().optional(), tail: z.number().int().positive().optional(), grep: z.string().optional() });
  for (const id of ["get_log", "build_errors"] as const) contracts.push({
    id, title: `Legacy ${id}`, description: `Deprecated v1 log alias. Use run_inspect with runId.`, inputSchema: logSchema, outputSchema: z.looseObject({ runId: z.string(), text: z.string() }), annotations: readOnly(false), effects: ["workspace.read"],
    manual: manual("Temporary v1 log compatibility alias.", [id], [], { runId: "run-…" }),
    handler: async (raw) => { const input = raw as any; const runId = input.runId ?? input.log_id ?? input.id; if (!runId) throw new Error("runId is required (legacy log_id and id are accepted)."); const record = executor.store.get(runId); if (!record) throw new Error(`Unknown runId: ${runId}`); const text = id === "build_errors" ? JSON.stringify(record.diagnostics, null, 2) : executor.store.read(runId, input.stream, input); return { content: [{ type: "text", text }], structuredContent: { runId, text } }; },
  });
  contracts.push({
    id: "list_logs", title: "Legacy list_logs", description: "Deprecated v1 run listing alias. Read nix://run resources instead.", inputSchema: z.object({}), outputSchema: z.looseObject({ runs: z.array(z.unknown()) }), annotations: readOnly(false), effects: ["workspace.read"],
    manual: manual("Temporary v1 run listing alias.", ["list_logs"], [], {}),
    handler: async () => { const runs = executor.store.list(); return { content: [{ type: "text", text: JSON.stringify(runs, null, 2) }], structuredContent: { runs } }; },
  });
  return contracts;
}

function legacyEffects(id: string): any[] {
  if (["store_gc", "store_delete"].includes(id)) return ["process.exec", "store.delete", "store.write"];
  if (["profile_install", "profile_remove", "profile_upgrade", "profile_rollback"].includes(id)) return ["process.exec", "profile.write", "store.write", "network"];
  if (["flake_init", "flake_new", "flake_update", "fmt", "registry_add", "registry_pin", "registry_remove"].includes(id)) return ["process.exec", "workspace.write", "store.write", "network"];
  if (["copy", "flake_archive", "flake_prefetch", "flake_prefetch_inputs", "flake_clone", "bundle"].includes(id)) return ["process.exec", "store.write", "network"];
  return ["workspace.read", "process.exec"];
}

function legacyArguments(id: string, prefix: string[], input: any): string[] {
  if (input.arguments?.length) return [...prefix, ...input.arguments];
  const args = [...prefix];
  if (id === "why_depends") args.push(input.package ?? input.installable ?? ".", input.dependency ?? input.path ?? "");
  else if (id === "registry_add") args.push(input.name ?? "", input.url ?? input.flake ?? "");
  else if (id === "registry_pin" || id === "registry_remove") args.push(input.name ?? "");
  else if (id === "store_diff_closures") args.push(input.before ?? input.first ?? "", input.after ?? input.second ?? "");
  else if (id === "flake_new") { if (input.template) args.push("--template", input.template); if (input.destination ?? input.path) args.push(input.destination ?? input.path); }
  else {
    const values = input.installables ?? input.paths ?? input.inputs ?? [input.installable ?? input.flake ?? input.path ?? input.query].filter(Boolean);
    args.push(...values.map(String));
  }
  const flags: Record<string, string> = { json: "json", recursive: "recursive", allSystems: "all-systems", dryRun: "dry-run", noLink: "no-link", showTrace: "show-trace", printBuildLogs: "print-build-logs", impure: "impure" };
  for (const [field, flag] of Object.entries(flags)) if (input[field]) args.push(`--${flag}`);
  return args.filter((argument) => argument !== "");
}

function appendCommon(args: string[], input: any): void {
  if (input.printBuildLogs) args.push("--print-build-logs");
  if (input.showTrace) args.push("--show-trace");
  if (input.offline) args.push("--offline");
  if (input.refresh) args.push("--refresh");
  if (input.impure) args.push("--impure");
  if (input.acceptFlakeConfig) args.push("--accept-flake-config");
  if (input.builders !== undefined) args.push("--builders", input.builders);
  if (input.system !== undefined) args.push("--system", input.system);
  if (input.maxJobs !== undefined) args.push("--max-jobs", String(input.maxJobs));
  if (input.cores !== undefined) args.push("--cores", String(input.cores));
  appendOverrides(args, input.overrideInputs ?? []);
}

function appendOverrides(args: string[], overrides: Array<{ input: string; ref: string }>): void {
  for (const override of overrides) args.push("--override-input", override.input, override.ref);
}

function manual(purpose: string, triggers: string[], negativeTriggers: string[], example: Record<string, unknown>): ToolManual {
  return {
    purpose, triggers, negativeTriggers,
    examples: [{ prompt: triggers[0] ?? purpose, arguments: example }],
    operationalOrder: ["Inspect the workspace when the target is unknown.", "Use this tool only when its purpose matches.", "Inspect the returned runId on failure."],
    failureModes: ["The installed Nix version does not support a requested option.", "The operation is denied by the active policy.", "Evaluation, substitution, or build fails."],
    policyNotes: ["Discovery never grants execution authority.", "Working directories are restricted to configured MCP roots."],
  };
}

function readOnly(openWorld: boolean) {
  return { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: openWorld };
}

function executeAnnotation(idempotent: boolean) {
  return { readOnlyHint: false, destructiveHint: false, idempotentHint: idempotent, openWorldHint: true };
}

function toContext(extra: any): ToolContext {
  const progressToken = extra?._meta?.progressToken as string | number | undefined;
  return {
    signal: extra.signal as AbortSignal,
    progressToken,
    sendProgress: progressToken === undefined ? undefined : async (progress, total, message) => {
      await extra.sendNotification({ method: "notifications/progress", params: { progressToken, progress, ...(total === undefined ? {} : { total }), message } });
    },
    sendLog: async (level, data) => {
      await extra.sendNotification({ method: "notifications/message", params: { level, logger: "nix-mcp", data } });
    },
  };
}
