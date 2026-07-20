import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import { Executor } from "./execution.js";
import { Policy } from "./policy.js";
import type { CommandResult, Effect, ToolContext } from "./types.js";

export type DeployAdapter = "deploy-rs" | "nixos-rebuild" | "nixos-anywhere";

export interface DeploymentPlan {
  planId: string;
  adapter: DeployAdapter;
  target: string;
  host?: string;
  action: string;
  cwd: string;
  fingerprint: string;
  flakeLockHash: string;
  sourceFingerprint: string;
  createdAt: string;
  expiresAt: string;
  planExecutable: string;
  planArgs: string[];
  applyExecutable: string;
  applyArgs: string[];
  warnings: string[];
  closurePaths: string[];
  planResult: CommandResult;
}

interface ResolvedAdapter {
  executable: string;
  prefix: string[];
}

export class DeploymentManager {
  private readonly plans = new Map<string, DeploymentPlan>();
  private readonly activeTargets = new Set<string>();

  constructor(private readonly policy: Policy, private readonly executor: Executor) {}

  detect(cwd: string): Record<DeployAdapter, boolean> {
    return {
      "deploy-rs": Boolean(this.resolve("deploy-rs", cwd)),
      "nixos-rebuild": Boolean(this.resolve("nixos-rebuild", cwd)),
      "nixos-anywhere": Boolean(this.resolve("nixos-anywhere", cwd)),
    };
  }

