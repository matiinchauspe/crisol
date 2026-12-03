import { describe, expect, test } from "bun:test";
import { FakeAdapter } from "../src/adapters/fake";
import { run } from "../src/run";
import { runCli } from "./support/cli";
import { createTempHome } from "./support/crisolHome";
import { createFixtureRepo } from "./support/fixtureRepo";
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
});
