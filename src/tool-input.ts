import path from "node:path";
import type { HookRunResult } from "./hook-runtime.js";
import { firstBlock } from "./hook-runtime.js";

export type Host = "v1" | "v2";
export type ToolPlace = { cwd: string; home: string };
export type HookToolCall = { name: string; input: Record<string, unknown> };

const FILE_PATH = "file_path";

const editFields = { old_string: "oldString", new_string: "newString", replace_all: "replaceAll" };

/** Claude Code field name → OpenCode field name, per OpenCode tool id. Fields absent here have the same name. */
const FIELDS: Record<Host, Record<string, Record<string, string>>> = {
  v1: {
    read: { [FILE_PATH]: "filePath" },
    write: { [FILE_PATH]: "filePath" },
    edit: { [FILE_PATH]: "filePath", ...editFields },
    grep: { glob: "include" },
    skill: { skill: "name" },
  },
  v2: {
    read: { [FILE_PATH]: "path" },
    write: { [FILE_PATH]: "path" },
    edit: { [FILE_PATH]: "path", ...editFields },
    grep: { glob: "include" },
    skill: { skill: "id" },
    subagent: { subagent_type: "agent" },
    shell: { run_in_background: "background" },
  },
};

const PATCH_TOOL: Record<Host, string> = { v1: "apply_patch", v2: "patch" };

function fieldsOf(host: Host, tool: string): Record<string, string> {
  return Object.hasOwn(FIELDS[host], tool) ? FIELDS[host][tool]! : {};
}

/** The absolute path OpenCode will open: V2 expands a leading `~/`, V1 does not. */
function resolveFile(host: Host, file: string, place: ToolPlace): string {
  if (host === "v2") {
    if (file === "~") return place.home;
    if (file.startsWith("~/") || (process.platform === "win32" && file.startsWith("~\\"))) {
      return path.join(place.home, file.slice(2));
    }
  }
  return path.resolve(place.cwd, file);
}

/** Every file named by a patch, with the Claude tool that would make the same change. */
function patchedFiles(patchText: string): Array<{ name: string; file: string }> {
  const files: Array<{ name: string; file: string }> = [];
  for (const line of patchText.split("\n")) {
    const header = /^\*\*\* (Add File|Update File|Delete File|Move to):(.*)$/s.exec(line.trim());
    const file = header?.[2]?.trim();
    if (file) files.push({ name: header![1] === "Add File" ? "Write" : "Edit", file });
  }
  return files;
}

/**
 * The calls Claude Code hooks should see for one OpenCode tool call. Claude field
 * names are added next to the OpenCode ones, so hooks written for either work.
 *
 * A patch is one OpenCode call that edits several files. Claude has no such tool,
 * so its hooks get one `Write` / `Edit` call per file.
 */
export function hookToolCalls(
  host: Host,
  tool: string,
  claudeName: string,
  input: Record<string, unknown>,
  place: ToolPlace,
): HookToolCall[] {
  if (tool === PATCH_TOOL[host] && typeof input.patchText === "string") {
    const files = patchedFiles(input.patchText).map(({ name, file }) => ({
      name,
      input: { ...input, [FILE_PATH]: resolveFile(host, file, place) },
    }));
    const whole = { name: claudeName, input };
    if (files.length === 0) return [whole];
    // `Edit` is already covered file by file; any other name (`ApplyPatch`) keeps its own call.
    return claudeName === "Edit" ? files : [whole, ...files];
  }
  const view = { ...input };
  for (const [claude, native] of Object.entries(fieldsOf(host, tool))) {
    if (input[native] === undefined) continue;
    view[claude] = input[native];
  }
  // Also covers a call that arrives with the Claude name only.
  if (FILE_PATH in fieldsOf(host, tool) && typeof view[FILE_PATH] === "string") {
    view[FILE_PATH] = resolveFile(host, view[FILE_PATH], place);
  }
  return [{ name: claudeName, input: view }];
}

function same(a: unknown, b: unknown): boolean {
  return a === b || JSON.stringify(a) === JSON.stringify(b);
}

/**
 * Applies a hook's `updatedInput` to the OpenCode arguments, in place. Only fields the
 * hook changed count: hooks usually echo the whole input back. When both spellings of
 * a field changed, the Claude one wins.
 */
function applyUpdatedInput(
  host: Host,
  tool: string,
  args: Record<string, unknown>,
  call: HookToolCall,
  updated: Record<string, unknown>,
): void {
  const fields = fieldsOf(host, tool);
  const changed = Object.entries(updated).filter(([key, value]) => !same(value, call.input[key]));
  for (const [key, value] of changed) {
    if (tool === PATCH_TOOL[host] && key === FILE_PATH) {
      throw new Error(`PreToolUse hook changed ${FILE_PATH}, which the ${tool} tool cannot apply`);
    }
    if (!Object.hasOwn(fields, key)) args[key] = value;
  }
  for (const [key, value] of changed) {
    if (Object.hasOwn(fields, key)) args[fields[key]!] = value;
  }
}

/**
 * Runs PreToolUse hooks for a tool call. Throws when the call must not go ahead: a hook
 * said so, or a hook gave no answer at all (timed out or could not run).
 */
export function enforcePreToolUse(
  host: Host,
  tool: string,
  claudeName: string,
  args: Record<string, unknown>,
  place: ToolPlace,
  run: (call: HookToolCall) => HookRunResult[],
): void {
  const outcomes = hookToolCalls(host, tool, claudeName, args, place).map((call) => ({ call, results: run(call) }));
  const results = outcomes.flatMap((outcome) => outcome.results);
  if (results.some((result) => result.timedOut)) {
    throw new Error(`PreToolUse hook timed out (fail-closed) for ${claudeName}`);
  }
  const blocked = firstBlock(results);
  if (blocked) throw new Error(blocked.blockReason ?? `Blocked by PreToolUse hook (${claudeName})`);
  const failed = results.find((result) => result.failure);
  if (failed) throw new Error(`PreToolUse hook could not run (fail-closed) for ${claudeName}: ${failed.failure}`);
  for (const { call, results: own } of outcomes) {
    for (const { updatedInput } of own) {
      if (updatedInput) applyUpdatedInput(host, tool, args, call, updatedInput);
    }
  }
}
