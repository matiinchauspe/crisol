import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const PACKAGE_JSON = path.join(import.meta.dir, "..", "package.json");
const NO_AUTOLOAD_FLAGS = ["--no-compile-autoload-bunfig", "--no-compile-autoload-dotenv"];

function compileScripts(): Array<[string, string]> {
  const { scripts } = JSON.parse(readFileSync(PACKAGE_JSON, "utf8")) as { scripts: Record<string, string> };
  return Object.entries(scripts).filter(([, command]) => command.includes("--compile"));
}

describe("compiled binary does not autoload the working directory's config", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "crisol-compile-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test("every package.json script that compiles carries both no-autoload flags", () => {
    const scripts = compileScripts();
    expect(scripts.length).toBeGreaterThan(0);
    for (const [name, command] of scripts) {
      for (const flag of NO_AUTOLOAD_FLAGS) {
        expect({ script: name, hasFlag: command.includes(flag), flag }).toEqual({ script: name, hasFlag: true, flag });
      }
    }
  });

  // Crisol runs with a target repo's checkout as its cwd, so a bunfig.toml preload or a .env there
  // must never reach the binary. The probe is compiled with the flags the `build` script carries.
  test("a bunfig preload and a .env in the cwd are ignored by a binary built with the build script's flags", async () => {
    const build = compileScripts().find(([name]) => name === "build")![1];
    const flags = build.split(/\s+/).filter((token) => NO_AUTOLOAD_FLAGS.includes(token));

    const probe = path.join(dir, "probe.ts");
    writeFileSync(probe, 'console.log(`sentinel=${process.env.CRISOL_COMPILE_SENTINEL ?? "unset"}`);\n');
    const binary = path.join(dir, "probe-bin");
    const compile = Bun.spawnSync(["bun", "build", probe, "--compile", ...flags, "--outfile", binary], {
      cwd: dir,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(compile.exitCode).toBe(0);

    const cwd = path.join(dir, "target-checkout");
    mkdirSync(cwd);
    const marker = path.join(cwd, "preload-ran");
    writeFileSync(path.join(cwd, "preload.ts"), `await Bun.write(${JSON.stringify(marker)}, "ran");\n`);
    writeFileSync(path.join(cwd, "bunfig.toml"), 'preload = ["./preload.ts"]\n');
    writeFileSync(path.join(cwd, ".env"), "CRISOL_COMPILE_SENTINEL=leaked\n");

    const proc = Bun.spawn([binary], { cwd, stdout: "pipe", stderr: "pipe" });
    const [stdout, exitCode] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);

    expect(exitCode).toBe(0);
    expect(existsSync(marker)).toBe(false);
    expect(stdout.trim()).toBe("sentinel=unset");
  });
});
