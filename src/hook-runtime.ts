import { spawnSync } from "node:child_process";
import { type ClaudeHookGroup, type ClaudeHookHandler, usesShell } from "./hooks.js";
import { warn } from "./log.js";
import { matcherHits } from "./tool-names.js";

export type HookStdinPayload = Record<string, unknown>;

export type HookRunResult = {
  exitCode: number;
  stdout: string;
  stderr: string;
  json?: HookJsonOutput;
  blocked: boolean;
  blockReason?: string;
  additionalContext?: string;
  updatedInput?: Record<string, unknown>;
  permissionDecision?: "allow" | "deny" | "ask";
  continue?: boolean;
  systemMessage?: string;
  timedOut: boolean;
  /** Set when the hook did not start, was killed or its output was cut, so there is no verdict to trust. */
  failure?: string;
};

export type HookJsonOutput = {
  continue?: boolean;
  decision?: string;
  reason?: string;
  systemMessage?: string;
  hookSpecificOutput?: {
    hookEventName?: string;
    permissionDecision?: string;
    permissionDecisionReason?: string;
    additionalContext?: string;
    updatedInput?: Record<string, unknown>;
    [key: string]: unknown;
  };
  [key: string]: unknown;
};

export function parseHookStdout(stdout: string): HookJsonOutput | undefined {
  const trimmed = stdout.trim();
  if (!trimmed) return undefined;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    return parsed as HookJsonOutput;
  } catch {
    const start = trimmed.indexOf("{");
    const end = trimmed.lastIndexOf("}");
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(trimmed.slice(start, end + 1)) as HookJsonOutput;
      } catch {
        return undefined;
      }
    }
    return undefined;
  }
}

export function interpretHookResult(exitCode: number, stdout: string, stderr: string): HookRunResult {
  const json = parseHookStdout(stdout);
  const specific = json?.hookSpecificOutput;
  const permissionRaw = specific?.permissionDecision ?? json?.decision;
  const permissionDecision =
    permissionRaw === "allow" || permissionRaw === "approve"
      ? "allow"
      : permissionRaw === "deny" || permissionRaw === "block"
        ? "deny"
        : permissionRaw === "ask"
          ? "ask"
          : undefined;
  const additionalContext =
    typeof specific?.additionalContext === "string"
      ? specific.additionalContext
      : typeof json?.additionalContext === "string"
        ? json.additionalContext
        : undefined;
  const updatedInput =
    specific?.updatedInput && typeof specific.updatedInput === "object"
      ? specific.updatedInput
      : undefined;
  const continueFlag = json?.continue;
  const exitBlocks = exitCode === 2;
  const jsonBlocks = permissionDecision === "deny" || json?.decision === "block";
  const continueBlocks = continueFlag === false;
  const blocked = exitBlocks || jsonBlocks || continueBlocks;
  const blockReason =
    specific?.permissionDecisionReason ??
    (typeof json?.reason === "string" ? json.reason : undefined) ??
    (stderr.trim() || undefined) ??
    (exitBlocks ? stdout.trim() || "hook exited with code 2" : undefined);

  return {
    exitCode,
    stdout,
    stderr,
    json,
    blocked,
    blockReason,
    additionalContext,
    updatedInput,
    permissionDecision,
    continue: continueFlag,
    systemMessage: typeof json?.systemMessage === "string" ? json.systemMessage : undefined,
    timedOut: false,
  };
}

export function matchingHandlers(
  groups: ClaudeHookGroup[] | undefined,
  claudeToolName?: string,
): ClaudeHookHandler[] {
  if (!groups) return [];
  const handlers: ClaudeHookHandler[] = [];
  for (const group of groups) {
    if (claudeToolName && !matcherHits(group.matcher, claudeToolName)) continue;
    if (!claudeToolName && group.matcher && group.matcher !== "*") continue;
    handlers.push(...group.hooks.filter((hook) => !hook.type || hook.type === "command"));
  }
  return handlers;
}

export type ExecEnv = {
  cwd: string;
  env: NodeJS.ProcessEnv;
};

/** Node's 1 MiB default kills a chatty hook before it can exit with a verdict. */
const MAX_OUTPUT_BYTES = 16 * 1024 * 1024;

const warnedFailures = new Set<string>();

function warnFailure(command: string, failure: string): void {
  const key = `${command}\0${failure}`;
  if (warnedFailures.has(key)) return;
  warnedFailures.add(key);
  warn(`hook "${command}" could not run: ${failure}`);
}

export function runHookCommand(
  hook: ClaudeHookHandler,
  stdin: HookStdinPayload,
  exec: ExecEnv,
): HookRunResult {
  const command = hook.command ?? "";
  const timeout = typeof hook.timeout === "number" && hook.timeout > 0 ? hook.timeout * 1000 : 30_000;
  const input = JSON.stringify(stdin);
  const shell = usesShell(hook);
  const spawned = spawnSync(command, shell ? [] : hook.args!.map(String), {
    cwd: exec.cwd,
    env: exec.env,
    encoding: "utf8",
    input,
    timeout,
    shell,
    maxBuffer: MAX_OUTPUT_BYTES,
    windowsHide: true,
  });
  const stdout = spawned.stdout ?? "";
  const stderr = spawned.stderr ?? "";
  const errorCode = (spawned.error as NodeJS.ErrnoException | undefined)?.code;
  const timedOut = errorCode === "ETIMEDOUT";
  const exitCode = spawned.status ?? (spawned.signal || spawned.error ? 1 : 0);
  const result = { ...interpretHookResult(exitCode, stdout, stderr), timedOut };
  // An error next to an exit status is only about stdin the hook did not read (EPIPE): the status stands.
  if (timedOut || (spawned.status !== null && errorCode !== "ENOBUFS")) return result;
  const failure =
    errorCode === "ENOBUFS"
      ? `more than ${MAX_OUTPUT_BYTES / 1024 / 1024} MiB of output`
      : (spawned.error?.message ?? `killed by ${spawned.signal}`);
  warnFailure(command, failure);
  return { ...result, failure };
}

export function runHookGroups(
  groups: ClaudeHookGroup[] | undefined,
  stdin: HookStdinPayload,
  exec: ExecEnv,
  claudeToolName?: string,
): HookRunResult[] {
  return matchingHandlers(groups, claudeToolName).map((hook) => runHookCommand(hook, stdin, exec));
}

export function firstBlock(results: HookRunResult[]): HookRunResult | undefined {
  return results.find((result) => result.blocked);
}

export function collectContext(results: HookRunResult[]): string[] {
  return results
    .map((result) => result.additionalContext)
    .filter((value): value is string => Boolean(value && value.trim()));
}
