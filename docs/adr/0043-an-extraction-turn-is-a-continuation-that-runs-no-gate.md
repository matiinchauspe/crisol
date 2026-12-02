# An extraction turn is a Continuation with `--extract`, which runs no Gate

A script driving Crisol sometimes needs one more answer from a Run's agent after it ends: the
verdict as a block it can parse, say. It reads that answer from `--json` and does not call Crisol
through imports. A Continuation already sends a new request to the same agent session, but it then
re-runs the Gates and spends iterations, which is wrong for a question about work already judged.

## What is chosen

- **`crisol run --continue <branch> --extract "<request>"`.** The same turn as a Continuation, with
  no Gate, no resume on a red result and no Stop-line read. The Run result's `finalMessage` is the
  agent's reply to that turn.
- **The verdict stands.** `status`, `reason`, `gates` and `iterations` keep what the Run's last
  round wrote, even when the extraction turn itself fails; that failure reaches the caller as the
  error and the exit code. `finishedAt`, `finalMessage` and the warnings are this turn's.
- **The request goes bare.** The prompt is the request and its context, without the Preamble, which
  promises Gates and a commit-and-stop routine this turn does not have.
- **No dependency install.** The turn asks for text, not code, so a broken or slow install cannot
  fail it.
- **The branch never moves.** No Gate judges what the turn commits, and a caller treats the branch
  tip as verified. Crisol puts the Clone's branch back where the turn began (`git reset --hard`
  inside the Sandbox) and leaves a warning, in the Run result and the log, that the commits were
  discarded. The host branch therefore stays put and the Clone stays level with it for any later
  Continuation. A turn that cannot be put back fails.
- **`--extract` needs `--continue`**, and refuses `--gate` and `--max-iterations`, which have
  nothing to act on.

## What does not change

- A plain `--continue` re-runs the Gates exactly as before.
- Fetch-back, the Run lock, the Slot and the Adapter match apply as in any Continuation.
- Only commits are discarded. Files the agent leaves uncommitted stay in the Clone, as after any
  turn, and a later plain Continuation reports them as it always does.

## Rejected

- **A gate-free `--continue`.** Gates on a Continuation are the contract of every existing caller,
  and a script that forgot a new opt-out flag would silently lose them. Gates stay the default and
  skipping them is the named opt-in.
- **Reading the earlier `finalMessage` from `result.json`.** That is the answer to the Task, not a
  reply to a new question, so the agent has to be asked.

### Amended 2026-12-02: the branch stays put on every exit, and a failed turn says so

The reset above ran only when the turn returned normally. A turn that failed, hit the ceiling, was
interrupted or met a provider failure skipped it, and Fetch-back then moved the branch while the
kept verdict still read `verified`. Two rules replace "The verdict stands" and "The branch never
moves":

- **The branch never moves, on any exit.** Crisol reads the Clone's `refs/heads/<branch>`, not
  `HEAD`, from the host before the turn. If it cannot read it, the turn does not run. Every exit
  puts that ref back. A turn that returns or throws is put back in its Sandbox. One stopped by the
  ceiling or a signal is put back once teardown has ended it, through a fresh host Sandbox, since
  in a container nothing of the host's runs git in the Clone. An extraction turn never runs
  Fetch-back, and its result records `fetchBack: true`, so `crisol recover` never brings back
  what it left. A Clone that could not be put back keeps a warning, and the next Continuation
  refuses it, because its branch no longer matches the host's.
- **A turn that ends short reports how.** `status` is `not-converged`, with the `reason` of a
  Run stopped the same way, and the exit code is not 0, the ceiling and a provider failure
  included. `gates` and `iterations` keep the Run's own. Only a turn that returns keeps the
  verdict, as before.
