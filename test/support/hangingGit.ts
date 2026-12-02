import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

export interface HangingGit {
  env: Record<string, string>;
  /** The hung wrapper's pid, once a commit has landed. */
  pid(): number | undefined;
  cleanup(): void;
}

/**
 * A `git` whose `commit` lands and then hangs, so a test can act while the agent's turn is still
 * running with its work already committed. Every other git call runs the real binary.
 */
export function hangingGit(): HangingGit {
  const bin = mkdtempSync(path.join(tmpdir(), "crisol-hanging-git-"));
  const pidFile = path.join(bin, "hung.pid");
  const realGit = Bun.which("git")!;
  writeFileSync(
    path.join(bin, "git"),
    `#!/bin/sh\n"${realGit}" "$@" || exit $?\nfor arg in "$@"; do [ "$arg" = commit ] && { echo $$ > "${pidFile}"; exec sleep 300; }; done\nexit 0\n`,
  );
  chmodSync(path.join(bin, "git"), 0o755);
  return {
    env: { PATH: `${bin}:${process.env.PATH}` },
    pid: () => (existsSync(pidFile) ? Number(readFileSync(pidFile, "utf8").trim()) || undefined : undefined),
    cleanup: () => rmSync(bin, { recursive: true, force: true }),
  };
}

export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
