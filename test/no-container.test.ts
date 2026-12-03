import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Adapter } from "../src/adapter";
import { TOOLCHAIN_HOST_ENV, startHostSandbox } from "../src/host-sandbox";
import { runRepoPath } from "../src/paths";
import { run } from "../src/run";
import { createTempHome } from "./support/crisolHome";
import { commitFiles, createFixtureRepo } from "./support/fixtureRepo";
import { commitSubjects, onlyRunId, readLog } from "./support/runState";
import { runCli } from "./support/cli";
import { wrapTools } from "./support/wrappedTools";

const DOCKER_SUBCOMMANDS = ["info", "run", "ps", "rm", "build", "image", "network", "exec"] as const;

describe("crisol run --no-container", () => {
  test("ends verified without touching docker, and reports the open network it actually has", async () => {
    const home = createTempHome();
    const repo = createFixtureRepo();
    const tools = wrapTools(DOCKER_SUBCOMMANDS.map((subcommand) => ({ tool: "docker", subcommand, mode: { kind: "fail-always" } })));
    try {
      const result = await runCli(["run", "say hello", "--adapter", "fake", "--no-container", "--gate", "true", "--json"], {
        cwd: repo.path,
        home: home.path,
        env: { PATH: `${tools.binDir}:${process.env.PATH}` },
      });

      expect(result.stderr).toBe("");
      expect(result.exitCode).toBe(0);
      const payload = JSON.parse(result.stdout);
      expect(payload).toMatchObject({ status: "verified", iterations: 1, network: "open", fetchBack: true });
      expect(payload.gates).toEqual([expect.objectContaining({ cmd: "true", ok: true })]);
      expect(commitSubjects(repo.path, payload.branch)).toContain("feat: record the walking-skeleton run");
      for (const subcommand of DOCKER_SUBCOMMANDS) expect(tools.hits("docker", subcommand)).toEqual([]);
      expect(readLog(onlyRunId(home.path), home.path)).toContain("host sandbox started");
    } finally {
      tools.cleanup();
      home.cleanup();
      repo.cleanup();
    }
  });

  test("a Continuation stays on the host without --no-container being passed again", async () => {
    const home = createTempHome();
    const repo = createFixtureRepo();
    const tools = wrapTools(DOCKER_SUBCOMMANDS.map((subcommand) => ({ tool: "docker", subcommand, mode: { kind: "fail-always" } })));
    const env = { PATH: `${tools.binDir}:${process.env.PATH}` };
    try {
      const first = await runCli(["run", "say hello", "--adapter", "fake", "--no-container", "--name", "on-host", "--gate", "true", "--json"], {
        cwd: repo.path,
        home: home.path,
        env,
      });
      expect(JSON.parse(first.stdout)).toMatchObject({ status: "verified", noContainer: true });

      const again = await runCli(["run", "say more", "--continue", "on-host", "--json"], { cwd: repo.path, home: home.path, env });

      expect(again.stderr).not.toContain("docker");
      expect(again.exitCode).toBe(0);
      expect(JSON.parse(again.stdout)).toMatchObject({ status: "verified", network: "open", noContainer: true });
      for (const subcommand of DOCKER_SUBCOMMANDS) expect(tools.hits("docker", subcommand)).toEqual([]);
    } finally {
      tools.cleanup();
      home.cleanup();
      repo.cleanup();
    }
  });

  test("the Clone keeps origin's remote-tracking refs but no URL to the host repo, and Fetch-back still brings the branch home", async () => {
    const home = createTempHome();
    const repo = createFixtureRepo();
    try {
      const result = await runCli(["run", "say hello", "--adapter", "fake", "--no-container", "--gate", "true", "--json"], {
        cwd: repo.path,
        home: home.path,
      });

      const payload = JSON.parse(result.stdout);
      expect(payload).toMatchObject({ status: "verified", fetchBack: true });
      expect(commitSubjects(repo.path, payload.branch)).toContain("feat: record the walking-skeleton run");
      const clone = runRepoPath(payload.run, home.path);
      const url = Bun.spawnSync(["git", "-C", clone, "config", "--get-all", "remote.origin.url"], { stdout: "pipe" });
      expect(url.exitCode).not.toBe(0);
      expect(readFileSync(path.join(clone, ".git", "config"), "utf8")).not.toContain(repo.path);
      const tracking = Bun.spawnSync(["git", "-C", clone, "rev-parse", "--verify", "--quiet", "refs/remotes/origin/main"], { stdout: "pipe" });
      expect(tracking.exitCode).toBe(0);
    } finally {
      home.cleanup();
      repo.cleanup();
    }
  });

  test("a red Gate that never turns green ends not-converged at the ceiling, as in a container", async () => {
    const home = createTempHome();
    const repo = createFixtureRepo();
    try {
      const result = await runCli(
        ["run", "say hello", "--adapter", "fake", "--no-container", "--gate", "false", "--max-iterations", "1", "--json"],
        { cwd: repo.path, home: home.path },
      );

      expect(JSON.parse(result.stdout)).toMatchObject({ status: "not-converged", reason: "ceiling", network: "open" });
    } finally {
      home.cleanup();
      repo.cleanup();
    }
  });

  test("installs the Clone's dependencies with the package manager's own cache", async () => {
    const home = createTempHome();
    const repo = createFixtureRepo();
    try {
      commitFiles(repo.path, { "package.json": JSON.stringify({ name: "fixture", private: true }), "bun.lock": "" }, "chore: add a lockfile");
      const result = await runCli(["run", "say hello", "--adapter", "fake", "--no-container", "--gate", "true", "--json"], {
        cwd: repo.path,
        home: home.path,
      });

      expect(result.exitCode).toBe(0);
      expect(readLog(onlyRunId(home.path), home.path)).toContain("dependencies installed with bun");
    } finally {
      home.cleanup();
      repo.cleanup();
    }
  });

  test("refuses a wall it cannot build, before any Run exists", async () => {
    const home = createTempHome();
    const repo = createFixtureRepo();
    try {
      const result = await runCli(["run", "x", "--adapter", "fake", "--no-container", "--network", "allowlist"], {
        cwd: repo.path,
        home: home.path,
      });

      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain("--no-container has no network wall");
      expect(existsSync(path.join(home.path, "runs"))).toBe(false);
    } finally {
      home.cleanup();
      repo.cleanup();
    }
  });

  test("refuses a repo that declares Services, which are containers", async () => {
    const home = createTempHome();
    const repo = createFixtureRepo();
    try {
      commitFiles(repo.path, { ".crisol/services.yml": "services:\n  db:\n    image: postgres:16-alpine\n" }, "chore: declare Services");
      const result = await runCli(["run", "x", "--adapter", "fake", "--no-container", "--json"], {
        cwd: repo.path,
        home: home.path,
      });

      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain("cannot run with --no-container");
      expect(existsSync(path.join(home.path, "runs"))).toBe(false);
    } finally {
      home.cleanup();
      repo.cleanup();
    }
  });

  test("refuses an Adapter that needs a session store inside the Sandbox", async () => {
    const home = createTempHome();
    const repo = createFixtureRepo();
    const adapter: Adapter = {
      name: "needs-store",
      sessionStore: "/home/agent/.claude/projects",
      declarePreStart: () => ({ envNames: [], mounts: [] }),
      launch: async () => {},
      reportCompletion: async () => true,
      resumeWithFeedback: async () => {},
    };
    try {
      await expect(run({ cwd: repo.path, home: home.path, task: "x", adapter, noContainer: true })).rejects.toThrow(
        "needs a session store inside the Sandbox",
      );
      expect(existsSync(path.join(home.path, "runs"))).toBe(false);
    } finally {
      home.cleanup();
      repo.cleanup();
    }
  });
});

