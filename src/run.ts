import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { ProviderFailureError } from "./adapter";
import type { Adapter, AdapterContext, PreStartDeclaration } from "./adapter";
import { FakeAdapter } from "./adapters/fake";
import { allowlistByLevel, readRepoLevelAtCommit } from "./allowlist";
import type { AllowlistEntry } from "./allowlist";
import { readGlobalConfig, readInstructions, readRepoGates, readRepoSecretNames } from "./config";
import type { GlobalConfig } from "./config";
import { crisolChangeWarnings } from "./declaration-warning";
import { PACKAGE_CACHE_MOUNT, PACKAGE_CACHE_VOLUME, detectPackageManager, installDependencies } from "./dependencies";
import type { PackageManager } from "./dependencies";
import {
  DEFAULT_SANDBOX_CPUS,
  DEFAULT_SANDBOX_MEMORY,
  assertDockerReachable,
  ensureImageFromDockerfile,
  removeRunSandboxes,
  startSandbox,
} from "./docker";
import type { MountSpec, Sandbox } from "./docker";
import { startHostSandbox } from "./host-sandbox";
import { addTrackedSize, runDirSizeBytes } from "./gc";
import { checkCommitted, formatGateFeedback, resolveGates, runGates, snapshotInstallDirt } from "./gates";
import type { Gate, InstallDirt } from "./gates";
import { createInternalNetwork, ensureProxyImage, removeNetworkByRunId, startNetworkWall } from "./network";
import type { Blocked, NetworkMode, NetworkWall, WallPolicy } from "./network";
import { assertContainerPlatform } from "./platform";
import { readProjectDockerfile, resolveProjectLayer } from "./project-layer";
import { readRepoServices, startServices } from "./services";
import type { ServiceRuntime, ServiceSpec } from "./services";
import {
  branchExists,
  branchSha,
  checkedOutWorktree,
  checkoutNewBranch,
  cloneBranchSha,
  cloneLocal,
  currentRefName,
  discoverGitRoot,
  fetchBack,
  fetchCloneObjects,
  hasPrefixCollision,
  isReachableFromClonedRefs,
  isValidBranchName,
  putCloneBranchBack,
  readIdentity,
  resolveBaseSha,
  scanCommitsForWarnings,
  tagExists,
  unsetOriginUrl,
} from "./git";
import type { GitIdentity } from "./git";
import {
  crisolHome,
  runDir,
  runCloneResetPath,
  runGatesPath,
  runHostGroupsPath,
  runInstallDirtPath,
  runLockPath,
  runLogPath,
  runPidPath,
  runPromptPath,
  runRepoPath,
  runResultPath,
  runSessionIdPath,
  runSessionStorePath,
  runsRoot,
  runTenazaRecordPath,
  runTenazaSinkPath,
} from "./paths";
import { readResult, runsNamingBranch } from "./runs";
import type { BranchClaim } from "./runs";
import { defaultSecretStore } from "./secret-store";
import type { SecretStore } from "./secret-store";
import { acquireSlot, adoptLock, tryLockRun } from "./slots";
import type { HeldLock, Slot } from "./slots";
import { readStopLine } from "./stop-line";
import type { StopReason } from "./stop-line";
import { assertPreambleNamesGates, buildPrompt, defaultPreamble, resolveSharedInputs, resolveTask } from "./task";
import type { ResolvedInputs, TaskInput } from "./task";

export type { Gate } from "./gates";
export type { Blocked, NetworkMode } from "./network";

export type RunStatus = "verified" | "unverified" | "not-converged" | StopReason;

const DEFAULT_BRANCH_PREFIX = "crisol";

const DEFAULT_MAX_ITERATIONS = 5;
const DEFAULT_CEILING_MS = 60 * 60 * 1000;

const DEFAULT_MAX_PARALLEL = 3;

export function resolveMaxParallel(globalConfig: GlobalConfig): number {
  return globalConfig.maxParallel ?? DEFAULT_MAX_PARALLEL;
}

export function resolveCapacityLimits(globalConfig: GlobalConfig): { cpus: number; memory: string } {
  return {
    cpus: globalConfig.cpus ?? DEFAULT_SANDBOX_CPUS,
    memory: globalConfig.memory ?? DEFAULT_SANDBOX_MEMORY,
  };
}

/** Per Run beats `~/.crisol/config` beats the default, each knob on its own. */
export function resolveCeiling(
  perRun: { maxIterations?: number; ceilingMs?: number },
  globalConfig: GlobalConfig,
  defaults: { maxIterations: number; ceilingMs: number },
): { maxIterations: number; ceilingMs: number } {
  const configCeilingMs =
    globalConfig.timeoutMinutes !== undefined ? globalConfig.timeoutMinutes * 60 * 1000 : undefined;
  return {
    maxIterations: perRun.maxIterations ?? globalConfig.maxIterations ?? defaults.maxIterations,
    ceilingMs: perRun.ceilingMs ?? configCeilingMs ?? defaults.ceilingMs,
  };
}

/**
 * Fields are only ever added, never renamed or removed, within 0.x. `reason` is set only for
 * `not-converged`.
 */
export interface RunResult {
  run: string;
  branch: string;
  base: string;
  status: RunStatus;
  reason?: string;
  /** Which Adapter made this round. Absent for a Run that ended before resolving one, or whose Adapter has no name. */
  adapter?: string;
  /** The model this round asked the Adapter for. Absent when none was named, so the agent CLI chose its default. */
  model?: string;
  /** A Continuation keeps it. */
  noProjectSettings?: true;
  /** Set when the Run used the host as its Sandbox; a Continuation keeps it. */
  noContainer?: true;
  iterations: number;
  gates: Gate[];
  network: NetworkMode;
  blocked: Blocked[];
  reached?: Blocked[];
  warnings: string[];
  /**
   * Whether Fetch-back brought the branch into the host repo. `false` leaves it to `crisol recover`
   * when the Run made its Clone; a Run that ended before its Slot never cut a branch.
   */
  fetchBack: boolean;
  /** Epoch ms when this result was written. `crisol gc`'s 7-day rule reads this, never a dir's own birthtime. */
  finishedAt: number;
  /**
   * The agent's last message of the Run's last iteration, verbatim as the Adapter received it.
   * Absent when no iteration finished, or the Adapter could not read one. Crisol reads nothing in
   * it but the Stop line.
   */
  finalMessage?: string;
}

/**
 * Carried on a `run()` rejection when the Run result was still computed and written. `cli.ts`
 * prints it under `--json` even though the Run failed.
 */
export interface RunFailure {
  result?: RunResult;
}

function attachResult(error: unknown, result: RunResult): unknown {
  if (error instanceof Error) (error as Error & RunFailure).result = result;
  return error;
}

/**
 * What the Run lock file holds: where `crisol recover` finds a dead Run's branch and host repo, and
 * what it builds a Run result from when the dead round never wrote one. A lock written by a Crisol
 * from before the round fields existed holds only `host` and `branch`.
 */
export interface RunLockRecord {
  host: string;
  branch: string;
  /** `<ref>@<sha>`, as the Run result records it. */
  base?: string;
  network?: NetworkMode;
  adapter?: string;
  model?: string;
  noContainer?: true;
  noProjectSettings?: true;
  extract?: true;
  /**
   * The host branch's sha when the round began, `null` if it did not exist. Fetch-back overwrites
   * only a branch still at it, or fast-forwards. Absent in a lock record that predates the field.
   */
  roundStart?: string | null;
}

type RoundRecord = Omit<RunLockRecord, "host" | "branch">;

export interface RunOptions extends TaskInput {
  cwd: string;
  base?: string;
  /** Pins the commit `base` names, so a fan-out cuts every Run from one commit even if the ref moves meanwhile. */
  baseSha?: string;
  name?: string;
  home?: string;
  adapter?: Adapter;
  model?: string;
  /** Test seam: forces a run-id collision. */
  generateRunId?: () => string;
  /** Test seam: a real `docker build` cannot be made to fail on demand. */
  ensureImage?: () => Promise<string>;
  /** Test seam: a real proxy-image build cannot be made to fail on demand either. */
  ensureProxyImage?: () => Promise<string>;
  /** `--gate`; absent or empty falls through to the repo's Gates. */
  gates?: readonly string[];
  maxIterations?: number;
  ceilingMs?: number;
  network?: NetworkMode;
  /**
   * Runs the agent and the Gates as processes of this host, with no container and so no network
   * wall: the Run result reports `network: "open"`, whatever `network` says.
   */
  noContainer?: boolean;
  /**
   * A Run over code you do not trust must never load that code's agent config. A Continuation keeps
   * it from the Run it takes up. An Adapter that cannot honour it refuses the Run before any Clone
   * exists.
   */
  noProjectSettings?: boolean;
  /** Defaults to the login Keychain then the host environment, which a test must never touch. */
  secretStore?: SecretStore;
  /** Called once if every Slot is taken and the Run starts waiting for one. */
  onSlotWait?: (maxParallel: number) => void;
  /** Called with each warning the human must act on now, such as a Sandbox left running. */
  onWarning?: (warning: string) => void;
  /** Called once a provider failure is caught, so a sibling Task still waiting for a Slot can give up rather than start into the same outage. */
  onProviderFailure?: (reason: string) => void;
  /** A Run with no reserved-action guard can take one unasked, so it says so once, before any Slot wait. */
  onUnguarded?: (line: string) => void;
  /** Called once a Continuation with no explicit `--adapter` inherits the one its Run recorded. */
  onAdapterInherited?: (adapterName: string, runId: string) => void;
  /**
   * Builds a named Adapter when a Continuation inherits one, since `run()` keeps no mapping of
   * its own — the CLI passes its own `createAdapter` table. With none supplied, inheriting
   * refuses rather than guessing which Adapter to run.
   */
  adapterByName?: (name: string) => Adapter;
  /**
   * Aborts a Run still waiting for a Slot. A Run past its Slot stops on its own signal handlers,
   * and treats a signal already aborted, with the signal's name as `reason`, as one received.
   */
  signal?: AbortSignal;
  /** Set in the process `crisol run --detach` started: the Run is already reserved, and its lock inherited. */
  detached?: DetachedHandoff;
  /** `--continue`: the branch of a finished Run to take up again, with the Task as the new request. */
  continue?: string;
  /**
   * With `continue`: the one turn asks the agent for something to read, not for work, so no Gate
   * runs, no iteration is spent, and the Run result keeps its status, Gates and iteration count.
   */
  extract?: boolean;
}

