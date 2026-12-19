import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";

/**
 * Review time spent in a PR's Pi sessions, read from their session files: Pi Review's own
 * terminals for the PR and Pi runs elsewhere (e.g. Herdr) whose working directory is the PR's
 * checkout. Only the reviewer's turns count as activity; an agent working on its own does not.
 */
export type PrSessionTurns = { prKey: string; turns: string[] };

/** Where one PR's session files live; `dirs` may not exist. */
export type PrSessionDirs = { prKey: string; dirs: string[] };

/** Pi's default per-cwd session directory name (`~/.pi/agent/sessions/<name>`), e.g. `--Users-me-repo--`. */
export function piSessionDirName(cwd: string): string {
  return `--${cwd.replace(/^[/\\]+/, "").replace(/[/\\:]/g, "-")}--`;
}

/**
 * Timestamps of the user's own messages in a Pi session JSONL file (torn lines are skipped). A forked
 * session (header `parentSession`, e.g. a review pass opened in Pi) copies its source's entries with
 * their original times; only messages from after the fork are the reviewer's.
 */
export function userTurnTimes(jsonl: string): string[] {
  const turns: string[] = [];
  let forkedAt: string | null = null;
  for (const line of jsonl.split("\n")) {
    if (forkedAt == null && line.includes('"parentSession"')) {
      try {
        const header = JSON.parse(line) as { type?: unknown; timestamp?: unknown; parentSession?: unknown };
        if (header.type === "session" && typeof header.parentSession === "string" && typeof header.timestamp === "string") forkedAt = header.timestamp;
      } catch {
        // Not a header.
      }
    }
    if (!line.includes('"user"')) continue;
    try {
      const entry = JSON.parse(line) as { type?: unknown; timestamp?: unknown; message?: { role?: unknown } };
      if (entry.type === "message" && entry.message?.role === "user" && typeof entry.timestamp === "string" && (forkedAt == null || entry.timestamp >= forkedAt)) turns.push(entry.timestamp);
    } catch {
      // A torn final line from a live session must not hide its earlier turns.
    }
  }
  return turns;
}

async function sessionFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  const nested = await Promise.all(entries.map(async (entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sessionFiles(path);
    return entry.isFile() && entry.name.endsWith(".jsonl") ? [path] : [];
  }));
  return nested.flat();
}

/** Reads each PR's session files, skipping files untouched since `since` and re-reading only changed ones. */
export function createPiSessionActivity(listDirs: () => Promise<PrSessionDirs[]>) {
  const cache = new Map<string, { mtimeMs: number; size: number; turns: string[] }>();
  return async function listSessionTurns(since: string | null): Promise<PrSessionTurns[]> {
    const sinceMs = since == null ? 0 : Date.parse(since);
    const turnsIn = async (file: string): Promise<string[]> => {
      const info = await stat(file).catch(() => null);
      if (info == null || info.mtimeMs < sinceMs) return [];
      let cached = cache.get(file);
      if (cached == null || cached.mtimeMs !== info.mtimeMs || cached.size !== info.size) {
        cached = { mtimeMs: info.mtimeMs, size: info.size, turns: userTurnTimes(await readFile(file, "utf8").catch(() => "")) };
        cache.set(file, cached);
      }
      return cached.turns;
    };
    const perPr = await Promise.all((await listDirs()).map(async ({ prKey, dirs }) => {
      const files = (await Promise.all(dirs.map(sessionFiles))).flat();
      return { prKey, turns: (await Promise.all(files.map(turnsIn))).flat() };
    }));
    return perPr.filter(({ turns }) => turns.length > 0);
  };
}
