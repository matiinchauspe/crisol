# The agent token resolves from the Keychain on macOS, then from the environment

An Adapter-declared Secret, such as `CLAUDE_CODE_OAUTH_TOKEN`, is read through `SecretStore` right
before the Sandbox starts (ADR 0007). A CI runner has no Keychain, so a second store reads the host's
own environment, and which one answers depends on the platform.

## What is chosen, and when

- **macOS: the Keychain first, then the environment.** A Keychain entry is what `crisol auth`
  wrote, so it keeps winning and a macOS Run behaves as it did. Only when it has no entry does the
  exported variable answer.
- **Anywhere else: the environment alone.** There is no `security` binary to spawn, so the Keychain
  store is never built.
- **An empty variable is a miss.** A CI secret that was never set often reaches the job as an empty
  string; passing it on would send the agent an empty token instead of failing the Run before launch.

The choice is made once, in `defaultSecretStore`, from the platform Crisol already reads. A caller
that injects its own `SecretStore` (every test) bypasses it.

## What does not change

- The environment store is read-only. `crisol auth` still writes only the Keychain, and says nothing
  new on Linux.
- A missing Secret still fails the Run before any Clone exists, naming the Secret and never a value.
- Repo-declared secrets still come from the host environment alone, with no store in between.
- Under `--no-container`, the host Sandbox gets the token the same way a container does: by name,
  with the value taken from the resolved store (ADR 0041).

## Rejected

- **The environment first.** A stale variable exported in a developer's shell would silently
  outrank the entry `crisol auth` wrote, which changes what a macOS Run does without being asked.
- **A flag or setting to pick the store.** The platform already says whether a Keychain exists, and a
  second control would have to be kept in step with it.
