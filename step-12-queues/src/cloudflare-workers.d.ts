/**
 * Types for the Workers-only `cloudflare:workers` module (step 11).
 *
 * The typecheck uses `wrangler types --include-runtime=false` (as Step 10
 * does), which leaves out the runtime's own types, so this file declares the
 * part of the module the UserState Durable Object uses. Type-only: Wrangler
 * provides the real module when it bundles the Worker, and it is never bundled.
 * The node-side tests alias the module to test/stubs/cloudflare-workers.ts.
 */
declare module "cloudflare:workers" {
  export interface DurableObjectStorage {
    get<T = unknown>(key: string): Promise<T | undefined>;
    put<T = unknown>(key: string, value: T): Promise<void>;
    delete(key: string): Promise<boolean>;
    deleteAll(): Promise<void>;
    getAlarm(): Promise<number | null>;
    setAlarm(scheduledTime: number | Date): Promise<void>;
    deleteAlarm(): Promise<void>;
  }

  export interface DurableObjectState {
    readonly storage: DurableObjectStorage;
    blockConcurrencyWhile<T>(callback: () => Promise<T>): Promise<T>;
  }

  export abstract class DurableObject<Env = unknown> {
    protected ctx: DurableObjectState;
    protected env: Env;
    constructor(ctx: DurableObjectState, env: Env);
    fetch?(request: Request): Response | Promise<Response>;
    alarm?(): void | Promise<void>;
  }
}
