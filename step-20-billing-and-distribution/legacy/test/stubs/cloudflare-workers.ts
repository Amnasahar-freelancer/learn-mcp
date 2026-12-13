/**
 * Test-only stand-in for the Workers runtime module `cloudflare:workers`.
 * Vitest runs in plain Node, so the Durable Object and Workflow base classes are
 * aliased here. The real module is provided by the Workers runtime at deploy time.
 */
export class DurableObject<E = unknown> {
  protected ctx: any;
  protected env: E;
  constructor(ctx: any, env: E) {
    this.ctx = ctx;
    this.env = env;
  }
}

export class WorkflowEntrypoint<E = unknown, P = unknown> {
  protected ctx: any;
  protected env: E;
  constructor(ctx: any, env: E) {
    this.ctx = ctx;
    this.env = env;
  }
  async run(_event: WorkflowEvent<P>, _step: WorkflowStep): Promise<unknown> {
    throw new Error("not implemented in tests");
  }
}

export type WorkflowStep = any;
export type WorkflowEvent<P = unknown> = {
  payload: P;
  instanceId: string;
  timestamp?: Date;
  workflowName?: string;
};

export default { DurableObject, WorkflowEntrypoint };