export interface DetachedHandoff {
  run: string;
  lockFd: number;
}

function generateRunId(): string {
  return crypto.randomUUID().replace(/-/g, "").slice(0, 8);
}

/** Names every host a user or repo level brought, since a cloned repo's level widens this Run unseen. */
function formatAllowlistLevels(entries: readonly AllowlistEntry[]): string {
  const builtIn = entries.filter((entry) => entry.level === "built-in").length;
  const named = (["user", "repo"] as const).map((level) => {
    const hosts = entries.filter((entry) => entry.level === level).map((entry) => entry.host);
    return `${level}: ${hosts.length > 0 ? hosts.join(", ") : "none"}`;
  });
  return [`${builtIn} built-in`, ...named].join("; ");
}

function formatCounts(entries: readonly Blocked[]): string {
  return entries.map((b) => `${b.host}${b.port !== undefined ? `:${b.port}` : ""}=${b.count}`).join(", ");
}

function appendLog(logPath: string, line: string): void {
  appendFileSync(logPath, `[${new Date().toISOString()}] ${line}\n`);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isEexist(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { code?: string }).code === "EEXIST";
}

interface Reservation {
  id: string;
  branch: string;
  host: string;
  lock: HeldLock;
  /** A Continuation's only: the lock's mtime before its reservation rewrote it. */
  priorLockTime?: Date;
}

/**
 * The record is written only once the lock is held, and `crisol recover` skips a lock with no
 * record, so recover never takes the lock of a Run still being reserved.
 */
function lockRun(id: string, home: string, record: RunLockRecord): HeldLock {
  const lockPath = runLockPath(id, home);
  const lock = tryLockRun(lockPath);
  if (!lock) throw new Error(`Run ${id}'s lock is already held by another process.`);
  writeFileSync(lockPath, JSON.stringify(record));
  return lock;
}

/**
 * `mkdir` without `recursive`, so an existing Run dir is never reused and truncated; a collision
 * retries with a fresh id, as does a colliding default branch. A plain branch named `crisol`
 * collides with every id, so `assertDefaultPrefixAvailable` refuses it before this loop.
 */
function reserveRun(
  hostRepoPath: string,
  home: string,
  explicitName: string | undefined,
  generateId: () => string,
  round: RoundRecord,
  maxAttempts = 20,
): Reservation {
  mkdirSync(runsRoot(home), { recursive: true });
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const id = generateId();
    const branch = explicitName ?? `${DEFAULT_BRANCH_PREFIX}/${id}`;
    if (
      explicitName === undefined &&
      (branchExists(hostRepoPath, branch) ||
        tagExists(hostRepoPath, branch) ||
        hasPrefixCollision(hostRepoPath, branch))
    ) {
      continue;
    }
    try {
      mkdirSync(runDir(id, home));
    } catch (error) {
      if (!isEexist(error)) throw error;
      continue;
    }
    return { id, branch, host: hostRepoPath, lock: lockRun(id, home, { host: hostRepoPath, branch, ...round }) };
  }
  throw new Error(`Could not allocate a unique run id after ${maxAttempts} attempts.`);
}

function assertDefaultPrefixAvailable(hostRepoPath: string): void {
  if (branchExists(hostRepoPath, DEFAULT_BRANCH_PREFIX)) {
    throw new Error(
      `A branch named "${DEFAULT_BRANCH_PREFIX}" already exists in ${hostRepoPath}; it would ` +
        `collide with every default-named Run's branch ("${DEFAULT_BRANCH_PREFIX}/<id>"). Pass ` +
        `--name to choose an explicit branch name.`,
    );
  }
}

/** Without it, an unreachable sha fails deep inside `checkoutNewBranch` with git's misleading "is not a commit". */
function assertBaseReachable(hostRepoPath: string, baseRef: string, baseSha: string): void {
  if (!isReachableFromClonedRefs(hostRepoPath, baseSha)) {
    throw new Error(
      `"${baseRef}" resolved to ${baseSha}, which exists in ${hostRepoPath} but isn't reachable ` +
        `from a local branch, a tag, or HEAD (it may be a remote-tracking ref, a stash entry, or a ` +
        `force-deleted/rewritten commit) — the Clone only ever receives objects reachable from those ` +
        `three. Check out or fast-forward a local branch onto ${baseSha}, then pass that branch as --base.`,
    );
  }
}

/** A `refs/` name would be double-qualified once Fetch-back prefixes `refs/heads/`. */
function assertBranchAvailable(hostRepoPath: string, name: string): void {
  if (!isValidBranchName(name)) {
    throw new Error(`"${name}" is not a valid git branch name.`);
  }
  if (name.startsWith("refs/")) {
    throw new Error(
      `"${name}" starts with "refs/"; pass a plain branch name, not a fully-qualified ref.`,
    );
  }
  if (branchExists(hostRepoPath, name)) {
    throw new Error(`Branch "${name}" already exists in ${hostRepoPath}; choose a different --name.`);
  }
  if (tagExists(hostRepoPath, name)) {
    throw new Error(
      `"${name}" is already a tag in ${hostRepoPath}; choose a --name that isn't ambiguous with a tag.`,
    );
  }
  if (hasPrefixCollision(hostRepoPath, name)) {
    throw new Error(
      `"${name}" conflicts with an existing branch that shares its path (a branch cannot be both ` +
        `a file and a directory in git's ref storage); choose a different --name.`,
    );
  }
}

function assertDeclaredSecretsPresent(names: readonly string[]): void {
  const missing = names.filter((name) => process.env[name] === undefined);
  if (missing.length > 0) {
    throw new Error(
      `Declared secret${missing.length > 1 ? "s" : ""} missing from the host environment: ` +
        `${missing.join(", ")}. Export ${missing.length > 1 ? "them" : "it"} before running \`crisol run\`.`,
    );
  }
}

function resolveAdapterSecretValues(
  secretStore: SecretStore,
  names: readonly string[],
): Record<string, string> {
  const values: Record<string, string> = {};
  const missing: string[] = [];
  for (const name of names) {
    const value = secretStore.get(name);
    if (value === undefined) {
      missing.push(name);
    } else {
      values[name] = value;
    }
  }
  if (missing.length > 0) {
    throw new Error(
      `Secret${missing.length > 1 ? "s" : ""} not found in the host environment or Crisol's Keychain entry: ` +
        `${missing.join(", ")}. Export ${missing.length > 1 ? "them" : "it"}, or on macOS run \`crisol auth\` first.`,
    );
  }
  return values;
}

const INTERRUPTING_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

interface Interruption {
  readonly by: string | undefined;
  readonly rejected: Promise<never>;
  throwIfInterrupted(): void;
  disarm(): void;
}

function interruptedError(by: string): Error {
  return new Error(`Run interrupted by ${by}`);
}

/**
 * Armed once the Run holds its Slot (until then the caller's `signal` stops it), and held through
 * teardown and Fetch-back. A later signal is logged and otherwise ignored: Crisol never abandons
 * a teardown half way. SIGKILL remains for that, and `crisol recover` for what it leaves behind.
 */
function armInterruption(logPath: string, alreadyAborted: AbortSignal | undefined): Interruption {
  let by: string | undefined;
  let reject!: (error: Error) => void;
  const rejected = new Promise<never>((_, rejectWith) => {
    reject = rejectWith;
  });
  // A signal can land before anything races this promise.
  rejected.catch(() => {});

  const onSignal = (signal: string) => {
    appendLog(logPath, `received ${signal}; tearing the Sandbox down, Fetch-back still runs`);
    if (by !== undefined) return;
    by = signal;
    reject(interruptedError(signal));
  };
  for (const signal of INTERRUPTING_SIGNALS) process.on(signal, onSignal);
  // The signal reached the caller's handler while this Run was leaving the Slot queue.
  if (alreadyAborted?.aborted) {
    onSignal(typeof alreadyAborted.reason === "string" ? alreadyAborted.reason : "abort");
  }

  return {
    get by() {
      return by;
    },
    rejected,
    throwIfInterrupted() {
      if (by !== undefined) throw interruptedError(by);
    },
    disarm() {
      for (const signal of INTERRUPTING_SIGNALS) process.off(signal, onSignal);
    },
  };
}

class CeilingReached extends Error {
  constructor(readonly ceilingMs: number) {
    super(`ceiling reached: ${ceilingMs}ms wall clock ran out`);
    this.name = "CeilingReached";
  }
}

