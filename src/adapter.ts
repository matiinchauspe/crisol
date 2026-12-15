import type { MountSpec, Sandbox } from "./docker";

/** Consumed before the Sandbox starts: a running container cannot gain bind mounts. */
export interface PreStartDeclaration {
  /** Their values reach only the Adapter, as `AdapterContext.adapterSecrets`, never the Sandbox's env. */
  envNames: readonly string[];
  mounts: readonly MountSpec[];
  /** A closure because the build is async and `declarePreStart` is not. Absent, the Run uses the Project layer directly. */
  ensureImage?: () => Promise<string>;
  /** Why nothing in the Sandbox guards reserved actions. A scripted stand-in attempts none, so it leaves this unset. */
  unguarded?: string;
  /**
   * A dir inside the Sandbox the agent's tools write events into. Crisol mounts a dir of the Run's
   * over it and calls `start` once the Sandbox runs; `stop` must carry the last writes before it returns.
   */
  eventSink?: {
    containerPath: string;
    start(
      paths: { sinkDir: string; recordPath: string; repoPath: string },
      onRefused: (refusal: { session: string; reason: string }) => void,
    ): { stop(): void };
  };
}

export interface AdapterContext {
  sandbox: Sandbox;
  /** Identical path inside and outside the Sandbox. */
  repoPath: string;
  /** The host repo's git root, which the Clone was cut from. */
  hostRepoPath: string;
  /** The full prompt — Preamble, Task and Context — to send the agent over stdin, never argv. */
  prompt: string;
  /** `~/.crisol/instructions.md`, when present; the global `~/.claude/CLAUDE.md` never reaches a Run. */
  instructions?: string;
  model?: string;
  noProjectSettings?: true;
  /** The values of `PreStartDeclaration.envNames`, for the agent exec alone: the install and the Gates never get them. */
  adapterSecrets: Readonly<Record<string, string>>;
}

export interface Adapter {
  /**
   * Identity recorded on the Run result and matched on a Continuation; a Run refuses an Adapter
   * that implements `continueSession` without one.
   */
  readonly name?: string;
  /**
   * Set only by an Adapter that obeys `AdapterContext.noProjectSettings` on every turn. A Run asked
   * for that and given an Adapter without this is refused, because it would load the checkout's config.
   */
  readonly canIgnoreProjectSettings?: true;
  /**
   * `projectImage` is the resolved Project layer's tag; the Agent layer, if any, builds `FROM` it.
   * `host` is set when the Run has no container: declare only what a host process can use, or throw
   * to refuse the Run before any Clone exists.
   */
  declarePreStart(projectImage: string, host?: boolean): PreStartDeclaration;
  /** Replaces Crisol's default wording. It must name every Gate it is given, or the Run fails before launch. */
  preamble?(gates: readonly string[]): string;
  /**
   * Unattended: no human is in the loop to answer a prompt. Resolves with the agent's last message
   * of the turn, verbatim, or with nothing when the Adapter cannot read one.
   */
  launch(ctx: AdapterContext): Promise<string | void>;
  reportCompletion(ctx: AdapterContext): Promise<boolean>;
  /** Continues the SAME agent session — never a fresh one. Resolves as `launch` does. */
  resumeWithFeedback(ctx: AdapterContext, feedback: string): Promise<string | void>;
  /**
   * Where inside the Sandbox the agent keeps its sessions. Crisol mounts a dir of the Run's over
   * it, so the session outlives the Sandbox and a Continuation finds it again.
   */
  readonly sessionStore?: string;
  /**
   * Lets an Adapter that declares a `sessionStore` run with no container, where nothing can be
   * mounted over it: the env that makes the agent keep its sessions in `hostStore`, a dir of the
   * Run's. Absent, such an Adapter is refused there.
   */
  hostSessionEnv?(hostStore: string): Record<string, string>;
  /** The session the last turn ran in, which Crisol keeps in the Run dir for a Continuation. */
  sessionId?(): string | undefined;
  /**
   * A Continuation's first turn: resumes `sessionId`, kept from an earlier Sandbox, with a new
   * request, then resumes it on a red Gate as usual. An Adapter without it cannot continue a Run.
   * Resolves as `launch` does.
   */
  continueSession?(ctx: AdapterContext, sessionId: string, request: string): Promise<string | void>;
}

/**
 * Thrown from any turn (`launch`, `resumeWithFeedback`, `continueSession`) when the agent CLI itself
 * refuses to proceed — a rate limit, an exhausted quota, or a failed authentication — never a red
 * Gate. Only the Adapter
 * can tell the two apart, so classifying one is its job: `category` becomes the Run result's
 * `reason: "provider: <category>"`, and the Run stops without spending another iteration on it.
 */
export class ProviderFailureError extends Error {
  constructor(
    readonly category: string,
    message: string = category,
  ) {
    super(message);
    this.name = "ProviderFailureError";
  }
}
