/**
 * How the tools reach the signed-in user's UserState Durable Object (step 11).
 * The object's name comes only from the verified tenant context, through the
 * same tenantObjectName helper as every other tenant-scoped name (step 7):
 * org:<orgId>:user:<userId>. Nothing a tool receives as input is used.
 */
import type { AuthContext } from "./env.js";
import { tenantObjectName } from "./tenant.js";
import type { Draft, DraftItem, RateDecision } from "./user-state-core.js";
import type { UserStateCommand, UserStateReply } from "./user-state.js";

/** The object name for a user: org:<orgId>:user:<userId>. */
export function userStateObjectName(ctx: Pick<AuthContext, "orgId" | "userId">): string {
  return tenantObjectName(ctx, "user", ctx.userId);
}

type DOStub = { fetch: (input: string, init?: RequestInit) => Promise<Response> };

/** The part of the USER_STATE Durable Object namespace binding this server uses. */
export type UserStateNamespace = {
  getByName?: (name: string) => DOStub;
  idFromName?: (name: string) => unknown;
  get?: (id: unknown) => DOStub;
};

/** Thrown when the USER_STATE binding is missing: callers fail closed. */
export class UserStateUnavailable extends Error {
  constructor() {
    super("USER_STATE binding is not configured");
  }
}

function stubFor(binding: UserStateNamespace, name: string): DOStub {
  if (typeof binding.getByName === "function") return binding.getByName(name);
  if (typeof binding.idFromName === "function" && typeof binding.get === "function") return binding.get(binding.idFromName(name));
  throw new UserStateUnavailable();
}

export type UserStateClient = {
  getDraft(): Promise<Draft | null>;
  addItem(item: DraftItem, customerEmail?: string): Promise<UserStateReply>;
  clearDraft(): Promise<UserStateReply>;
  beginSubmit(): Promise<UserStateReply>;
  finishSubmit(draftId: string): Promise<UserStateReply>;
  abortSubmit(draftId: string): Promise<UserStateReply>;
  checkRateLimit(): Promise<RateDecision>;
};

export function userStateClient(env: { USER_STATE?: UserStateNamespace }, ctx: Pick<AuthContext, "orgId" | "userId">): UserStateClient {
  const binding = env.USER_STATE;
  if (!binding) throw new UserStateUnavailable();
  const stub = stubFor(binding, userStateObjectName(ctx));

  const call = async (cmd: UserStateCommand): Promise<UserStateReply> => {
    const res = await stub.fetch("https://user-state.internal/", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(cmd),
    });
    if (!res.ok) throw new Error(`UserState request failed: ${res.status}`);
    return (await res.json()) as UserStateReply;
  };

  return {
    getDraft: async () => (await call({ op: "getDraft" })).draft ?? null,
    addItem: (item, customerEmail) => call({ op: "addItem", item, ...(customerEmail ? { customerEmail } : {}) }),
    clearDraft: () => call({ op: "clearDraft" }),
    beginSubmit: () => call({ op: "beginSubmit" }),
    finishSubmit: (draftId) => call({ op: "finishSubmit", draftId }),
    abortSubmit: (draftId) => call({ op: "abortSubmit", draftId }),
    checkRateLimit: async () => (await call({ op: "checkRateLimit" })) as RateDecision,
  };
}