describe("the host Sandbox", () => {
  test("runs in its directory with only the environment it was given, and passes stdin", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "crisol-host-sandbox-"));
    process.env.CRISOL_TEST_AMBIENT_TOKEN = "ambient";
    process.env.CRISOL_TEST_DECLARED_SECRET = "declared";
    try {
      const sandbox = startHostSandbox({
        cwd: dir,
        env: { PLAIN: "plain" },
        secretEnvNames: ["CRISOL_TEST_DECLARED_SECRET"],
        secretEnv: {},
      });

      const env = await sandbox.exec(["bash", "-c", "pwd -P; echo ${PLAIN-unset} ${CRISOL_TEST_AMBIENT_TOKEN-unset} ${CRISOL_TEST_DECLARED_SECRET-unset}; cat"], "from stdin");

      expect(env.exitCode).toBe(0);
      expect(env.stdout).toBe(`${Bun.spawnSync(["pwd", "-P"], { cwd: dir }).stdout.toString("utf8").trim()}\nplain unset declared\nfrom stdin`);
    } finally {
      delete process.env.CRISOL_TEST_AMBIENT_TOKEN;
      delete process.env.CRISOL_TEST_DECLARED_SECRET;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a missing binary is a failed exec, never a throw", async () => {
    const sandbox = startHostSandbox({ cwd: tmpdir(), env: {} });
    const result = await sandbox.exec(["crisol-no-such-binary"]);
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).not.toBe("");
  });

  test("stop kills a command still running, with what it spawned, and refuses later ones", async () => {
    const sandbox = startHostSandbox({ cwd: tmpdir(), env: {} });
    const started = Date.now();
    const pending = sandbox.exec(["bash", "-c", "sleep 30 & wait"]);
    await Bun.sleep(300);

    expect(await sandbox.stop()).toEqual({ ok: true, stderr: "" });
    const finished = await pending;

    expect(finished.exitCode).not.toBe(0);
    expect(Date.now() - started).toBeLessThan(10_000);
    expect((await sandbox.exec(["true"])).exitCode).toBe(-1);
  });

  test("a command that leaves a child holding its stdout returns when it exits, and stop kills that child", async () => {
    const sandbox = startHostSandbox({ cwd: tmpdir(), env: {} });
    const started = Date.now();

    const result = await sandbox.exec(["bash", "-c", "sleep 300 & echo $!"]);

    expect(Date.now() - started).toBeLessThan(5_000);
    expect(result.exitCode).toBe(0);
    const child = Number(result.stdout.trim());
    expect(isAlive(child)).toBe(true);

    await sandbox.stop();
    await waitUntil(() => !isAlive(child));
    expect(isAlive(child)).toBe(false);
  });

  test("passes CI and every toolchain home variable the host has set", async () => {
    // Its own copy, so the list changes only on purpose.
    const named = [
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
    expect([...TOOLCHAIN_HOST_ENV]).toEqual(named);
    const adr = readFileSync(path.join(import.meta.dir, "..", "docs", "adr", "0041-a-run-can-use-the-host-as-its-sandbox-on-linux.md"), "utf8");
    for (const name of named) expect(adr).toContain(`\`${name}\``);

    const saved = Object.fromEntries(named.map((name) => [name, process.env[name]]));
    try {
      for (const name of named) process.env[name] = `value-of-${name}`;
      const sandbox = startHostSandbox({ cwd: tmpdir(), env: {} });
      const seen = await sandbox.exec(["env"]);
      for (const name of named) expect(seen.stdout).toContain(`${name}=value-of-${name}\n`);
    } finally {
      for (const name of named) {
        if (saved[name] === undefined) delete process.env[name];
        else process.env[name] = saved[name];
      }
    }
  });
});

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitUntil(condition: () => boolean, timeoutMs = 5_000): Promise<void> {
  const start = Date.now();
  while (!condition() && Date.now() - start < timeoutMs) await Bun.sleep(50);
}
