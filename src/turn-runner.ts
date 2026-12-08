// composes thread/start | thread/resume -> turn/start against an AppServerClient, collects the
// agentMessage items a turn produces, and answers the approval/input requests the app-server
// sends mid-turn. this is the layer tools.ts (task 6) calls; it knows nothing about MCP.
import { AppServerExited, type AppServerClient } from "./app-server-client.js";
import { CLIENT_REQUESTS, SERVER_NOTIFICATIONS, type ServerRequestMethod } from "./protocol.js";
import { DECLINE_RESPONSES } from "./responses.js";

export interface ThreadSettings {
  cwd?: string;
  // already mapped from kebab-case + on-failure->on-request by the caller (task 6); TurnRunner
  // takes the app-server-shaped value as-is.
  approvalPolicy: "untrusted" | "on-request" | "never";
  sandbox: "read-only" | "workspace-write" | "danger-full-access";
  // sent on thread/start only. a resume names no model: app-server then restores the thread's own
  // saved model, reasoning effort and instructions, whereas a named model makes it drop the saved
  // effort, and a binding's model can be older than the thread's (another process switched it).
  // confirmed live on codex-cli 0.174.0 (docs/research/2026-12-07-reground/probe/resume-metadata.log)
  model?: string;
  config?: Record<string, unknown>;
}

export interface StartThreadOptions extends ThreadSettings {
  baseInstructions?: string;
  developerInstructions?: string;
}

// what this runner holds per thread to resume it: the settings it was started or resumed with,
// its model updated by each turn's model override (for effort checks; never sent on a resume)
type HeldSettings = ThreadSettings;

export interface RunTurnOptions {
  timeoutMs?: number;
  // per-turn overrides, sent on turn/start only when set. app-server applies them to "this turn
  // and subsequent turns", so leaving one out keeps the thread's current setting -- they are
  // never sent as null, which would not mean "unchanged".
  model?: string;
  effort?: string;
  // awaited once this turn has its place in the thread's queue and before turn/start is sent,
  // so a check made before the wait can be made again after it. a throw ends the call without
  // sending turn/start.
  beforeStart?: () => Promise<void>;
  // awaited before each thread/resume attempt this turn needs (a released thread, or one from
  // another process), so a check made before the queue wait gates the resume too. a throw ends
  // the call without resuming.
  beforeResume?: () => Promise<void>;
  // the caller's cancellation: aborted before its turn starts, the call sends nothing more and
  // rejects; aborted while the turn runs, the turn is interrupted as the deadline would
  signal?: AbortSignal;
}

export interface TurnResult {
  threadId: string;
  turnId: string;
  status: "completed" | "failed" | "interrupted";
  text: string;
  // true when the text is partial-answer output Codex never followed with a final answer
  partial?: true;
  errorText?: string;
  declinedRequests: string[];
  // every `error` notification app-server sent during this turn, in arrival order. always
  // present (possibly empty) -- see extractUpstreamError's comment for why this is captured
  // instead of discarded, even for a turn that otherwise completed successfully.
  upstreamErrors: { message: string; code?: string }[];
}

const DEFAULT_TIMEOUT_MS = 900_000; // 15 minutes
// a resume can land in the ~2 s between app-server deciding to unload a released thread and
// thread/closed (probe, docs/research/2026-12-07-reground/probe/README.md), so one retry waits
// that out. shortcut: a fixed wait, not keyed to thread/closed; upgrade if a retry is seen failing.
const DEFAULT_RESUME_RETRY_MS = 3_000;

export interface TurnRunnerOptions {
  // the wait before the one retry of a failed thread/resume on a thread this runner released
  resumeRetryMs?: number;
}

interface AgentMessage {
  text: string;
  // app-server's MessagePhase; null or absent means unknown (legacy models)
  phase?: string | null;
}

interface CompletedTurn {
  id: string;
  status: string;
  error?: { message: string } | null;
}

// picks the text a caller should see for a turn: the last final_answer with any non-whitespace
// text, as sent (a trailing empty final must not erase a real one, upstream #57518). failing
// that, the non-empty unphased and partial_answer messages joined, flagged partial when any is a
// partial_answer. commentary is progress narration, never the answer: a turn with nothing else
// yields "", which the tools report as an empty completion.
function selectFinalText(messages: AgentMessage[]): { text: string; partial?: true } {
  const hasText = (message: AgentMessage): boolean => message.text.trim() !== "";
  const finals = messages.filter((m) => m.phase === "final_answer" && hasText(m));
  if (finals.length > 0) return { text: finals[finals.length - 1].text };
  const answer = messages.filter((m) => (m.phase == null || m.phase === "partial_answer") && hasText(m));
  const text = answer.map((m) => m.text).join("\n\n");
  return answer.some((m) => m.phase === "partial_answer") ? { text, partial: true } : { text };
}

