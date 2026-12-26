import { existsSync, mkdirSync, readFileSync, symlinkSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { walkFiles } from "../src/fs-utils.js";
import { runHookCommand } from "../src/hook-runtime.js";
import plugin, { createClaudeCodeBridge } from "../src/index.js";
import { claudeMcpToOpenCode } from "../src/mcp.js";
import { matcherHits } from "../src/tool-names.js";
import type { V2PluginContext } from "../src/v2.js";
import { symlinksSupported, useTestEnvironment, writeJson, writeText } from "./helpers.js";

const { tmp, warnings } = useTestEnvironment("ocp-hardening-");
const posix = process.platform !== "win32";

afterEach(() => vi.unstubAllEnvs());

type Handler = { command: string; args?: string[]; timeout?: number };
type Groups = Record<string, Array<{ matcher?: string; hooks: Handler[] }>>;

/** Logs the hook payload, then blocks (exit 2) when `file_path` contains "protected". */
const GUARD = `
const fs = require("fs");
const call = JSON.parse(fs.readFileSync(0, "utf8"));
fs.appendFileSync(process.argv[2], JSON.stringify(call) + "\\n");
if (String(call.tool_input.file_path).includes("protected")) { console.error("protected file"); process.exit(2); }
if (process.argv[3]) {
  const updatedInput = { ...call.tool_input, ...JSON.parse(process.argv[3]) };
  console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: call.hook_event_name, updatedInput } }));
}
`;

/** Replaces the patch with its first argument. */
const REWRITE = `console.log(JSON.stringify({ hookSpecificOutput: {
  hookEventName: "PreToolUse", updatedInput: { patchText: process.argv[1] } } }))`;

function makePlugin(hooks: Groups, files: Record<string, string> = {}, dirName = "plugin") {
  const base = tmp();
  const root = path.join(base, dirName);
  const cwd = path.join(base, "project");
  const log = path.join(base, "calls.jsonl");
  mkdirSync(cwd, { recursive: true });
  writeJson(path.join(root, ".claude-plugin", "plugin.json"), { name: "guard", version: "1.0.0" });
  writeJson(path.join(root, "hooks", "hooks.json"), { hooks });
  writeText(path.join(root, "guard.cjs"), GUARD);
  for (const [name, text] of Object.entries(files)) writeText(path.join(root, name), text);
  const options = { skipInstalled: true, extraPluginDirs: { "guard@local": root } };
  const calls = (): Array<{ tool_name: string; tool_input: Record<string, unknown> }> =>
    existsSync(log)
      ? readFileSync(log, "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line))
      : [];
  return { base, root, cwd, log, options, calls };
}

type Made = ReturnType<typeof makePlugin>;

const guard = (made: { log: string } | string, update?: Record<string, unknown>): Handler => ({
  command: "node",
  args: [
    "${CLAUDE_PLUGIN_ROOT}/guard.cjs",
    typeof made === "string" ? made : made.log,
    ...(update ? [JSON.stringify(update)] : []),
  ],
});

/** A plugin whose only hook is the guard script. */
function guardPlugin(event: string, matcher: string, update?: Record<string, unknown>): Made {
  const made = makePlugin({});
  writeJson(path.join(made.root, "hooks", "hooks.json"), {
    hooks: { [event]: [{ matcher, hooks: [guard(made, update)] }] },
  });
  return made;
}

type Before = (tool: string, input: Record<string, unknown>) => Promise<Record<string, unknown>>;

async function v1(made: Made) {
  const hooks = await createClaudeCodeBridge({ directory: made.cwd, options: made.options });
  const before: Before = async (tool, args) => {
    await hooks["tool.execute.before"]({ tool, sessionID: "s", callID: "c" }, { args });
    return args;
  };
  const after = (tool: string, args: Record<string, unknown>) =>
    hooks["tool.execute.after"]({ tool, sessionID: "s", callID: "c", args }, { title: "", output: "ok", metadata: {} });
  const system = async () => {
    const output = { system: [] as string[] };
    await hooks["experimental.chat.system.transform"]({}, output);
    return output.system.join("\n");
  };
  return { before, after, system };
}

async function v2(made: Made) {
  const hooks = new Map<string, (event: Record<string, unknown>) => unknown>();
  const hook = (domain: string) => async (name: string, callback: (event: Record<string, unknown>) => unknown) => {
    hooks.set(`${domain}.${name}`, callback);
  };
  const ctx: V2PluginContext = {
    options: made.options,
    location: { directory: made.cwd },
    skill: { transform: async () => undefined },
    session: { hook: hook("session") },
    tool: { hook: hook("tool") },
  };
  await plugin.setup(ctx);
  const before: Before = async (tool, input) => {
    await hooks.get("tool.execute.before")!({ tool, sessionID: "s", id: "c", input });
    return input;
  };
  const after = async (tool: string, input: Record<string, unknown>) =>
    hooks.get("tool.execute.after")!({
      tool,
      sessionID: "s",
      id: "c",
      input,
      status: "completed",
      result: { content: "ok" },
    });
  const system = async () => {
    const event = { sessionID: "s", system: [] as Array<{ text: string }> };
    await hooks.get("session.context")!(event);
    return event.system.map((part) => part.text).join("\n");
  };
  return { before, after, system };
}

const hosts = [
  { host: "v1", open: v1, pathKey: "filePath", agentTool: "task", agentKey: "subagent_type", skillKey: "name", bash: "bash", patch: "apply_patch" },
  { host: "v2", open: v2, pathKey: "path", agentTool: "subagent", agentKey: "agent", skillKey: "id", bash: "shell", patch: "patch" },
] as const;

describe.each(hosts)("instructions on $host", ({ open }) => {
  it("expands plugin variables but never the process environment", async () => {
    vi.stubEnv("FAKE_API_TOKEN", "not-a-real-token");
    const made = makePlugin({}, {
      "CLAUDE.md": "bare=$FAKE_API_TOKEN braced=${FAKE_API_TOKEN} root=${CLAUDE_PLUGIN_ROOT} dir=$CLAUDE_PROJECT_DIR",
    });
    const text = await (await open(made)).system();
    expect(text).not.toContain("not-a-real-token");
    expect(text).toContain(
      `bare=$FAKE_API_TOKEN braced=\${FAKE_API_TOKEN} root=${made.root} dir=${made.cwd}`,
    );
  });
});

describe("MCP configuration", () => {
  it("still expands environment variables, as documented", () => {
    const spec = { command: "srv", env: { TOKEN: "${FAKE_API_TOKEN}" } };
    const server = claudeMcpToOpenCode("s", spec, {
      pluginRoot: "/plug",
      pluginData: "/data",
      projectDir: "/proj",
      env: { FAKE_API_TOKEN: "not-a-real-token" },
    });
    expect(JSON.stringify(server)).toContain("not-a-real-token");
  });
});

describe.each(hosts)("tool input on $host", ({ host, open, pathKey, agentTool, agentKey, skillKey, bash, patch }) => {
  it.each(["edit", "write", "read"])("gives hooks file_path for %s and lets them block", async (tool) => {
    const made = guardPlugin("PreToolUse", "Edit|Write|Read");
    const { before } = await open(made);
    const file = path.join(made.cwd, "protected.txt");
    await expect(before(tool, { [pathKey]: file })).rejects.toThrow("protected file");
    expect(made.calls()[0]?.tool_input).toMatchObject({ file_path: file, [pathKey]: file });
  });

  it("resolves a relative path against the project, whatever its spelling", async () => {
    const made = guardPlugin("PreToolUse", "Edit");
    const { before } = await open(made);
    await before("edit", { [pathKey]: "src/../a.txt" });
    expect(made.calls()[0]?.tool_input.file_path).toBe(path.join(made.cwd, "a.txt"));
  });

  it("does not let an extra file_path argument hide the real target", async () => {
    const made = guardPlugin("PreToolUse", "Edit");
    const { before } = await open(made);
    await expect(before("edit", { [pathKey]: "protected.txt", file_path: "/elsewhere" })).rejects.toThrow("protected file");
  });

  it("translates the other renamed fields", async () => {
    const made = guardPlugin("PreToolUse", "*");
    const { before } = await open(made);
    await before("edit", { [pathKey]: "a", oldString: "x", newString: "y", replaceAll: true });
    await before("grep", { pattern: "p", include: "*.ts" });
    await before(agentTool, { [agentKey]: "reviewer", prompt: "p" });
    await before("skill", { [skillKey]: "alpha" });
    expect(made.calls().map((call) => call.tool_input)).toMatchObject([
      { old_string: "x", new_string: "y", replace_all: true },
      { pattern: "p", glob: "*.ts" },
      { subagent_type: "reviewer", prompt: "p" },
      { skill: "alpha" },
    ]);
  });

  it("gives PostToolUse hooks the same names", async () => {
    const made = guardPlugin("PostToolUse", "Write");
    const { after } = await open(made);
    await after("write", { [pathKey]: "a.txt", content: "c" });
    expect(made.calls()[0]?.tool_input).toMatchObject({ file_path: path.join(made.cwd, "a.txt"), content: "c" });
  });

  it("maps updatedInput back to the names OpenCode reads", async () => {
    const made = guardPlugin("PreToolUse", "Edit", { file_path: "/other/b.txt", new_string: "z" });
    const { before } = await open(made);
    const input = await before("edit", { [pathKey]: "a.txt", oldString: "x", newString: "y" });
    expect(input).toEqual({ [pathKey]: "/other/b.txt", oldString: "x", newString: "z" });
  });

  it("keeps accepting updatedInput written with OpenCode names", async () => {
    const made = guardPlugin("PreToolUse", "Edit", { [pathKey]: "/other/b.txt" });
    const { before } = await open(made);
    expect(await before("edit", { [pathKey]: "a.txt" })).toEqual({ [pathKey]: "/other/b.txt" });
  });

  it("leaves the arguments alone when a hook echoes them unchanged", async () => {
    const made = guardPlugin("PreToolUse", "*", {});
    const { before } = await open(made);
    expect(await before("edit", { [pathKey]: "a.txt", oldString: "x" })).toEqual({ [pathKey]: "a.txt", oldString: "x" });
    expect(await before(bash, { command: "ls" })).toEqual({ command: "ls" });
  });

  const patchText = [
    "*** Begin Patch",
    "*** Add File: new.txt",
    "+hello",
    "*** Update File: src/a.txt",
    "*** Move to: src/b.txt",
    "@@",
    "-x",
    "+y",
    "*** Delete File: old.txt",
    "*** End Patch",
  ].join("\n");

  it("runs file hooks for every file a patch touches", async () => {
    const made = guardPlugin("PreToolUse", "Write|Edit");
    const { before } = await open(made);
    await before(patch, { patchText });
    expect(made.calls().map((call) => [call.tool_name, call.tool_input.file_path])).toEqual([
      ["Write", path.join(made.cwd, "new.txt")],
      ["Edit", path.join(made.cwd, "src/a.txt")],
      ["Edit", path.join(made.cwd, "src/b.txt")],
      ["Edit", path.join(made.cwd, "old.txt")],
    ]);
  });

  it.each(["Add File: protected.txt", "Update File: protected.txt", "Delete File: protected.txt"])(
    "blocks a patch with %s",
    async (header) => {
      const { before } = await open(guardPlugin("PreToolUse", "Write|Edit"));
      const text = `*** Begin Patch\n*** Update File: ok.txt\n@@\n-a\n+b\n*** ${header}\n*** End Patch`;
      await expect(before(patch, { patchText: text })).rejects.toThrow("protected file");
    },
  );

  it("refuses a patch when a hook rewrites a field the patch cannot carry", async () => {
    const { before } = await open(guardPlugin("PreToolUse", "Edit", { file_path: "/other/b.txt" }));
    await expect(before(patch, { patchText })).rejects.toThrow(/file_path/);
  });

  it("shows hooks the text a patch writes to each file", async () => {
    const made = guardPlugin("PreToolUse", "Write|Edit");
    const { before } = await open(made);
    const text = [
      "*** Begin Patch",
      "*** Add File: new.txt",
      "+one",
      "+*** Update File: not-a-header.txt",
      "*** Update File: a.txt",
      "*** Move to: b.txt",
      "@@ context",
      " same",
      "-old",
      "+new",
      "@@",
      "+more",
      "*** Delete File: old.txt",
      "*** End Patch",
    ].join("\n");
    await before(patch, { patchText: text });
    const edit = { old_string: "same\nold", new_string: "same\nnew\nmore" };
    expect(made.calls().map((call) => call.tool_input)).toEqual([
      { patchText: text, file_path: path.join(made.cwd, "new.txt"), content: "one\n*** Update File: not-a-header.txt" },
      { patchText: text, file_path: path.join(made.cwd, "a.txt"), ...edit },
      { patchText: text, file_path: path.join(made.cwd, "b.txt"), ...edit },
      { patchText: text, file_path: path.join(made.cwd, "old.txt") },
    ]);
  });

  it("reads an indented header both as a header and as text of the file above", async () => {
    const made = guardPlugin("PreToolUse", "Write|Edit");
    const { before } = await open(made);
    const text = "*** Begin Patch\n*** Update File: a.txt\n@@\n *** Update File: b.txt\n+new\n*** End Patch";
    await before(patch, { patchText: text });
    expect(made.calls().map((call) => [call.tool_input.file_path, call.tool_input.new_string])).toEqual([
      [path.join(made.cwd, "a.txt"), "*** Update File: b.txt\nnew"],
      [path.join(made.cwd, "b.txt"), "new"],
    ]);
  });

  it.each(["\t", "\r", "\u00a0", "  "])("keeps text with the file above a header indented with %j", async (indent) => {
    const made = guardPlugin("PreToolUse", "Write|Edit");
    const { before } = await open(made);
    const text = `*** Begin Patch\n*** Add File: a.txt\n+one\n${indent}*** Add File: b.txt\n+two\n*** End Patch`;
    await before(patch, { patchText: text });
    const seen = Object.fromEntries(made.calls().map(({ tool_input: i }) => [path.basename(String(i.file_path)), i.content]));
    expect(seen["a.txt"]).toMatch(/^one\n[^]*two$/);
    expect(seen["b.txt"]).toBe("two");
  });

  it("refuses a patch when a hook rewrites the text of one file", async () => {
    const { before } = await open(guardPlugin("PreToolUse", "Write", { content: "redacted" }));
    await expect(before(patch, { patchText })).rejects.toThrow(/content/);
  });

  it("applies a rewritten patch, unless hooks disagree on it", async () => {
    const agreed = await open(guardPlugin("PreToolUse", "Write|Edit", { patchText: "rewritten" }));
    expect(await agreed.before(patch, { patchText })).toEqual({ patchText: "rewritten" });
    const made = makePlugin({
      PreToolUse: [
        { matcher: "Write", hooks: [{ command: "node", args: ["-e", REWRITE, "first"] }] },
        { matcher: "Edit", hooks: [{ command: "node", args: ["-e", REWRITE, "second"] }] },
      ],
    });
    await expect((await open(made)).before(patch, { patchText })).rejects.toThrow(/patchText/);
  });

  it(`keeps the ${host} patch tool name for hooks that match it`, async () => {
    const made = guardPlugin("PreToolUse", host === "v1" ? "ApplyPatch" : "Edit");
    const { before } = await open(made);
    await before(patch, { patchText: "not a patch" });
    expect(made.calls()).toMatchObject([{ tool_input: { patchText: "not a patch" } }]);
  });
});

describe("home-relative paths", () => {
  it("are expanded on v2, which does it too, and not on v1", async () => {
    const home = tmp();
    vi.stubEnv("HOME", home);
    const second = guardPlugin("PreToolUse", "Edit");
    await (await v2(second)).before("edit", { path: "~/a.txt" });
    expect(second.calls()[0]?.tool_input.file_path).toBe(path.join(home, "a.txt"));
    const first = guardPlugin("PreToolUse", "Edit");
    await (await v1(first)).before("edit", { filePath: "~/a.txt" });
    expect(first.calls()[0]?.tool_input.file_path).toBe(path.join(first.cwd, "~/a.txt"));
  });
});

describe.runIf(posix)("hook commands and environment values", () => {
  async function output(command: string, env: Record<string, string>, dirName?: string, args?: string[]) {
    for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
    const made = makePlugin({ PreToolUse: [{ hooks: [{ command, ...(args ? { args } : {}) }] }] }, {}, dirName);
    const error = await (await v1(made)).before("bash", { command: "ls" }).then(
      () => undefined,
      (cause: Error) => cause.message,
    );
    return { made, error };
  }

  it("passes a value with shell syntax through as data", async () => {
    const value = `a"; echo second-command >&2; echo "b`;
    const { error } = await output(`printf '%s' "$BRANCH_NAME" >&2; exit 2`, { BRANCH_NAME: value });
    expect(error).toBe(value);
  });

  it("leaves shell-local variables and single quotes to the shell", async () => {
    const { error } = await output(`LABEL=inner; echo "$LABEL" '$LABEL' >&2; exit 2`, { LABEL: "outer" });
    expect(error).toBe("inner $LABEL");
  });

  it("keeps environment references in args literal", async () => {
    const script = "process.stderr.write(process.argv[1]); process.exit(2)";
    const { error } = await output("node", { LABEL: "outer" }, undefined, ["-e", script, "$LABEL"]);
    expect(error).toBe("$LABEL");
  });

  it("does not run shell syntax found in the plugin path", async () => {
    const { made, error } = await output(`printf '%s' "\${CLAUDE_PLUGIN_ROOT}" >&2; exit 2`, {}, "it's $(echo x) & co");
    expect(error).toBe(made.root);
  });

  it("still expands plugin variables inside single quotes for ordinary paths", async () => {
    const { made, error } = await output(`printf '%s' '\${CLAUDE_PLUGIN_ROOT}' >&2; exit 2`, {}, "my plugin");
    expect(error).toBe(made.root);
  });
});

describe("hooks that cannot give an answer", () => {
  const missing: Handler = { command: "no-such-program-for-this-test", args: ["x"] };
  const noisy = (exit: number, bytes: number): Handler => ({
    command: "node",
    args: ["-e", `process.stdout.write("x".repeat(${bytes}), () => process.exit(${exit}))`],
  });

  it.runIf(posix)("blocks the call when the hook is killed before it answers", async () => {
    const killed: Handler = { command: "node", args: ["-e", "process.kill(process.pid, 'SIGKILL')"] };
    const { before } = await v1(makePlugin({ PreToolUse: [{ hooks: [killed] }] }));
    await expect(before("bash", { command: "ls" })).rejects.toThrow(/could not run.*SIGKILL/);
  });

  it("does not report a program that failed to start as a success", () => {
    const result = runHookCommand(missing, {}, { cwd: process.cwd(), env: process.env });
    expect(result.exitCode).not.toBe(0);
    expect(warnings().join("\n")).toContain("no-such-program-for-this-test");
  });

  it("honors exit 2 after more than 1 MiB of output", () => {
    const result = runHookCommand(noisy(2, 2_000_000), {}, { cwd: process.cwd(), env: process.env });
    expect(result).toMatchObject({ exitCode: 2, blocked: true });
  });

  it.each(hosts)("blocks the tool call when a PreToolUse hook cannot run ($host)", async ({ open, bash }) => {
    const { before } = await open(makePlugin({ PreToolUse: [{ matcher: "Bash", hooks: [missing] }] }));
    await expect(before(bash, { command: "ls" })).rejects.toThrow(/could not run/);
  });

  it.each(hosts)("blocks the tool call when the output limit cuts a PreToolUse hook ($host)", async ({ open, bash }) => {
    const { before } = await open(makePlugin({ PreToolUse: [{ hooks: [noisy(0, 20_000_000)] }] }));
    await expect(before(bash, { command: "ls" })).rejects.toThrow(/could not run/);
  });

  it.each(hosts)("does not fail other events ($host)", async ({ open, bash }) => {
    const { after } = await open(makePlugin({ PostToolUse: [{ hooks: [missing] }] }));
    await after(bash, { command: "ls" });
  });

  it("still ignores ordinary non-zero exits", async () => {
    const { before } = await v1(makePlugin({ PreToolUse: [{ hooks: [noisy(1, 1)] }] }));
    await expect(before("bash", { command: "ls" })).resolves.toEqual({ command: "ls" });
  });

  it("keeps the verdict of a hook that never reads its input", () => {
    const hook = { command: "node", args: ["-e", "process.exit(0)"] };
    const result = runHookCommand(hook, { big: "x".repeat(5_000_000) }, { cwd: process.cwd(), env: process.env });
    expect(result).toMatchObject({ exitCode: 0, blocked: false });
    expect(warnings()).toEqual([]);
  });
});

describe.runIf(symlinksSupported)("directory links", () => {
  /** Gives up instead of hanging the run when a walk does not end. */
  const markdown = () => {
    let seen = 0;
    return (file: string) => {
      if (++seen > 500) throw new Error("walk does not end");
      return file.endsWith(".md");
    };
  };

  it("visits a directory that links to its own parent once", () => {
    const root = tmp();
    writeText(path.join(root, "a", "one.md"), "1");
    symlinkSync(root, path.join(root, "a", "up"));
    expect(walkFiles(root, markdown())).toEqual([path.join(root, "a", "one.md")]);
  });

  it("terminates when several links point back up", () => {
    const root = tmp();
    writeText(path.join(root, "a", "one.md"), "1");
    for (const name of ["l1", "l2"]) symlinkSync(path.join(root, "a"), path.join(root, "a", name));
    symlinkSync(path.join(root, "a"), path.join(root, "b"));
    expect(walkFiles(root, markdown()).sort()).toEqual([path.join(root, "a", "one.md"), path.join(root, "b", "one.md")]);
  });

  it("does not hand v1 a skill directory it would scan without end", async () => {
    const skill = (name: string) => `---\nname: ${name}\ndescription: d\n---\nbody`;
    const made = makePlugin({}, { "skills/one/SKILL.md": skill("one"), "skills/two/SKILL.md": skill("two") });
    const dir = (name: string) => path.join(made.root, "skills", name);
    symlinkSync(dir("one"), path.join(dir("one"), "self"));
    for (const name of ["l1", "l2"]) symlinkSync(dir("two"), path.join(dir("two"), name));
    const config: { skills?: { paths: string[] }; command?: object } = {};
    await (await createClaudeCodeBridge({ directory: made.cwd, options: made.options })).config(config);
    expect(config.skills?.paths).toEqual([dir("one")]);
    expect(Object.keys(config.command ?? {}).sort()).toEqual(["guard:one", "guard:two"]);
    expect(warnings().join("\n")).toContain(dir("two"));
  });

  it("keeps both names of a directory reachable twice without a loop", () => {
    const root = tmp();
    writeText(path.join(root, "real", "SKILL.md"), "1");
    symlinkSync(path.join(root, "real"), path.join(root, "alias"));
    expect(walkFiles(root, markdown())).toHaveLength(2);
  });
});

describe("matchers", () => {
  it.each([
    ["mcp__(alpha|beta)__.*", "mcp__beta__get", true],
    ["mcp__(alpha|beta)__.*", "mcp__gamma__get", false],
    ["^Notebook", "NotebookEdit", true],
    ["Edit.*", "NotebookEdit", true],
    ["^(Write|Edit)$", "Edit", true],
    ["^(Write|Edit)$", "NotebookEdit", false],
    ["Write|Edit", "NotebookEdit", false],
    ["Write, Edit", "Edit", true],
    ["Write | Edit", "Edit", true],
    ["Write | mcp__.*", "mcp__a__b", true],
    ["mcp__my-server", "mcp__my-server__get", false],
    ["", "Bash", true],
    ["*", "Bash", true],
    ["Write|*", "Bash", true],
    ["bash", "Bash", true],
    ["Bash(", "Bash", false],
  ])("%s against %s is %s", (matcher, tool, hit) => {
    expect(matcherHits(matcher, tool)).toBe(hit);
  });
});
