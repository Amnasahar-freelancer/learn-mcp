/**
 * Test-only stand-in for the Workers runtime module `cloudflare:workers`.
 * Vitest runs in plain Node, so the Durable Object base class is aliased here.
 * The real module is provided by the Workers runtime at deploy time.
 */
export class DurableObject<E = unknown> {
  protected ctx: any;
  protected env: E;
  constructor(ctx: any, env: E) {
    this.ctx = ctx;
    this.env = env;
  }
}

export default { DurableObject };
