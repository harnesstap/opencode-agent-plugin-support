const VAR = /\$\{([A-Za-z_][A-Za-z0-9_.]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g;

export type ExpandContext = {
  pluginRoot: string;
  pluginData: string;
  projectDir: string;
  env: NodeJS.ProcessEnv;
  userConfig?: Record<string, string | number | boolean | undefined>;
  /** Also expand the Agent Plugins names `PLUGIN_ROOT` / `PLUGIN_DATA` (Agent Plugins-format plugins). */
  pluginVars?: boolean;
};

function pluginVar(name: string, ctx: ExpandContext): string | undefined {
  if (name === "CLAUDE_PLUGIN_ROOT") return ctx.pluginRoot;
  if (name === "CLAUDE_PLUGIN_DATA") return ctx.pluginData;
  if (name === "CLAUDE_PROJECT_DIR") return ctx.projectDir;
  if (ctx.pluginVars && name === "PLUGIN_ROOT") return ctx.pluginRoot;
  if (ctx.pluginVars && name === "PLUGIN_DATA") return ctx.pluginData;
  if (name.startsWith("user_config.")) {
    const key = name.slice("user_config.".length);
    const found = ctx.userConfig?.[key];
    return found === undefined || found === null ? "" : String(found);
  }
  return undefined;
}

function replaceVars(value: string, lookup: (name: string) => string | undefined): string {
  return value.replace(VAR, (full, braced?: string, bare?: string) => lookup(braced ?? bare ?? "") ?? full);
}

/** Expands plugin variables only. For text that leaves the machine, such as instructions sent to the model. */
export function expandPluginVars(value: string, ctx: ExpandContext): string {
  return replaceVars(value, (name) => pluginVar(name, ctx));
}

/** No character here means anything to a POSIX shell, quoted or not (a space splits words, as it would anyway). */
const PLAIN_IN_SHELL = /^[\p{L}\p{N} _@%+=:,./-]*$/u;

/**
 * Expands plugin variables in a command line a shell will parse. A value with shell
 * syntax in it stays a reference, which the shell reads from the hook's environment
 * as plain data. cmd.exe does not know `${NAME}`, so Windows always gets the value.
 */
export function expandShellCommand(value: string, ctx: ExpandContext): string {
  return replaceVars(value, (name) => {
    const found = pluginVar(name, ctx);
    if (found === undefined || process.platform === "win32" || PLAIN_IN_SHELL.test(found)) return found;
    return undefined;
  });
}

/** Expands plugin variables, then the process environment. Used for MCP server settings. */
export function expandString(value: string, ctx: ExpandContext): string {
  return replaceVars(value, (name) => pluginVar(name, ctx) ?? ctx.env[name]);
}

export function expandDeep<T>(value: T, ctx: ExpandContext): T {
  if (typeof value === "string") return expandString(value, ctx) as T;
  if (Array.isArray(value)) return value.map((item) => expandDeep(item, ctx)) as T;
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
      out[key] = expandDeep(nested, ctx);
    }
    return out as T;
  }
  return value;
}
