import { appendFileSync, existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { listRunSandboxIds, removeRunSandboxes } from "./docker";
import { crisolChangeWarnings } from "./declaration-warning";
import { branchSha, cloneBranchSha, fetchBack, putCloneBranchBack } from "./git";
import { killRecordedGroups } from "./host-sandbox";
import { removeNetworkByRunId } from "./network";
import {
  runCloneResetPath,
  runHostGroupsPath,
  runLockPath,
  runLogPath,
  runRepoPath,
  runResultPath,
  runsRoot,
} from "./paths";
import type { RunLockRecord, RunResult } from "./run";
import { probeRunLock } from "./slots";

export type RecoverOutcome =
  | { run: string; kind: "live" }
  | { run: string; kind: "up-to-date" }
  | { run: string; kind: "never-cut" }
  | { run: string; kind: "recovered"; branch: string; host: string; sha: string }
  | { run: string; kind: "extraction"; branch: string; sha: string }
  | { run: string; kind: "skipped"; why: string }
  | { run: string; kind: "failed"; error: string };

export interface RecoverReport {
  outcomes: RecoverOutcome[];
  /** Set when Docker could not be asked for a dead Run's Sandbox. */
  dockerWarning?: string;
  /** One per dead Run whose Allowlist network outlived it. */
  networkWarnings: string[];
}

function appendLog(id: string, home: string, line: string): void {
  appendFileSync(runLogPath(id, home), `[${new Date().toISOString()}] recover: ${line}\n`);
}

/** `undefined` while the Run is still being reserved: its record is written only once its lock is held. */
export function readRunLockRecord(id: string, home: string): RunLockRecord | undefined {
  const lockPath = runLockPath(id, home);
  if (!existsSync(lockPath)) return undefined;
  try {
    const record = JSON.parse(readFileSync(lockPath, "utf8")) as Partial<RunLockRecord>;
    if (typeof record.host !== "string" || typeof record.branch !== "string") return undefined;
    return {
      host: record.host,
      branch: record.branch,
      ...(typeof record.base === "string" ? { base: record.base } : {}),
      ...(typeof record.network === "string" ? { network: record.network } : {}),
      ...(typeof record.adapter === "string" ? { adapter: record.adapter } : {}),
      ...(typeof record.model === "string" ? { model: record.model } : {}),
      ...(record.noContainer === true ? { noContainer: true as const } : {}),
      ...(record.noProjectSettings === true ? { noProjectSettings: true as const } : {}),
      ...(record.extract === true ? { extract: true as const } : {}),
      ...(typeof record.roundStart === "string" || record.roundStart === null ? { roundStart: record.roundStart } : {}),
    };
  } catch {
    return undefined;
  }
}

/**
 * The Run lock is rewritten at every round's own reservation, so one newer than the result it
 * names proves a round began after that result was written and never wrote one.
 */
export function resultIsStale(id: string, home: string, result: RunResult): boolean {
  if (typeof result.finishedAt !== "number") return false;
  try {
    // mtimeMs has a sub-ms fraction finishedAt lacks; floor it or a same-tick write reads as stale.
    return Math.floor(statSync(runLockPath(id, home)).mtimeMs) > result.finishedAt;
  } catch {
    return false;
  }
}

function readStoredResult(id: string, home: string): RunResult | undefined {
  const resultPath = runResultPath(id, home);
  return existsSync(resultPath) ? (JSON.parse(readFileSync(resultPath, "utf8")) as RunResult) : undefined;
}

const INTERRUPTED = "interrupted: the round ended before it wrote a result";

/**
 * A first round that died leaves no result, so the lock record stands in for one; a record from
 * before it carried the round's base has nothing to build one from, and leaves the Run unsettled.
 */
function interruptedFirstRound(id: string, record: RunLockRecord): RunResult | undefined {
  if (record.base === undefined || record.network === undefined) return undefined;
  return {
    run: id,
    branch: record.branch,
    base: record.base,
    status: "not-converged",
    reason: INTERRUPTED,
    ...(record.adapter !== undefined ? { adapter: record.adapter } : {}),
    ...(record.model !== undefined ? { model: record.model } : {}),
    ...(record.noContainer ? { noContainer: true as const } : {}),
    ...(record.noProjectSettings ? { noProjectSettings: true as const } : {}),
    iterations: 0,
    gates: [],
    network: record.network,
    blocked: [],
    warnings: [],
    fetchBack: true,
    finishedAt: Date.now(),
  };
}

/**
 * The field list deliberately omits the stale `finalMessage`. The dead round may have added
 * `--no-project-settings` to a Run that began without it, which only its lock record knows.
 */
function interruptedContinuation(result: RunResult, record: RunLockRecord): RunResult {
  return {
    run: result.run,
    branch: result.branch,
    base: result.base,
    status: "not-converged",
    reason: INTERRUPTED,
    ...(result.adapter !== undefined ? { adapter: result.adapter } : {}),
    ...(result.model !== undefined ? { model: result.model } : {}),
    ...(result.noContainer ? { noContainer: true as const } : {}),
    ...(result.noProjectSettings || record.noProjectSettings ? { noProjectSettings: true as const } : {}),
    iterations: result.iterations,
    gates: result.gates,
    network: result.network,
    blocked: result.blocked,
    ...(result.reached !== undefined ? { reached: result.reached } : {}),
    warnings: result.warnings,
    fetchBack: true,
    finishedAt: Date.now(),
  };
}

/**
 * The dead round never scanned, and a result it did write may predate commits made after it. A lock
 * record from before it carried `base` has only the result to read it from.
 */
function crisolWarningsSinceBase(id: string, home: string, record: RunLockRecord, result: RunResult | undefined): string[] {
  const base = record.base ?? result?.base;
  if (base === undefined) return [];
  try {
    const tip = branchSha(record.host, record.branch);
    if (tip === undefined) return [];
    return crisolChangeWarnings(record.host, base.slice(base.lastIndexOf("@") + 1), tip);
  } catch (error) {
    appendLog(id, home, `.crisol/ scan failed: ${error instanceof Error ? error.message : String(error)}`);
    return [];
  }
}

function settleResult(id: string, home: string, record: RunLockRecord): void {
  const result = readStoredResult(id, home);
  let settled: RunResult | undefined;
  if (result === undefined) settled = interruptedFirstRound(id, record);
  else if (resultIsStale(id, home, result)) settled = interruptedContinuation(result, record);
  else if (!result.fetchBack) settled = { ...result, fetchBack: true };
  if (settled !== undefined) {
    settled.warnings = [...new Set([...settled.warnings, ...crisolWarningsSinceBase(id, home, record, result)])];
    writeFileSync(runResultPath(id, home), JSON.stringify(settled, null, 2));
  }
}

/**
 * An extraction turn's commits were never judged, so nothing of it is fetched back: the Clone's
 * branch goes back to where the turn began, and the Run result keeps the verdict it already held.
 */
function settleDeadExtraction(
  id: string,
  home: string,
  record: RunLockRecord,
  clonePath: string,
  cloneSha: string,
): RecoverOutcome {
  const tipBefore = record.roundStart;
  if (typeof tipBefore !== "string") {
    return { run: id, kind: "failed", error: "its lock record does not say where the extraction turn began" };
  }
  if (cloneSha !== tipBefore) {
    try {
      putCloneBranchBack(clonePath, record.branch, tipBefore);
      writeFileSync(runCloneResetPath(id, home), "");
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      appendLog(id, home, `the extraction turn's commits could not be discarded: ${message}`);
      return { run: id, kind: "failed", error: message };
    }
  }
  const warning =
    `An extraction turn died before it ended; it ran no Gate, so ${record.branch} stays at ${tipBefore.slice(0, 7)}` +
    (cloneSha !== tipBefore ? ` and its commits (${tipBefore.slice(0, 7)}..${cloneSha.slice(0, 7)}) were discarded.` : ".");
  appendLog(id, home, warning);
  const result = readStoredResult(id, home);
  if (result !== undefined) {
    const settled = { ...result, warnings: [...result.warnings, warning], finishedAt: Date.now() };
    writeFileSync(runResultPath(id, home), JSON.stringify(settled, null, 2));
  }
  return { run: id, kind: "extraction", branch: record.branch, sha: tipBefore };
}

/**
 * The dead Run's agent goes first: it may still be committing to the Clone, and the branch recover
 * brings back must be the Clone's final commit. A host-mode agent runs in process groups of its own,
 * which outlive Crisol, so recover ends the ones the Run recorded.
 */
async function recoverDeadRun(
  id: string,
  home: string,
  record: RunLockRecord,
  hasSandbox: boolean,
): Promise<RecoverOutcome> {
  if (record.noContainer) {
    const killed = killRecordedGroups(runHostGroupsPath(id, home));
    if (killed.length > 0) appendLog(id, home, `killed the dead Run's agent (process groups ${killed.join(", ")})`);
  }
  if (hasSandbox) {
    // The proxy container carries the same label, so this sweep removes it too.
    const removed = await removeRunSandboxes(id);
    if (!removed.ok) {
      return { run: id, kind: "failed", error: `its Sandbox crisol-${id} could not be removed: ${removed.stderr}` };
    }
    appendLog(id, home, `removed the dead Run's Sandbox (label crisol.run=${id})`);
  }

  const clonePath = runRepoPath(id, home);
  if (!existsSync(clonePath)) {
    // A Run result means the Run ended on its own terms before cutting a branch; only a Run that
    // died there is worth naming.
    return existsSync(runResultPath(id, home))
      ? { run: id, kind: "never-cut" }
      : { run: id, kind: "skipped", why: "it has no Clone" };
  }
  let cloneSha: string | undefined;
  try {
    cloneSha = cloneBranchSha(clonePath, record.branch);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    appendLog(id, home, `recover refused the Clone: ${message}`);
    return { run: id, kind: "failed", error: message };
  }
  if (cloneSha === undefined) return { run: id, kind: "skipped", why: `${record.branch} was never cut in its Clone` };
  if (record.extract) return settleDeadExtraction(id, home, record, clonePath, cloneSha);
  if (!existsSync(record.host)) return { run: id, kind: "failed", error: `its host repo ${record.host} is gone` };

  if (branchSha(record.host, record.branch) === cloneSha) {
    settleResult(id, home, record);
    return { run: id, kind: "up-to-date" };
  }
  try {
    fetchBack(record.host, clonePath, record.branch, record.roundStart);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    appendLog(id, home, `fetch-back failed: ${message}`);
    return { run: id, kind: "failed", error: message };
  }
  appendLog(id, home, `fetch-back complete: ${record.branch} now in ${record.host} at ${cloneSha}`);
  settleResult(id, home, record);
  return { run: id, kind: "recovered", branch: record.branch, host: record.host, sha: cloneSha };
}

/**
 * Performs the Fetch-back every dead Run is missing. A Run is dead when its Run lock can be
 * taken and no current result records a Fetch-back; the lock is held while recover works, so a
 * second recover never races the first. A host branch that moved since the dead round began, to
 * something the Run's work does not contain, is reported, never overwritten.
 */
export async function recover(home: string): Promise<RecoverReport> {
  const ids = existsSync(runsRoot(home)) ? readdirSync(runsRoot(home)).sort() : [];
  const report: RecoverReport = { outcomes: [], networkWarnings: [] };
  // Asked only once a dead Run used a container: a host where every Run ran with no container may have no Docker.
  let sandboxIds: Set<string> | undefined | null = null;
  const listSandboxes = (): Set<string> | undefined => {
    if (sandboxIds === null) {
      sandboxIds = listRunSandboxIds();
      if (sandboxIds === undefined) {
        report.dockerWarning =
          "Docker could not be asked for leftover Sandboxes; a dead Run's agent may still be writing to its Clone, " +
          "and its Allowlist network is left in place.";
      }
    }
    return sandboxIds;
  };

  for (const id of ids) {
    const record = readRunLockRecord(id, home);
    if (record === undefined) {
      report.outcomes.push({ run: id, kind: "skipped", why: "it has no Run lock record" });
      continue;
    }
    const lock = probeRunLock(runLockPath(id, home));
    if (lock === "gone") continue;
    if (!lock) {
      report.outcomes.push({ run: id, kind: "live" });
      continue;
    }
    try {
      const result = readStoredResult(id, home);
      // Once fetched back, the branch is the user's to merge, delete or advance.
      if (result?.fetchBack && !resultIsStale(id, home, result)) continue;
      const sandboxes = record.noContainer ? undefined : listSandboxes();
      report.outcomes.push(await recoverDeadRun(id, home, record, sandboxes?.has(id) ?? false));
      // After fetch-back, and only when Docker answered: a network left behind is a leak to report,
      // never a reason to leave the branch unrecovered.
      if (sandboxes !== undefined) {
        const networkRemoved = await removeNetworkByRunId(id);
        if (!networkRemoved.ok) {
          appendLog(id, home, `Allowlist network removal failed: ${networkRemoved.stderr}`);
          report.networkWarnings.push(
            `Run ${id}: its Allowlist network crisol-net-${id} could not be removed (${networkRemoved.stderr}).`,
          );
        }
      }
    } finally {
      lock.release();
    }
  }
  return report;
}
