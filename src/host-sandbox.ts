import { readFileSync, rmSync, writeFileSync } from "node:fs";
import type { ExecResult, Sandbox, StopResult } from "./docker";

/**
 * Where a host's toolchains live. On a CI runner they sit under paths only these name, so a Gate
 * that cannot read them fails for want of a compiler, not for the work. None of them holds a
 * credential.
 */
export const TOOLCHAIN_HOST_ENV: readonly string[] = [
  "CI",
  "XDG_CONFIG_HOME",
  "XDG_CACHE_HOME",
  "XDG_DATA_HOME",
  "CARGO_HOME",
  "RUSTUP_HOME",
  "GOROOT",
  "GOPATH",
  "GOMODCACHE",
  "GOCACHE",
  "JAVA_HOME",
  "ANDROID_HOME",
  "ANDROID_SDK_ROOT",
  "NVM_DIR",
  "BUN_INSTALL",
  "PNPM_HOME",
  "DENO_DIR",
  "PYENV_ROOT",
  "PIPX_HOME",
  "GEM_HOME",
];

/**
 * What a tool needs to run at all. The rest of the host's environment stays out of the agent's
 * reach, as it does in a container: a CI runner's job env can hold credentials the agent must
 * never see.
 */
const PASSED_HOST_ENV = ["PATH", "HOME", "USER", "LOGNAME", "SHELL", "LANG", "TERM", "TMPDIR", "TZ", ...TOOLCHAIN_HOST_ENV];

/** How long output may still arrive after a command exits; a child it left holding the pipe never closes it. */
const DRAIN_AFTER_EXIT_MS = 200;

export interface StartHostSandboxOptions {
  cwd: string;
  /** Visible in `ps`, so never a secret. */
  env: Record<string, string>;
  /** Read from this process's env, as a container's bare `-e NAME` reads docker's. */
  secretEnvNames?: readonly string[];
  /** Where the live process groups are kept, for `crisol recover` to end them if Crisol dies first. */
  groupsFile?: string;
}

function hostEnv(options: StartHostSandboxOptions): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (value !== undefined && (PASSED_HOST_ENV.includes(name) || name.startsWith("LC_"))) env[name] = value;
  }
  Object.assign(env, options.env);
  for (const name of options.secretEnvNames ?? []) {
    const value = process.env[name];
    if (value !== undefined) env[name] = value;
  }
  return env;
}

async function readUntilExit(stream: ReadableStream<Uint8Array>, exited: Promise<number>): Promise<string> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let ended = false;
  const drained = (async () => {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        ended = true;
        return;
      }
      chunks.push(value);
    }
  })();
  await exited;
  await Promise.race([drained, Bun.sleep(DRAIN_AFTER_EXIT_MS)]);
  if (!ended) await reader.cancel().catch(() => {});
  return Buffer.concat(chunks).toString("utf8");
}

function groupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * The Sandbox of a Run with no container: each command is a process of this host in the Clone,
 * as the user that started Crisol, on the host's network. Isolation is only the Clone itself,
 * so it suits a host that is thrown away after the Run.
 */
export function startHostSandbox(options: StartHostSandboxOptions): Sandbox {
  const env = hostEnv(options);
  // Kept past the command's own exit, as a container keeps what `docker exec` left running until
  // it is removed: only `reap` and `stop` end a command's children.
  const groups = new Map<number, Bun.Subprocess>();
  let stopped = false;
  // Best-effort: losing the record costs only a recover that cannot end what a dead Run left.
  const recordGroups = (): void => {
    if (options.groupsFile === undefined) return;
    try {
      if (groups.size === 0) rmSync(options.groupsFile, { force: true });
      else writeFileSync(options.groupsFile, JSON.stringify([...groups.keys()]));
    } catch {}
  };

  // A process that starts its own session escapes its group; only a container would hold it.
  const killGroups = (): void => {
    for (const [pgid, proc] of groups) {
      try {
        process.kill(-pgid, "SIGKILL");
      } catch {
        try {
          proc.kill("SIGKILL");
        } catch {}
      }
    }
    groups.clear();
    recordGroups();
  };

  return {
    host: true,
    containerId: "host",
    mounts: [],
    async exec(cmd: string[], stdin?: string): Promise<ExecResult> {
      if (stopped) return { exitCode: -1, stdout: "", stderr: "the host Sandbox was stopped" };
      let proc: Bun.Subprocess<"pipe" | "ignore", "pipe", "pipe">;
      try {
        // Its own session, as a container's `docker exec` is: a Ctrl+C aimed at Crisol's process
        // group must not kill a command whose teardown Crisol decides.
        proc = Bun.spawn(cmd, {
          cwd: options.cwd,
          env,
          stdin: stdin === undefined ? "ignore" : new Blob([stdin]),
          stdout: "pipe",
          stderr: "pipe",
          detached: true,
        }) as typeof proc;
      } catch (error) {
        return { exitCode: -1, stdout: "", stderr: error instanceof Error ? error.message : String(error) };
      }
      groups.set(proc.pid, proc);
      recordGroups();
      try {
        const [stdout, stderr, exitCode] = await Promise.all([
          readUntilExit(proc.stdout, proc.exited),
          readUntilExit(proc.stderr, proc.exited),
          proc.exited,
        ]);
        return { exitCode, stdout, stderr };
      } finally {
        // An empty group's id can be reused by an unrelated process, which `stop` must never signal.
        if (!groupAlive(proc.pid)) {
          groups.delete(proc.pid);
          recordGroups();
        }
      }
    },
    async reap(): Promise<void> {
      killGroups();
    },
    async stop(): Promise<StopResult> {
      stopped = true;
      killGroups();
      return { ok: true, stderr: "" };
    },
  };
}

/**
 * Ends the groups a dead Run's host Sandbox recorded. A group id can be reused once its last process
 * exits, so only a group still alive is signalled, and the record is dropped once read.
 */
export function killRecordedGroups(groupsFile: string): number[] {
  let pgids: unknown;
  try {
    pgids = JSON.parse(readFileSync(groupsFile, "utf8"));
  } catch {
    return [];
  }
  const killed: number[] = [];
  for (const pgid of Array.isArray(pgids) ? pgids : []) {
    if (!Number.isInteger(pgid) || pgid <= 1 || !groupAlive(pgid)) continue;
    try {
      process.kill(-pgid, "SIGKILL");
      killed.push(pgid);
    } catch {}
  }
  rmSync(groupsFile, { force: true });
  return killed;
}
