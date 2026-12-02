import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { runCli } from "./support/cli";
import { createTempHome } from "./support/crisolHome";
import { createFixtureRepo } from "./support/fixtureRepo";
import { cloneSha, commitSubjects, readLog, readResult, refSha } from "./support/runState";

const HOST_RUN = ["--adapter", "fake", "--no-container", "--json"];

/** Outside the Clone, so the Gate leaves nothing uncommitted for the Run's own check to flag. */
function countingGate(home: string): { gate: string; passes: () => number } {
  const counter = path.join(home, "gate-passes.txt");
  return {
    gate: `echo pass >> ${counter}`,
    passes: () => (existsSync(counter) ? readFileSync(counter, "utf8").split("\n").filter(Boolean).length : 0),
  };
}

describe("crisol run --continue --extract", () => {
  test("returns the agent's message for the turn and leaves the Run's verdict standing", async () => {
    const home = createTempHome();
    const repo = createFixtureRepo();
    try {
      const counting = countingGate(home.path);
      const first = await runCli(["run", "say hello", ...HOST_RUN, "--name", "extract-me", "--gate", counting.gate], {
        cwd: repo.path,
        home: home.path,
      });
      expect(first.exitCode).toBe(0);
      const before = JSON.parse(first.stdout);
      expect(before.status).toBe("verified");
      expect(counting.passes()).toBe(1);
      const tipBefore = refSha(repo.path, "extract-me");
      const commitsBefore = commitSubjects(repo.path, "extract-me").length;

      const extracted = await runCli(["run", "reply with the verdict", "--continue", "extract-me", "--extract", ...HOST_RUN], {
        cwd: repo.path,
        home: home.path,
      });

      expect(extracted.exitCode).toBe(0);
      const after = JSON.parse(extracted.stdout);
      expect(after.run).toBe(before.run);
      expect(after.finalMessage).toBeString();
      expect(after.finalMessage).not.toBe("");
      expect(after.status).toBe("verified");
      expect(after.iterations).toBe(before.iterations);
      expect(after.gates).toEqual(before.gates);
      expect(counting.passes()).toBe(1);
      expect(readResult(before.run, home.path)).toMatchObject({ status: "verified", iterations: before.iterations, gates: before.gates });
      expect(readLog(before.run, home.path)).not.toContain("resuming with feedback");
      // The fake agent commits on every turn, so this warning shows the turn reached it.
      expect(after.warnings.join("\n")).toContain("extraction turn committed work");
      expect(refSha(repo.path, "extract-me")).toBe(tipBefore);
      expect(commitSubjects(repo.path, "extract-me").length).toBe(commitsBefore);
      expect(cloneSha(before.run, home.path, "extract-me")).toBe(tipBefore);
    } finally {
      home.cleanup();
      repo.cleanup();
    }
  }, 90_000);

  test("a plain Continuation still re-runs the Gates", async () => {
    const home = createTempHome();
    const repo = createFixtureRepo();
    try {
      const counting = countingGate(home.path);
      const first = await runCli(["run", "say hello", ...HOST_RUN, "--name", "plain-cont", "--gate", counting.gate], {
        cwd: repo.path,
        home: home.path,
      });
      expect(first.exitCode).toBe(0);

      const again = await runCli(["run", "say more", "--continue", "plain-cont", ...HOST_RUN], { cwd: repo.path, home: home.path });

      expect(again.exitCode).toBe(0);
      expect(JSON.parse(again.stdout).gates).toHaveLength(1);
      expect(counting.passes()).toBe(2);
    } finally {
      home.cleanup();
      repo.cleanup();
    }
  }, 90_000);

  test("--extract without --continue, or with --gate, is a usage error", async () => {
    const home = createTempHome();
    const repo = createFixtureRepo();
    try {
      const alone = await runCli(["run", "ask", "--extract", ...HOST_RUN], { cwd: repo.path, home: home.path });
      expect(alone.exitCode).toBe(1);
      expect(alone.stderr).toContain("--extract");

      const gated = await runCli(["run", "ask", "--continue", "x", "--extract", "--gate", "true", ...HOST_RUN], {
        cwd: repo.path,
        home: home.path,
      });
      expect(gated.exitCode).toBe(1);
      expect(gated.stderr).toContain("--extract");
    } finally {
      home.cleanup();
      repo.cleanup();
    }
  });
});
