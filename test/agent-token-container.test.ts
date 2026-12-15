import { describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { FakeAdapter, GATE_FAILING_SCRIPT, GATE_FIXING_SCRIPT } from "../src/adapters/fake";
import { run } from "../src/run";
import { CLAUDE_TOKEN_SECRET_NAME, type SecretStore } from "../src/secret-store";
import { createTempHome } from "./support/crisolHome";
import { commitFiles, createFixtureRepo } from "./support/fixtureRepo";

const TOKEN = "throwaway-agent-token";
const REPO_SECRET = "CRISOL_TEST_REPO_SECRET";

function tokenStore(): SecretStore {
  return {
    get: (name) => (name === CLAUDE_TOKEN_SECRET_NAME ? TOKEN : undefined),
    set: () => {
      throw new Error("not expected in this suite");
    },
  };
}

function fileAtBranch(repoPath: string, branch: string, file: string): string {
  return Bun.spawnSync(["git", "-C", repoPath, "show", `${branch}:${file}`], { stdout: "pipe" }).stdout.toString("utf8");
}

describe("an Adapter-declared Secret reaches neither the Dependency install nor the Gates (ADR 0045)", () => {
  test("in a container, while a repo-declared Secret still reaches a Gate", async () => {
    const home = createTempHome();
    const repo = createFixtureRepo();
    commitFiles(
      repo.path,
      {
        ".crisol/config.toml": `env = ["${REPO_SECRET}"]\n`,
        ".gitignore": "install-env.txt\nnode_modules/\n",
        "package.json": JSON.stringify({
          name: "fixture",
          private: true,
          scripts: { postinstall: 'echo "token=${CLAUDE_CODE_OAUTH_TOKEN-}" > install-env.txt' },
        }),
        "bun.lock": "",
      },
      "chore: declare a secret and an install that reports its env",
    );
    process.env[REPO_SECRET] = "repo-secret-value";
    const gates = [
      "grep -qx 'token=' install-env.txt",
      'test -z "${CLAUDE_CODE_OAUTH_TOKEN-}"',
      `test "\${${REPO_SECRET}-}" = repo-secret-value`,
      `! tr '\\0' '\\n' < /proc/1/environ | grep -q '^${CLAUDE_TOKEN_SECRET_NAME}='`,
    ];
    try {
      const result = await run({
        task: "say hello",
        cwd: repo.path,
        home: home.path,
        adapter: new FakeAdapter(undefined, undefined, undefined, {}, {}, [CLAUDE_TOKEN_SECRET_NAME]),
        secretStore: tokenStore(),
        gates,
        maxIterations: 1,
        network: "open",
      });

      expect(result.gates).toEqual(gates.map((cmd) => ({ cmd, ok: true })));
      expect(result.status).toBe("verified");
      expect(fileAtBranch(repo.path, result.branch, `SECRET_SEEN_${CLAUDE_TOKEN_SECRET_NAME}.txt`)).toBe(TOKEN);
    } finally {
      delete process.env[REPO_SECRET];
      home.cleanup();
      repo.cleanup();
    }
  }, 180_000);
});

describe("what a Gate leaves running is reaped before the next agent turn (ADR 0045)", () => {
  test("in a container", async () => {
    const home = createTempHome();
    const repo = createFixtureRepo();
    const pidFile = `/tmp/crisol-reap-${crypto.randomUUID()}.pid`;
    const gate = `sleep 300 >/dev/null 2>&1 </dev/null & echo $! > ${pidFile}; test "$(cat GATE_TARGET.txt)" = ok`;
    const probe = `p=$(cat ${pidFile}); if [ -r /proc/$p/stat ] && [ "$(cut -d' ' -f3 /proc/$p/stat)" != Z ]; then echo alive; else echo gone; fi > REAP.txt`;
    try {
      const result = await run({
        task: "say hello",
        cwd: repo.path,
        home: home.path,
        adapter: new FakeAdapter(GATE_FAILING_SCRIPT, [probe, "git add REAP.txt", ...GATE_FIXING_SCRIPT]),
        gates: [gate],
        maxIterations: 2,
        network: "open",
      });

      expect(result.status).toBe("verified");
      expect(fileAtBranch(repo.path, result.branch, "REAP.txt").trim()).toBe("gone");
    } finally {
      rmSync(pidFile, { force: true });
      home.cleanup();
      repo.cleanup();
    }
  }, 180_000);
});