// both extractors also reject any event whose turnId doesn't match the turn currently in
// flight -- see the "stale-turn-after-timeout" fake-server scenario for the race this guards
// against: a timed-out turn's late item/completed/turn/completed must never be mistaken for
// its successor's, since the app-server never confirmed the old turn actually stopped.
function extractAgentMessage(params: unknown, threadId: string, turnId: string | undefined): AgentMessage | undefined {
  const p = params as {
    threadId?: string;
    turnId?: string;
    item?: { type?: string; phase?: string | null; text?: string };
  };
  if (p?.threadId !== threadId) return undefined;
  if (p?.turnId !== turnId) return undefined;
  const item = p.item;
  if (!item || item.type !== "agentMessage" || typeof item.text !== "string") return undefined;
  return { text: item.text, phase: item.phase };
}

function extractCompletedTurn(params: unknown, threadId: string, turnId: string | undefined): CompletedTurn | undefined {
  const p = params as { threadId?: string; turn?: CompletedTurn };
  if (p?.threadId !== threadId || !p.turn) return undefined;
  if (p.turn.id !== turnId) return undefined;
  return p.turn;
}

// same turnId-scoping discipline as the two extractors above: an `error` notification for a
// stale, timed-out turn must not be attributed to its successor on the same thread.
//
// this notification used to be discarded entirely (a bare `error` is never terminal by itself
// -- turn/completed is the only thing that ends a turn, per the app-server v2 schema -- so there
// was "nothing to do" with it). that was wrong: when a turn completes with status:"completed"
// but zero text, this is the one piece of evidence app-server sends explaining why, and
// `codexErrorInfo` carries a structured, machine-readable reason (usageLimitExceeded,
// rateLimitExceeded, contextWindowExceeded, sessionBudgetExceeded, ...) when the upstream error
// is one of those. Capturing it turns a silent, undiagnosable failure into one with real
// evidence -- see tools.ts's isEmptyCompletion handling, which surfaces this to the caller.
function extractUpstreamError(
  params: unknown,
  threadId: string,
  turnId: string | undefined,
): { message: string; code?: string } | undefined {
  const p = params as {
    threadId?: string;
    turnId?: string;
    error?: { message?: string; codexErrorInfo?: unknown };
  };
  if (p?.threadId !== threadId || p?.turnId !== turnId) return undefined;
  const message = p.error?.message;
  if (typeof message !== "string") return undefined;
  // codexErrorInfo is a oneOf: either a plain string enum (usageLimitExceeded, etc.) or an
  // object variant carrying an httpStatusCode. only the string form maps cleanly to a `code`;
  // the object form is left out rather than guessed at.
  const code = typeof p.error?.codexErrorInfo === "string" ? p.error.codexErrorInfo : undefined;
  return code !== undefined ? { message, code } : { message };
}

export interface SupportedEfforts {
  model: string;
  efforts: string[];
}

interface ListedModel {
  id: string;
  model?: string;
  supportedReasoningEfforts?: { reasoningEffort: string }[];
}

export class TurnRunner {
  private modelsPromise: Promise<ListedModel[]> | undefined;
  // thread ids this instance itself created or resumed and hasn't released since --
  // ensureThread() is a no-op for these
  private readonly knownThreadIds = new Set<string>();
  // how to resume each thread, so a turn on a released thread can resume it under its lock
  private readonly threadSettings = new Map<string, HeldSettings>();
  // threads app-server keeps a rollout for (a turn started on them, or they were resumed):
  // only these may be released, since a thread with no rollout can't be resumed
  private readonly resumable = new Set<string>();
  // threads this instance released; a failed resume of one of these is retried once
  private readonly released = new Set<string>();
  private readonly resumeRetryMs: number;
  // one queued promise per threadId, so a second runTurn() on the same thread waits for the
  // first to settle; different threads get independent queues and run concurrently.
  private readonly threadLocks = new Map<string, Promise<unknown>>();
  // a turn/start still awaiting its acknowledgement, or a turn stopped locally that hasn't ended
  // yet, per thread. the thread's queue waits on it, so the next turn can't overlap the stopped
  // one (owner decisions 2026-12-07 for a late acknowledgement, 2026-12-08 for an acknowledged
  // turn stopped by its deadline or a cancel)
  private readonly pendingStarts = new Map<string, Promise<unknown>>();
  // declinedRequests list for whichever turn is currently active on a given threadId, so the
  // single onServerRequest dispatcher below knows where to record a decline.
  private readonly activeDeclines = new Map<string, string[]>();

