import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { AGENT_ENTRY_EXIT, agentEntryArgv, execWithToken } from "../src/agent-entry";
import { ensureDefaultProjectImage, startSandbox, type Sandbox } from "../src/docker";
import { startHostSandbox } from "../src/host-sandbox";

const TOKEN = "throwaway-entry-token";

const STUB = ["bash", "-c", 'env > "$1/env"; cat <&3 > "$1/fd3"; cat > "$1/stdin"', "stub"];

const MODES: { label: string; start: (dir: string) => Promise<Sandbox> }[] = [
  {
    label: "in a container",
    start: async (dir) =>
      startSandbox({ image: await ensureDefaultProjectImage(), mountPath: dir, env: {}, id: `entry-${crypto.randomUUID().slice(0, 8)}` }),
  },
  { label: "on the host", start: async (dir) => startHostSandbox({ cwd: dir, env: {} }) },
];

for (const { label, start } of MODES) {
  describe(`the agent entry ${label} (ADR 0045)`, () => {
    let dir: string;
    let sandbox: Sandbox;

    beforeAll(async () => {
      // Real path: macOS's /var symlink would otherwise differ from the bind mount's target.
      dir = realpathSync(mkdtempSync(path.join(tmpdir(), "crisol-entry-")));
      sandbox = await start(dir);
    }, 60_000);

    afterAll(async () => {
      await sandbox.stop();
      rmSync(dir, { recursive: true, force: true });
    });

    test("exits 97 with no token line on stdin", async () => {
      const result = await sandbox.exec(agentEntryArgv(["true"]), "");
      expect(result.exitCode).toBe(AGENT_ENTRY_EXIT);
      expect(result.stderr).toContain("no token line");
    });

    test("exits 97 on an empty token line", async () => {
      const result = await sandbox.exec(agentEntryArgv(["true"]), "\nthe prompt");
      expect(result.exitCode).toBe(AGENT_ENTRY_EXIT);
      expect(result.stderr).toContain("empty token line");
    });

    test("the command reads the token from fd 3, holds none in env, and gets a prompt over 128 KiB byte-exact", async () => {
      const prompt = `fix it — ünïcode\n${"x".repeat(200 * 1024)}\nlast line`;

      const result = await execWithToken(sandbox, TOKEN, [...STUB, dir], prompt);

      expect(result.exitCode).toBe(0);
      expect(readFileSync(path.join(dir, "fd3"), "utf8")).toBe(TOKEN);
      expect(readFileSync(path.join(dir, "stdin"))).toEqual(Buffer.from(prompt, "utf8"));
      const env = readFileSync(path.join(dir, "env"), "utf8");
      expect(env).toContain("CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR=3\n");
      expect(env).not.toContain(TOKEN);
    }, 60_000);
  });
}
