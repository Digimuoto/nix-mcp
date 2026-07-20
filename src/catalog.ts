import { execFileSync } from "node:child_process";
import type { Effect, OperationOption, OperationSpec } from "./types.js";
import { Policy } from "./policy.js";

interface DumpCommand {
  description?: string;
  category?: { description?: string } | string;
  flags?: Record<string, { arity?: number; description?: string; labels?: string[] }>;
  args?: Array<{ label?: string }>;
  commands?: Record<string, DumpCommand>;
}

const snapshotCommands = [
  "build", "bundle", "config check", "config show", "copy", "derivation show",
  "daemon", "develop", "edit", "eval", "flake archive", "flake check", "flake clone", "flake info",
  "flake init", "flake lock", "flake metadata", "flake new", "flake prefetch",
  "flake prefetch-inputs", "flake show", "flake update", "fmt", "hash convert",
  "hash file", "hash path", "log", "path-info", "print-dev-env", "profile add",
  "profile diff-closures", "profile history", "profile list", "profile remove",
  "profile rollback", "profile upgrade", "registry add", "registry list", "registry pin",
  "registry remove", "registry resolve", "run", "search", "store add", "store cat",
  "store copy-log", "store copy-sigs", "store delete", "store diff-closures", "store gc",
  "store info", "store ls", "store optimise", "store prefetch-file", "store repair",
  "repl", "store roots-daemon", "store sign", "store verify", "why-depends",
];

const unsupported = new Set(["daemon", "edit", "repl", "store roots-daemon"]);

function effectsFor(id: string): Effect[] {
  let effects: Effect[];
  if (id === "run" || id === "develop" || id === "formatter run") effects = ["store.write", "network"];
  else if (id === "build" || id === "bundle" || id === "flake check" || id === "formatter build") {
    effects = ["store.write", "network"];
  }
  else if (id === "fmt" || /^flake (init|new|clone|lock|update)$/.test(id) || /^registry (add|pin|remove)$/.test(id)) {
    effects = ["workspace.write", "store.write", "network"];
  }
  else if (id.startsWith("profile ") && !id.endsWith(" list") && !id.endsWith(" history") && !id.endsWith(" diff-closures")) {
    effects = ["profile.write", "store.write", "network"];
  }
  else if (/^key /.test(id)) effects = ["secret"];
  else if (id === "store sign") effects = ["store.sign"];
  else if (/^store (delete|gc|repair|optimise)$/.test(id)) effects = ["store.delete", "store.write"];
  else if (/^(store (add|copy|prefetch)|copy|flake (archive|prefetch|prefetch-inputs))/.test(id)) effects = ["store.write", "network"];
  else effects = ["workspace.read"];
  return ["process.exec", ...effects];
}

function flattenCommands(
  commands: Record<string, DumpCommand>,
  prefix: string[] = [],
  source: OperationSpec["source"] = "runtime",
): OperationSpec[] {
  const result: OperationSpec[] = [];
  for (const [name, command] of Object.entries(commands)) {
    const path = [...prefix, name];
    const id = path.join(" ");
    if (command.commands) result.push(...flattenCommands(command.commands, path, source));
    if (command.commands && !command.description) continue;
    const options: Record<string, OperationOption> = {};
    for (const [flag, definition] of Object.entries(command.flags ?? {})) {
      options[flag] = {
        arity: definition.arity ?? 0,
        description: definition.description ?? "",
        labels: definition.labels,
      };
    }
    result.push({
      id,
      command: path,
      description: command.description ?? `Run nix ${id}`,
      category: typeof command.category === "string" ? command.category : command.category?.description ?? "Nix",
      effects: effectsFor(id),
      availability: unsupported.has(id) ? "unsupported-interactive" : "executable",
      options,
      positionalLabel: command.args?.map((argument) => argument.label).filter(Boolean).join(", ") || undefined,
      source,
    });
  }
  return result;
}

function snapshot(): OperationSpec[] {
  return snapshotCommands.map((id) => ({
    id,
    command: id.split(" "),
    description: `Run nix ${id}`,
    category: "Bundled Nix command snapshot",
    effects: effectsFor(id),
    availability: unsupported.has(id) ? "unsupported-interactive" : "executable",
    options: snapshotOptions(id),
    source: "snapshot",
  }));
}

export interface ParsedNixVersion {
  version: string;
  major: number;
  minor: number;
  patch?: number;
}

export function parseNixVersion(output: string): ParsedNixVersion | undefined {
  const matches = [...output.matchAll(/(\d+)\.(\d+)(?:\.(\d+))?/g)];
  const match = matches.at(-1);
  if (!match) return undefined;
  return {
    version: match[0],
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: match[3] === undefined ? undefined : Number(match[3]),
  };
}

export class CommandCatalog {
  readonly nixVersion: string;
  readonly source: "runtime" | "snapshot";
  readonly snapshotRange = "2.18–2.34";
  readonly uncertainty?: string;
  readonly operations: Map<string, OperationSpec>;

