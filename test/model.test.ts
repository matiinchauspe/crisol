import { describe, expect, test } from "bun:test";
import { buildLaunchArgs, buildResumeArgs } from "../src/adapters/claude-code";
import { createTempHome } from "./support/crisolHome";
import { createFixtureRepo } from "./support/fixtureRepo";
import { runCli } from "./support/cli";

function fileAtBranch(repoPath: string, branch: string, file: string): string | undefined {
  const shown = Bun.spawnSync(["git", "-C", repoPath, "show", `${branch}:${file}`], { stderr: "pipe" });
  return shown.exitCode === 0 ? shown.stdout.toString("utf8") : undefined;
}

const HOST_RUN = ["--adapter", "fake", "--no-container", "--gate", "true", "--json"];

describe("the Claude Code Adapter's model argument", () => {
  test("launch and resume pass --model <id> to claude", () => {
    expect(buildLaunchArgs({ binary: "claude", model: "claude-opus-4-1" })).toEqual([
      "claude",
      "-p",
      "--dangerously-skip-permissions",
      "--output-format",
      "json",
      "--model",
      "claude-opus-4-1",
    ]);
    expect(buildResumeArgs({ binary: "claude", sessionId: "sess-1", model: "sonnet" })).toEqual([
      "claude",
      "-p",
      "--resume",
      "sess-1",
      "--dangerously-skip-permissions",
      "--output-format",
      "json",
      "--model",
      "sonnet",
    ]);
  });

  test("without a model neither adds --model", () => {
    expect(buildLaunchArgs({ binary: "claude" })).not.toContain("--model");
    expect(buildResumeArgs({ binary: "claude", sessionId: "sess-1" })).not.toContain("--model");
  });
});

describe("crisol run --model", () => {
  test("hands the Adapter the id and records it in the Run result", async () => {
    const home = createTempHome();
    const repo = createFixtureRepo();
    try {
      const result = await runCli(["run", "say hello", ...HOST_RUN, "--model", "claude-opus-4-1"], {
        cwd: repo.path,
        home: home.path,
      });

      expect(result.exitCode).toBe(0);
      const payload = JSON.parse(result.stdout);
      expect(payload.model).toBe("claude-opus-4-1");
      expect(fileAtBranch(repo.path, payload.branch, "MODEL_SEEN.txt")).toBe("claude-opus-4-1");
    } finally {
      home.cleanup();
      repo.cleanup();
    }
  }, 60_000);

  test("without --model nothing is handed over and the result has no model", async () => {
    const home = createTempHome();
    const repo = createFixtureRepo();
    try {
      const result = await runCli(["run", "say hello", ...HOST_RUN], { cwd: repo.path, home: home.path });

      expect(result.exitCode).toBe(0);
      const payload = JSON.parse(result.stdout);
      expect(payload).not.toHaveProperty("model");
      expect(fileAtBranch(repo.path, payload.branch, "MODEL_SEEN.txt")).toBeUndefined();
    } finally {
      home.cleanup();
      repo.cleanup();
    }
  }, 60_000);

  test("--model with no value is a usage error", async () => {
    const home = createTempHome();
    const repo = createFixtureRepo();
    try {
      const result = await runCli(["run", "say hello", "--model"], { cwd: repo.path, home: home.path });
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain("--model requires a value");
    } finally {
      home.cleanup();
      repo.cleanup();
    }
  });

  test("--continue reuses the recorded model, and an explicit --model replaces it", async () => {
    const home = createTempHome();
    const repo = createFixtureRepo();
    try {
      const first = await runCli(["run", "say hello", ...HOST_RUN, "--name", "model-cont", "--model", "model-a"], {
        cwd: repo.path,
        home: home.path,
      });
      expect(first.exitCode).toBe(0);

      const inherited = await runCli(["run", "say more", "--continue", "model-cont", ...HOST_RUN], {
        cwd: repo.path,
        home: home.path,
      });
      expect(inherited.exitCode).toBe(0);
      expect(JSON.parse(inherited.stdout).model).toBe("model-a");
      expect(fileAtBranch(repo.path, "model-cont", "MODEL_SEEN.txt")).toBe("model-a");

      const replaced = await runCli(["run", "again", "--continue", "model-cont", ...HOST_RUN, "--model", "model-b"], {
        cwd: repo.path,
        home: home.path,
      });
      expect(replaced.exitCode).toBe(0);
      expect(JSON.parse(replaced.stdout).model).toBe("model-b");
      expect(fileAtBranch(repo.path, "model-cont", "MODEL_SEEN.txt")).toBe("model-b");
    } finally {
      home.cleanup();
      repo.cleanup();
    }
  }, 120_000);
});