  list(): DeploymentPlan[] {
    return [...this.plans.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  get(planId: string): DeploymentPlan | undefined {
    return this.plans.get(planId);
  }

  async createPlan(
    input: { adapter: DeployAdapter; target: string; host?: string; action?: string; cwd?: string; timeoutSeconds?: number },
    context: ToolContext,
  ): Promise<DeploymentPlan> {
    const cwd = this.policy.assertCwd(input.cwd);
    if (!this.policy.canDeployTarget(input.host ?? input.target)) {
      throw new Error(`Deployment target is not allowlisted: ${input.host ?? input.target}`);
    }
    const resolved = this.resolve(input.adapter, cwd);
    if (!resolved) throw new Error(`${input.adapter} is not configured, on PATH, or available through nix develop.`);
    const action = input.action ?? (input.adapter === "nixos-rebuild" ? "switch" : input.adapter === "nixos-anywhere" ? "install" : "activate");
    const commands = deploymentCommands(input.adapter, input.target, input.host, action, resolved);
    const fingerprint = workspaceFingerprint(cwd);
    const planId = `plan-${randomUUID()}`;
    const planResult = await this.executor.execute(
      {
        operation: `deploy-plan:${input.adapter}`,
        executable: commands.planExecutable,
        args: commands.planArgs,
        cwd,
        timeoutSeconds: input.timeoutSeconds,
        effects: ["process.exec", "store.write", "network"],
        nextActions: [{ tool: "deploy_apply", reason: "Apply this exact deployment plan after reviewing it.", arguments: { planId } }],
      },
      context,
    );
    const now = Date.now();
    const plan: DeploymentPlan = {
      planId,
      adapter: input.adapter,
      target: input.target,
      host: input.host,
      action,
      cwd,
      fingerprint: fingerprint.combined,
      flakeLockHash: fingerprint.lock,
      sourceFingerprint: fingerprint.source,
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + 30 * 60 * 1_000).toISOString(),
      ...commands,
      warnings: [
        ...(planResult.status === "succeeded" ? [] : ["The dry plan did not succeed; apply will be rejected."]),
        ...(input.adapter === "nixos-anywhere" ? ["nixos-anywhere provisions a machine and requires explicit provisioning authority."] : []),
      ],
      closurePaths: planResult.outputs,
      planResult,
    };
    this.plans.set(planId, plan);
    return plan;
  }

  async apply(planId: string, context: ToolContext): Promise<CommandResult> {
    const plan = this.plans.get(planId);
    if (!plan) throw new Error(`Unknown deployment plan: ${planId}`);
    if (Date.now() > Date.parse(plan.expiresAt)) throw new Error("Deployment plan expired; create a fresh plan.");
    if (plan.planResult.status !== "succeeded") throw new Error("Cannot apply a deployment whose dry plan failed.");
    if (!this.policy.canDeployTarget(plan.host ?? plan.target)) {
      throw new Error(`Deployment target is not allowlisted: ${plan.host ?? plan.target}`);
    }
    const current = workspaceFingerprint(plan.cwd);
    if (current.combined !== plan.fingerprint) throw new Error("Workspace or flake.lock changed after planning; create a fresh deployment plan.");
    const targetKey = `${plan.cwd}:${plan.host ?? plan.target}`;
    if (this.activeTargets.has(targetKey)) throw new Error("A deployment for this workspace/target is already active.");
    this.activeTargets.add(targetKey);
    try {
      const effects: Effect[] = ["process.exec", plan.adapter === "nixos-anywhere" ? "remote.provision" : "remote.activate"];
      return await this.executor.execute(
        {
          operation: `deploy-apply:${plan.adapter}`,
          executable: plan.applyExecutable,
          args: plan.applyArgs,
          cwd: plan.cwd,
          effects,
          timeoutSeconds: 3_600,
          nextActions: [{ tool: "run_inspect", reason: "Inspect complete deployment output and diagnostics.", arguments: { runId: "<returned runId>", view: "diagnostics" } }],
        },
        context,
      );
    } finally {
      this.activeTargets.delete(targetKey);
    }
  }

  private resolve(adapter: DeployAdapter, cwd: string): ResolvedAdapter | undefined {
    const binary = adapter === "deploy-rs" ? "deploy" : adapter;
    const envName = `NIX_MCP_${binary.toUpperCase().replace(/-/g, "_")}_PATH`;
    const configured = process.env[envName];
    if (configured && isAbsolute(configured) && existsSync(configured)) return { executable: configured, prefix: [] };
    try {
      const found = execFileSync("which", [binary], { cwd, encoding: "utf8", timeout: 2_000, stdio: ["ignore", "pipe", "ignore"] }).trim();
      if (found) return { executable: found, prefix: [] };
    } catch { /* try the project dev shell */ }
    if (existsSync(join(cwd, "flake.nix"))) return { executable: "nix", prefix: ["develop", "-c", binary] };
    return undefined;
  }
}

function deploymentCommands(
  adapter: DeployAdapter,
  target: string,
  host: string | undefined,
  action: string,
  resolved: ResolvedAdapter,
): Omit<DeploymentPlan, "planId" | "adapter" | "target" | "host" | "action" | "cwd" | "fingerprint" | "flakeLockHash" | "sourceFingerprint" | "createdAt" | "expiresAt" | "warnings" | "closurePaths" | "planResult"> {
  const wrap = (args: string[]) => ({ executable: resolved.executable, args: [...resolved.prefix, ...args] });
  if (adapter === "deploy-rs") {
    const dry = wrap(["--dry-activate", `.#${target}`]);
    const apply = wrap([`.#${target}`]);
    return { planExecutable: dry.executable, planArgs: dry.args, applyExecutable: apply.executable, applyArgs: apply.args };
  }
  if (adapter === "nixos-rebuild") {
    const flake = ["--flake", `.#${target}`, ...(host ? ["--target-host", host] : [])];
    const dry = wrap(["dry-build", ...flake]);
    const apply = wrap([action, ...flake]);
    return { planExecutable: dry.executable, planArgs: dry.args, applyExecutable: apply.executable, applyArgs: apply.args };
  }
  if (!host) throw new Error("nixos-anywhere requires host.");
  const dry = { executable: "nix", args: ["build", `.#nixosConfigurations.${target}.config.system.build.toplevel`, "--dry-run", "--no-link"] };
  const apply = wrap(["--flake", `.#${target}`, host]);
  return { planExecutable: dry.executable, planArgs: dry.args, applyExecutable: apply.executable, applyArgs: apply.args };
}

function workspaceFingerprint(cwd: string): { combined: string; lock: string; source: string } {
  const lockPath = join(cwd, "flake.lock");
  const lockContent = existsSync(lockPath) ? readFileSync(lockPath) : Buffer.from("no-flake-lock");
  const lock = createHash("sha256").update(lockContent).digest("hex");
  const sourceHasher = createHash("sha256");
  try {
    const listed = execFileSync("git", ["ls-files", "-co", "--exclude-standard", "-z"], {
      cwd, encoding: "buffer", timeout: 15_000, maxBuffer: 32 * 1024 * 1024,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const paths = listed.toString("utf8").split("\0").filter(Boolean).sort();
    hashFiles(sourceHasher, cwd, paths);
  } catch {
    const paths = walkWorkspace(cwd).sort();
    hashFiles(sourceHasher, cwd, paths);
  }
  const source = sourceHasher.digest("hex");
  return { combined: createHash("sha256").update(`${lock}:${source}`).digest("hex"), lock, source };
}

function hashFiles(hasher: ReturnType<typeof createHash>, cwd: string, paths: string[]): void {
  for (const path of paths) {
    const absolute = join(cwd, path);
    try {
      const stat = statSync(absolute);
      if (!stat.isFile()) continue;
      hasher.update(path).update("\0").update(readFileSync(absolute)).update("\0");
    } catch { /* A concurrent file removal makes the plan conservatively differ next time. */ }
  }
}

function walkWorkspace(cwd: string): string[] {
  const ignored = new Set([".git", "node_modules", "result"]);
  const found: string[] = [];
  const visit = (directory: string) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (ignored.has(entry.name) || entry.name.startsWith("result-")) continue;
      const absolute = join(directory, entry.name);
      if (entry.isDirectory()) visit(absolute);
      else if (entry.isFile()) found.push(relative(cwd, absolute));
    }
  };
  visit(cwd);
  return found;
}
