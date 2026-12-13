/**
 * Node-side stand-in for the Workers-only `cloudflare:workers` module (step 11).
 * The node tests run the REAL UserState class on this base class, with an
 * in-memory storage from test/helpers/user-state.ts. The Workers-runtime
 * suite (vitest.workers.config.ts) runs it on the real module instead.
 */
export class DurableObject<E = unknown> {
  protected ctx: any;
  protected env: E;
  constructor(ctx: any, env: E) {
    this.ctx = ctx;
    this.env = env;
  }
}

/**
 * Step 13: the node tests run the REAL SalesReportWorkflow class on this base
 * class, driving its run() with the recording step in test/helpers/workflow.ts.
 */
export class WorkflowEntrypoint<E = unknown> {
  protected ctx: any;
  protected env: E;
  constructor(ctx: any, env: E) {
    this.ctx = ctx;
    this.env = env;
  }
}

export default { DurableObject, WorkflowEntrypoint };