  constructor(
    private readonly client: AppServerClient,
    options: TurnRunnerOptions = {},
  ) {
    this.resumeRetryMs = options.resumeRetryMs ?? DEFAULT_RESUME_RETRY_MS;
    this.client.onServerRequest((method, params) => this.handleServerRequest(method, params));
  }

  async startThread(options: StartThreadOptions): Promise<{ threadId: string }> {
    const result = await this.client.request<{ thread: { id: string } }>(CLIENT_REQUESTS.threadStart, {
      cwd: options.cwd,
      approvalPolicy: options.approvalPolicy,
      sandbox: options.sandbox,
      model: options.model,
      baseInstructions: options.baseInstructions,
      developerInstructions: options.developerInstructions,
      config: options.config,
    });
    const threadId = result.thread.id;
    this.knownThreadIds.add(threadId);
    this.threadSettings.set(threadId, { cwd: options.cwd, approvalPolicy: options.approvalPolicy, sandbox: options.sandbox, model: options.model, config: options.config });
    return { threadId };
  }

  // the reasoning efforts a model advertises, for validating an effort before it's sent. codex
  // itself doesn't check: it stores whatever value it's given as the thread's effort, then every
  // later turn fails at the model API until a valid one is sent (confirmed live, codex-cli
  // 0.160.0, effort "turbo"). the model is the explicit one when given, otherwise the thread's
  // current model. returns undefined when the model can't be determined or isn't listed, so a
  // brand-new model codex doesn't advertise yet is never locked out -- this is a guard, not a gate.
  // a cancelled caller's lookup stops between its requests, also returning undefined.
  async supportedEfforts(target: { model?: string; threadId?: string }, signal?: AbortSignal): Promise<SupportedEfforts | undefined> {
    try {
      // the held model is what a resume will apply, so it beats the persisted one thread/read reports
      let model = target.model ?? (target.threadId !== undefined ? this.threadSettings.get(target.threadId)?.model : undefined);
      if (signal?.aborted) return undefined;
      if (model === undefined && target.threadId !== undefined) {
        const read = await this.client.request<{ thread?: { model?: string } }>(CLIENT_REQUESTS.threadRead, {
          threadId: target.threadId,
        });
        model = read.thread?.model;
      }
      if (model === undefined || signal?.aborted) return undefined;
      const models = await this.listModels();
      const entry = models.find((m) => m.id === model || m.model === model);
      if (!entry?.supportedReasoningEfforts) return undefined;
      return { model, efforts: entry.supportedReasoningEfforts.map((e) => e.reasoningEffort) };
    } catch {
      return undefined;
    }
  }

  // model/list, every page, fetched once per TurnRunner (i.e. per app-server child)
  private listModels(): Promise<ListedModel[]> {
    this.modelsPromise ??= (async () => {
      const all: ListedModel[] = [];
      let cursor: string | null | undefined;
      do {
        const page = await this.client.request<{ data: ListedModel[]; nextCursor?: string | null }>(
          CLIENT_REQUESTS.modelList,
          { includeHidden: true, ...(cursor ? { cursor } : {}) },
        );
        all.push(...page.data);
        cursor = page.nextCursor;
      } while (cursor);
      return all;
    })();
    // a failed fetch shouldn't be cached forever
    this.modelsPromise.catch(() => {
      this.modelsPromise = undefined;
    });
    return this.modelsPromise;
  }

  // records how to resume threadId, unless this instance already holds its settings: those
  // follow every turn's model and effort switch, so they are fresher than a caller's copy. the
  // resume itself waits for the thread's next turn, under its lock, so it can't interleave with
  // a release, and a call that fails before its turn never leaves the thread subscribed.
  async ensureThread(threadId: string, settings: ThreadSettings): Promise<void> {
    if (!this.threadSettings.has(threadId)) this.threadSettings.set(threadId, { ...settings });
  }

