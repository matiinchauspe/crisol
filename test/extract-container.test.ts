import { describe, expect, test } from "bun:test";
import { DEFAULT_SCRIPT, FakeAdapter } from "../src/adapters/fake";
import { run } from "../src/run";
import type { RunFailure } from "../src/run";
import { runCli } from "./support/cli";
import { createTempHome } from "./support/crisolHome";
import { createFixtureRepo } from "./support/fixtureRepo";
import { waitFor } from "./support/liveCli";
import { cloneSha, readResult, refSha, removeRunContainers } from "./support/runState";

function lines(repoPath: string, ref: string, file: string): string[] {
  const shown = Bun.spawnSync(["git", "-C", repoPath, "show", `${ref}:${file}`], { stdout: "pipe" });
  return shown.stdout.toString("utf8").split("\n").filter(Boolean);
}

describe("an extraction turn in a container", () => {
  test("that committed, is put back, leaves the Clone level with the host, and a later Continuation runs", async () => {
    const home = createTempHome();
    const repo = createFixtureRepo();
    let id: string | undefined;
    try {
      const first = await run({ task: "say hello", cwd: repo.path, home: home.path, name: "boxed", adapter: new FakeAdapter(), gates: ["true"], network: "open" });
      id = first.run;
      expect(first.status).toBe("verified");
      const tipBefore = refSha(repo.path, "boxed");

      const switched = await runCli(["run", "say more", "--continue", "boxed", "--no-container", "--json"], { cwd: repo.path, home: home.path });
      expect(switched.exitCode).toBe(1);
      expect(switched.stderr).toContain("began in a container");

      const extracted = await run({
        task: "reply",
        cwd: repo.path,
        home: home.path,
        continue: "boxed",
        extract: true,
        network: "open",
        adapter: new FakeAdapter(),
      });
      expect(extracted.warnings.join("\n")).toContain("extraction turn committed work");
      expect(refSha(repo.path, "boxed")).toBe(tipBefore);
      expect(cloneSha(id, home.path, "boxed")).toBe(tipBefore);
      expect(readResult(id, home.path)?.status).toBe("verified");

      const continued = await run({ task: "say more", cwd: repo.path, home: home.path, continue: "boxed", adapter: new FakeAdapter(), network: "open" });
      expect(continued.status).toBe("verified");
      expect(lines(repo.path, "boxed", "CRISOL_RUN.md")).toHaveLength(2);
    } finally {
      if (id) removeRunContainers(id);
      home.cleanup();
      repo.cleanup();
    }
  }, 180_000);

  test("interrupted after it committed, is put back from the host, and a later Continuation runs", async () => {
    const home = createTempHome();
    const repo = createFixtureRepo();
    let id: string | undefined;
    try {
      const first = await run({ task: "say hello", cwd: repo.path, home: home.path, name: "boxed-stop", adapter: new FakeAdapter(), gates: ["true"], network: "open" });
      id = first.run;
      const tipBefore = refSha(repo.path, "boxed-stop");

      // Emitted, not sent: a real SIGINT would also reach the test runner.
      const interrupt = waitFor(() => cloneSha(id!, home.path, "boxed-stop") !== tipBefore).then(() => process.emit("SIGINT", "SIGINT"));
      let failure: unknown;
      try {
        await run({
          task: "reply",
          cwd: repo.path,
          home: home.path,
          continue: "boxed-stop",
          extract: true,
          network: "open",
          adapter: new FakeAdapter(DEFAULT_SCRIPT, undefined, undefined, {}, { continueScript: [...DEFAULT_SCRIPT, "sleep 300"] }),
        });
      } catch (error) {
        failure = error;
      }
      await interrupt;

      const result = (failure as RunFailure | undefined)?.result;
      expect(result).toMatchObject({ status: "not-converged", reason: "interrupted: SIGINT" });
      expect(result?.warnings.join("\n")).toContain("and was stopped");
      expect(refSha(repo.path, "boxed-stop")).toBe(tipBefore);
      expect(cloneSha(id, home.path, "boxed-stop")).toBe(tipBefore);
      expect(readResult(id, home.path)?.status).toBe("verified");

      const continued = await run({ task: "say more", cwd: repo.path, home: home.path, continue: "boxed-stop", adapter: new FakeAdapter(), network: "open" });
      expect(continued.status).toBe("verified");
      expect(lines(repo.path, "boxed-stop", "CRISOL_RUN.md")).toHaveLength(2);
    } finally {
      if (id) removeRunContainers(id);
      home.cleanup();
      repo.cleanup();
    }
  }, 180_000);
});
