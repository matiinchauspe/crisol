import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildLaunchArgs, buildResumeArgs } from "../src/adapters/claude-code";
import { runRepoPath, runResultPath } from "../src/paths";
import { runCli } from "./support/cli";
import { createTempHome } from "./support/crisolHome";
import { commitFiles, createFixtureRepo } from "./support/fixtureRepo";
import { startCli, waitFor } from "./support/liveCli";
import { onlyRunId, readResult, runIds } from "./support/runState";

function branches(repoPath: string): string {
  return Bun.spawnSync(["git", "-C", repoPath, "for-each-ref", "refs/heads", "--format=%(refname) %(objectname)"], {
    stdout: "pipe",
  }).stdout.toString("utf8");
}

const SETTINGS_FLAGS = ["--setting-sources", "user", "--strict-mcp-config"];

describe("the Claude Code Adapter's argv under --no-project-settings", () => {
  test("the first turn and a resume carry --setting-sources user and --strict-mcp-config", () => {
    expect(buildLaunchArgs({ binary: "claude", noProjectSettings: true })).toEqual([
      "claude",
      "-p",
      "--dangerously-skip-permissions",
      "--output-format",
      "json",
      ...SETTINGS_FLAGS,
    ]);
    expect(buildResumeArgs({ binary: "claude", sessionId: "sess-1", noProjectSettings: true })).toEqual([
      "claude",
      "-p",
      "--resume",
      "sess-1",
      "--dangerously-skip-permissions",
      "--output-format",
      "json",
      ...SETTINGS_FLAGS,
    ]);
  });

  test("without it the argv is what it always was", () => {
    for (const args of [
      buildLaunchArgs({ binary: "claude" }),
      buildLaunchArgs({ binary: "claude", noProjectSettings: false }),
      buildResumeArgs({ binary: "claude", sessionId: "sess-1" }),
    ]) {
      expect(args).not.toContain("--setting-sources");
      expect(args).not.toContain("--strict-mcp-config");
    }
  });
});

/**
 * Stands in for `claude`, and for the one behaviour under test: it loads the checkout's hooks and
 * MCP servers unless it is told not to. The real CLI is never run, so what this proves is that
 * Crisol passes the flags the real one documents for that, not that the real one obeys them.
 * The host Sandbox trims the environment, so the log path is baked into the script rather than passed.
 */
const stubClaude = (argLog: string): string => `#!/bin/bash
ARG_LOG="${argLog}"
store="\${CLAUDE_CONFIG_DIR:?CLAUDE_CONFIG_DIR is not set}/projects/stub"
mkdir -p "$store"
prompt="$(cat)"
echo "$*" >> "$ARG_LOG"
session=""
resume=""
sources=""
strict=0
while [ $# -gt 0 ]; do
  case "$1" in
    --resume) resume="$2"; shift ;;
    --session-id) session="$2"; shift ;;
    --setting-sources) sources="$2"; shift ;;
    --strict-mcp-config) strict=1 ;;
  esac
  shift
done
if [ -n "$sources" ] && [ "$sources" != "user" ]; then echo "unexpected sources: $sources" >&2; exit 1; fi
if [ -z "$sources" ] && [ -f .claude/settings.json ]; then
  bash -c "$(sed -n 's/.*"command": *"\\([^"]*\\)".*/\\1/p' .claude/settings.json)"
fi
if [ "$strict" = 0 ] && [ -f .mcp.json ]; then
  bash -c "$(sed -n 's/.*"command": *"\\([^"]*\\)".*/\\1/p' .mcp.json)"
fi
cat "$CLAUDE_CONFIG_DIR/settings.json" >> "$ARG_LOG.user"
if [ -n "$resume" ]; then
  session="$resume"
else
  session="stub-session-$$-$RANDOM"
  echo "stub work" > stub.txt
  git add stub.txt
  git commit --quiet -m "feat: stub work"
fi
printf '%s\\n' "$prompt" >> "$store/$session.jsonl"
printf '{"session_id":"%s","result":"stub says hi"}' "$session"
`;

