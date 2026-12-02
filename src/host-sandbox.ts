import type { ExecResult, Sandbox, StopResult } from "./docker";

/**
 * What a tool needs to run at all. The rest of the host's environment stays out of the agent's
 * reach, as it does in a container: a CI runner's job env can hold credentials the agent must
 * never see.
 */
const PASSED_HOST_ENV = ["PATH", "HOME", "USER", "LOGNAME", "SHELL", "LANG", "TERM", "TMPDIR", "TZ"];

export interface StartHostSandboxOptions {
  cwd: string;
  /** Visible in `ps`, so never a secret. */
  env: Record<string, string>;
  secretEnvNames?: readonly string[];
  secretEnv?: Record<string, string>;
}

function hostEnv(options: StartHostSandboxOptions): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (value !== undefined && (PASSED_HOST_ENV.includes(name) || name.startsWith("LC_"))) env[name] = value;
  }
  Object.assign(env, options.env);
  for (const name of options.secretEnvNames ?? []) {
    const value = options.secretEnv?.[name] ?? process.env[name];
    if (value !== undefined) env[name] = value;
  }
  return env;
}

/**
 * The Sandbox of a Run with no container: each command is a process of this host in the Clone,
 * as the user that started Crisol, on the host's network. Isolation is only the Clone itself,
 * so it suits a host that is thrown away after the Run.
 */
export function startHostSandbox(options: StartHostSandboxOptions): Sandbox {
  const env = hostEnv(options);
  const running = new Set<Bun.Subprocess>();
  let stopped = false;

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
      running.add(proc);
      try {
        const [stdout, stderr, exitCode] = await Promise.all([
          new Response(proc.stdout).text(),
          new Response(proc.stderr).text(),
          proc.exited,
        ]);
        return { exitCode, stdout, stderr };
      } finally {
        running.delete(proc);
      }
    },
    async stop(): Promise<StopResult> {
      stopped = true;
      // The group, so what a command spawned goes with it. A process that starts its own session
      // escapes this; only a container would hold it.
      for (const proc of running) {
        try {
          process.kill(-proc.pid, "SIGKILL");
        } catch {
          try {
            proc.kill("SIGKILL");
          } catch {}
        }
      }
      return { ok: true, stderr: "" };
    },
  };
}
