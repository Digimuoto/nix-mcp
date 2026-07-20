import { realpathSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import type { Effect, PolicyLevel } from "./types.js";

const destructiveEffects = new Set<Effect>([
  "store.delete",
  "store.sign",
  "profile.write",
  "remote.activate",
  "remote.provision",
  "secret",
]);

export class Policy {
  readonly level: PolicyLevel;
  readonly roots: string[];
  readonly allowProfile: boolean;
  readonly allowStoreMaintenance: boolean;
  readonly allowSigning: boolean;
  readonly allowProvisioning: boolean;
  readonly deployTargets: Set<string>;

  constructor(cwd = process.cwd()) {
    const rawLevel = process.env.NIX_MCP_PROFILE ?? "safe";
    this.level = ["safe", "developer", "operator", "v1-compat"].includes(rawLevel)
      ? (rawLevel as PolicyLevel)
      : "safe";
    const configuredRoots = (process.env.NIX_MCP_ROOTS ?? cwd)
      .split(":")
      .filter(Boolean)
      .map((root) => this.canonicalize(root));
    this.roots = [...new Set(configuredRoots)];
    this.allowProfile = process.env.NIX_MCP_ALLOW_PROFILE === "1";
    this.allowStoreMaintenance = process.env.NIX_MCP_ALLOW_STORE_MAINTENANCE === "1";
    this.allowSigning = process.env.NIX_MCP_ALLOW_SIGNING === "1";
    this.allowProvisioning = process.env.NIX_MCP_ALLOW_PROVISIONING === "1";
    this.deployTargets = new Set(
      (process.env.NIX_MCP_DEPLOY_TARGETS ?? "")
        .split(",")
        .map((target) => target.trim())
        .filter(Boolean),
    );
  }

  canonicalize(path: string): string {
    const absolute = isAbsolute(path) ? path : resolve(path);
    try {
      return realpathSync(absolute);
    } catch {
      return resolve(absolute);
    }
  }

  assertCwd(path?: string): string {
    const cwd = this.canonicalize(path ?? this.roots[0] ?? process.cwd());
    const allowed = this.roots.some((root) => {
      const child = relative(root, cwd);
      return child === "" || (!child.startsWith("..") && !isAbsolute(child));
    });
    if (!allowed) throw new Error(`Working directory is outside configured MCP roots: ${cwd}`);
    return cwd;
  }

  allows(effects: Effect[]): boolean {
    if (effects.includes("remote.provision")) return this.level === "operator" && this.allowProvisioning;
    if (effects.includes("remote.activate")) return this.level === "operator";
    if (effects.includes("profile.write")) return this.allowProfile;
    if (effects.includes("store.sign")) return this.allowSigning;
    if (effects.includes("secret")) return false;
    if (effects.includes("store.delete")) return this.allowStoreMaintenance;
    if (effects.includes("workspace.write")) return this.level !== "safe";
    return !effects.some((effect) => destructiveEffects.has(effect));
  }

  explainDenial(effects: Effect[]): string {
    if (effects.includes("remote.provision")) return "Provisioning requires operator profile and NIX_MCP_ALLOW_PROVISIONING=1.";
    if (effects.includes("remote.activate")) return "Deployment requires NIX_MCP_PROFILE=operator.";
    if (effects.includes("profile.write")) return "Profile mutation requires NIX_MCP_ALLOW_PROFILE=1.";
    if (effects.includes("store.sign")) return "Store signing requires NIX_MCP_ALLOW_SIGNING=1.";
    if (effects.includes("secret")) return "Secret-key generation is not supported through nix-mcp.";
    if (effects.includes("store.delete")) return "Destructive store operations require NIX_MCP_ALLOW_STORE_MAINTENANCE=1.";
    if (effects.includes("workspace.write")) return "Workspace mutation requires NIX_MCP_PROFILE=developer or operator.";
    return "Operation is disabled by server policy.";
  }

  canDeployTarget(target: string): boolean {
    return this.deployTargets.size > 0 && this.deployTargets.has(target);
  }

  addRoots(paths: string[]): boolean {
    let changed = false;
    for (const path of paths) {
      const root = this.canonicalize(path);
      if (!this.roots.includes(root)) {
        this.roots.push(root);
        changed = true;
      }
    }
    return changed;
  }
}