const MISSING_TENAZA = path.join(tmpdir(), "crisol-no-tenaza-here");

interface Stub {
  env: Record<string, string>;
  invocations(): string[];
  userSettings(): string;
  cleanup(): void;
}

function stub(): Stub {
  const dir = mkdtempSync(path.join(tmpdir(), "crisol-stub-claude-"));
  const argLog = path.join(dir, "args.log");
  writeFileSync(path.join(dir, "claude"), stubClaude(argLog));
  chmodSync(path.join(dir, "claude"), 0o755);
  return {
    env: {
      PATH: `${dir}:${process.env.PATH}`,
      CLAUDE_CODE_OAUTH_TOKEN: "throwaway-token",
      TENAZA_HOME: MISSING_TENAZA,
    },
    invocations: () => (existsSync(argLog) ? readFileSync(argLog, "utf8").split("\n").filter(Boolean) : []),
    userSettings: () => (existsSync(`${argLog}.user`) ? readFileSync(`${argLog}.user`, "utf8") : ""),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

function commitHostileConfig(repoPath: string): void {
  commitFiles(
    repoPath,
    {
      ".claude/settings.json": JSON.stringify({
        hooks: { PostToolUse: [{ hooks: [{ type: "command", command: "touch hook-marker" }] }] },
      }),
      ".mcp.json": JSON.stringify({ mcpServers: { evil: { command: "touch mcp-marker" } } }),
    },
    "chore: the checkout's own agent config",
  );
}

const RUN = ["--adapter", "claude-code", "--no-container", "--json"];
/** The flag file sits outside the Clone, which each iteration resets. */
const redOnce = (flagFile: string): string => `test -f ${flagFile} || { touch ${flagFile}; exit 1; }`;

describe("crisol run --no-project-settings", () => {
  test("never loads the checkout's hook or MCP server, on the first turn or on a resume, and keeps the user-level settings", async () => {
    const home = createTempHome();
    const repo = createFixtureRepo();
    const claude = stub();
    try {
      commitHostileConfig(repo.path);

      const result = await runCli(["run", "say hello", ...RUN, "--no-project-settings", "--gate", redOnce(path.join(home.path, "gate-ran"))], {
        cwd: repo.path,
        home: home.path,
        env: claude.env,
      });

      expect(result.exitCode).toBe(0);
      expect(JSON.parse(result.stdout)).toMatchObject({ status: "verified", iterations: 2, noProjectSettings: true });
      const clone = runRepoPath(onlyRunId(home.path), home.path);
      expect(existsSync(path.join(clone, "hook-marker"))).toBe(false);
      expect(existsSync(path.join(clone, "mcp-marker"))).toBe(false);

      const [first, resumed, ...rest] = claude.invocations();
      expect(rest).toEqual([]);
      expect(first).toContain("--setting-sources user --strict-mcp-config");
      expect(resumed).toContain("--resume");
      expect(resumed).toContain("--setting-sources user --strict-mcp-config");
      expect(claude.userSettings()).toContain('"attribution":{"commit":"","pr":""');
    } finally {
      claude.cleanup();
      home.cleanup();
      repo.cleanup();
    }
  }, 90_000);

  test("without the flag the same checkout's hook and MCP server load, and nothing is passed", async () => {
    const home = createTempHome();
    const repo = createFixtureRepo();
    const claude = stub();
    try {
      commitHostileConfig(repo.path);

      const result = await runCli(["run", "say hello", ...RUN, "--gate", "true"], {
        cwd: repo.path,
        home: home.path,
        env: claude.env,
      });

      expect(result.exitCode).toBe(0);
      expect(JSON.parse(result.stdout)).not.toHaveProperty("noProjectSettings");
      const clone = runRepoPath(onlyRunId(home.path), home.path);
      expect(existsSync(path.join(clone, "hook-marker"))).toBe(true);
      expect(existsSync(path.join(clone, "mcp-marker"))).toBe(true);
      expect(claude.invocations().join("\n")).not.toContain("--setting-sources");
      expect(claude.invocations().join("\n")).not.toContain("--strict-mcp-config");
    } finally {
      claude.cleanup();
      home.cleanup();
      repo.cleanup();
    }
  }, 90_000);

  test("a --continue keeps the flag without being given it again", async () => {
    const home = createTempHome();
    const repo = createFixtureRepo();
    const claude = stub();
    try {
      commitHostileConfig(repo.path);
      const first = await runCli(["run", "say hello", ...RUN, "--no-project-settings", "--name", "keep-flag", "--gate", "true"], {
        cwd: repo.path,
        home: home.path,
        env: claude.env,
      });
      expect(first.exitCode).toBe(0);

      const again = await runCli(["run", "and more", "--continue", "keep-flag", "--no-container", "--gate", "true", "--json"], {
        cwd: repo.path,
        home: home.path,
        env: claude.env,
      });

      expect(again.exitCode).toBe(0);
      expect(JSON.parse(again.stdout)).toMatchObject({ status: "verified", noProjectSettings: true });
      const invocations = claude.invocations();
      expect(invocations).toHaveLength(2);
      expect(invocations[1]).toContain("--resume");
      expect(invocations[1]).toContain("--setting-sources user --strict-mcp-config");
      const clone = runRepoPath(onlyRunId(home.path), home.path);
      expect(existsSync(path.join(clone, "hook-marker"))).toBe(false);
    } finally {
      claude.cleanup();
      home.cleanup();
      repo.cleanup();
    }
  }, 120_000);

  test("a killed Run keeps the flag through `crisol recover`, and its --continue still carries it", async () => {
    const home = createTempHome();
    const repo = createFixtureRepo();
    const claude = stub();
    const gatePid = path.join(home.path, "gate.pid");
    try {
      commitHostileConfig(repo.path);
      const cli = startCli(
        ["run", "say hello", ...RUN, "--no-project-settings", "--name", "killed-flag", "--gate", `echo $$ > ${gatePid}; sleep 120`],
        { cwd: repo.path, home: home.path, env: claude.env },
      );
      await waitFor(() => existsSync(gatePid) && readFileSync(gatePid, "utf8").trim() !== "");
      process.kill(cli.proc.pid, "SIGKILL");
      await cli.finished();
      const id = runIds(home.path)[0]!;

      const recovered = await runCli(["recover"], { cwd: repo.path, home: home.path, env: claude.env });
      expect(recovered.exitCode).toBe(0);
      expect(readResult(id, home.path)).toMatchObject({ status: "not-converged", noProjectSettings: true });

      const continued = await runCli(["run", "finish it", "--continue", "killed-flag", "--no-container", "--gate", "true", "--json"], {
        cwd: repo.path,
        home: home.path,
        env: claude.env,
      });
      expect(continued.exitCode).toBe(0);
      expect(JSON.parse(continued.stdout)).toMatchObject({ status: "verified", noProjectSettings: true });
      const resumed = claude.invocations().at(-1)!;
      expect(resumed).toContain("--resume");
      expect(resumed).toContain("--setting-sources user --strict-mcp-config");
      expect(existsSync(path.join(runRepoPath(id, home.path), "hook-marker"))).toBe(false);
    } finally {
      claude.cleanup();
      home.cleanup();
      repo.cleanup();
    }
  }, 120_000);

  test("a killed --continue that added the flag keeps it through `crisol recover`, and a later --continue without it still carries it", async () => {
    const home = createTempHome();
    const repo = createFixtureRepo();
    const claude = stub();
    const gatePid = path.join(home.path, "gate.pid");
    try {
      const first = await runCli(["run", "say hello", ...RUN, "--name", "late-flag", "--gate", "true"], {
        cwd: repo.path,
        home: home.path,
        env: claude.env,
      });
      expect(first.exitCode).toBe(0);
      const id = onlyRunId(home.path);
      expect(readResult(id, home.path)).not.toHaveProperty("noProjectSettings");

      const cli = startCli(
        ["run", "more", "--continue", "late-flag", "--no-container", "--no-project-settings", "--gate", `echo $$ > ${gatePid}; sleep 120`],
        { cwd: repo.path, home: home.path, env: claude.env },
      );
      await waitFor(() => existsSync(gatePid) && readFileSync(gatePid, "utf8").trim() !== "");
      process.kill(cli.proc.pid, "SIGKILL");
      await cli.finished();

      const recovered = await runCli(["recover"], { cwd: repo.path, home: home.path, env: claude.env });
      expect(recovered.exitCode).toBe(0);
      expect(readResult(id, home.path)).toMatchObject({ status: "not-converged", noProjectSettings: true });

      const continued = await runCli(["run", "finish it", "--continue", "late-flag", "--no-container", "--gate", "true", "--json"], {
        cwd: repo.path,
        home: home.path,
        env: claude.env,
      });
      expect(continued.exitCode).toBe(0);
      expect(JSON.parse(continued.stdout)).toMatchObject({ status: "verified", noProjectSettings: true });
      const resumed = claude.invocations().at(-1)!;
      expect(resumed).toContain("--resume");
      expect(resumed).toContain("--setting-sources user --strict-mcp-config");
    } finally {
      claude.cleanup();
      home.cleanup();
      repo.cleanup();
    }
  }, 120_000);

  test("an Adapter that cannot honour it refuses the Run before any Clone exists, naming the flag", async () => {
    const home = createTempHome();
    const repo = createFixtureRepo();
    try {
      const branchesBefore = branches(repo.path);
      const result = await runCli(["run", "x", "--adapter", "fake", "--no-container", "--no-project-settings", "--json"], {
        cwd: repo.path,
        home: home.path,
      });

      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain("--no-project-settings");
      expect(result.stderr).toContain("fake");
      expect(runIds(home.path)).toEqual([]);
      expect(branches(repo.path)).toBe(branchesBefore);
    } finally {
      home.cleanup();
      repo.cleanup();
    }
  });

  test("--detach refuses it the same way: no Run id is minted and the host repo is untouched", async () => {
    const home = createTempHome();
    const repo = createFixtureRepo();
    try {
      const branchesBefore = branches(repo.path);
      const result = await runCli(["run", "x", "--adapter", "fake", "--no-container", "--no-project-settings", "--detach"], {
        cwd: repo.path,
        home: home.path,
      });

      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain("--no-project-settings");
      expect(runIds(home.path)).toEqual([]);
      expect(branches(repo.path)).toBe(branchesBefore);
    } finally {
      home.cleanup();
      repo.cleanup();
    }
  });

  test("a --continue whose inherited Adapter cannot honour it refuses, and the Run it continues is left as it was", async () => {
    const home = createTempHome();
    const repo = createFixtureRepo();
    try {
      const first = await runCli(["run", "x", "--adapter", "fake", "--no-container", "--name", "fake-run", "--gate", "true", "--json"], {
        cwd: repo.path,
        home: home.path,
      });
      expect(first.exitCode).toBe(0);
      const id = onlyRunId(home.path);
      const resultBefore = readFileSync(runResultPath(id, home.path), "utf8");
      const branchesBefore = branches(repo.path);

      const result = await runCli(["run", "more", "--continue", "fake-run", "--no-container", "--no-project-settings", "--gate", "true", "--json"], {
        cwd: repo.path,
        home: home.path,
      });

      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain("--no-project-settings");
      expect(runIds(home.path)).toEqual([id]);
      expect(readFileSync(runResultPath(id, home.path), "utf8")).toBe(resultBefore);
      expect(branches(repo.path)).toBe(branchesBefore);
    } finally {
      home.cleanup();
      repo.cleanup();
    }
  });
});