  private async resume(threadId: string, settings: HeldSettings, before?: () => Promise<void>): Promise<void> {
    let sent = false;
    const resume = async (): Promise<void> => {
      sent = true;
      const reply = await this.client.request<{ model?: unknown }>(CLIENT_REQUESTS.threadResume, {
        threadId,
        cwd: settings.cwd,
        approvalPolicy: settings.approvalPolicy,
        sandbox: settings.sandbox,
        config: settings.config,
        // only the reply's model is used, so don't have app-server send the whole history back
        excludeTurns: true,
      });
      // the thread's current model, which another process may have switched since this one
      // last held it: effort checks go by it
      if (typeof reply?.model === "string") settings.model = reply.model;
    };
    try {
      // only a failed request is retried; a throw from `before` ends the call
      await before?.();
      try {
        await resume();
      } catch (err) {
        if (!this.released.has(threadId) || err instanceof AppServerExited) throw err;
        await new Promise((resolve) => setTimeout(resolve, this.resumeRetryMs));
        await before?.();
        await resume();
      }
    } catch (err) {
      // app-server can subscribe this connection before a resume fails; the unsubscribe can
      // start an unload, so a later resume of this thread gets the retry, like any release
      if (sent) {
        this.released.add(threadId);
        this.unsubscribe(threadId);
      }
      throw err;
    }
    this.knownThreadIds.add(threadId);
    this.resumable.add(threadId);
    this.released.delete(threadId);
  }

  // runs one turn on threadId. concurrent calls for the SAME threadId are serialized: the next
  // one's turn/start isn't sent until the previous turn has settled. different threadIds are
  // independent and may run at the same time.
  runTurn(threadId: string, prompt: string, options: RunTurnOptions = {}): Promise<TurnResult> {
    const previous = this.threadLocks.get(threadId) ?? Promise.resolve();
    const run = previous.then(
      () => this.runTurnOnce(threadId, prompt, options),
      () => this.runTurnOnce(threadId, prompt, options),
    );
    // never let a rejection here block the next queued turn; the rejection itself still
    // propagates to whoever is awaiting the `run` promise this method returns. once settled, and
    // once any unacknowledged turn/start has settled too, the thread is released unless another
    // turn has queued behind this one.
    const settle = (): unknown => {
      const pending = this.pendingStarts.get(threadId);
      return pending === undefined ? this.releaseIfIdle(threadId, tail) : pending.then(() => this.releaseIfIdle(threadId, tail));
    };
    const tail: Promise<unknown> = run.then(settle, settle);
    this.threadLocks.set(threadId, tail);
    return run;
  }

  // unsubscribes threadId when `tail` is still the last thing queued on it. it leaves
  // knownThreadIds in the same tick, so any later ensureThread() or turn resumes it first.
  // interrupts a turn acknowledged after its call's deadline. resolves once that turn has ended
  // (its turn/completed) or the app-server is gone: app-server ends a turn only after the
  // interrupt, and a turn/start sent before then would join the old turn instead of starting one
  private stopLateTurn(threadId: string, turnId: string): Promise<void> {
    return new Promise((resolve) => {
      const disposers = [
        this.client.on(SERVER_NOTIFICATIONS.turnCompleted, (params) => {
          if (extractCompletedTurn(params, threadId, turnId)) done();
        }),
        this.client.onExit(() => done()),
      ];
      let ended = false;
      function done(): void {
        if (ended) return;
        ended = true;
        for (const dispose of disposers) dispose();
        resolve();
      }
      // app-server answers turn/interrupt once the turn has stopped, and answers it even to a
      // connection no longer subscribed to the thread; an error means there was nothing left to
      // stop. either way the hold ends, so it can't outlast an app-server that still answers
      void this.client.request(CLIENT_REQUESTS.turnInterrupt, { threadId, turnId }).then(done, done);
    });
  }

  // forgets a thread and unsubscribes it, for one whose id was never handed back to a caller.
  // waits for the thread's queue first, holds included: app-server sends a thread's events only
  // to subscribers, so a stopped turn's end would never arrive. a thread released meanwhile
  // needs nothing more
  async discardThread(threadId: string): Promise<void> {
    this.threadSettings.delete(threadId);
    await this.threadLocks.get(threadId);
    if (this.knownThreadIds.delete(threadId)) this.unsubscribe(threadId);
  }

  private releaseIfIdle(threadId: string, tail: Promise<unknown>): void {
    if (this.threadLocks.get(threadId) !== tail) return;
    this.threadLocks.delete(threadId);
    // nothing to release: a thread with no rollout, or one this call never got loaded again
    if (!this.resumable.has(threadId) || !this.knownThreadIds.has(threadId)) return;
    this.knownThreadIds.delete(threadId);
    this.released.add(threadId);
    this.unsubscribe(threadId);
  }

