# The agent token reaches only `claude`, on a file descriptor

A Run executes the checkout's own code three ways: the Dependency install, the Gates, and the
agent's Bash. Until now an Adapter-declared Secret such as `CLAUDE_CODE_OAUTH_TOKEN` was set
Sandbox-wide: `docker run -e NAME` in a container, the host Sandbox's env under `--no-container`. So
all three, and anything they left running, could read it. The realistic threat is a poisoned
dependency, whose postinstall or test helper scrapes env and disk, and not a targeted attack. This
ADR records how the token leaves every place such code looks.

## What is chosen

- **An Adapter-declared Secret reaches only the Adapter's agent exec.** It leaves the `docker run`
  env and the host Sandbox's env. The Dependency install and the Gates never see it. Repo-declared
  Secrets still reach every exec, since a Gate may need them.
- **The token is never in an environment.** `claude` reads it from the file descriptor named by
  `CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR`, so no `/proc/<pid>/environ` holds it, `claude`'s own
  included.
- **It crosses the exec as the first line of stdin.** `docker exec` cannot pass an extra
  descriptor, and stdin already carries the prompt (ADR 0014). So the agent exec runs an inline
  `bash -c` entry that reads that line, opens it on fd 3 through process substitution, unsets the
  variable, exports `CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR=3` and `exec`s `claude`. A missing or
  empty line exits 97. The same entry runs under `--no-container`, so there is one mechanism and one
  test.
- **Leftovers are reaped before each agent turn.** Before every turn Crisol kills what the
  Dependency install and the Gates left alive. In a container, that is every process but PID 1
  (`--init`) and the oldest other, the `tail` that keeps the container up: leftovers reparent to
  PID 1 beside it, so only the start time tells them apart. On the host, it is the recorded process
  groups. Otherwise a background process from the PR's own tests could read
  the agent's memory or descriptors during the next turn. A process that leaves its group on purpose
  (`setsid`) on the host escapes it.
- **The install keeps lifecycle scripts.** No `--ignore-scripts`. With the token out of the
  install's env and the install reaped, a postinstall has nothing to take, and the PR's code runs in
  the Gates minutes later anyway. The flag would break native builds (node-gyp) and fail Gates for
  reasons that are not the PR's.

The token line is prepended at the last hop, in the exec call, and never into `ctx.prompt`, because
`runs/<id>/prompt` is written to disk. A here-string is not used either: bash before 5.1 backs it
with a temp file.

## Verified

Checked on 2026-12-12 with Claude Code 2.1.346, outside Crisol's code (the wiring is not built yet):

- `claude -p` logs in from the descriptor and writes the token to no file, on macOS and in a Linux
  container as root.
- Through the wrapper, over a real `docker exec -i`, as the non-root `agent` user: its Bash
  children see no token in env, on an inherited fd, or in any file.
- With a stub `claude`, a 200 KB prompt after the token line arrives byte-exact.

## Residual risk: a process that can read `claude`'s memory

`claude`'s heap holds the token, and nothing here hides it from a process that can read that memory:

- On a GitHub-hosted runner, `ptrace_scope` is 1, so the runner user is denied. But the runner has
  passwordless `sudo`, and `sudo` reads it.
- Docker Desktop's VM has `ptrace_scope` 0, so a child reads its parent's memory without `sudo`.

This is documented, not fixed. Taking away `sudo` and Docker, or refusing such hosts, was judged out
of proportion: the factory runs only on same-repo PRs that someone with triage rights labelled,
where the threat is a dependency scraping env and disk, and not code aimed at `claude`'s heap.
Reopen this if Runs ever take PRs from outside contributors.

## Rejected

- **`SUBPROCESS_ENV_SCRUB`.** It forces the default permission mode, which fights
  `--dangerously-skip-permissions`, and needs bubblewrap on Linux.
- **The prompt in a file, the token on stdin.** That breaks ADR 0014 and puts the prompt on disk.
- **A Unix socket.** It needs more moving parts than a stdin line.
- **A separate OS user for the agent.** It is a real wall, but it needs a second user and `sudo`,
  and it fights ADR 0035. The agent's own Bash children would still run as that user.
