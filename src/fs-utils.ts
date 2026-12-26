import fs from "node:fs";
import path from "node:path";

export class JsonParseError extends Error {
  readonly filePath: string;

  constructor(filePath: string, cause: unknown) {
    super(`malformed JSON: ${filePath}`);
    this.name = "JsonParseError";
    this.filePath = filePath;
    this.cause = cause;
  }
}

export function readJsonFile<T>(filePath: string): T | undefined {
  if (!fs.existsSync(filePath)) return undefined;
  const raw = fs.readFileSync(filePath, "utf8");
  const trimmed = raw.replace(/^\uFEFF/, "").trim();
  if (!trimmed) return undefined;
  try {
    return JSON.parse(trimmed) as T;
  } catch (cause) {
    throw new JsonParseError(filePath, cause);
  }
}

export function writeJsonFile(filePath: string, value: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

export function isDirectory(filePath: string): boolean {
  try {
    return fs.statSync(filePath).isDirectory();
  } catch {
    return false;
  }
}

export function isFile(filePath: string): boolean {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

export function listDir(filePath: string): string[] {
  if (!isDirectory(filePath)) return [];
  return fs.readdirSync(filePath);
}

/**
 * Files under `root`, following links. A link back to a directory it sits in is skipped;
 * a directory reachable under two names without such a loop is listed under both.
 */
export function walkFiles(
  root: string,
  predicate: (filePath: string) => boolean,
  onLoop?: (dir: string) => void,
): string[] {
  const out: string[] = [];
  if (!isDirectory(root)) return out;
  const stack: Array<{ current: string; above: readonly string[] }> = [{ current: root, above: [] }];
  while (stack.length > 0) {
    const { current, above } = stack.pop()!;
    const real = fs.realpathSync(current);
    if (above.includes(real)) {
      onLoop?.(current);
      continue;
    }
    const chain = [...above, real];
    for (const name of fs.readdirSync(current)) {
      const next = path.join(current, name);
      let stat;
      try {
        stat = fs.statSync(next);
      } catch {
        continue;
      }
      if (stat.isDirectory()) stack.push({ current: next, above: chain });
      else if (stat.isFile() && predicate(next)) out.push(next);
    }
  }
  return out;
}

/**
 * Whether a walk that follows links without looking for loops would not end in practice.
 * One looping link only repeats the tree until the system refuses the path (some 32
 * levels); with two, the number of paths doubles at every level.
 */
export function hasEndlessLinks(root: string): boolean {
  let loops = 0;
  walkFiles(root, () => false, () => loops++);
  return loops > 1;
}
