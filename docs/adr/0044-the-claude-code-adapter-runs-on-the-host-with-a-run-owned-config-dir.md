# The Claude Code Adapter runs on the host with a Run-owned config dir

ADR 0041 left the Claude Code Adapter out of `--no-container`, because everything it declares is a
container fact. A CI runner that has `claude` on its `PATH` and `CLAUDE_CODE_OAUTH_TOKEN` in its
environment now runs it, and this ADR sorts each container dependency into what has a host
equivalent and what is refused. It extends ADR 0041.

## What has a host equivalent

- **The binary.** The Agent layer installs a pinned `claude` for `agent`; on the host it is the
  `claude` on `PATH`, installed by whoever provisioned the host. Pre-flight looks it up, so a Run
  without one fails before any Clone exists, naming the binary. No version is read or pinned: there
  is no image whose tag depends on it, and a Gate-affecting version drift is the host's to manage.
- **The user and home.** The `agent` account and `/home/agent` exist so a container runs as a
  non-root user with a resolvable `$HOME`. The host Sandbox runs as the user that started Crisol,
  with that user's `HOME`, which is all `claude` needs. `--dangerously-skip-permissions` is still
  refused for root by Claude Code itself, so a runner must not be root.
- **The session store.** In a container, `runs/<id>/sessions/` is mounted over
  `~/.claude/projects`. On the host nothing can be mounted, so the Sandbox gets
  `CLAUDE_CONFIG_DIR=runs/<id>/sessions/`, which moves `projects/` and `settings.json` together.
  A Continuation re-enters the same Run dir (ADR 0020), so `--resume <session>` finds its
  transcript, keyed by the Clone's path, which is the same every round. Nothing is written to the
  user's `~/.claude`. The layout differs from a container Run's (`sessions/projects/…`, not
  `sessions/…`), so a Run is continued in the mode it began in.
- **The settings.** The image bakes `settings.json` with attribution off (ADR 0008). The same file
  is written into the config dir on every round. `USE_BUILTIN_RIPGREP=0` is left out: it works
  around an Alpine image's libc, and a host has its own.
- **The token.** Declared by name and resolved as ADR 0042 says; the host Sandbox passes only that
  name, so the rest of a CI job's secrets never reach the agent.

## What is refused

- **Tenaza.** Its hooks are baked into the Agent layer, and its mounts and event sink exist to move
  events across a container boundary (ADR 0028, ADR 0037). Tenaza is on when `~/.tenaza`, or
  `TENAZA_HOME`, exists. On the host that is refused in pre-flight, before a Clone, naming Tenaza,
  rather than running the agent without the guard it expected. A host with no Tenaza runs, and the
  Run warns that it has no reserved-action guard, as a container Run does when Tenaza is absent.
- **A mount or event sink from any Adapter**, as in ADR 0041. A session store is the one need that
  an Adapter can meet another way, by implementing `hostSessionEnv`.

## The interface

`declarePreStart` takes a second argument, `host`, true under `--no-container`, so an Adapter
declares only what a host process can use, or throws. `hostSessionEnv(hostStore)` returns the env
that makes the agent keep its sessions in a dir of the Run's. An Adapter that declares a
`sessionStore` without it is still refused, which keeps ADR 0041's rule for every Adapter that has
not decided.

## Not verified

That a real `claude` honours `CLAUDE_CONFIG_DIR` for `projects/` and resumes from it is taken from
its documented behaviour, and the suite exercises it with a stub only. A live check by a human on a
runner is owed, as ADR 0020 owed one for the container path.

### Amended 2026-12-02: what the token rule keeps from the agent

"The rest of a CI job's secrets never reach the agent" holds only for the agent's environment.
`claude` runs as the runner's user with the runner's real `HOME`, so it and every command it runs
can read that user's files, the host repo's `.git/config` among them, and the environment of
that user's other processes (ADR 0041, amended 2026-12-02). "Nothing is written to the user's
`~/.claude`" holds for what Crisol writes; the agent can write anywhere its user can.

What keeps a job's credentials from the agent is the job itself: a checkout with
`persist-credentials: false`, and an agent step whose env holds only `CLAUDE_CODE_OAUTH_TOKEN`.
Crisol's part is smaller: it passes that one token name, and its Clone has no `origin` pointing
back at the host repo.
