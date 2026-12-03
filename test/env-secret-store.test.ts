import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import path from "node:path";
import { ChainedSecretStore, defaultSecretStore, EnvSecretStore, KeychainSecretStore } from "../src/secret-store";
import type { SecretStore } from "../src/secret-store";
import { createTempHome } from "./support/crisolHome";
import { createFixtureRepo } from "./support/fixtureRepo";
import { runCli } from "./support/cli";
import { wrapTools } from "./support/wrappedTools";

const TOKEN = "CLAUDE_CODE_OAUTH_TOKEN";
const THROWAWAY_VALUE = "throwaway-env-value";

function fileAtBranch(repoPath: string, branch: string, file: string): string {
  return Bun.spawnSync(["git", "-C", repoPath, "show", `${branch}:${file}`]).stdout.toString("utf8");
}

function memoryStore(seed: Record<string, string> = {}): SecretStore {
  const values = new Map(Object.entries(seed));
  return { get: (name) => values.get(name), set: (name, value) => void values.set(name, value) };
}

describe("EnvSecretStore", () => {
  test("reads a value from the environment it is given", () => {
    expect(new EnvSecretStore({ [TOKEN]: THROWAWAY_VALUE }).get(TOKEN)).toBe(THROWAWAY_VALUE);
  });

  test("an unset or empty variable is a miss, never an empty token", () => {
    expect(new EnvSecretStore({}).get(TOKEN)).toBeUndefined();
    expect(new EnvSecretStore({ [TOKEN]: "" }).get(TOKEN)).toBeUndefined();
  });

  test("refuses to store a value, since the environment has no place for one", () => {
    expect(() => new EnvSecretStore({}).set(TOKEN, THROWAWAY_VALUE)).toThrow("read-only");
  });
});

describe("ChainedSecretStore", () => {
  test("the first store with a value wins, so a Keychain entry outranks the environment", () => {
    const store = new ChainedSecretStore(memoryStore({ [TOKEN]: "from-keychain" }), memoryStore({ [TOKEN]: "from-env" }));
    expect(store.get(TOKEN)).toBe("from-keychain");
  });

  test("a miss in the first store falls through to the next", () => {
    const store = new ChainedSecretStore(memoryStore(), memoryStore({ [TOKEN]: "from-env" }));
    expect(store.get(TOKEN)).toBe("from-env");
  });

  test("a miss in every store is a miss", () => {
    expect(new ChainedSecretStore(memoryStore(), memoryStore()).get(TOKEN)).toBeUndefined();
  });

  test("writes go to the first store only", () => {
    const first = memoryStore();
    const second = memoryStore();
    new ChainedSecretStore(first, second).set(TOKEN, THROWAWAY_VALUE);
    expect(first.get(TOKEN)).toBe(THROWAWAY_VALUE);
    expect(second.get(TOKEN)).toBeUndefined();
  });
});

describe("defaultSecretStore", () => {
  test("macOS reads the Keychain, then the environment", () => {
    expect(defaultSecretStore("darwin")).toBeInstanceOf(ChainedSecretStore);
  });

  test("anywhere else is the environment alone, with no `security` to spawn", () => {
    expect(defaultSecretStore("linux")).toBeInstanceOf(EnvSecretStore);
    expect(defaultSecretStore("linux")).not.toBeInstanceOf(KeychainSecretStore);
  });
});

/** Without it, a developer's own Keychain entry would answer for the one the test means to be absent. */
function withoutKeychain() {
  return process.platform === "darwin"
    ? wrapTools([{ tool: "security", subcommand: "find-generic-password", mode: { kind: "fail-always" } }])
    : undefined;
}

describe("a Run resolves the agent token through the CLI seam (--adapter fake)", () => {
  test("with the variable set and no Keychain entry, hands the Adapter the value", async () => {
    const home = createTempHome();
    const repo = createFixtureRepo();
    const tools = withoutKeychain();
    try {
      const result = await runCli(["run", "say hello", "--adapter", "fake", "--no-container", "--gate", "true", "--json"], {
        cwd: repo.path,
        home: home.path,
        env: {
          CRISOL_FAKE_SECRETS: TOKEN,
          [TOKEN]: THROWAWAY_VALUE,
          ...(tools ? { PATH: `${tools.binDir}:${process.env.PATH}` } : {}),
        },
      });

      expect(result.exitCode).toBe(0);
      const payload = JSON.parse(result.stdout);
      expect(payload).toMatchObject({ status: "verified" });
      expect(fileAtBranch(repo.path, payload.branch, `SECRET_SEEN_${TOKEN}.txt`)).toBe(THROWAWAY_VALUE);
    } finally {
      tools?.cleanup();
      home.cleanup();
      repo.cleanup();
    }
  });

  test("with the variable unset and no Keychain entry, fails naming the Secret and never a value", async () => {
    const home = createTempHome();
    const repo = createFixtureRepo();
    const tools = withoutKeychain();
    try {
      const result = await runCli(["run", "say hello", "--adapter", "fake", "--no-container", "--json"], {
        cwd: repo.path,
        home: home.path,
        env: {
          CRISOL_FAKE_SECRETS: TOKEN,
          [TOKEN]: "",
          ...(tools ? { PATH: `${tools.binDir}:${process.env.PATH}` } : {}),
        },
      });

      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain(TOKEN);
      expect(result.stderr).not.toContain(THROWAWAY_VALUE);
      expect(existsSync(path.join(home.path, "runs"))).toBe(false);
    } finally {
      tools?.cleanup();
      home.cleanup();
      repo.cleanup();
    }
  });
});