  constructor(private readonly policy: Policy) {
    try {
      this.nixVersion = execFileSync("nix", ["--version"], { encoding: "utf8", timeout: 5_000 }).trim();
    } catch {
      this.nixVersion = "nix unavailable";
    }
    let loaded: OperationSpec[] | undefined;
    try {
      const raw = execFileSync("nix", ["__dump-cli"], {
        encoding: "utf8",
        timeout: 15_000,
        maxBuffer: 64 * 1024 * 1024,
      });
      const parsed = JSON.parse(raw) as { args?: { commands?: Record<string, DumpCommand> } };
      if (parsed.args?.commands) {
        const candidates = flattenCommands(parsed.args.commands);
        if (candidates.length >= 10 && candidates.some((operation) => operation.id === "build")) loaded = candidates;
      }
    } catch {
      loaded = undefined;
    }
    this.source = loaded ? "runtime" : "snapshot";
    const version = parseNixVersion(this.nixVersion);
    const known = version?.major === 2 && version.minor >= 18 && version.minor <= 34;
    if (!known) {
      this.uncertainty = this.nixVersion === "nix unavailable"
        ? "Nix was not available during initialization; advanced operations use the bundled 2.18–2.34 catalog and are verified again when executed."
        : `Nix ${version?.version ?? this.nixVersion} is outside the bundled 2.18–2.34 range; curated tools remain available but advanced catalog coverage is uncertain.`;
    }
    this.operations = new Map((loaded ?? snapshot()).map((operation) => [operation.id, operation]));
  }

  get(id: string): OperationSpec | undefined {
    const operation = this.operations.get(id);
    if (!operation) return undefined;
    if (operation.availability === "unsupported-interactive") return operation;
    return {
      ...operation,
      availability: this.policy.allows(operation.effects) ? "executable" : "policy-disabled",
    };
  }

  search(query: string, limit = 8): Array<OperationSpec & { score: number }> {
    const terms = tokenize(query);
    return [...this.operations.values()]
      .map((operation) => {
        const current = this.get(operation.id) ?? operation;
        const name = tokenize(operation.id);
        const text = tokenize(`${operation.description} ${operation.category}`);
        let score = 0;
        for (const term of terms) {
          if (operation.id === query.toLowerCase()) score += 20;
          if (name.includes(term)) score += 6;
          if (text.includes(term)) score += 2;
          if (operation.id.includes(term)) score += 3;
        }
        return { ...current, score };
      })
      .filter((operation) => operation.score > 0)
      .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id))
      .slice(0, Math.max(1, Math.min(limit, 20)));
  }

  buildArgs(
    operationId: string,
    positionals: string[],
    options: Record<string, string | number | boolean | string[]>,
  ): string[] {
    const operation = this.get(operationId);
    if (!operation) throw new Error(`Unknown Nix operation: ${operationId}. Call discover first.`);
    if (operation.availability !== "executable") {
      throw new Error(
        operation.availability === "policy-disabled"
          ? this.policy.explainDenial(operation.effects)
          : `Operation ${operationId} is interactive and cannot run through MCP.`,
      );
    }
    const args = [...operation.command];
    for (const [name, value] of Object.entries(options)) {
      const definition = operation.options[name];
      if (!definition) throw new Error(`Unsupported option --${name} for nix ${operationId}`);
      const arity = definition?.arity ?? (typeof value === "boolean" ? 0 : 1);
      if (typeof value === "boolean") {
        if (value) args.push(`--${name}`);
        continue;
      }
      const values = Array.isArray(value) ? value : [String(value)];
      if (arity === 0) throw new Error(`Option --${name} is a flag and requires a boolean value.`);
      if (values.length % arity !== 0) throw new Error(`Option --${name} requires values in groups of ${arity}.`);
      for (let index = 0; index < values.length; index += arity) args.push(`--${name}`, ...values.slice(index, index + arity).map(String));
    }
    args.push(...positionals);
    return args;
  }
}

function snapshotOptions(id: string): Record<string, OperationOption> {
  const flags = ["offline", "refresh", "impure", "show-trace", "print-build-logs", "accept-flake-config"];
  const values = ["store"];
  if (["build", "bundle"].includes(id)) { flags.push("print-out-paths", "no-link", "dry-run", "rebuild"); values.push("builders", "max-jobs", "cores", "out-link"); }
  if (["eval", "search", "flake show", "flake metadata", "flake info", "derivation show", "path-info"].includes(id)) flags.push("json");
  if (id === "eval") flags.push("raw");
  if (id === "derivation show" || id === "path-info") flags.push("recursive");
  if (id === "path-info") flags.push("closure-size", "size");
  if (id === "why-depends") flags.push("all");
  if (id === "store verify") flags.push("repair");
  if (id === "flake check") flags.push("no-build", "all-systems", "keep-going");
  if (id === "copy" || id.startsWith("store copy")) { flags.push("no-check-sigs"); values.push("to", "from"); }
  if (id.startsWith("profile ")) { values.push("profile"); if (id === "profile rollback") values.push("to"); }
  const options: Record<string, OperationOption> = {};
  for (const flag of flags) options[flag] = { arity: 0, description: "Bundled common Nix flag." };
  for (const value of values) options[value] = { arity: 1, description: "Bundled common Nix option." };
  if (/^(build|bundle|develop|eval|run|search|derivation show|path-info|why-depends|flake )/.test(id)) {
    options["override-input"] = { arity: 2, description: "Override a flake input." };
  }
  options.option = { arity: 2, description: "Override a Nix configuration setting." };
  return options;
}

export function tokenize(value: string): string[] {
  const aliases: Record<string, string> = { repository: "repo", applications: "app", application: "app", derivations: "derivation", closures: "closure", packages: "package" };
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .split(/\s+/)
    .filter((term) => term.length > 1)
    .map((term) => aliases[term] ?? (term.length > 3 && term.endsWith("s") ? term.slice(0, -1) : term));
}