interface WallClock {
  readonly reached: Promise<never>;
  throwIfReached(): void;
  disarm(): void;
}

/** A timer, not a check between steps: a turn or Gate that never returns gets no step to check at. */
function armWallClock(ceilingMs: number): WallClock {
  const deadline = Date.now() + ceilingMs;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const reached = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new CeilingReached(ceilingMs)), ceilingMs);
  });
  // The budget can run out before anything races this promise.
  reached.catch(() => {});
  return {
    reached,
    throwIfReached() {
      if (Date.now() >= deadline) throw new CeilingReached(ceilingMs);
    },
    disarm() {
      clearTimeout(timer);
    },
  };
}

/** A signal that lands during a synchronous git call reaches its handler only once the event loop turns. */
function letSignalsLand(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

/**
 * Removes the Sandbox, retrying by label when its handle fails or never came back. Never
 * throws; returns a warning when the container is still there.
 */
async function tearDown(
  sandbox: Sandbox | undefined,
  id: string,
  logPath: string,
  container: boolean,
): Promise<string | undefined> {
  if (sandbox) {
    const stopped = await sandbox.stop();
    if (stopped.ok) {
      appendLog(logPath, `sandbox ${sandbox.containerId} stopped`);
      return undefined;
    }
    appendLog(logPath, `sandbox ${sandbox.containerId} FAILED to stop: ${stopped.stderr}; retrying by label`);
  }
  // Nothing is labelled without a container, and the sweep would ask a Docker this host may not have.
  if (!container) return undefined;
  const removed = await removeRunSandboxes(id);
  if (removed.ok) {
    if (removed.removed > 0) appendLog(logPath, `sandbox removed by label crisol.run=${id}`);
    return undefined;
  }
  appendLog(logPath, `sandbox removal by label crisol.run=${id} FAILED: ${removed.stderr}`);
  return (
    `Sandbox crisol-${id} could not be removed (${removed.stderr || "docker failed"}); ` +
    `remove it with \`docker rm -f crisol-${id}\`.`
  );
}

interface PreparedRun {
  home: string;
  hostRepoPath: string;
  identity: GitIdentity;
  instructions: string | undefined;
  prompt: string;
  baseRef: string;
  baseSha: string;
  gates: readonly string[];
  maxParallel: number;
  maxIterations: number;
  ceilingMs: number;
  cpus: number;
  memory: string;
  adapter: Adapter;
  preStart: PreStartDeclaration;
  adapterSecretValues: Record<string, string>;
  repoSecretNames: string[];
  image: string | undefined;
  proxyImage: string | undefined;
  allowlist: AllowlistEntry[];
  services: ServiceSpec[];
  noContainer: boolean;
  noProjectSettings: boolean;
  network: NetworkMode;
  continued?: ContinuedRun;
  extract: boolean;
  model: string | undefined;
}

interface ContinuedRun {
  id: string;
  branch: string;
  baseRef: string;
  baseSha: string;
  sessionId: string;
  /** Absent for a Run that predates `gates.json`. */
  gates?: readonly string[];
  adapterName?: string;
  model?: string;
  noContainer: boolean;
  noProjectSettings: boolean;
  roundStart: string | null;
  result: RunResult;
}

function readKeptGates(id: string, home: string): readonly string[] | undefined {
  const file = runGatesPath(id, home);
  if (!existsSync(file)) return undefined;
  const gates: unknown = JSON.parse(readFileSync(file, "utf8"));
  return Array.isArray(gates) && gates.every((gate) => typeof gate === "string") ? gates : undefined;
}

/** Empty for a Run that predates `install-dirt.json`: excusing nothing is the safe reading. */
function readKeptInstallDirt(id: string, home: string): InstallDirt[] {
  const file = runInstallDirtPath(id, home);
  if (!existsSync(file)) return [];
  const dirt: unknown = JSON.parse(readFileSync(file, "utf8"));
  if (!Array.isArray(dirt)) return [];
  return dirt.filter(
    (entry): entry is InstallDirt => typeof entry?.path === "string" && typeof entry?.fingerprint === "string",
  );
}

function readKeptSessionId(id: string, home: string): string | undefined {
  try {
    const sessionId = readFileSync(runSessionIdPath(id, home), "utf8").trim();
    return sessionId === "" ? undefined : sessionId;
  } catch {
    return undefined;
  }
}

/**
 * Both failures below leave the Clone's branch diverged from the host for good once a round has
 * run on top of it, so a Continuation checks for them before any Sandbox starts rather than only
 * at Fetch-back.
 */
function assertBranchContinuable(hostRepoPath: string, clonePath: string, branch: string): string | null {
  const worktree = checkedOutWorktree(hostRepoPath, branch);
  if (worktree !== undefined) {
    throw new Error(
      `Branch "${branch}" is checked out at ${worktree}; Fetch-back cannot update a branch git has ` +
        `checked out. Check out something else there, then continue "${branch}" again.`,
    );
  }
  const hostSha = branchSha(hostRepoPath, branch);
  const cloneSha = cloneBranchSha(clonePath, branch);
  if (hostSha !== cloneSha) {
    throw new Error(
      `Branch "${branch}" is at ${hostSha ?? "no such branch"} in ${hostRepoPath}, but at ` +
        `${cloneSha ?? "no such branch"} in its Run's Clone. A Continuation needs the two to match, so none ` +
        `started; which side to bring forward is yours to decide.`,
    );
  }
  return hostSha ?? null;
}

/**
 * `crisol gc` only ever collects a Run whose Fetch-back already completed (`planGc`'s own first
 * check), so a claimant with no Clone and `fetchBack: true` can only have lost it to `gc`; one with
 * `fetchBack: false` never made a Clone to begin with, since nothing else ever removes `repo/`.
 */
function describeCloneless(claim: BranchClaim, branch: string): string {
  const cause = claim.fetchBack ? "`crisol gc` collected it" : "it ended before it ever held a Slot and never made one";
  return `Run ${claim.run} names branch "${branch}" in its Run result but has no Clone to resume from (${cause})`;
}

function findContinuedRun(hostRepoPath: string, home: string, branch: string): ContinuedRun {
  const claims = runsNamingBranch(home, hostRepoPath, branch);
  const owners = claims.filter((claim) => claim.hasClone).map((claim) => claim.run);
  if (owners.length === 0) {
    if (claims.length === 0) {
      throw new Error(
        `No finished Run of ${hostRepoPath} names branch "${branch}" in its Run result, so there is nothing to ` +
          "continue. `crisol status` lists every Run and its branch.",
      );
    }
    throw new Error(`${claims.map((claim) => describeCloneless(claim, branch)).join("; ")}, so it cannot be continued.`);
  }
  if (owners.length > 1) {
    throw new Error(
      `Branch "${branch}" is claimed by ${owners.length} Runs (${owners.join(", ")}); a Continuation takes up ` +
        "exactly one, so none was started.",
    );
  }
  const id = owners[0]!;
  const clonePath = runRepoPath(id, home);
  if (!existsSync(clonePath)) {
    throw new Error(`Run ${id}'s Clone is gone (\`crisol gc\` collected it), so branch "${branch}" cannot be continued.`);
  }
  const roundStart = assertBranchContinuable(hostRepoPath, clonePath, branch);
  const sessionId = readKeptSessionId(id, home);
  if (sessionId === undefined) {
    throw new Error(`Run ${id} kept no agent session, so branch "${branch}" cannot be continued.`);
  }
  const ownerResult = readResult(id, home)!;
  const base = ownerResult.base;
  const at = base.lastIndexOf("@");
  return {
    id,
    branch,
    baseRef: base.slice(0, at),
    baseSha: base.slice(at + 1),
    sessionId,
    gates: readKeptGates(id, home),
    adapterName: ownerResult.adapter,
    model: ownerResult.model,
    noContainer: ownerResult.noContainer === true,
    noProjectSettings: ownerResult.noProjectSettings === true,
    roundStart,
    result: ownerResult,
  };
}

function assertContinuableAdapterNamed(adapter: Adapter): Adapter {
  if (adapter.continueSession !== undefined && adapter.name === undefined) {
    throw new Error(
      "This Adapter implements continueSession but has no name, so a Run it makes would record no Adapter " +
        "for a Continuation to inherit or match; give it a name.",
    );
  }
  return adapter;
}

function assertAdapterContinues(adapter: Adapter, continued: ContinuedRun): void {
  if (adapter.continueSession === undefined) {
    throw new Error(`This Adapter cannot continue a session, so branch "${continued.branch}" cannot be continued.`);
  }
  assertContinuableAdapterNamed(adapter);
}

/**
 * A host Sandbox is the host's own filesystem, so an Adapter that needs a directory of the Run's
 * mounted over a path inside the Sandbox has nowhere to put it. Refused before any Clone exists.
 */
function assertHostCanRun(adapter: Adapter, preStart: PreStartDeclaration): void {
  const needs = [
    preStart.mounts.length > 0 && "mounts",
    adapter.sessionStore !== undefined && adapter.hostSessionEnv === undefined && "a session store",
    preStart.eventSink !== undefined && "an event sink",
  ].filter((need): need is string => typeof need === "string");
  if (needs.length === 0) return;
  throw new Error(
    `The ${adapter.name ?? "given"} Adapter needs ${needs.join(" and ")} inside the Sandbox, which --no-container ` +
      "cannot give it; only an Adapter that declares none, such as the fake Adapter, runs without a container.",
  );
}

/** Called before any Sandbox starts, so every Adapter refusal here costs no Docker work. */
function resolveAdapter(
  requested: Adapter | undefined,
  continued: ContinuedRun | undefined,
  byName: ((name: string) => Adapter) | undefined,
  onInherited: ((adapterName: string, runId: string) => void) | undefined,
): Adapter {
  if (continued === undefined) return assertContinuableAdapterNamed(requested ?? new FakeAdapter());
  if (requested !== undefined) {
    assertAdapterContinues(requested, continued);
    if (continued.adapterName !== undefined && requested.name !== continued.adapterName) {
      throw new Error(
        `Branch "${continued.branch}" was made with Adapter "${continued.adapterName}", not ` +
          `"${requested.name}"; pass --adapter ${continued.adapterName} to continue it, or start a fresh Run.`,
      );
    }
    return requested;
  }
  if (continued.adapterName === undefined) {
    throw new Error(
      `Run ${continued.id} kept no record of which Adapter made it; pass --adapter to continue branch "${continued.branch}".`,
    );
  }
  if (byName === undefined) {
    throw new Error(
      `Branch "${continued.branch}" inherits Adapter "${continued.adapterName}", but no adapterByName was ` +
        "given to build one; pass --adapter explicitly, or supply adapterByName.",
    );
  }
  const inherited = byName(continued.adapterName);
  assertAdapterContinues(inherited, continued);
  onInherited?.(continued.adapterName, continued.id);
  return inherited;
}

/**
 * `savedPrompt` is the prompt the detaching process resolved, so a detached Run never re-reads a
 * user's path. `sharedInputs` is a fan-out's Template and `--context` files, read once by its
 * caller for the same reason.
 */
async function prepareRun(options: RunOptions, savedPrompt?: string, sharedInputs?: ResolvedInputs): Promise<PreparedRun> {
  const home = options.home ?? crisolHome();
  const hostRepoPath = discoverGitRoot(options.cwd);
  if (!hostRepoPath) {
    throw new Error(`Not inside a git repo: ${options.cwd}`);
  }

  // Every validation below runs BEFORE any side effect — no mkdir, no clone, no docker run.
  const identity = readIdentity(hostRepoPath);
  const instructions = readInstructions(home);

  if (options.extract === true && options.continue === undefined) {
    throw new Error("An extraction turn goes to a Run that already ran; it needs `continue` to name that Run's branch.");
  }
  const continued = options.continue !== undefined ? findContinuedRun(hostRepoPath, home, options.continue) : undefined;
  let baseRef: string;
  let baseSha: string;
  if (continued !== undefined) {
    ({ baseRef, baseSha } = continued);
  } else {
    baseRef = options.base ?? currentRefName(hostRepoPath);
    baseSha = options.baseSha ?? resolveBaseSha(hostRepoPath, baseRef);
    assertBaseReachable(hostRepoPath, baseRef, baseSha);
    if (options.name !== undefined) {
      assertBranchAvailable(hostRepoPath, options.name);
    } else {
      assertDefaultPrefixAvailable(hostRepoPath);
    }
  }

  const resolved =
    savedPrompt === undefined ? resolveTask(options, options.cwd, home, hostRepoPath, baseSha, sharedInputs) : undefined;

  const gates = resolveGates(options.gates, continued?.gates ?? readRepoGates(hostRepoPath, baseSha));
  const globalConfig = readGlobalConfig(home);
  const maxParallel = resolveMaxParallel(globalConfig);
  const { maxIterations, ceilingMs } = resolveCeiling(
    { maxIterations: options.maxIterations, ceilingMs: options.ceilingMs },
    globalConfig,
    { maxIterations: DEFAULT_MAX_ITERATIONS, ceilingMs: DEFAULT_CEILING_MS },
  );
  const { cpus, memory } = resolveCapacityLimits(globalConfig);

  const declaredRepoSecretNames = readRepoSecretNames(hostRepoPath, baseSha);
  assertDeclaredSecretsPresent(declaredRepoSecretNames);

  if (continued !== undefined && options.noContainer !== undefined && options.noContainer !== continued.noContainer) {
    throw new Error(
      `Branch "${continued.branch}" began ${continued.noContainer ? "on the host (--no-container)" : "in a container"}, and a Run ` +
        `is continued in the mode it began in, so it cannot be continued ${continued.noContainer ? "in a container" : "with --no-container"}.`,
    );
  }
  const noContainer = options.noContainer === true || continued?.noContainer === true;
  if (noContainer && options.network !== undefined && options.network !== "open") {
    throw new Error(`This Run has no container and so no network wall; --network ${options.network} cannot be enforced.`);
  }
  const noProjectSettings = options.noProjectSettings === true || continued?.noProjectSettings === true;
  const network = networkOf(noContainer, options.network);

  // Only a wall enforces the levels, so only an allowlist Run reads them: a bad line in one fails
  // that Run now, and never breaks the learn or open escape hatches.
  const allowlist = network === "allowlist" ? allowlistByLevel(home, readRepoLevelAtCommit(hostRepoPath, baseSha)) : [];

  // Validated before any side effect, like every other `.crisol/` declaration: a bad compose key
  // fails the Run here, before a Clone or a branch exists.
  const services = readRepoServices(hostRepoPath, baseSha);
  if (noContainer && services.length > 0) {
    throw new Error(
      `This repo declares Services (${services.map((service) => service.name).join(", ")}), which run as containers; ` +
        "it cannot run with --no-container.",
    );
  }

  const projectLayer = resolveProjectLayer(readProjectDockerfile(hostRepoPath, baseSha));

  if (!noContainer) {
    assertContainerPlatform();
    assertDockerReachable();
  }

  const adapter = resolveAdapter(options.adapter, continued, options.adapterByName, options.onAdapterInherited);
  let prompt = savedPrompt ?? "";
  if (resolved !== undefined) {
    // The Preamble promises Gates and a commit-and-stop routine, none of which an extraction turn has.
    if (options.extract === true) {
      prompt = buildPrompt(undefined, resolved);
    } else {
      const preamble = adapter.preamble?.(gates) ?? defaultPreamble(gates);
      assertPreambleNamesGates(preamble, gates);
      prompt = buildPrompt(preamble, resolved);
    }
  }
  if (noProjectSettings && adapter.canIgnoreProjectSettings !== true) {
    throw new Error(
      `The ${adapter.name ?? "given"} Adapter cannot start the agent without the checkout's agent config, ` +
        "so --no-project-settings cannot be honoured; the Run was not started.",
    );
  }
  const preStart = adapter.declarePreStart(projectLayer.tag, noContainer);
  if (noContainer) assertHostCanRun(adapter, preStart);
  const secretStore = options.secretStore ?? defaultSecretStore();
  const adapterSecretValues = resolveAdapterSecretValues(secretStore, preStart.envNames);
  // The agent's token stays out of the install and the Gates even when the repo names it.
  const repoSecretNames = declaredRepoSecretNames.filter((name) => !preStart.envNames.includes(name));

  // `options.ensureImage` is a test seam that bypasses both layers.
  const ensureImage = async (): Promise<string> => {
    if (options.ensureImage !== undefined) return options.ensureImage();
    await ensureImageFromDockerfile(projectLayer.tag, projectLayer.dockerfile);
    return preStart.ensureImage !== undefined ? preStart.ensureImage() : projectLayer.tag;
  };
  const ensureProxyImageFn = options.ensureProxyImage ?? ensureProxyImage;
  // An offline first Run must fail here, never after leaving a Clone and a branch behind —
  // the Allowlist proxy's image is resolved pre-flight for the same reason the Sandbox's is.
  const [image, proxyImage] = noContainer
    ? [undefined, undefined]
    : await Promise.all([ensureImage(), options.network === "open" ? undefined : ensureProxyImageFn()]);

  return {
    home,
    hostRepoPath,
    identity,
    instructions,
    prompt,
    baseRef,
    baseSha,
    gates,
    maxParallel,
    maxIterations,
    ceilingMs,
    cpus,
    memory,
    adapter,
    preStart,
    adapterSecretValues,
    repoSecretNames,
    image,
    proxyImage,
    allowlist,
    services,
    noContainer,
    noProjectSettings,
    network,
    continued,
    extract: continued !== undefined && options.extract === true,
    // Without this a Continuation would silently fall back to the CLI's default model mid-session.
    model: options.model ?? continued?.model,
  };
}

/** A host Sandbox has no wall, so the Run reports the open network it actually has. */
function networkOf(noContainer: boolean, network: NetworkMode | undefined): NetworkMode {
  return noContainer ? "open" : (network ?? "allowlist");
}

function roundRecord(prepared: PreparedRun): RoundRecord {
  return {
    base: `${prepared.baseRef}@${prepared.baseSha}`,
    network: prepared.network,
    ...(prepared.adapter.name !== undefined ? { adapter: prepared.adapter.name } : {}),
    ...(prepared.model !== undefined ? { model: prepared.model } : {}),
    ...(prepared.noContainer ? { noContainer: true as const } : {}),
    ...(prepared.noProjectSettings ? { noProjectSettings: true as const } : {}),
    ...(prepared.extract ? { extract: true as const } : {}),
    roundStart: prepared.continued?.roundStart ?? null,
  };
}

function reserveFresh(prepared: PreparedRun, options: RunOptions): Reservation {
  const { home, hostRepoPath } = prepared;
  let reservation: Reservation | undefined;
  try {
    reservation = reserveRun(
      hostRepoPath,
      home,
      options.name,
      options.generateRunId ?? generateRunId,
      roundRecord(prepared),
    );
    writeFileSync(runLogPath(reservation.id, home), "");
    writeFileSync(runPromptPath(reservation.id, home), prepared.prompt);
    writeFileSync(runGatesPath(reservation.id, home), JSON.stringify(prepared.gates));
  } catch (error) {
    reservation?.lock.release();
    throw error;
  }
  appendLog(
    runLogPath(reservation.id, home),
    `run ${reservation.id} reserved: prompt in ${runPromptPath(reservation.id, home)} ` +
      `base=${prepared.baseRef}@${prepared.baseSha} branch=${reservation.branch}`,
  );
  return reservation;
}

/**
 * Re-takes the finished Run's own lock, so a second Continuation of it, or `crisol recover`, waits
 * out this one. The log is appended to, never reset: it is the only record of earlier rounds.
 */
function reserveContinuation(prepared: PreparedRun, continued: ContinuedRun, options: RunOptions): Reservation {
  const { home, hostRepoPath } = prepared;
  const priorLockTime = statSync(runLockPath(continued.id, home)).mtime;
  const lock = lockRun(continued.id, home, { host: hostRepoPath, branch: continued.branch, ...roundRecord(prepared) });
  appendLog(
    runLogPath(continued.id, home),
    `continuation of ${continued.branch} reserved, resuming session ${continued.sessionId}: ` +
      `prompt ${JSON.stringify(prepared.prompt)}`,
  );
  return { id: continued.id, branch: continued.branch, host: hostRepoPath, lock, priorLockTime };
}

/**
 * A Continuation that ends before its Slot leaves the Run result as the last round wrote it: that
 * round's branch and status still stand, and this one changed nothing. Its reservation bumped the
 * lock's mtime, which `resultIsStale` reads as a round that began and died, so the mtime goes back.
 */
function endUnstartedContinuation(reservation: Reservation, home: string, signal: AbortSignal | undefined, error: unknown): void {
  const reason = signal?.aborted ? `interrupted: ${typeof signal.reason === "string" ? signal.reason : "abort"}` : `error: ${errorMessage(error)}`;
  try {
    if (reservation.priorLockTime !== undefined) {
      utimesSync(runLockPath(reservation.id, home), new Date(), reservation.priorLockTime);
    }
  } catch (utimesError) {
    try {
      appendLog(runLogPath(reservation.id, home), `the Run lock's time could not be restored: ${errorMessage(utimesError)}`);
    } catch {}
  }
  try {
    appendLog(runLogPath(reservation.id, home), `continuation ended before it held a Slot (${reason}); the Run result is unchanged`);
  } catch {}
  reservation.lock.release();
}

/** Before pre-flight, so the process that owns a detached Run holds it from its first step. */
function adoptReservation(detached: DetachedHandoff, home: string): Reservation {
  const lockPath = runLockPath(detached.run, home);
  const lock = adoptLock(detached.lockFd, lockPath);
  // The detaching process chose the branch and the host repo; the record is where it left them.
  const record = JSON.parse(readFileSync(lockPath, "utf8")) as RunLockRecord;
  return { id: detached.run, branch: record.branch, host: record.host, lock };
}

/** Only for a reservation whose id was never handed to anyone. */
function discardReservation(reservation: Reservation, home: string): void {
  rmSync(runDir(reservation.id, home), { recursive: true, force: true });
  reservation.lock.release();
}

/**
 * A Run that ends before it holds a Slot keeps its dir, log and a Run result, like any other Run:
 * its id may already have been handed out, and only `crisol gc` deletes Run state. It never cut a
 * branch, so there is nothing to fetch back. Never throws, so the error that ended the Run is the
 * one its caller sees; returns the result it computed so the caller can attach it to that error.
 * `adapterName` is set only when pre-flight had already resolved one before this Run ended.
 */
function endUnstartedRun(
  reservation: Reservation,
  home: string,
  base: string,
  network: NetworkMode,
  signal: AbortSignal | undefined,
  error: unknown,
  adapterName?: string,
): RunResult {
  const reason = signal?.aborted
    ? `interrupted: ${typeof signal.reason === "string" ? signal.reason : "abort"}`
    : `error: ${errorMessage(error)}`;
  const result: RunResult = {
    run: reservation.id,
    branch: reservation.branch,
    base,
    status: "not-converged",
    reason,
    ...(adapterName !== undefined ? { adapter: adapterName } : {}),
    iterations: 0,
    gates: [],
    network,
    blocked: [],
    warnings: [],
    fetchBack: false,
    finishedAt: Date.now(),
  };
  const logPath = runLogPath(reservation.id, home);
  try {
    appendLog(logPath, `ended before it held a Slot (${reason}); no Clone, no branch`);
    writeFileSync(runResultPath(reservation.id, home), JSON.stringify(result, null, 2));
    appendLog(logPath, `result written: ${JSON.stringify(result)}`);
  } catch (writeError) {
    try {
      appendLog(logPath, `result.json could not be written: ${errorMessage(writeError)}`);
    } catch {}
  } finally {
    reservation.lock.release();
  }
  return result;
}

export interface DetachedRun {
  id: string;
  baseRef: string;
  baseSha: string;
  logPath: string;
  pidPath: string;
  lock: HeldLock;
  discard(): void;
  end(error: unknown): void;
}

/** Pre-flight and reservation only, so the terminal still sees a bad base, name or Gate. */
export async function reserveDetachedRun(options: RunOptions): Promise<DetachedRun> {
  if (options.continue !== undefined) throw new Error("A Continuation cannot be detached.");
  const prepared = await prepareRun(options);
  if (options.signal?.aborted) throw interruptedBeforeReserving();
  const reservation = reserveFresh(prepared, options);
  const base = `${prepared.baseRef}@${prepared.baseSha}`;
  return {
    id: reservation.id,
    baseRef: prepared.baseRef,
    baseSha: prepared.baseSha,
    logPath: runLogPath(reservation.id, prepared.home),
    pidPath: runPidPath(reservation.id, prepared.home),
    lock: reservation.lock,
    discard: () => discardReservation(reservation, prepared.home),
    end: (error) =>
      endUnstartedRun(reservation, prepared.home, base, prepared.network, undefined, error, prepared.adapter.name),
  };
}

function interruptedBeforeReserving(): Error {
  return new Error("Interrupted before the Run was reserved; nothing was left behind.");
}

/**
 * Crisol, never the agent, decides done: every declared Gate runs, a red one resumes the same
 * session with its failure, until all are green or the ceiling hits. With no Gate anywhere, the
 * agent's completion report stands in. The agent decides only whether to stop on purpose: a Stop
 * line ends the Run before the Gates. Once the Run holds a Slot, Fetch-back runs on every exit,
 * whatever `status` is.
 */
export async function run(options: RunOptions, sharedInputs?: ResolvedInputs): Promise<RunResult> {
  const home = options.home ?? crisolHome();
  // Before pre-flight, what the options name; after it, what a Continuation inherited too.
  let networkMode = networkOf(options.noContainer === true, options.network);
  let reservation: Reservation;
  let prepared: PreparedRun;
  let base: string;
  // Separate from `prepared`: reading `prepared` before assignment in the catches below would trip
  // TS's "used before assigned" check; `string | undefined` is exempt.
  let adapterName: string | undefined;
  if (options.detached) {
    reservation = adoptReservation(options.detached, home);
    base = `${options.base}@${options.baseSha}`;
    try {
      writeFileSync(runPidPath(reservation.id, home), String(process.pid));
      prepared = await prepareRun(options, readFileSync(runPromptPath(reservation.id, home), "utf8"));
      adapterName = prepared.adapter.name;
      if (prepared.hostRepoPath !== reservation.host) {
        throw new Error(`Run ${reservation.id} was reserved for ${reservation.host}, not ${prepared.hostRepoPath}.`);
      }
    } catch (error) {
      const result = endUnstartedRun(reservation, home, base, networkMode, options.signal, error, adapterName);
      throw attachResult(error, result);
    }
  } else {
    prepared = await prepareRun(options, undefined, sharedInputs);
    adapterName = prepared.adapter.name;
    await letSignalsLand();
    // The user never saw an id yet, so a signal in pre-flight leaves nothing, as a failed check does.
    if (options.signal?.aborted) throw interruptedBeforeReserving();
    // Reserved before the Slot wait, so `crisol status` can show the Run as queued.
    reservation =
      prepared.continued !== undefined
        ? reserveContinuation(prepared, prepared.continued, options)
        : reserveFresh(prepared, options);
    base = `${prepared.baseRef}@${prepared.baseSha}`;
    try {
      writeFileSync(runPidPath(reservation.id, home), String(process.pid));
    } catch (error) {
      if (prepared.continued !== undefined) {
        endUnstartedContinuation(reservation, home, options.signal, error);
        throw error;
      }
      const result = endUnstartedRun(reservation, home, base, networkMode, options.signal, error, adapterName);
      throw attachResult(error, result);
    }
  }
  networkMode = prepared.network;
  const {
    hostRepoPath,
    identity,
    instructions,
    prompt,
    baseSha,
    gates,
    maxParallel,
    maxIterations,
    ceilingMs,
    cpus,
    memory,
    adapter,
    preStart,
    adapterSecretValues,
    repoSecretNames,
    image,
    proxyImage,
    allowlist,
    services,
    noContainer,
    noProjectSettings,
    continued,
    model,
  } = prepared;

  if (preStart.unguarded !== undefined) {
    options.onUnguarded?.(`This Run has no reserved-action guard: ${preStart.unguarded}.`);
  }

  let slot: Slot;
  try {
    slot = await acquireSlot({
      home,
      maxParallel,
      onWait: () => options.onSlotWait?.(maxParallel),
      signal: options.signal,
    });
  } catch (error) {
    if (continued !== undefined) {
      endUnstartedContinuation(reservation, home, options.signal, error);
      throw error;
    }
    const result = endUnstartedRun(reservation, home, base, networkMode, options.signal, error);
    throw attachResult(error, result);
  }

  const { id, branch, lock } = reservation;
  const logPath = runLogPath(id, home);
  const clonePath = runRepoPath(id, home);
  const interruption = armInterruption(logPath, options.signal);
  // Already in the tally from the round that wrote it; counting it again would inflate gc's warning.
  let talliedBytes = 0;
  if (continued !== undefined) {
    try {
      talliedBytes = runDirSizeBytes(id, home);
    } catch {}
  }

  appendLog(
    logPath,
    `run ${id} ${continued !== undefined ? "continuing" : "starting"}: base=${base} branch=${branch} ` +
      `slot=${slot.index}/${maxParallel}`,
  );

  const extracting = continued !== undefined && options.extract === true;
  let iterations = 0;
  let status: RunStatus = "unverified";
  let reason: string | undefined;
  let gateResults: Gate[] = [];
  let installDirt: InstallDirt[] = [];
  const warnings: string[] = [];
  let primaryError: unknown;
  let fetchBackError: unknown;
  let resultError: unknown;
  let fetchedBack = false;
  let sandbox: Sandbox | undefined;
  let sandboxRemoved = false;
  let eventRelay: { stop(): void } | undefined;
  let teardownWarning: string | undefined;
  let wall: NetworkWall | undefined;
  let serviceRuntime: ServiceRuntime | undefined;
  /** Set only when Services created their own network because no wall did (open mode); teardown removes it only then. */
  let bareServicesNetwork: string | undefined;
  let blocked: Blocked[] = [];
  let reached: Blocked[] = [];
  let finalMessage: string | undefined;
  /** Where this round's commits start: a Continuation's earlier rounds were scanned when they ran. */
  let scanFrom = baseSha;
  /** The extraction turn's branch tip before it ran, and so where every exit puts the branch back. */
  let extractTip: string | undefined;
  const keepTurn = (message: string | void): void => {
    finalMessage = typeof message === "string" ? message : undefined;
    const session = adapter.sessionId?.();
    if (session === undefined) return;
    // Best-effort: losing it costs only a later Continuation, never this Run.
    try {
      writeFileSync(runSessionIdPath(id, home), session);
    } catch (error) {
      appendLog(logPath, `session id could not be kept: ${errorMessage(error)}`);
    }
  };

  // The race below has already moved on from an interrupted or timed-out loop; this keeps it from
  // resuming the agent or overwriting what the Run reports.
  const throwIfStopped = (clock: WallClock): void => {
    interruption.throwIfInterrupted();
    clock.throwIfReached();
  };
  const untilStopped = <T>(step: Promise<T>, clock: WallClock): Promise<T> =>
    Promise.race([step, interruption.rejected, clock.reached]);

  // No Gate ever judged what an extraction turn commits, and the branch tip is what a caller treats as verified.
  // The ref, not HEAD: an agent that checked out another branch still moved this one if it committed to it.
  const putBackExtraction = async (box: Sandbox, tipBefore: string): Promise<void> => {
    const tip = (await box.exec(["git", "rev-parse", "--verify", "--quiet", `refs/heads/${branch}`])).stdout.trim();
    if (tip === tipBefore) return;
    const reset = await box.exec(["git", "checkout", "--quiet", "--force", "-B", branch, tipBefore]);
    if (reset.exitCode !== 0) {
      throw new Error(`The extraction turn moved the branch and it could not be put back: ${reset.stderr.trim() || reset.stdout.trim()}`);
    }
    const warning =
      `The extraction turn committed work (${tipBefore.slice(0, 7)}..${tip.slice(0, 7)}); it ran no Gate, so ` +
      `the commits were discarded and ${branch} stays at ${tipBefore.slice(0, 7)}.`;
    appendLog(logPath, warning);
    warnings.push(warning);
    options.onWarning?.(warning);
  };

  // After teardown, so no agent process is left to commit again behind it.
  const settleExtractionClone = async (tipBefore: string): Promise<void> => {
    const cloneTip = (): string | undefined => {
      try {
        return cloneBranchSha(clonePath, branch);
      } catch {
        return undefined;
      }
    };
    if (cloneTip() !== tipBefore && noContainer) {
      const box = startHostSandbox({ cwd: clonePath, env: {} });
      try {
        await putBackExtraction(box, tipBefore);
      } catch (error) {
        appendLog(logPath, errorMessage(error));
      } finally {
        await box.stop();
      }
    }
    const left = cloneTip();
    if (left === tipBefore) return;
    try {
      putCloneBranchBack(clonePath, branch, tipBefore);
      writeFileSync(runCloneResetPath(id, home), "");
      const warning =
        `The extraction turn committed work (${tipBefore.slice(0, 7)}..${left?.slice(0, 7) ?? "nothing"}) and was stopped; ` +
        `it ran no Gate, so ${branch} was put back to ${tipBefore.slice(0, 7)}, and the next round resets the Clone's files to it.`;
      appendLog(logPath, warning);
      warnings.push(warning);
      options.onWarning?.(warning);
      return;
    } catch (error) {
      appendLog(logPath, errorMessage(error));
    }
    const warning =
      `The extraction turn left ${branch} at ${left?.slice(0, 7) ?? "nothing"} in the Run's Clone, and it could not ` +
      `be put back; ${branch} stays at ${tipBefore.slice(0, 7)} in your repo, and a Continuation refuses until the two match.`;
    appendLog(logPath, warning);
    warnings.push(warning);
    options.onWarning?.(warning);
  };

  // Cleared before the await: a throw here leaves no message, not the prior turn's. A thunk, so the
  // turn starts only once the reap has ended what the install and the Gates left running.
  const runTurn = async (ctx: AdapterContext, turn: () => Promise<string | void>, clock: WallClock): Promise<void> => {
    finalMessage = undefined;
    await ctx.sandbox.reap();
    const message = await turn();
    throwIfStopped(clock);
    keepTurn(message);
  };

  const converge = async (ctx: AdapterContext, clock: WallClock): Promise<void> => {
    if (extracting) {
      // Read as a remote, from the host, before the agent has had a chance to touch the Clone's refs.
      extractTip = cloneBranchSha(clonePath, branch);
      if (extractTip === undefined) {
        throw new Error(
          `refs/heads/${branch} cannot be read in the Run's Clone, so the extraction turn did not run: ` +
            "nothing could put the branch back after it, and nothing is fetched back.",
        );
      }
    }
    await runTurn(
      ctx,
      () => (continued !== undefined ? adapter.continueSession!(ctx, continued.sessionId, prompt) : adapter.launch(ctx)),
      clock,
    );
    iterations = 1;
    if (extracting) {
      await putBackExtraction(ctx.sandbox, extractTip!);
      return;
    }

    while (true) {
      const completed = await adapter.reportCompletion(ctx);
      throwIfStopped(clock);
      appendLog(logPath, `adapter reported completion=${completed} after ${iterations} iteration(s)`);

      // Before any Gate: an agent that stopped on purpose is not pushed back to work.
      const stop = finalMessage !== undefined ? readStopLine(finalMessage) : undefined;
      if (stop !== undefined) {
        status = stop;
        appendLog(logPath, `Stop line (${stop}) after ${iterations} iteration(s): no Gate runs, no resume`);
        return;
      }

      let feedback: string;
      let failure: string;
      let failureOutput: string;
      // Runs with no Gates too: fetch-back takes only the branch, and gc deletes a branch equal to the host's.
      const uncommitted = await checkCommitted(ctx.sandbox, branch, installDirt, gates.length > 0);
      throwIfStopped(clock);
      if (uncommitted !== undefined) {
        feedback = uncommitted;
        failure = "the Clone is not committed on its branch";
        failureOutput = uncommitted;
        appendLog(logPath, `iteration ${iterations}: ${failure}${gates.length > 0 ? ", no Gate runs" : ""}`);
      } else if (gates.length === 0) {
        status = "unverified";
        gateResults = [];
        return;
      } else {
        const { results, firstFailure } = await runGates(ctx.sandbox, gates);
        throwIfStopped(clock);
        gateResults = results;
        appendLog(
          logPath,
          `gates (iteration ${iterations}): ${results
            .map((gate) => `${gate.cmd} => ${gate.ok ? "ok" : "FAIL"}`)
            .join("; ")}`,
        );

        if (firstFailure === undefined) {
          status = "verified";
          return;
        }
        feedback = formatGateFeedback(firstFailure, id);
        failure = `failing Gate "${firstFailure.cmd}"`;
        failureOutput = firstFailure.output;
      }

      if (iterations >= maxIterations) {
        status = "not-converged";
        reason = "ceiling";
        appendLog(logPath, `ceiling reached at iteration ${iterations}; last ${failure}: ${failureOutput}`);
        return;
      }

      // The feedback may be cut to a tail; the cut notice points the agent here, so the log must
      // hold the whole output.
      appendLog(logPath, `resuming with feedback for ${failure}: ${failureOutput}`);
      await runTurn(ctx, () => adapter.resumeWithFeedback(ctx, feedback), clock);
      iterations += 1;
    }
  };

  // Armed before setup, so a hung install or a never-healthy Service spends the same budget as a turn.
  const clock = armWallClock(ceilingMs);
  try {
    try {
      if (continued !== undefined) {
        scanFrom = cloneBranchSha(clonePath, branch) ?? baseSha;
        appendLog(logPath, `continuing in the Clone at ${clonePath}, branch ${branch} at ${scanFrom}`);
      } else {
        // Made even when a signal already landed: an interrupted Run still leaves its branch.
        cloneLocal(hostRepoPath, clonePath);
        checkoutNewBranch(clonePath, branch, baseSha);
        // Through `origin` a host process reads the host repo's own `.git`, an Actions token in its
        // config among it. Fetch-back reads the Clone by path and never needs it.
        if (noContainer) unsetOriginUrl(clonePath);
        appendLog(logPath, `clone ready at ${clonePath}, branch ${branch} cut from ${baseSha}`);
      }
      await letSignalsLand();
      interruption.throwIfInterrupted();

      // Detected from the Clone, never the host's own working tree, which may sit on a different
      // commit entirely.
      const packageManager: PackageManager | undefined = detectPackageManager(clonePath);
      if (packageManager !== undefined) {
        appendLog(logPath, `package manager detected: ${packageManager}`);
      }

      // Any wall goes up BEFORE the Sandbox exists: the network a container joins is fixed at
      // `docker run` time, like every other pre-start declaration.
      if (proxyImage !== undefined && networkMode !== "open") {
        const policy: WallPolicy =
          networkMode === "learn"
            ? { mode: "learn" }
            : { mode: "allowlist", hosts: allowlist.map((entry) => entry.host) };
        wall = await startNetworkWall(
          id,
          home,
          proxyImage,
          policy,
          services.map((service) => service.name),
        );
        appendLog(logPath, `network wall up (${networkMode}): ${wall.networkName}`);
        if (networkMode === "allowlist") appendLog(logPath, `allowlist: ${formatAllowlistLevels(allowlist)}`);
      } else {
        appendLog(
          logPath,
          noContainer
            ? "network open: no container, so no wall; the agent and the Gates run on this host's network"
            : "network open: no wall, the Sandbox is on Docker's default network",
        );
      }
      await letSignalsLand();
      throwIfStopped(clock);

      // Services, like the wall, go up before the Sandbox exists: the agent starts only once every
      // healthcheck passes, so a never-healthy service fails the Run before any iteration is spent.
      let servicesNetwork: string | undefined;
      if (services.length > 0) {
        servicesNetwork = wall?.networkName;
        if (servicesNetwork === undefined) {
          // Open mode stood up no wall, so Services get a bare internal network of their own.
          servicesNetwork = await createInternalNetwork(id);
          bareServicesNetwork = servicesNetwork;
        }
        serviceRuntime = await startServices(id, servicesNetwork, services, () => throwIfStopped(clock));
        appendLog(logPath, `services up on ${servicesNetwork}: ${services.map((service) => service.name).join(", ")}`);
        await letSignalsLand();
        throwIfStopped(clock);
        await serviceRuntime.waitHealthy(() => throwIfStopped(clock));
        appendLog(logPath, "services healthy");
      }
      await letSignalsLand();
      throwIfStopped(clock);

      const sessionMounts: MountSpec[] = [];
      let hostSessionEnv: Record<string, string> = {};
      if (adapter.sessionStore !== undefined) {
        mkdirSync(runSessionStorePath(id, home), { recursive: true });
        if (noContainer) {
          hostSessionEnv = adapter.hostSessionEnv?.(runSessionStorePath(id, home)) ?? {};
        } else {
          sessionMounts.push({ hostPath: runSessionStorePath(id, home), containerPath: adapter.sessionStore, mode: "rw" });
        }
      }
      if (preStart.eventSink !== undefined) {
        mkdirSync(runTenazaSinkPath(id, home), { recursive: true });
        sessionMounts.push({ hostPath: runTenazaSinkPath(id, home), containerPath: preStart.eventSink.containerPath, mode: "rw" });
      }

      const sandboxEnv = {
        GIT_AUTHOR_NAME: identity.name,
        GIT_AUTHOR_EMAIL: identity.email,
        GIT_COMMITTER_NAME: identity.name,
        GIT_COMMITTER_EMAIL: identity.email,
        ...wall?.proxyEnv,
        ...hostSessionEnv,
      };
      if (noContainer) {
        sandbox = startHostSandbox({
          cwd: clonePath,
          env: sandboxEnv,
          secretEnvNames: repoSecretNames,
          groupsFile: runHostGroupsPath(id, home),
        });
      } else {
        sandbox = await startSandbox({
          image: image!,
          mountPath: clonePath,
          env: sandboxEnv,
          secretEnvNames: repoSecretNames,
          mounts: [...preStart.mounts, ...sessionMounts],
          volumeMounts:
            packageManager !== undefined
              ? [{ volume: PACKAGE_CACHE_VOLUME, containerPath: PACKAGE_CACHE_MOUNT }]
              : [],
          network: wall?.networkName,
          servicesNetwork,
          id,
          cpus,
          memory,
        });
      }
      appendLog(
        logPath,
        noContainer
          ? `host sandbox started in ${clonePath}`
          : `sandbox ${sandbox.containerId} started from ${image}, mounts=${sandbox.mounts.join(",")}`,
      );
      if (!noContainer) appendLog(logPath, `sandbox capacity: cpus=${cpus}, memory=${memory}`);
      eventRelay = preStart.eventSink?.start(
        { sinkDir: runTenazaSinkPath(id, home), recordPath: runTenazaRecordPath(id, home), repoPath: clonePath },
        ({ session, reason }) =>
          appendLog(
            logPath,
            session === "*"
              ? `Tenaza relay pass failed: ${reason}`
              : `Tenaza: stopped relaying session ${session}: ${reason}`,
          ),
      );

      // Inside the Sandbox: a checkout runs the hooks, filters and fsmonitor the Clone's `.git` names.
      if (continued !== undefined) {
        const reset = existsSync(runCloneResetPath(id, home));
        const checkout = await sandbox.exec(["git", "checkout", "--quiet", ...(reset ? ["--force"] : []), branch]);
        if (checkout.exitCode !== 0) {
          throw new Error(`\`git checkout ${branch}\` in the Sandbox failed: ${checkout.stderr.trim() || checkout.stdout.trim()}`);
        }
        if (reset) {
          rmSync(runCloneResetPath(id, home), { force: true });
          appendLog(logPath, `the Clone's index and working tree were reset to ${branch}, put back after an extraction turn`);
        }
      }

      // Before the agent launches, so a broken install fails the Run with `iterations: 0`.
      if (packageManager !== undefined && !extracting) {
        appendLog(logPath, `installing dependencies with ${packageManager}`);
        await untilStopped(installDependencies(sandbox, packageManager), clock);
        appendLog(logPath, `dependencies installed with ${packageManager}`);
      }
      // A Continuation's Clone also holds what the last round left uncommitted, so only the first
      // round's snapshot tells the install's dirt from the agent's.
      if (continued !== undefined) {
        installDirt = readKeptInstallDirt(id, home);
      } else {
        installDirt = packageManager !== undefined ? await snapshotInstallDirt(sandbox) : [];
        writeFileSync(runInstallDirtPath(id, home), JSON.stringify(installDirt));
      }
      if (installDirt.length > 0) {
        appendLog(logPath, `left dirty by the dependency install, not asked of the agent: ${installDirt.map((dirt) => dirt.path).join(", ")}`);
      }
      await letSignalsLand();
      throwIfStopped(clock);

      try {
        await untilStopped(converge(
          {
            sandbox,
            repoPath: clonePath,
            hostRepoPath,
            prompt,
            instructions,
            model,
            ...(noProjectSettings ? { noProjectSettings: true as const } : {}),
            adapterSecrets: adapterSecretValues,
          },
          clock,
        ), clock);
      } catch (error) {
        if (!(error instanceof CeilingReached)) throw error;
        status = "not-converged";
        reason = "ceiling";
        appendLog(logPath, `${error.message} after ${iterations} finished iteration(s); removing the Sandbox`);
        // Removing the container is what ends the exec still in flight, and an agent still running
        // in it would otherwise commit past the scan below.
        teardownWarning = await tearDown(sandbox, id, logPath, !noContainer);
        sandboxRemoved = true;
      }

      // Best-effort: a failed scan must not turn a converged Run into a failed one. An extraction
      // turn's commits are discarded, so there is nothing of it to scan.
      if (!extracting) {
        try {
          const range = `${scanFrom}..${fetchCloneObjects(hostRepoPath, clonePath, branch)}`;
          warnings.push(...scanCommitsForWarnings(hostRepoPath, range, identity));
        } catch (error) {
          appendLog(logPath, `commit scan failed: ${errorMessage(error)}`);
        }
      }
    } catch (error) {
      if (error instanceof CeilingReached) {
        // Before the first turn: nothing ran in the Sandbox to scan, so the usual teardown below is enough.
        status = "not-converged";
        reason = "ceiling";
        appendLog(logPath, `${error.message} before the first turn; tearing the Run down`);
      } else {
        primaryError = error;
        appendLog(logPath, `primary error: ${errorMessage(error)}`);
      }
      if (error instanceof ProviderFailureError) options.onProviderFailure?.(`provider: ${error.category}`);
    }

    // A turn that threw has ended, so its Sandbox can still put the branch back. One interrupted or
    // stopped at the ceiling may still be running, and is put back only once teardown ended it.
    if (extractTip !== undefined && sandbox !== undefined && !sandboxRemoved && primaryError !== undefined && interruption.by === undefined) {
      try {
        await putBackExtraction(sandbox, extractTip);
      } catch (error) {
        appendLog(logPath, errorMessage(error));
      }
    }

    // Read before the proxy container is removed — there is no log left to read after.
    if (wall) {
      try {
        ({ blocked, reached } = await wall.readTraffic());
        if (blocked.length > 0) appendLog(logPath, `blocked: ${formatCounts(blocked)}`);
        if (networkMode === "learn" && reached.length > 0) appendLog(logPath, `reached: ${formatCounts(reached)}`);
      } catch (error) {
        appendLog(logPath, `reading the proxy's log failed: ${errorMessage(error)}`);
      }
    }

    if (!sandboxRemoved) teardownWarning = await tearDown(sandbox, id, logPath, !noContainer);
    eventRelay?.stop();
    if (extractTip !== undefined) await settleExtractionClone(extractTip);
    if (teardownWarning !== undefined) {
      warnings.push(teardownWarning);
      options.onWarning?.(teardownWarning);
    }

    // Before the wall's own network removal below: `docker network rm` refuses a network that
    // still has an attached container, and a service container is exactly that.
    if (serviceRuntime) {
      const servicesTeardown = await serviceRuntime.teardown();
      if (servicesTeardown.ok) {
        appendLog(logPath, "services torn down");
      } else {
        const servicesWarning =
          `Service container(s) for Run ${id} could not be fully removed ` +
          `(${servicesTeardown.stderr || "docker failed"}); remove them with \`docker rm -f\` by name ` +
          `(crisol-svc-${id}-<service>).`;
        appendLog(logPath, `services teardown FAILED: ${servicesTeardown.stderr}`);
        warnings.push(servicesWarning);
        options.onWarning?.(servicesWarning);
      }
    }
    if (bareServicesNetwork !== undefined) {
      const servicesNetworkRemoved = await removeNetworkByRunId(id);
      if (!servicesNetworkRemoved.ok) {
        const networkWarning =
          `Services network ${bareServicesNetwork} for Run ${id} could not be removed ` +
          `(${servicesNetworkRemoved.stderr || "docker failed"}); remove it with ` +
          `\`docker network rm ${bareServicesNetwork}\`.`;
        appendLog(logPath, `services network teardown FAILED: ${servicesNetworkRemoved.stderr}`);
        warnings.push(networkWarning);
        options.onWarning?.(networkWarning);
      }
    }

    if (wall) {
      const wallTeardown = await wall.teardown();
      if (wallTeardown.ok) {
        appendLog(logPath, `network wall ${wall.networkName} torn down`);
      } else {
        const wallWarning = `Allowlist proxy/network for Run ${id} could not be fully removed ` +
          `(${wallTeardown.stderr || "docker failed"}); remove \`crisol-proxy-${id}\` and ` +
          `\`${wall.networkName}\` by hand.`;
        appendLog(logPath, `network wall teardown FAILED: ${wallTeardown.stderr}`);
        warnings.push(wallWarning);
        options.onWarning?.(wallWarning);
      }
    }

    if (extracting) {
      // A Continuation starts only with the host's branch level with the Clone's, so the branch is
      // already home, and `crisol recover` must not bring back what the turn left in the Clone.
      fetchedBack = true;
      appendLog(logPath, `fetch-back skipped: an extraction turn never moves ${branch}`);
    } else {
      try {
        fetchBack(hostRepoPath, clonePath, branch, continued?.roundStart ?? null, (signal) =>
          appendLog(logPath, `fetch-back killed by ${signal}; retrying`),
        );
        fetchedBack = true;
        appendLog(logPath, `fetch-back complete: ${branch} now in ${hostRepoPath}`);
      } catch (error) {
        fetchBackError = error;
        appendLog(logPath, `fetch-back failed: ${errorMessage(error)}`);
      }
    }
    // Here and not beside the commit scan: an error, an interrupt or a provider failure skips that
    // scan, yet Fetch-back still lands the branch on the host.
    if (fetchedBack) {
      try {
        const tip = branchSha(hostRepoPath, branch);
        if (tip !== undefined) warnings.push(...crisolChangeWarnings(hostRepoPath, baseSha, tip));
      } catch (error) {
        appendLog(logPath, `.crisol/ scan failed: ${errorMessage(error)}`);
      }
    }
    await letSignalsLand();

    if (primaryError !== undefined) {
      status = "not-converged";
      if (interruption.by !== undefined) {
        reason = `interrupted: ${interruption.by}`;
      } else if (primaryError instanceof ProviderFailureError) {
        reason = `provider: ${primaryError.category}`;
      } else {
        reason = `error: ${errorMessage(primaryError)}`;
      }
    }
    // An extraction turn that ended short reports how: the verdict it would otherwise keep can read `verified`.
    const verdict = !extracting
      ? { status, reason, iterations, gates: gateResults }
      : status === "not-converged"
        ? { status, reason, iterations: continued.result.iterations, gates: continued.result.gates }
        : continued.result;
    const result: RunResult = {
      run: id,
      branch,
      base,
      status: verdict.status,
      ...(verdict.reason !== undefined ? { reason: verdict.reason } : {}),
      ...(adapter.name !== undefined ? { adapter: adapter.name } : {}),
      ...(model !== undefined ? { model } : {}),
      ...(noContainer ? { noContainer: true as const } : {}),
      ...(noProjectSettings ? { noProjectSettings: true as const } : {}),
      iterations: verdict.iterations,
      gates: verdict.gates,
      network: networkMode,
      blocked,
      ...(networkMode === "learn" ? { reached } : {}),
      warnings,
      fetchBack: fetchedBack,
      finishedAt: Date.now(),
      ...(finalMessage !== undefined ? { finalMessage } : {}),
    };

    // An extraction turn's outcome reaches only its caller: the record keeps the verdict of the last
    // round a Gate judged, which a later Continuation reads back as its own starting point.
    const record = extracting ? withJudgedVerdict(result, continued.result) : result;
    // Written on every exit, before the Run lock frees: recover and gc read it as the Run's last word.
    try {
      writeFileSync(runResultPath(id, home), JSON.stringify(record, null, 2));
      appendLog(logPath, `result written: ${JSON.stringify(record)}`);
    } catch (error) {
      resultError = error;
      appendLog(logPath, `result.json could not be written: ${errorMessage(error)}`);
    }
    // Best-effort: a disk-usage tally must never fail a Run that otherwise finished.
    try {
      addTrackedSize(home, runDirSizeBytes(id, home) - talliedBytes);
    } catch {}

    // A provider failure resolves rather than rejects, as long as nothing else also went wrong. Not
    // an extraction turn's: its caller reads the reply, and the exit code is what says there is none.
    if (!extracting && primaryError instanceof ProviderFailureError && fetchBackError === undefined && resultError === undefined) {
      return result;
    }

    const turnError =
      extracting && primaryError === undefined && status === "not-converged"
        ? new Error("The extraction turn reached the wall-clock ceiling before it ended.")
        : undefined;
    const errors = [primaryError ?? turnError, fetchBackError].filter((error) => error !== undefined);
    if (errors.length === 2) {
      throw attachResult(new AggregateError(errors, "Run failed and Fetch-back also failed"), result);
    }
    if (errors.length === 1) throw attachResult(errors[0], result);
    if (resultError !== undefined) throw resultError;
    return result;
  } finally {
    clock.disarm();
    interruption.disarm();
    lock.release();
    slot.release();
  }
}

function withJudgedVerdict(turn: RunResult, judged: RunResult): RunResult {
  const { reason: _reason, model: _model, ...rest } = turn;
  return {
    ...rest,
    status: judged.status,
    ...(judged.reason !== undefined ? { reason: judged.reason } : {}),
    ...(judged.model !== undefined ? { model: judged.model } : {}),
    iterations: judged.iterations,
    gates: judged.gates,
  };
}

/**
 * Independent Runs, one per Task, all cut from the commit `base` names at the moment of the
 * call — never chained, never merged. Each settles on its own, so one failing Run never
 * hides the others' branches. `file` is excluded: a fan-out's Tasks are phrases, never one file
 * replayed under each of them (`resolveTask` also refuses the combination, for a caller that
 * bypasses this type). `buildAdapter` takes the place of `adapter`: an Adapter keeps the session
 * its last turn ran in, so one shared between Runs would resume a sibling's session.
 */
export async function runFanOut(
  tasks: readonly string[],
  options: Omit<RunOptions, "task" | "name" | "baseSha" | "file" | "adapter"> & { buildAdapter?: () => Adapter },
): Promise<PromiseSettledResult<RunResult>[]> {
  const hostRepoPath = discoverGitRoot(options.cwd);
  if (!hostRepoPath) {
    throw new Error(`Not inside a git repo: ${options.cwd}`);
  }
  const home = options.home ?? crisolHome();
  const base = options.base ?? currentRefName(hostRepoPath);
  const baseSha = resolveBaseSha(hostRepoPath, base);
  const sharedInputs = resolveSharedInputs(options, options.cwd, home, hostRepoPath, baseSha);
  const { buildAdapter, ...runOptions } = options;
  return Promise.allSettled(
    tasks.map((task) => run({ ...runOptions, adapter: buildAdapter?.(), task, base, baseSha }, sharedInputs)),
  );
}
