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

type PatchedFile = { name: string; file: string; before: string[]; after: string[] };

/**
 * Every file named by a patch, with the Claude tool that would make the same change and
 * the text removed and added. An indented header can be a header or a context line,
 * depending on the host's parser, so it counts as both: hooks must not miss a file.
 */
function patchedFiles(patchText: string): PatchedFile[] {
  const files: PatchedFile[] = [];
  /** The files the next body lines belong to: two for a moved file. */
  let open: PatchedFile[] = [];
  for (const line of patchText.split("\n")) {
    const header = /^\*\*\* (Add File|Update File|Delete File|Move to):(.*)$/s.exec(line.trim());
    const file = header?.[2]?.trim();
    const text = line.slice(1);
    for (const { before, after } of open) {
      if (line.startsWith(" ") || line.startsWith("-")) before.push(text);
      if (line.startsWith(" ") || line.startsWith("+")) after.push(text);
    }
    if (!file) continue;
    const next = { name: header![1] === "Add File" ? "Write" : "Edit", file, before: [], after: [] };
    files.push(next);
    open = header![1] === "Move to" || !line.startsWith("*** ") ? [...open, next] : [next];
  }
  return files;
}

function patchedText({ name, before, after }: PatchedFile): Record<string, string> {
  if (name === "Write") return { content: after.join("\n") };
  if (before.length === 0 && after.length === 0) return {};
  return { old_string: before.join("\n"), new_string: after.join("\n") };
}

/**
 * The calls Claude Code hooks should see for one OpenCode tool call. Claude field
 * names are added next to the OpenCode ones, so hooks written for either work.
 *
 * A patch is one OpenCode call that edits several files. Claude has no such tool,
 * so its hooks get one `Write` / `Edit` call per file, with the text of all its hunks.
 */
export function hookToolCalls(
  host: Host,
  tool: string,
  claudeName: string,
  input: Record<string, unknown>,
  place: ToolPlace,
): HookToolCall[] {
  if (tool === PATCH_TOOL[host] && typeof input.patchText === "string") {
    const files = patchedFiles(input.patchText).map((patched) => ({
      name: patched.name,
      input: { ...input, [FILE_PATH]: resolveFile(host, patched.file, place), ...patchedText(patched) },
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
    if (!Object.hasOwn(fields, key)) args[key] = value;
  }
  for (const [key, value] of changed) {
    if (Object.hasOwn(fields, key)) args[fields[key]!] = value;
  }
}

/**
 * Applies `updatedInput` from the hooks of one patch. A patch has a single argument, so a
 * hook can only replace it whole. Throws rather than drop a change, for example when hooks
 * for two files each return their own version of the patch.
 */
function applyUpdatedPatch(
  tool: string,
  args: Record<string, unknown>,
  updates: Array<{ call: HookToolCall; updated: Record<string, unknown> }>,
): void {
  const patches = new Set<unknown>();
  for (const { call, updated } of updates) {
    for (const [key, value] of Object.entries(updated)) {
      if (same(value, call.input[key])) continue;
      if (key !== "patchText") throw new Error(`PreToolUse hook changed ${key}, which the ${tool} tool cannot apply`);
      patches.add(value);
    }
  }
  if (patches.size > 1) throw new Error(`PreToolUse hooks returned different patchText values for one ${tool} call`);
  for (const patch of patches) args.patchText = patch;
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
  const updates = outcomes.flatMap(({ call, results: own }) =>
    own.flatMap(({ updatedInput }) => (updatedInput ? [{ call, updated: updatedInput }] : [])),
  );
  if (tool === PATCH_TOOL[host]) return applyUpdatedPatch(tool, args, updates);
  for (const { call, updated } of updates) applyUpdatedInput(host, tool, args, call, updated);
}
