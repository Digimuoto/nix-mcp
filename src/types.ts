import { z } from "zod/v4";

export const RunStatusSchema = z.enum([
  "succeeded",
  "failed",
  "cancelled",
  "timed_out",
  "denied",
]);

export const DiagnosticSchema = z.object({
  severity: z.enum(["error", "warning", "info"]),
  phase: z.string().optional(),
  code: z.string().optional(),
  message: z.string(),
  location: z.string().optional(),
  drvPath: z.string().optional(),
});

export const StreamInfoSchema = z.object({
  resourceUri: z.string(),
  bytes: z.number().int().nonnegative(),
  lines: z.number().int().nonnegative(),
  previewTruncated: z.boolean(),
});

export const NextActionSchema = z.object({
  tool: z.string(),
  reason: z.string(),
  arguments: z.record(z.string(), z.unknown()).optional(),
});

export const CommandResultSchema = z.object({
  runId: z.string(),
  status: RunStatusSchema,
  operation: z.string(),
  cwd: z.string(),
  redactedCommand: z.string(),
  exitCode: z.number().int().nullable(),
  durationMs: z.number().int().nonnegative(),
  outputs: z.array(z.string()),
  diagnostics: z.array(DiagnosticSchema),
  streams: z.object({
    stdout: StreamInfoSchema,
    stderr: StreamInfoSchema,
  }),
  summary: z.string(),
  nextActions: z.array(NextActionSchema),
});

export type RunStatus = z.infer<typeof RunStatusSchema>;
export type Diagnostic = z.infer<typeof DiagnosticSchema>;
export type CommandResult = z.infer<typeof CommandResultSchema>;

export type Effect =
  | "workspace.read"
  | "workspace.write"
  | "process.exec"
  | "network"
  | "store.write"
  | "store.delete"
  | "store.sign"
  | "profile.write"
  | "remote.activate"
  | "remote.provision"
  | "secret";

export type PolicyLevel = "safe" | "developer" | "operator" | "v1-compat";

export interface ToolManual {
  purpose: string;
  triggers: string[];
  negativeTriggers: string[];
  examples: Array<{ prompt: string; arguments: Record<string, unknown> }>;
  operationalOrder: string[];
  failureModes: string[];
  policyNotes: string[];
}

export interface OperationOption {
  arity: number;
  description: string;
  labels?: string[];
}

export type OperationAvailability =
  | "executable"
  | "policy-disabled"
  | "unsupported-interactive"
  | "unavailable";

export interface OperationSpec {
  id: string;
  command: string[];
  description: string;
  category: string;
  effects: Effect[];
  availability: OperationAvailability;
  options: Record<string, OperationOption>;
  positionalLabel?: string;
  source: "runtime" | "snapshot" | "curated";
}

export interface RunRecord {
  id: string;
  operation: string;
  executable: string;
  args: string[];
  cwd: string;
  startedAt: string;
  finishedAt?: string;
  status: RunStatus;
  exitCode: number | null;
  durationMs: number;
  stdoutPath: string;
  stderrPath: string;
  stdoutBytes: number;
  stderrBytes: number;
  stdoutLines: number;
  stderrLines: number;
  diagnostics: Diagnostic[];
  outputs: string[];
  summary: string;
}

export interface ExecutionRequest {
  operation: string;
  executable?: string;
  args: string[];
  cwd?: string;
  timeoutSeconds?: number;
  heavy?: boolean;
  effects?: Effect[];
  nextActions?: CommandResult["nextActions"];
}

export interface ToolContext {
  signal: AbortSignal;
  progressToken?: string | number;
  sendProgress?: (progress: number, total: number | undefined, message: string) => Promise<void>;
  sendLog?: (level: "debug" | "info" | "notice" | "warning" | "error", data: unknown) => Promise<void>;
}
