import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { FakeAdapter } from "../src/adapters/fake";
import { runRepoPath } from "../src/paths";
import { run } from "../src/run";
import { runCli } from "./support/cli";
import { createTempHome } from "./support/crisolHome";
import { createFixtureRepo } from "./support/fixtureRepo";
import { hangingGit } from "./support/hangingGit";
import { startCli, waitFor } from "./support/liveCli";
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

  test("a turn that commits and then exits non-zero leaves the branch where it was and fails", async () => {
    const home = createTempHome();
    const repo = createFixtureRepo();
    const bin = mkdtempSync(path.join(tmpdir(), "crisol-commit-then-fail-"));
    try {
      const first = await runCli(["run", "say hello", ...HOST_RUN, "--name", "extract-fails", "--gate", "true"], {
        cwd: repo.path,
        home: home.path,
      });
      expect(JSON.parse(first.stdout).status).toBe("verified");
      const tipBefore = refSha(repo.path, "extract-fails");
      // The commit lands, then the command fails: the agent's turn ends non-zero with work committed.
      const realGit = Bun.which("git")!;
      writeFileSync(
        path.join(bin, "git"),
        `#!/bin/sh\n"${realGit}" "$@" || exit $?\nfor arg in "$@"; do [ "$arg" = commit ] && exit 7; done\nexit 0\n`,
      );
      chmodSync(path.join(bin, "git"), 0o755);

      const extracted = await runCli(["run", "reply with the verdict", "--continue", "extract-fails", "--extract", ...HOST_RUN], {
        cwd: repo.path,
        home: home.path,
        env: { PATH: `${bin}:${process.env.PATH}` },
      });

      expect(extracted.exitCode).not.toBe(0);
      const after = JSON.parse(extracted.stdout);
      expect(after.status).toBe("not-converged");
      expect(after.reason).toStartWith("error:");
      expect(refSha(repo.path, "extract-fails")).toBe(tipBefore);
      expect(cloneSha(after.run, home.path, "extract-fails")).toBe(tipBefore);
      expect(readResult(after.run, home.path)).toMatchObject({ status: "verified", iterations: 1 });
      expect(readResult(after.run, home.path)?.reason).toBeUndefined();

      const retried = await runCli(["run", "reply with the verdict", "--continue", "extract-fails", "--extract", ...HOST_RUN], {
        cwd: repo.path,
        home: home.path,
      });
      expect(retried.exitCode).toBe(0);
      expect(JSON.parse(retried.stdout)).toMatchObject({ status: "verified", iterations: 1 });
    } finally {
      rmSync(bin, { recursive: true, force: true });
      home.cleanup();
      repo.cleanup();
    }
  }, 90_000);

  test("a turn that commits and then hits the ceiling leaves the branch where it was and fails", async () => {
    const home = createTempHome();
    const repo = createFixtureRepo();
    const git = hangingGit();
    try {
      const { run: id, tipBefore } = await firstRun(repo.path, home.path, "extract-ceiling");

      const extracted = await runCli(
        ["run", "reply", "--continue", "extract-ceiling", "--extract", "--timeout", "0.05", ...HOST_RUN],
        { cwd: repo.path, home: home.path, env: git.env },
      );

      expect(extracted.exitCode).not.toBe(0);
      const after = JSON.parse(extracted.stdout);
      expect(after).toMatchObject({ status: "not-converged", reason: "ceiling" });
      expect(after.warnings.join("\n")).toContain("committed work");
      expect(refSha(repo.path, "extract-ceiling")).toBe(tipBefore);
      expect(cloneSha(id, home.path, "extract-ceiling")).toBe(tipBefore);
      expect(readResult(id, home.path)?.status).toBe("verified");
    } finally {
      git.cleanup();
      home.cleanup();
      repo.cleanup();
    }
  }, 90_000);

  test("a turn that commits and then is interrupted leaves the branch where it was and fails", async () => {
    const home = createTempHome();
    const repo = createFixtureRepo();
    const git = hangingGit();
    try {
      const { run: id, tipBefore } = await firstRun(repo.path, home.path, "extract-sigint");

      const cli = startCli(["run", "reply", "--continue", "extract-sigint", "--extract", ...HOST_RUN], {
        cwd: repo.path,
        home: home.path,
        env: git.env,
      });
      await waitFor(() => git.pid() !== undefined);
      process.kill(-cli.proc.pid, "SIGINT");
      const extracted = await cli.finished();

      expect(extracted.exitCode).not.toBe(0);
      expect(JSON.parse(extracted.stdout)).toMatchObject({ status: "not-converged", reason: "interrupted: SIGINT" });
      expect(refSha(repo.path, "extract-sigint")).toBe(tipBefore);
      expect(cloneSha(id, home.path, "extract-sigint")).toBe(tipBefore);
      expect(readResult(id, home.path)?.status).toBe("verified");
    } finally {
      git.cleanup();
      home.cleanup();
      repo.cleanup();
    }
  }, 90_000);

  test("a turn that commits and then meets a provider failure leaves the branch where it was and fails", async () => {
    const home = createTempHome();
    const repo = createFixtureRepo();
    try {
      const { run: id, tipBefore } = await firstRun(repo.path, home.path, "extract-provider");

      const extracted = await runCli(["run", "reply", "--continue", "extract-provider", "--extract", ...HOST_RUN], {
        cwd: repo.path,
        home: home.path,
        env: { CRISOL_FAKE_CONTINUE_FAILURE: "rate-limit" },
      });

      expect(extracted.exitCode).not.toBe(0);
      expect(JSON.parse(extracted.stdout)).toMatchObject({ status: "not-converged", reason: "provider: rate-limit" });
      expect(refSha(repo.path, "extract-provider")).toBe(tipBefore);
      expect(cloneSha(id, home.path, "extract-provider")).toBe(tipBefore);
      expect(readResult(id, home.path)?.status).toBe("verified");
    } finally {
      home.cleanup();
      repo.cleanup();
    }
  }, 90_000);

  test("--model on an extraction turn reaches that turn and leaves the Run's own model", async () => {
    const home = createTempHome();
    const repo = createFixtureRepo();
    try {
      const first = await runCli(["run", "say hello", ...HOST_RUN, "--name", "extract-model", "--gate", "true", "--model", "run-model"], {
        cwd: repo.path,
        home: home.path,
      });
      const id = JSON.parse(first.stdout).run;

      const extracted = await runCli(
        ["run", "reply", "--continue", "extract-model", "--extract", "--model", "turn-model", ...HOST_RUN],
        { cwd: repo.path, home: home.path },
      );
      expect(extracted.exitCode).toBe(0);
      expect(JSON.parse(extracted.stdout).model).toBe("turn-model");
      expect(readResult(id, home.path)?.model).toBe("run-model");

      const continued = await runCli(["run", "say more", "--continue", "extract-model", ...HOST_RUN], { cwd: repo.path, home: home.path });
      expect(continued.exitCode).toBe(0);
      expect(JSON.parse(continued.stdout).model).toBe("run-model");
      expect(fileAt(repo.path, "extract-model", "MODEL_SEEN.txt")).toBe("run-model");
    } finally {
      home.cleanup();
      repo.cleanup();
    }
  }, 90_000);

  test("a Continuation that asks for a container on a Run that began on the host is refused before it starts", async () => {
    const home = createTempHome();
    const repo = createFixtureRepo();
    try {
      const { run: id } = await firstRun(repo.path, home.path, "on-host");
      const before = readResult(id, home.path);

      await expect(
        run({ task: "say more", cwd: repo.path, home: home.path, adapter: new FakeAdapter(), continue: "on-host", noContainer: false }),
      ).rejects.toThrow(/began on the host \(--no-container\)/);
      expect(readResult(id, home.path)).toEqual(before);
    } finally {
      home.cleanup();
      repo.cleanup();
    }
  }, 60_000);

  test("refuses the turn, and Fetch-back, when the branch's tip cannot be read before it", async () => {
    const home = createTempHome();
    const repo = createFixtureRepo();
    try {
      const { run: id, tipBefore } = await firstRun(repo.path, home.path, "extract-no-tip");
      // The Sandbox checks the branch out before the turn; this hook then deletes the ref under it.
      const hook = path.join(runRepoPath(id, home.path), ".git", "hooks", "post-checkout");
      writeFileSync(hook, "#!/bin/sh\ngit update-ref -d refs/heads/extract-no-tip\n");
      chmodSync(hook, 0o755);

      const extracted = await runCli(["run", "reply", "--continue", "extract-no-tip", "--extract", ...HOST_RUN], {
        cwd: repo.path,
        home: home.path,
      });

      expect(extracted.exitCode).not.toBe(0);
      expect(extracted.stderr).toContain("refs/heads/extract-no-tip");
      expect(refSha(repo.path, "extract-no-tip")).toBe(tipBefore);
      expect(JSON.parse(extracted.stdout).status).toBe("not-converged");
    } finally {
      home.cleanup();
      repo.cleanup();
    }
  }, 90_000);
});

async function firstRun(cwd: string, home: string, name: string): Promise<{ run: string; tipBefore: string }> {
  const first = await run({ task: "say hello", cwd, home, name, adapter: new FakeAdapter(), gates: ["true"], noContainer: true });
  expect(first.status).toBe("verified");
  return { run: first.run, tipBefore: refSha(cwd, name)! };
}

function fileAt(repoPath: string, ref: string, file: string): string {
  return Bun.spawnSync(["git", "-C", repoPath, "show", `${ref}:${file}`], { stdout: "pipe" }).stdout.toString("utf8");
}
