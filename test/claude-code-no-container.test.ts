import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { ClaudeCodeAdapter } from "../src/adapters/claude-code";
import { runSessionStorePath } from "../src/paths";
import { runCli } from "./support/cli";
import { createTempHome } from "./support/crisolHome";
import { createFixtureRepo } from "./support/fixtureRepo";
import { commitSubjects, onlyRunId, readLog, refSha } from "./support/runState";

/**
 * Stands in for `claude`: it keeps one transcript per session under `$CLAUDE_CONFIG_DIR/projects`,
 * as the real CLI does, and fails a `--resume` whose transcript is not there.
 */
const STUB_CLAUDE = `#!/bin/bash
store="\${CLAUDE_CONFIG_DIR:?CLAUDE_CONFIG_DIR is not set}/projects/stub"
mkdir -p "$store"
prompt="$(cat)"
session=""
resume=""
while [ $# -gt 0 ]; do
  case "$1" in
    --resume) resume="$2"; shift ;;
    --session-id) session="$2"; shift ;;
  esac
  shift
done
if [ -n "$resume" ]; then
  if [ ! -f "$store/$resume.jsonl" ]; then echo "No conversation found with session ID: $resume" >&2; exit 1; fi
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

function stubBin(): { dir: string; cleanup(): void } {
  const dir = mkdtempSync(path.join(tmpdir(), "crisol-stub-claude-"));
  writeFileSync(path.join(dir, "claude"), STUB_CLAUDE);
  chmodSync(path.join(dir, "claude"), 0o755);
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

function env(binDir: string, extra: Record<string, string> = {}): Record<string, string> {
  return {
    PATH: `${binDir}:${process.env.PATH}`,
    CLAUDE_CODE_OAUTH_TOKEN: "throwaway-token",
    TENAZA_HOME: MISSING_TENAZA,
    ...extra,
  };
}

function transcripts(home: string, run: string): string[] {
  const projects = path.join(runSessionStorePath(run, home), "projects", "stub");
  return existsSync(projects) ? readdirSync(projects) : [];
}

describe("the Claude Code Adapter with --no-container", () => {
  test("ends verified, hands the stub the prompt, and keeps its session store in the Run's own dir", async () => {
    const home = createTempHome();
    const repo = createFixtureRepo();
    const stub = stubBin();
    try {
      const result = await runCli(["run", "say hello", "--adapter", "claude-code", "--no-container", "--gate", "true", "--json"], {
        cwd: repo.path,
        home: home.path,
        env: env(stub.dir),
      });

      expect(result.stderr).toBe("This Run has no reserved-action guard: --no-container runs the agent without Tenaza.\n");
      expect(result.exitCode).toBe(0);
      const payload = JSON.parse(result.stdout);
      expect(payload).toMatchObject({ status: "verified", adapter: "claude-code", network: "open", finalMessage: "stub says hi" });
      expect(commitSubjects(repo.path, payload.branch)).toContain("feat: stub work");

      const store = runSessionStorePath(payload.run, home.path);
      const [transcript] = transcripts(home.path, payload.run);
      expect(transcript).toBeString();
      expect(readFileSync(path.join(store, "projects", "stub", transcript!), "utf8")).toContain("say hello");
      expect(JSON.parse(readFileSync(path.join(store, "settings.json"), "utf8"))).toMatchObject({ attribution: { commit: "", pr: "" } });
      expect(readLog(payload.run, home.path)).toContain("host sandbox started");
    } finally {
      stub.cleanup();
      home.cleanup();
      repo.cleanup();
    }
  }, 90_000);

  test("a --continue resumes the same session from that store, and an --extract leaves the branch where it was", async () => {
    const home = createTempHome();
    const repo = createFixtureRepo();
    const stub = stubBin();
    try {
      const first = await runCli(["run", "say hello", "--adapter", "claude-code", "--no-container", "--gate", "true", "--name", "keep-me", "--json"], {
        cwd: repo.path,
        home: home.path,
        env: env(stub.dir),
      });
      expect(first.exitCode).toBe(0);
      const before = JSON.parse(first.stdout);
      const [session] = transcripts(home.path, before.run);
      const tip = refSha(repo.path, "keep-me");

      const again = await runCli(["run", "now the second ask", "--continue", "keep-me", "--no-container", "--gate", "true", "--json"], {
        cwd: repo.path,
        home: home.path,
        env: env(stub.dir),
      });
      expect(again.stderr).toContain("no reserved-action guard");
      expect(again.exitCode).toBe(0);
      expect(JSON.parse(again.stdout)).toMatchObject({ run: before.run, status: "verified" });
      expect(transcripts(home.path, before.run)).toEqual([session!]);
      const text = readFileSync(path.join(runSessionStorePath(before.run, home.path), "projects", "stub", session!), "utf8");
      expect(text).toContain("say hello");
      expect(text).toContain("now the second ask");

      const extracted = await runCli(["run", "what did you do", "--continue", "keep-me", "--extract", "--no-container", "--json"], {
        cwd: repo.path,
        home: home.path,
        env: env(stub.dir),
      });
      expect(extracted.exitCode).toBe(0);
      expect(JSON.parse(extracted.stdout).finalMessage).toBe("stub says hi");
      expect(refSha(repo.path, "keep-me")).toBe(tip);
      expect(onlyRunId(home.path)).toBe(before.run);
    } finally {
      stub.cleanup();
      home.cleanup();
      repo.cleanup();
    }
  }, 120_000);

  test("is refused before any Clone exists when Tenaza is on, naming it", async () => {
    const home = createTempHome();
    const repo = createFixtureRepo();
    const stub = stubBin();
    const tenaza = mkdtempSync(path.join(tmpdir(), "crisol-tenaza-"));
    try {
      const result = await runCli(["run", "x", "--adapter", "claude-code", "--no-container", "--json"], {
        cwd: repo.path,
        home: home.path,
        env: env(stub.dir, { TENAZA_HOME: tenaza }),
      });

      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain("Tenaza");
      expect(result.stderr).toContain("--no-container");
      expect(existsSync(path.join(home.path, "runs"))).toBe(false);
    } finally {
      rmSync(tenaza, { recursive: true, force: true });
      stub.cleanup();
      home.cleanup();
      repo.cleanup();
    }
  });

  test("fails before the agent starts when `claude` is not on the host PATH, naming the binary", async () => {
    const home = createTempHome();
    const repo = createFixtureRepo();
    const empty = mkdtempSync(path.join(tmpdir(), "crisol-no-claude-"));
    try {
      // The runtime itself comes from its absolute path, so the PATH can be one with no `claude` in it.
      const proc = Bun.spawn([process.execPath, "run", path.join(import.meta.dir, "..", "src", "cli.ts"), "run", "x", "--adapter", "claude-code", "--no-container", "--json"], {
        cwd: repo.path,
        env: { ...process.env, PATH: `${empty}:/usr/bin:/bin`, CRISOL_HOME: home.path, CLAUDE_CODE_OAUTH_TOKEN: "t", TENAZA_HOME: MISSING_TENAZA },
        stdout: "pipe",
        stderr: "pipe",
      });
      const [stderr, exitCode] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);

      expect(exitCode).toBe(1);
      expect(stderr).toContain("`claude` was not found");
      expect(existsSync(path.join(home.path, "runs"))).toBe(false);
    } finally {
      rmSync(empty, { recursive: true, force: true });
      home.cleanup();
      repo.cleanup();
    }
  });
});

describe("ClaudeCodeAdapter host declaration", () => {
  test("declares the token only: no mounts, no event sink, no image to build", () => {
    const stub = stubBin();
    const adapter = new ClaudeCodeAdapter({ binary: path.join(stub.dir, "claude"), tenazaHome: MISSING_TENAZA });
    try {
      const declaration = adapter.declarePreStart("crisol-base:test", true);
      expect(declaration.envNames).toEqual(["CLAUDE_CODE_OAUTH_TOKEN"]);
      expect(declaration.mounts).toEqual([]);
      expect(declaration.eventSink).toBeUndefined();
      expect(declaration.ensureImage).toBeUndefined();
    } finally {
      stub.cleanup();
    }
  });

  test("points CLAUDE_CONFIG_DIR at the store and writes the attribution settings there", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "crisol-host-store-"));
    try {
      const store = path.join(dir, "sessions");
      mkdirSync(path.dirname(store), { recursive: true });
      const env = new ClaudeCodeAdapter({ tenazaHome: MISSING_TENAZA }).hostSessionEnv(store);
      expect(env).toEqual({ CLAUDE_CONFIG_DIR: store });
      expect(JSON.parse(readFileSync(path.join(store, "settings.json"), "utf8"))).toEqual({
        attribution: { commit: "", pr: "", sessionUrl: false },
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
