// A stand-in for Cloudflare Workflows in the node tests. It runs the REAL
// SalesReportWorkflow class and behaves like the runtime where it matters:
//
//   * step.do saves each step's result by name; a step that already finished
//     returns its saved result and is NOT run again (replay after a restart);
//   * a failing step is retried up to its config's retries.limit, then the
//     error escapes to run();
//   * step.waitForEvent waits until the test delivers the events sent with
//     sendEvent (deliver), or until the test lets the timeout pass (expire);
//   * status() answers queued, running, waiting, complete, errored or
//     terminated; terminate() (step 14's cancel) stops the run: no step of it
//     runs again, and a wait in progress ends.
//
// Faults are injected per step and attempt with `beforeAttempt`.
import type { WorkflowBindingLike, WorkflowInstanceLike, WorkflowRunStatus } from "../../src/env.js";
import { SalesReportWorkflow } from "../../src/reports.js";

type StepConfig = { retries?: { limit: number } };

export class FakeStep {
  /** Saved results, as Workflows keeps them: by step name. */
  readonly results = new Map<string, unknown>();
  /** Every attempt of every step, in order ("name#attempt"). */
  readonly attempts: string[] = [];
  /** Called before each attempt; throw to make that attempt fail. */
  beforeAttempt?: (name: string, attempt: number) => void | Promise<void>;
  /** Events sent to this run that have not been delivered yet. */
  readonly inbox: { type: string; payload: unknown }[] = [];
  private waiter: { type: string; resolve: (e: { payload: unknown; timestamp: Date; type: string }) => void; reject: (e: Error) => void } | null = null;
  onWaiting?: () => void;
  /** Set by terminate(): the run is stopped, so nothing more of it runs. */
  terminated = false;

  async do<T>(name: string, configOrFn: StepConfig | (() => Promise<T>), maybeFn?: () => Promise<T>): Promise<T> {
    const fn = (typeof configOrFn === "function" ? configOrFn : maybeFn)!;
    const config = typeof configOrFn === "function" ? {} : configOrFn;
    if (this.results.has(name)) return structuredClone(this.results.get(name)) as T;
    if (this.terminated) throw new TerminatedError();
    const limit = config.retries?.limit ?? 0;
    let lastError: unknown;
    for (let attempt = 1; attempt <= limit + 1; attempt++) {
      this.attempts.push(`${name}#${attempt}`);
      try {
        await this.beforeAttempt?.(name, attempt);
        const value = await fn();
        // Workflows stores the result as serialised data, so later reads get a copy.
        this.results.set(name, structuredClone(value));
        return value;
      } catch (error) {
        lastError = error;
      }
    }
    throw lastError;
  }

  async sleep(): Promise<void> {}

  waitForEvent<T>(name: string, options: { type: string }): Promise<{ payload: T; timestamp: Date; type: string }> {
    if (this.results.has(name)) return Promise.resolve(structuredClone(this.results.get(name)) as never);
    return new Promise((resolve, reject) => {
      this.waiter = {
        type: options.type,
        resolve: (e) => {
          this.results.set(name, structuredClone(e));
          resolve(e as never);
        },
        reject,
      };
      this.onWaiting?.();
    });
  }

  get waiting() {
    return this.waiter !== null;
  }

  /** Deliver the first sent event of the awaited type. Returns whether one was delivered. */
  deliver(): boolean {
    if (!this.waiter) return false;
    const i = this.inbox.findIndex((e) => e.type === this.waiter!.type);
    if (i < 0) return false;
    const [event] = this.inbox.splice(i, 1);
    const w = this.waiter;
    this.waiter = null;
    w.resolve({ payload: event.payload, timestamp: new Date(), type: event.type });
    return true;
  }

  /** End the run: a wait in progress ends, and no further step runs. */
  terminate() {
    this.terminated = true;
    const w = this.waiter;
    this.waiter = null;
    w?.reject(new TerminatedError());
  }

