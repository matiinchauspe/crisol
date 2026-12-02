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
