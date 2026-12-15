# A Run can use the host as its Sandbox, with no container and no network wall

`crisol run --no-container` starts no container: the agent and the Gates are processes of the host,
in the Run's Clone, and the Run result reports `network: "open"`. It is the only way a Run works on
Linux, so a CI runner needs no Docker. The Adapter interface is untouched: a Sandbox is still
`exec` plus `stop` (ADR 0001), and `run.ts` still drives every Adapter through it.

## Why it is acceptable, and where it is not

A container is what kept an agent away from the host's files and network. Without one, nothing
does: the agent runs as the user that started Crisol, reads what that user reads, and reaches what
that host reaches. That is acceptable when the host is a disposable CI VM that holds nothing the
agent could take or spoil, and the job gives the agent no GitHub token. It is not a mode for a
laptop, which is why it is a flag the caller types, never a default, even on Linux.

What the host Sandbox does keep:

- **The Clone is still the only write path to the host repo.** The agent works in the Clone, and
  Fetch-back moves only the branch (ADR 0029, ADR 0039).
- **The environment is not the host's.** Only `PATH`, `HOME`, the locale and a few more come
  through, plus Crisol's own `GIT_*` identity and the names a Run declares as secrets. A CI job's
  other variables never reach the agent or the Gates.
- **Teardown is the process group.** `stop` kills each command's group, which is what removing a
  container did for the ceiling (ADR 0030). A process that starts its own session escapes it.

## What it cannot give, so it refuses

- **A wall.** `--network allowlist` and `--network learn` are refused with `--no-container`, rather
  than reported as enforced (the reasoning of ADR 0003). Omitted, or `open`, the Run result says
  `open`.
- **Services.** They are containers, so a repo declaring `.crisol/services.yml` is refused.
- **An Adapter that needs the Sandbox to hold something of the Run's.** A mount, a session store or
  an event sink is a host directory made visible at another path inside a container. The host
  Sandbox has one filesystem, so an Adapter declaring any of them is refused before a Clone exists.
  The fake Adapter declares none. The Claude Code Adapter declares a session store, so it does not
  run here yet.

`.crisol/Dockerfile` is not used, since there is no image: the toolchain is the host's own.
Dependencies are installed in the Clone with the package manager's default cache, since the shared
volume of ADR 0016 is a container's. Slots and Run locks work on Linux through `flock` in
`libc.so.6`, with Linux's own `EWOULDBLOCK` (`slots.ts`).

## Linux has no container path

`--no-container` is required on Linux; without it the Run stops in pre-flight. Crisol's container
path was never made to work there: a bind mount keeps its numeric owner, so the Clone and the agent
user of ADR 0035 (uid 1000) disagree about who owns it, and part of the suite fails. Fixing that is
a separate decision. Until it is made, a Linux host is supported only through this mode.

## Rejected

- **A wall on the host** (a netns or firewall rules). It needs privileges a runner may not grant,
  and Linux's container path is the right home for an enforced wall.
- **Making no-container the default on Linux.** A developer on a Linux laptop would lose the
  isolation without choosing to.
- **Mapping the Adapter's mounts onto host paths.** The Claude Code Adapter's session store lives
  at a path inside the image; a host path is a different contract, to design when that Adapter runs
  here.

### Amended 2026-12-02: what the host Sandbox really keeps

The list under "What the host Sandbox does keep" claims more isolation than the mode gives. A
review of the host path found the gaps, and this is what holds now:

- **The agent reads what its user reads.** It runs with the uid that started Crisol and that
  user's real `HOME`. That covers the host repo's own `.git/config`, where a CI checkout keeps its
  `extraheader` token unless the job checks out with `persist-credentials: false`. It also covers
  `/proc/<pid>/environ` of that user's other processes, the runner's included. The trimmed
  environment keeps a job's variables out of the agent's own environment, and nothing more. On a
  runner, what protects the job's credentials is the job: `persist-credentials: false`, and an
  agent step whose env holds only the agent's token. Crisol does not.
- **The Clone has no `origin`.** `cloneLocal` leaves `origin` set to `file://<host repo>`, which
  points every git command in the Clone at the host repo. A host-mode Run removes it before the
  Sandbox starts. Fetch-back reads the Clone by path and never used it. Removing it takes away
  the pointer but not the access, since the host repo is still readable by path. Amended again
  2026-12-02: only `remote.origin.url` is unset. Removing the remote deleted `refs/remotes/origin/*`,
  which a Gate naming `origin/main` needs, as it has in a container.
- **`HOME` stays the real one.** A throwaway `HOME` was rejected because a runner's toolchains
  live under it (`~/.cargo`, `~/.nvm`, `~/.bun`). A Gate that cannot find them would fail for the
  host's reasons, not the work's.
- **The toolchain's variables come through.** Besides `PATH`, `HOME` and the locale, the host
  Sandbox passes each of these when the host has it set: `CI`, `XDG_CONFIG_HOME`,
  `XDG_CACHE_HOME`, `XDG_DATA_HOME`, `CARGO_HOME`, `RUSTUP_HOME`, `GOROOT`, `GOPATH`,
  `GOMODCACHE`, `GOCACHE`, `JAVA_HOME`, `ANDROID_HOME`, `ANDROID_SDK_ROOT`, `NVM_DIR`,
  `BUN_INSTALL`, `PNPM_HOME`, `DENO_DIR`, `PYENV_ROOT`, `PIPX_HOME` and `GEM_HOME`. Each one names
  a directory or a flag, and none holds a credential.
- **Teardown reaches what a command left behind.** A command's process group outlives the
  command, as what a `docker exec` started outlives it in a container, and `stop` kills every
  group. `exec` returns when the command exits, even while a child it left in the background
  still holds its output. A process that starts its own session still escapes.
- **The mode is the Run's.** The Run result records `noContainer: true`, and a `--continue` of
  that Run stays on the host without the flag.

### Amended 2026-12-03: the Clone is the only write path only against an agent that stays in it

"The Clone is still the only write path to the host repo" holds only against an agent that stays
inside the Clone. Under `--no-container` the agent runs as the user that started Crisol with
`--dangerously-skip-permissions`, so it can write the host repo by path, as it can any file that user
can write. Nothing in this mode stops it. Fetch-back still moves only the branch, but that is what
Crisol itself does, not a limit on the agent. The Clone's `origin` having no URL does not make the
Clone self-contained either: its reflog records `clone: from file://<host path>`, so the README no longer
says nothing in it points back.

### Amended 2026-12-15: a CI VM does hold something the agent could take

"A disposable CI VM that holds nothing the agent could take" is not true while the agent runs:
`claude`'s heap holds the agent token. ADR 0045 keeps the token out of every environment, fd and
file that the PR's code can reach. But a runner's passwordless `sudo` can still read that memory,
and Crisol records this as a residual risk instead of fixing it.