  /** Let the wait's timeout pass. */
  expire() {
    const w = this.waiter;
    this.waiter = null;
    w?.reject(new Error("Timed out waiting for event"));
  }
}

export class TerminatedError extends Error {
  constructor() {
    super("instance terminated");
  }
}

type Run = {
  id: string;
  params: unknown;
  step: FakeStep;
  status: WorkflowRunStatus["status"];
  error: string | null;
  output: unknown;
  done: Promise<void> | null;
};

export function fakeWorkflows(getEnv: () => unknown) {
  const runs = new Map<string, Run>();
  const calls: string[] = [];

  const instance = (run: Run): WorkflowInstanceLike => ({
    id: run.id,
    async status() {
      calls.push(`status:${run.id}`);
      return { status: run.status, error: run.error ? { name: "Error", message: run.error } : null, output: run.output };
    },
    async sendEvent(event) {
      calls.push(`sendEvent:${run.id}`);
      run.step.inbox.push(structuredClone(event));
    },
    async terminate() {
      calls.push(`terminate:${run.id}`);
      if (["complete", "errored", "terminated"].includes(run.status)) throw new Error("instance already finished");
      run.status = "terminated";
      run.step.terminate();
      await run.done;
    },
  });

  const binding: WorkflowBindingLike & { fail: Error | null } = {
    fail: null,
    async create({ id, params }) {
      calls.push(`create:${id}`);
      if (binding.fail) throw binding.fail;
      if (runs.has(id)) throw new Error(`instance ${id} already exists`);
      const run: Run = { id, params: structuredClone(params), step: new FakeStep(), status: "queued", error: null, output: null, done: null };
      runs.set(id, run);
      return instance(run);
    },
    async get(id) {
      calls.push(`get:${id}`);
      const run = runs.get(id);
      if (!run) throw new Error("instance.not_found");
      return instance(run);
    },
  };

  /** Run (or replay, after a "restart") the real Workflow class for one instance, until it finishes or waits for an event. */
  async function start(id: string): Promise<Run> {
    const run = runs.get(id);
    if (!run) throw new Error(`no run ${id}`);
    run.status = "running";
    let settle!: () => void;
    const paused = new Promise<void>((r) => (settle = r));
    run.step.onWaiting = () => {
      run.status = "waiting";
      settle();
    };
    const workflow = new SalesReportWorkflow({} as never, getEnv() as never);
    run.done = workflow
      .run({ payload: run.params as never, timestamp: new Date(), instanceId: id }, run.step as never)
      .then(
        (output) => {
          if (run.step.terminated) return;
          run.status = "complete";
          run.output = output;
        },
        (error: unknown) => {
          if (run.step.terminated) return;
          run.status = "errored";
          run.error = error instanceof Error ? error.message : String(error);
        },
      )
      .finally(settle);
    await paused;
    return run;
  }

  /** Deliver the run's pending event and wait until it finishes. */
  async function deliverAndFinish(id: string): Promise<Run> {
    const run = runs.get(id)!;
    run.status = "running";
    if (!run.step.deliver()) throw new Error(`no event to deliver to ${id}`);
    await run.done;
    return run;
  }

  /** Deliver the run's pending event and wait until it either waits for its next event or finishes. */
  async function deliverAndPause(id: string): Promise<Run> {
    const run = runs.get(id)!;
    run.status = "running";
    const paused = new Promise<void>((resolve) => {
      run.step.onWaiting = () => {
        run.status = "waiting";
        resolve();
      };
      void run.done?.finally(resolve);
    });
    if (!run.step.deliver()) throw new Error(`no event to deliver to ${id}`);
    await paused;
    return run;
  }

  async function expireAndFinish(id: string): Promise<Run> {
    const run = runs.get(id)!;
    run.status = "running";
    run.step.expire();
    await run.done;
    return run;
  }

  return { binding, runs, calls, start, deliverAndFinish, deliverAndPause, expireAndFinish };
}
