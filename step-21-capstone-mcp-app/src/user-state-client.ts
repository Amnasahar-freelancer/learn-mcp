/**
 * Client helpers the tools use to reach the signed-in user's UserState object.
 * The object name comes only from the verified tenant context.
 */
import type { TenantContext } from "./tenant.js";
import type { Draft, DraftItem, RateDecision } from "./user-state-core.js";

/** The durable object name for a user: org:<orgId>:user:<userId>. */
export function userStateObjectName(ctx: TenantContext): string {
  return `org:${ctx.orgId}:user:${ctx.userId}`;
}

type DOStub = {
  fetch: (input: string, init?: RequestInit) => Promise<Response>;
};

export type DOBinding = {
  get: (id: unknown) => DOStub;
  getByName?: (name: string) => DOStub;
  idFromName?: (name: string) => unknown;
};

export type UserStateClient = {
  getDraft(): Promise<Draft | null>;
  addItem(item: DraftItem): Promise<Draft>;
  setCustomer(customerId: string): Promise<Draft>;
  clearDraft(): Promise<void>;
  takeDraft(): Promise<Draft | null>;
  checkRateLimit(): Promise<RateDecision>;
};

function stubFor(binding: DOBinding, name: string): DOStub {
  if (typeof binding.getByName === "function") return binding.getByName(name);
  if (typeof binding.idFromName === "function") return binding.get(binding.idFromName(name));
  return binding.get(name);
}

export function userStateClient(env: { USER_STATE?: DOBinding }, ctx: TenantContext): UserStateClient {
  const binding = env.USER_STATE;
  if (!binding) {
    throw new Error("USER_STATE binding is not configured.");
  }

  const stub = stubFor(binding, userStateObjectName(ctx));

  const call = async (body: unknown): Promise<Record<string, unknown>> => {
    const res = await stub.fetch("https://user-state.internal/", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      throw new Error(`UserState request failed: ${res.status}`);
    }
    return (await res.json()) as Record<string, unknown>;
  };

  return {
    getDraft: async () => ((await call({ op: "getDraft" })).draft as Draft | null) ?? null,
    addItem: async (item) => (await call({ op: "addItem", item })).draft as Draft,
    setCustomer: async (customerId) =>
      (await call({ op: "setCustomer", customerId })).draft as Draft,
    clearDraft: async () => {
      await call({ op: "clearDraft" });
    },
    takeDraft: async () => ((await call({ op: "takeDraft" })).draft as Draft | null) ?? null,
    checkRateLimit: async () => (await call({ op: "checkRateLimit" })) as unknown as RateDecision,
  };
}
