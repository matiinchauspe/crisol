import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { runCli } from "./support/cli";
import { createTempHome } from "./support/crisolHome";
import { createFixtureRepo } from "./support/fixtureRepo";
import { hangingGit, isAlive } from "./support/hangingGit";
import { startCli, waitFor } from "./support/liveCli";
import { cloneSha, readLog, readResult, refSha, runIds } from "./support/runState";

const HOST_RUN = ["--adapter", "fake", "--no-container", "--json"];

/** Fails as the CI job's own shim does, so a docker call shows on stderr and as a hit. */
function failingDocker(): { env: Record<string, string>; called: () => boolean; cleanup(): void } {
  const bin = mkdtempSync(path.join(tmpdir(), "crisol-no-docker-"));
  const hits = path.join(bin, "hits");
  writeFileSync(path.join(bin, "docker"), `#!/bin/sh\necho called >> "${hits}"\necho "docker was called" >&2\nexit 99\n`);
  chmodSync(path.join(bin, "docker"), 0o755);
  return {
    env: { PATH: `${bin}:${process.env.PATH}` },
    called: () => existsSync(hits),
    cleanup: () => rmSync(bin, { recursive: true, force: true }),
  };
}

function lines(repoPath: string, ref: string, file: string): string[] {
  const shown = Bun.spawnSync(["git", "-C", repoPath, "show", `${ref}:${file}`], { stdout: "pipe" });
  return shown.stdout.toString("utf8").split("\n").filter(Boolean);
}

describe.concurrent("crisol recover after a host-mode Run was SIGKILLed", () => {
  test("ends the agent's process group, keeps host mode, and asks no docker", async () => {
    const home = createTempHome();
    const repo = createFixtureRepo();
    const docker = failingDocker();
    const gatePid = path.join(home.path, "gate.pid");
    try {
      const cli = startCli(["run", "x", ...HOST_RUN, "--name", "killed-on-host", "--gate", `echo $$ > ${gatePid}; sleep 120`], {
        cwd: repo.path,
        home: home.path,
        env: docker.env,
      });
      await waitFor(() => existsSync(gatePid) && readFileSync(gatePid, "utf8").trim() !== "");
      const gate = Number(readFileSync(gatePid, "utf8").trim());
      process.kill(cli.proc.pid, "SIGKILL");
      await cli.finished();
      expect(isAlive(gate)).toBe(true);
      const id = runIds(home.path)[0]!;

      const recovered = await runCli(["recover"], { cwd: repo.path, home: home.path, env: docker.env });

      expect(recovered.exitCode).toBe(0);
      expect(recovered.stderr).not.toContain("Docker");
      expect(docker.called()).toBe(false);
      await waitFor(() => !isAlive(gate), 5_000);
      expect(readLog(id, home.path)).toContain("killed the dead Run's agent");
      expect(readResult(id, home.path)).toMatchObject({ status: "not-converged", noContainer: true, fetchBack: true });

      const continued = await runCli(["run", "finish it", "--continue", "killed-on-host", "--gate", "true", "--json"], {
        cwd: repo.path,
        home: home.path,
        env: docker.env,
      });
      expect(continued.exitCode).toBe(0);
      expect(JSON.parse(continued.stdout)).toMatchObject({ status: "verified", noContainer: true, network: "open" });
      expect(docker.called()).toBe(false);
    } finally {
      docker.cleanup();
      home.cleanup();
      repo.cleanup();
    }
  }, 90_000);

  test("during an extraction turn: nothing is fetched back, and the Clone is put back level with the host", async () => {
    const home = createTempHome();
    const repo = createFixtureRepo();
    const docker = failingDocker();
    const git = hangingGit();
    try {
      const first = await runCli(["run", "say hello", ...HOST_RUN, "--name", "killed-extracting", "--gate", "true"], {
        cwd: repo.path,
        home: home.path,
      });
      const id = JSON.parse(first.stdout).run;
      const tipBefore = refSha(repo.path, "killed-extracting");

      const cli = startCli(["run", "reply", "--continue", "killed-extracting", "--extract", ...HOST_RUN], {
        cwd: repo.path,
        home: home.path,
        env: { PATH: `${git.env.PATH!.split(":")[0]}:${docker.env.PATH}` },
      });
      await waitFor(() => git.pid() !== undefined);
      process.kill(cli.proc.pid, "SIGKILL");
      await cli.finished();
      expect(cloneSha(id, home.path, "killed-extracting")).not.toBe(tipBefore);

      const recovered = await runCli(["recover"], { cwd: repo.path, home: home.path, env: docker.env });

      expect(recovered.exitCode).toBe(0);
      expect(recovered.stdout).toContain("an extraction turn died");
      await waitFor(() => !isAlive(git.pid()!), 5_000);
      expect(refSha(repo.path, "killed-extracting")).toBe(tipBefore);
      expect(cloneSha(id, home.path, "killed-extracting")).toBe(tipBefore);
      expect(readResult(id, home.path)).toMatchObject({ status: "verified", iterations: 1 });

      const again = await runCli(["recover"], { cwd: repo.path, home: home.path, env: docker.env });
      expect(again.stdout.trim()).toBe("Nothing to recover.");

      // The discarded turn's line would show up here if the Clone's files were not reset with its branch.
      const continued = await runCli(["run", "say more", "--continue", "killed-extracting", ...HOST_RUN], {
        cwd: repo.path,
        home: home.path,
        env: docker.env,
      });
      expect(continued.exitCode).toBe(0);
      expect(JSON.parse(continued.stdout)).toMatchObject({ status: "verified" });
      expect(lines(repo.path, "killed-extracting", "CRISOL_RUN.md")).toHaveLength(2);
    } finally {
      git.cleanup();
      docker.cleanup();
      home.cleanup();
      repo.cleanup();
    }
  }, 90_000);
});
