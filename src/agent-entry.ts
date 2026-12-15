import type { ExecResult, Sandbox } from "./docker";

export const AGENT_ENTRY_EXIT = 97;

/**
 * Moves the token from stdin's first line onto fd 3, so no environment ever holds it, `claude`'s
 * own included. Process substitution, never a here-string: bash before 5.1 backs a here-string
 * with a temp file.
 */
const AGENT_ENTRY = [
  `IFS= read -r token || { echo "crisol: no token line on stdin" >&2; exit ${AGENT_ENTRY_EXIT}; }`,
  `[ -n "$token" ] || { echo "crisol: empty token line" >&2; exit ${AGENT_ENTRY_EXIT}; }`,
  `exec 3< <(printf '%s' "$token")`,
  "unset token",
  "export CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR=3",
  'exec "$@"',
].join("\n");

export function agentEntryArgv(cmd: readonly string[]): string[] {
  return ["bash", "-c", AGENT_ENTRY, "crisol-entry", ...cmd];
}

/**
 * The token line is prepended here, at the last hop, and never into the prompt a caller holds:
 * the prompt is saved to the Run dir.
 */
export function execWithToken(sandbox: Sandbox, token: string, cmd: readonly string[], stdin: string): Promise<ExecResult> {
  // The rest of a token cut at a newline would reach the agent as the start of its prompt.
  if (/[\r\n]/.test(token)) throw new Error("The agent token holds a line break, so it cannot travel as one stdin line.");
  return sandbox.exec(agentEntryArgv(cmd), `${token}\n${stdin}`);
}
