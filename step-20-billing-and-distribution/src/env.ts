// Types shared by the auth module, the tenant module and the tools.

export type D1PreparedStatement = {
  bind: (...values: unknown[]) => D1PreparedStatement;
  first: <T = unknown>() => Promise<T | null>;
  all: <T = unknown>() => Promise<{ results?: T[] }>;
  run: () => Promise<unknown>;
};

export type D1DatabaseLike = {
  prepare: (query: string) => D1PreparedStatement;
};

/** The part of Cloudflare's Hyperdrive binding this server uses. */
export type HyperdriveLike = {
  /** A connection string to Hyperdrive's pool; it logs in as the connector role. */
  connectionString: string;
};

/** The part of a Workers KV namespace this server uses. */
export type KVLike = {
  get: (key: string) => Promise<string | null>;
  put: (key: string, value: string, options?: { expirationTtl?: number }) => Promise<void>;
  delete: (key: string) => Promise<void>;
};

export type Env = {
  /** D1: sign-in data (users, sessions, OAuth clients, companies, members) and the tenant registry. */
  DB: D1DatabaseLike;
  /** Neon through Hyperdrive as the connector role: the shared database every standard-tier company lives in. The Worker holds no connection string of its own. */
  HYPERDRIVE?: HyperdriveLike;
  /** The enterprise tier's dedicated Neon database, behind its own Hyperdrive config. */
  HYPERDRIVE_ENTERPRISE?: HyperdriveLike;
  /** Workers KV: the per-company settings cache. Every key starts with org:<orgId>: (see tenantKey). */
  SETTINGS?: KVLike;
  BETTER_AUTH_SECRET?: string;
  BETTER_AUTH_URL?: string;
  /** Workers AI: runs the bge-m3 embedding model for search by meaning. */
  AI?: AiLike;
  /**
   * "test" switches embeddings to the deterministic offline embedder (unit
   * tests and CI only). Never set in wrangler.jsonc: production uses Workers AI.
   */
  EMBEDDER?: string;
  /**
   * Step 11: the UserState Durable Object namespace. One object per signed-in
   * user (org:<orgId>:user:<userId>) holds their draft order and their exact
   * write rate limit. Without it, write tools fail closed.
   */
  USER_STATE?: UserStateNamespace;
  /**
   * Step 12: the learn-mcp-step-20-order-imports queue (producer side).
   * bulk_import_orders sends batches of rows here; the same Worker consumes
   * them in queue(). Without it, bulk_import_orders refuses and imports nothing.
   */
  ORDER_IMPORTS?: ImportQueueBinding;
  /**
   * Step 13: the learn-mcp-step-20-sales-report Workflow. start_sales_report
   * creates one run per report; approve_report sends its approval event.
   * Without it, the report tools refuse and start nothing.
   */
  SALES_REPORTS?: WorkflowBindingLike;
  /**
   * Step 15: the learn-mcp-step-20-events queue (producer side). create_order
   * and submit_draft send the IDs of the events they recorded here after their
   * transaction commits; the same Worker publishes them in queue(). Without it,
   * events stay in the outbox until list_recent_events re-sends them.
   */
  EVENTS?: ImportQueueBinding;
  /**
   * Step 16: the HMAC key (a Wrangler secret, at least 32 bytes) that seals
   * confirmations for destructive tools. Without it, those tools refuse.
   */
  CONFIRMATION_KEY?: string;
  /** Step 20: "enforce" turns on plan limits for every tool call (wrangler.jsonc vars). */
  BILLING?: string;
  /** Step 20: "off" for a ChatGPT directory listing: limits stay, upgrade links and upgrade_plan are dropped. */
  UPGRADE_LINKS?: string;
  /** Step 20: Stripe test-mode keys, Wrangler secrets only. */
  STRIPE_SECRET_KEY?: string;
  STRIPE_WEBHOOK_SECRET?: string;
  /** Step 20: the Stripe price IDs for each paid plan (not secret: wrangler.jsonc vars). */
  STRIPE_PRICE_PRO?: string;
  STRIPE_PRICE_BUSINESS?: string;
};

/** The status Cloudflare Workflows reports for one run (instance). */
export type WorkflowRunStatus = {
  status: "queued" | "running" | "paused" | "errored" | "terminated" | "complete" | "waiting" | "waitingForPause" | "unknown";
  error?: { name?: string; message?: string } | string | null;
  output?: unknown;
};

/** The part of one Workflow run (instance) this server uses. */
export type WorkflowInstanceLike = {
  id: string;
  status: () => Promise<WorkflowRunStatus>;
  sendEvent: (event: { type: string; payload: unknown }) => Promise<void>;
  /** Step 14: cancelling a task ends its run. */
  terminate: () => Promise<void>;
};

/** The part of a Cloudflare Workflows binding this server uses. */
export type WorkflowBindingLike = {
  create: (options: { id: string; params: unknown }) => Promise<WorkflowInstanceLike>;
  get: (id: string) => Promise<WorkflowInstanceLike>;
};

/** The part of a Cloudflare Queues producer binding this server uses. */
export type ImportQueueBinding = {
  sendBatch: (messages: Iterable<{ body: unknown; contentType?: "json" }>) => Promise<unknown>;
};

/** The part of the USER_STATE Durable Object namespace binding this server uses. */
export type UserStateNamespace = {
  getByName?: (name: string) => { fetch: (input: string, init?: RequestInit) => Promise<Response> };
  idFromName?: (name: string) => unknown;
  get?: (id: unknown) => { fetch: (input: string, init?: RequestInit) => Promise<Response> };
};

/** The part of Cloudflare's Workers AI binding this server uses. */
export type AiLike = {
  run: (model: string, input: { text: string[] }) => Promise<unknown>;
};

export type Role = "member" | "admin";
export type Tier = "shared" | "enterprise";

/** Who is calling, resolved once per request from the verified token and D1. */
export type AuthContext = {
  userId: string;
  orgId: string;
  role: Role;
  email?: string;
};

/** The tenant context: who is calling, for which company, on which tier. One per request. */
export type TenantContext = AuthContext & { tier: Tier };
