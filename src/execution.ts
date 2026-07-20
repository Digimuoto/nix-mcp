import { spawn, type ChildProcess } from "node:child_process";
import {
  createWriteStream,
  closeSync,
  existsSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { randomUUID } from "node:crypto";
import { Policy } from "./policy.js";
import { CommandResultSchema } from "./types.js";
import type {
  CommandResult,
  Diagnostic,
  ExecutionRequest,
  RunRecord,
  RunStatus,
  ToolContext,
} from "./types.js";

const MAX_PREVIEW_BYTES = 12 * 1024;
const MAX_RUNS = 50;
const MAX_TOTAL_BYTES = 256 * 1024 * 1024;
const MAX_AGE_MS = 24 * 60 * 60 * 1000;
const STORE_PATH = /\/nix\/store\/[0-9a-df-np-sv-z]{20,64}-[^\s'"),]+/g;

class Scheduler {
  private active = 0;
  private readonly waiters: Array<() => void> = [];

  constructor(private readonly limit = 2, private readonly maxQueued = 8) {}

  async acquire(): Promise<() => void> {
    if (this.active < this.limit) {
      this.active += 1;
      return () => this.release();
    }
    if (this.waiters.length >= this.maxQueued) throw new Error("Nix operation queue is full; retry after an active run finishes.");
    await new Promise<void>((resolve) => this.waiters.push(resolve));
    this.active += 1;
    return () => this.release();
  }

  private release(): void {
    this.active -= 1;
    this.waiters.shift()?.();
  }
}

export class RunStore {
  readonly directory: string;
  private readonly records = new Map<string, RunRecord>();

  constructor() {
    this.directory = mkdtempSync(join(tmpdir(), "nix-mcp-"));
  }

  create(operation: string, executable: string, args: string[], cwd: string): RunRecord {
    this.prune();
    const id = `run-${randomUUID()}`;
    const record: RunRecord = {
      id,
      operation,
      executable,
      args: redactArguments(args),
      cwd,
      startedAt: new Date().toISOString(),
      status: "failed",
      exitCode: null,
      durationMs: 0,
      stdoutPath: join(this.directory, `${id}.stdout`),
      stderrPath: join(this.directory, `${id}.stderr`),
      stdoutBytes: 0,
      stderrBytes: 0,
      stdoutLines: 0,
      stderrLines: 0,
      diagnostics: [],
      outputs: [],
      summary: "Run started",
    };
    this.records.set(id, record);
    this.prune();
    return record;
  }

  get(id: string): RunRecord | undefined {
    return this.records.get(id);
  }

  list(): RunRecord[] {
    return [...this.records.values()].sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  }

  read(id: string, stream: "stdout" | "stderr", options: { head?: number; tail?: number; grep?: string; context?: number } = {}): string {
    const record = this.records.get(id);
    if (!record) throw new Error(`Unknown runId: ${id}`);
    const path = stream === "stdout" ? record.stdoutPath : record.stderrPath;
    if (!existsSync(path)) return "";
    const raw = readFileSync(path, "utf8");
    let lines = raw.split("\n");
    if (options.grep) {
      const needle = options.grep.toLocaleLowerCase();
      const keep = new Set<number>();
      const context = Math.max(0, Math.min(options.context ?? 0, 20));
      for (let index = 0; index < lines.length; index += 1) {
        if (!(lines[index] ?? "").toLocaleLowerCase().includes(needle)) continue;
        for (let current = Math.max(0, index - context); current <= Math.min(lines.length - 1, index + context); current += 1) {
          keep.add(current);
        }
      }
      lines = [...keep].sort((a, b) => a - b).map((index) => lines[index] ?? "");
    }
    if (options.head !== undefined) lines = lines.slice(0, Math.max(0, options.head));
    if (options.tail !== undefined) lines = lines.slice(-Math.max(0, options.tail));
    return lines.join("\n");
  }

  preview(id: string, stream: "stdout" | "stderr"): string {
    const record = this.records.get(id);
    if (!record) return "";
    const path = stream === "stdout" ? record.stdoutPath : record.stderrPath;
    if (!existsSync(path)) return "";
    const size = statSync(path).size;
    if (size <= MAX_PREVIEW_BYTES) return readFileSync(path, "utf8");
    const half = Math.floor(MAX_PREVIEW_BYTES / 2);
    const first = Buffer.allocUnsafe(half);
    const last = Buffer.allocUnsafe(half);
    const descriptor = openSync(path, "r");
    try {
      readSync(descriptor, first, 0, half, 0);
      readSync(descriptor, last, 0, half, size - half);
    } finally {
      closeSync(descriptor);
    }
    return `${first.toString("utf8")}\n… ${size - MAX_PREVIEW_BYTES} bytes omitted; read nix://run/${id}/${stream} …\n${last.toString("utf8")}`;
  }

  private prune(): void {
    const now = Date.now();
    const records = [...this.records.values()].sort((a, b) => a.startedAt.localeCompare(b.startedAt));
    let total = records.reduce((sum, run) => sum + run.stdoutBytes + run.stderrBytes, 0);
    for (const record of records) {
      const expired = now - Date.parse(record.startedAt) > MAX_AGE_MS;
      if (!expired && this.records.size <= MAX_RUNS && total <= MAX_TOTAL_BYTES) continue;
      for (const path of [record.stdoutPath, record.stderrPath]) {
        try { rmSync(path); } catch { /* already gone */ }
      }
      total -= record.stdoutBytes + record.stderrBytes;
      this.records.delete(record.id);
    }
  }
}

export class Executor {
  private readonly scheduler = new Scheduler(2, 8);
  readonly store = new RunStore();

  constructor(private readonly policy: Policy) {}

  async execute(request: ExecutionRequest, context: ToolContext): Promise<CommandResult> {
    const cwd = this.policy.assertCwd(request.cwd);
    const effects = request.effects ?? [];
    if (!this.policy.allows(effects)) return this.denied(request, cwd, this.policy.explainDenial(effects));
    const release = request.heavy === false ? () => undefined : await this.scheduler.acquire();
    try {
      return await this.spawnRun(request, cwd, context);
    } finally {
      release();
    }
  }

  private async spawnRun(request: ExecutionRequest, cwd: string, context: ToolContext): Promise<CommandResult> {
    const executable = request.executable ?? "nix";
    const record = this.store.create(request.operation, executable, request.args, cwd);
    const stdout = createWriteStream(record.stdoutPath, { mode: 0o600 });
    const stderr = createWriteStream(record.stderrPath, { mode: 0o600 });
    const started = Date.now();
    let stopStatus: "cancelled" | "timed_out" | undefined;
    let progress = 0;
    let settled = false;
    let timeout: NodeJS.Timeout | undefined;
    let killTimer: NodeJS.Timeout | undefined;
    let stderrRemainder = "";

    const child = spawn(executable, request.args, {
      cwd,
      env: { ...process.env, NO_COLOR: "1" },
      detached: process.platform !== "win32",
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
    });

    const stop = (reason: "cancelled" | "timed_out") => {
      if (settled) return;
      stopStatus = reason;
      terminate(child, "SIGTERM");
      killTimer = setTimeout(() => terminate(child, "SIGKILL"), 2_000);
      killTimer.unref();
    };
    const abort = () => stop("cancelled");
    context.signal.addEventListener("abort", abort, { once: true });
    if (context.signal.aborted) stop("cancelled");
    const timeoutSeconds = Math.max(1, Math.min(request.timeoutSeconds ?? 1_800, 86_400));
    timeout = setTimeout(() => stop("timed_out"), timeoutSeconds * 1_000);
    timeout.unref();

    child.stdout.on("data", (chunk: Buffer) => {
      stdout.write(chunk);
      record.stdoutBytes += chunk.length;
      record.stdoutLines += countLines(chunk);
      collectOutputPaths(record, chunk.toString("utf8"));
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr.write(chunk);
      record.stderrBytes += chunk.length;
      record.stderrLines += countLines(chunk);
      const text = chunk.toString("utf8");
      collectOutputPaths(record, text);
      stderrRemainder += text;
      const lines = stderrRemainder.split("\n");
      stderrRemainder = lines.pop() ?? "";
      for (const line of lines) {
        const diagnostics = extractDiagnostics(line);
        record.diagnostics.push(...diagnostics);
        for (const diagnostic of diagnostics) {
          const notification = context.sendLog?.(diagnostic.severity === "warning" ? "warning" : diagnostic.severity === "error" ? "error" : "info", diagnostic);
          if (notification) void notification.catch(() => undefined);
        }
        progress += 1;
        const notification = context.sendProgress?.(progress, undefined, progressMessage(line));
        if (notification) void notification.catch(() => undefined);
      }
    });

    const exitCode = await new Promise<number | null>((resolve) => {
      child.once("error", (error) => {
        stderr.write(`${error.message}\n`);
        record.stderrBytes += Buffer.byteLength(error.message) + 1;
        record.stderrLines += 1;
        resolve(null);
      });
      child.once("close", (code) => resolve(code));
    });
    settled = true;
    if (timeout) clearTimeout(timeout);
    if (killTimer) clearTimeout(killTimer);
    context.signal.removeEventListener("abort", abort);
    await Promise.all([
      new Promise<void>((resolve) => stdout.end(resolve)),
      new Promise<void>((resolve) => stderr.end(resolve)),
    ]);
    if (stderrRemainder) record.diagnostics.push(...extractDiagnostics(stderrRemainder));

    const status: RunStatus = stopStatus ?? (exitCode === 0 ? "succeeded" : "failed");
    record.status = status;
    record.exitCode = exitCode;
    record.finishedAt = new Date().toISOString();
    record.durationMs = Date.now() - started;
    record.diagnostics = deduplicateDiagnostics(record.diagnostics).slice(0, 100);
    record.outputs = [...new Set(record.outputs)];
    record.summary = summarize(record);
    return CommandResultSchema.parse(toResult(record, request.nextActions ?? []));
  }

  private denied(request: ExecutionRequest, cwd: string, reason: string): CommandResult {
    const record = this.store.create(request.operation, request.executable ?? "nix", request.args, cwd);
    record.status = "denied";
    record.finishedAt = new Date().toISOString();
    record.summary = reason;
    return CommandResultSchema.parse(toResult(record, []));
  }
}

function terminate(child: ChildProcess, signal: NodeJS.Signals): void {
  if (!child.pid) return;
  try {
    if (process.platform !== "win32") process.kill(-child.pid, signal);
    else child.kill(signal);
  } catch { /* process already exited */ }
}

function countLines(chunk: Buffer): number {
  let count = 0;
  for (const byte of chunk) if (byte === 10) count += 1;
  return count;
}

function collectOutputPaths(record: RunRecord, text: string): void {
  for (const match of text.match(STORE_PATH) ?? []) record.outputs.push(match.replace(/\.drv$/, ""));
}

function progressMessage(text: string): string {
  const line = text.split("\n").find((candidate) => candidate.trim())?.trim() ?? "Nix operation is running";
  if (line.startsWith("@nix ")) {
    try {
      const event = JSON.parse(line.slice(5)) as { msg?: string; text?: string; action?: string };
      return event.msg ?? event.text ?? event.action ?? "Nix operation is running";
    } catch { /* fall through */ }
  }
  return line.slice(0, 240);
}

export function extractDiagnostics(text: string): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const event = decodeNixEvent(trimmed);
    const message = event?.message ?? trimmed;
    const location = message.match(/([^\s:]+\.[A-Za-z0-9]+:\d+(?::\d+)?)/)?.[1];
    const drvPath = message.match(/\/nix\/store\/[0-9a-z]+-[^\s'"),]+\.drv/)?.[0];
    const code = message.match(/(?:error\[([A-Z]\d+)\]|\[(GHC-\d+)\])/)?.slice(1).find(Boolean);
    if (/\berror(?:\[|:)|undefined reference|builder for .* failed|evaluation aborted|build-failed/i.test(message) || event?.severity === "error") {
      diagnostics.push({ severity: "error", phase: event?.phase ?? phaseFor(message), code, message: message.slice(0, 2_000), location, drvPath });
    } else if (/\bwarning:/i.test(message) || event?.severity === "warning") {
      diagnostics.push({ severity: "warning", phase: event?.phase ?? phaseFor(message), message: message.slice(0, 2_000), location, drvPath });
    } else if (event?.phase) {
      diagnostics.push({ severity: "info", phase: event.phase, message: message.slice(0, 2_000), drvPath });
    }
  }
  return diagnostics;
}

function decodeNixEvent(line: string): { message: string; phase?: string; severity?: "error" | "warning" } | undefined {
  if (!line.startsWith("@nix ")) return undefined;
  try {
    const event = JSON.parse(line.slice(5)) as { action?: string; type?: string | number; msg?: string; text?: string; fields?: unknown[]; level?: number };
    const fields = (event.fields ?? []).map((field) => typeof field === "string" ? field : JSON.stringify(field)).join(" ");
    const message = event.msg ?? event.text ?? (fields || `${event.action ?? "event"} ${event.type ?? ""}`.trim());
    const phase = /substitut|download|cache/i.test(message) ? "substitution"
      : /evaluat/i.test(message) ? "evaluation"
      : /build|derivation|activity/i.test(message) ? "build"
      : event.action === "stop" ? "completion" : "progress";
    const severity = /error|failed/i.test(message) ? "error" : /warning/i.test(message) ? "warning" : undefined;
    return { message, phase, severity };
  } catch { return undefined; }
}

function phaseFor(line: string): string {
  if (/evaluat/i.test(line)) return "evaluation";
  if (/substitut|download|cache/i.test(line)) return "substitution";
  if (/build|builder|compil|link/i.test(line)) return "build";
  return "command";
}

function deduplicateDiagnostics(diagnostics: Diagnostic[]): Diagnostic[] {
  const seen = new Set<string>();
  return diagnostics.filter((diagnostic) => {
    const key = `${diagnostic.severity}:${diagnostic.message}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function summarize(record: RunRecord): string {
  const command = `${basename(record.executable)} ${record.args.join(" ")}`;
  if (record.status === "succeeded") return `${command} succeeded${record.outputs.length ? ` with ${record.outputs.length} store path(s)` : ""}.`;
  if (record.status === "cancelled") return `${command} was cancelled.`;
  if (record.status === "timed_out") return `${command} timed out.`;
  const errors = record.diagnostics.filter((diagnostic) => diagnostic.severity === "error").length;
  return `${command} failed${record.exitCode === null ? "" : ` with exit code ${record.exitCode}`}${errors ? `; ${errors} diagnostic(s) extracted` : ""}.`;
}

export function redactCommand(executable: string, args: string[]): string {
  const rendered = [executable, ...redactArguments(args)].map((redacted) => {
    if (redacted === "<redacted>") return redacted;
    return /^[A-Za-z0-9_./#:=+-]+$/.test(redacted) ? redacted : JSON.stringify(redacted);
  });
  return rendered.join(" ");
}

function redactArguments(args: string[]): string[] {
  const sensitive = /^(?:--?(?:token|password|secret|secret-key-file|secret-key-files|access-token|auth-token))$/i;
  return args.map((part, index) => {
    if (index > 0 && sensitive.test(args[index - 1] ?? "")) return "<redacted>";
    return part
      .replace(/^(--?(?:token|password|secret|secret-key-file|secret-key-files|access-token|auth-token)=).+$/i, "$1<redacted>")
      .replace(/([?&](?:token|key|password|secret)=)[^&\s]+/gi, "$1<redacted>")
      .replace(/:\/\/([^:@/]+):([^@/]+)@/g, "://$1:<redacted>@");
  });
}

function toResult(record: RunRecord, nextActions: CommandResult["nextActions"]): CommandResult {
  return {
    runId: record.id,
    status: record.status,
    operation: record.operation,
    cwd: record.cwd,
    redactedCommand: redactCommand(record.executable, record.args),
    exitCode: record.exitCode,
    durationMs: record.durationMs,
    outputs: record.outputs,
    diagnostics: record.diagnostics,
    streams: {
      stdout: {
        resourceUri: `nix://run/${record.id}/stdout`,
        bytes: record.stdoutBytes,
        lines: record.stdoutLines,
        previewTruncated: record.stdoutBytes > MAX_PREVIEW_BYTES,
      },
      stderr: {
        resourceUri: `nix://run/${record.id}/stderr`,
        bytes: record.stderrBytes,
        lines: record.stderrLines,
        previewTruncated: record.stderrBytes > MAX_PREVIEW_BYTES,
      },
    },
    summary: record.summary,
    nextActions: nextActions.map((action) => ({
      ...action,
      ...(action.arguments ? { arguments: Object.fromEntries(Object.entries(action.arguments).map(([name, value]) => [name, value === "<returned runId>" ? record.id : value])) } : {}),
    })),
  };
}

export function asToolResult(result: CommandResult, store: RunStore): {
  content: Array<{ type: "text"; text: string } | { type: "resource_link"; uri: string; name: string; mimeType: string }>;
  structuredContent: Record<string, unknown>;
  isError?: boolean;
} {
  const preview = [store.preview(result.runId, "stdout"), store.preview(result.runId, "stderr")].filter(Boolean).join("\n");
  const content: Array<{ type: "text"; text: string } | { type: "resource_link"; uri: string; name: string; mimeType: string }> = [
    { type: "text", text: `${result.summary}${preview ? `\n\n${preview}` : ""}` },
  ];
  for (const stream of ["stdout", "stderr"] as const) {
    const info = result.streams[stream];
    if (info.bytes > MAX_PREVIEW_BYTES) content.push({ type: "resource_link", uri: info.resourceUri, name: `${result.runId} ${stream}`, mimeType: "text/plain" });
  }
  return {
    content,
    structuredContent: { ...result },
    ...(result.status === "failed" || result.status === "denied" || result.status === "timed_out" ? { isError: true } : {}),
  };
}