  // best effort: a failed unsubscribe only leaves the thread loaded, as before releases existed
  private unsubscribe(threadId: string): void {
    void this.client.request(CLIENT_REQUESTS.threadUnsubscribe, { threadId }).catch(() => undefined);
  }

  private async runTurnOnce(threadId: string, prompt: string, options: RunTurnOptions): Promise<TurnResult> {
    // a thread from another process, or one released since its last turn: resume it first, so
    // beforeStart's checks run after any wait on the resume
    // a call its caller cancelled while it waited (in the queue, behind a held turn, or on a
    // resume or check) sends nothing more
    const ensureLive = (): void => {
      if (options.signal?.aborted) throw new Error("cancelled by the caller");
    };
    ensureLive();
    const held = this.threadSettings.get(threadId);
    if (held !== undefined && !this.knownThreadIds.has(threadId)) {
      await this.resume(threadId, held, async () => {
        ensureLive();
        await options.beforeResume?.();
        ensureLive();
      });
      ensureLive();
    }
    await options.beforeStart?.();
    ensureLive();
    const effort = options.effort;
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const declinedRequests: string[] = [];
    this.activeDeclines.set(threadId, declinedRequests);

    const messages: AgentMessage[] = [];
    const upstreamErrors: { message: string; code?: string }[] = [];
    let turnId: string | undefined;
    let settled = false;
    let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
    const disposers: Array<() => void> = [];

    return new Promise<TurnResult>((resolve, reject) => {
      const cleanup = (): void => {
        if (timeoutHandle !== undefined) clearTimeout(timeoutHandle);
        // from here only an early turn/completed matters (see `early` below)
        early.splice(0, early.length, ...early.filter(([handle]) => handle === onTurnCompleted));
        for (const dispose of disposers) dispose();
        this.activeDeclines.delete(threadId);
      };

      const finish = (result: TurnResult): void => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(result);
      };

      const fail = (err: Error): void => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      };

      // turnId is read in each handler (not captured at registration time) so it tracks whichever
      // turn is currently expected; until turn/start's reply names it, nothing matches, and the
      // events wait in `early` below
      const onItemCompleted = (params: unknown): void => {
        const message = extractAgentMessage(params, threadId, turnId);
        if (message) messages.push(message);
      };
      const onTurnCompleted = (params: unknown): void => {
          const turn = extractCompletedTurn(params, threadId, turnId);
          if (!turn) return;
          // a failed or interrupted turn keeps what Codex had answered so far, and upstream's
          // reason; "after timeout" is reserved for the local deadline, which sets no errorText
          const status = turn.status === "failed" || turn.status === "interrupted" ? turn.status : "completed";
          const errorText = status === "completed" ? undefined : (turn.error?.message || `turn ${status === "failed" ? "failed" : "was interrupted"}`);
          finish({
            threadId,
            turnId: turn.id,
            status,
            ...selectFinalText(messages),
            ...(errorText !== undefined ? { errorText } : {}),
            declinedRequests,
            upstreamErrors,
          });
      };
      disposers.push(this.client.on(SERVER_NOTIFICATIONS.itemCompleted, onItemCompleted));
      disposers.push(this.client.on(SERVER_NOTIFICATIONS.turnCompleted, onTurnCompleted));

      // a bare `error` notification (willRetry true or false) is never terminal by itself in
      // the app-server v2 schema -- a turn only ends via turn/completed, which reports
      // status:"failed" when it doesn't recover, so this alone never calls finish()/fail().
      // it IS captured, though (see extractUpstreamError) rather than discarded: it's the one
      // piece of evidence app-server sends when a turn later completes successfully but with no
      // text, and retries just keep the turn running until turn/completed arrives regardless.
      const onError = (params: unknown): void => {
        const upstreamError = extractUpstreamError(params, threadId, turnId);
        if (upstreamError) upstreamErrors.push(upstreamError);
      };
      disposers.push(this.client.on(SERVER_NOTIFICATIONS.error, onError));

      disposers.push(this.client.onExit((err: AppServerExited) => fail(err)));

      // ends the call before its turn has: at the deadline, or when the caller cancels. the turn is
      // interrupted once it has an id; with no id yet, the result has none either, and a late
      // acknowledgement is interrupted then (see stopLateTurn)
      const stop = (errorText?: string): void => {
        // an acknowledged turn: interrupt it, and hold the thread until it has ended. set before
        // finish(), as the queue reads pendingStarts once this call settles
        if (turnId !== undefined) {
          const ended = this.stopLateTurn(threadId, turnId);
          this.pendingStarts.set(threadId, ended);
          void ended.then(() => {
            if (this.pendingStarts.get(threadId) === ended) this.pendingStarts.delete(threadId);
          });
        }
        finish({
          threadId,
          turnId: turnId ?? "",
          status: "interrupted",
          ...selectFinalText(messages),
          ...(errorText !== undefined ? { errorText } : {}),
          declinedRequests,
          upstreamErrors,
        });
      };
      // the deadline runs from the send, so an app-server that never acknowledges turn/start
      // can't hang the call
      timeoutHandle = setTimeout(() => stop(), timeoutMs);
      const onAbort = (): void => stop("turn was cancelled by the caller");
      options.signal?.addEventListener("abort", onAbort, { once: true });
      disposers.push(() => options.signal?.removeEventListener("abort", onAbort));

      let lateTurnEnded: Promise<void> | undefined;
      // a turn's events can arrive before its turn/start reply (upstream openai/codex#44400). they
      // are kept until the reply names the turn: replayed if the call is still waiting, or, for a
      // reply after the deadline, telling whether the turn is already over (nothing to interrupt)
      const early: Array<[(params: unknown) => void, unknown]> = [];
      const stopBuffering = (
        [
          [SERVER_NOTIFICATIONS.itemCompleted, onItemCompleted],
          [SERVER_NOTIFICATIONS.turnCompleted, onTurnCompleted],
          [SERVER_NOTIFICATIONS.error, onError],
        ] as const
      ).map(([method, handle]) =>
        this.client.on(method, (params) => {
          if (turnId !== undefined || (params as { threadId?: unknown })?.threadId !== threadId) return;
          // a settled call only needs to know whether its turn already ended
          if (!settled || handle === onTurnCompleted) early.push([handle, params]);
        }),
      );
      const started = this.client
        .request<{ turn: { id: string } }>(
          CLIENT_REQUESTS.turnStart,
          {
            threadId,
            input: [{ type: "text", text: prompt }],
            ...(options.model !== undefined ? { model: options.model } : {}),
            ...(effort !== undefined ? { effort } : {}),
          },
          // onSettled, NOT .then(): it runs synchronously the instant turn/start's response is
          // parsed, before any microtask. a stdout chunk (or run of chunks processed before the
          // microtask queue drains) can contain this response line immediately followed by this
          // same turn's own item/completed/turn/completed notification -- onStdoutData dispatches
          // notifications synchronously, in order, in the same loop. a .then() callback would
          // still be queued (not yet run) when that notification is dispatched, so turnId would
          // still read undefined and extractAgentMessage/extractCompletedTurn would drop the
          // event. setting turnId here closes that gap.
          (result) => {
            turnId = result.turn.id;
            this.resumable.add(threadId);
            if (held !== undefined && options.model !== undefined) held.model = options.model;
            // acknowledged after the deadline: the caller already has its result, so stop the
            // turn, and hold the thread until it has ended
            if (!settled) {
              for (const [handle, params] of early) handle(params);
            } else if (!early.some(([handle, params]) => handle === onTurnCompleted && extractCompletedTurn(params, threadId, turnId))) {
              lateTurnEnded = this.stopLateTurn(threadId, turnId);
            }
            early.length = 0;
          },
        )
        .then(
          () => lateTurnEnded,
          (err: Error) => fail(err),
        );
      this.pendingStarts.set(threadId, started);
      void started.then(() => {
        for (const stop of stopBuffering) stop();
        if (this.pendingStarts.get(threadId) === started) this.pendingStarts.delete(threadId);
      });
    });
  }

  // the single onServerRequest dispatcher for the underlying client. recognizes exactly the
  // methods in DECLINE_RESPONSES (see src/responses.ts); anything else returns undefined so
  // AppServerClient answers with its own -32601 instead.
  private handleServerRequest(method: string, params: unknown): unknown {
    const response = DECLINE_RESPONSES[method as ServerRequestMethod];
    if (response === undefined) return undefined;

    const p = params as { threadId?: string; conversationId?: string } | undefined;
    const threadKey = p?.threadId ?? p?.conversationId;
    if (threadKey) this.activeDeclines.get(threadKey)?.push(method);

    return response;
  }
}
