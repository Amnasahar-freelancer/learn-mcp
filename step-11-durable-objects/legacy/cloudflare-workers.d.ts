/**
 * Minimal ambient types for the Durable Object runtime module.
 *
 * Wrangler provides the real `cloudflare:workers` module at bundle/deploy time.
 * This shim lets `tsc --noEmit` check the step on a machine where `wrangler types`
 * cannot generate the runtime typings. It is type-only and is never bundled.
 */
declare module "cloudflare:workers" {
  export interface DurableObjectStorage {
    get<T = unknown>(key: string): Promise<T | undefined>;
    put<T = unknown>(key: string, value: T): Promise<void>;
    delete(key: string): Promise<boolean>;
    setAlarm(when: number | Date): Promise<void>;
    deleteAlarm(): Promise<void>;
  }

  export interface DurableObjectState {
    storage: DurableObjectStorage;
    blockConcurrencyWhile<T>(fn: () => Promise<T>): Promise<T>;
  }

  export class DurableObject<E = unknown> {
    protected ctx: DurableObjectState;
    protected env: E;
    constructor(ctx: DurableObjectState, env: E);
  }
}
