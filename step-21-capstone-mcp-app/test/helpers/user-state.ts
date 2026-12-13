// Step 11: a USER_STATE namespace for the node-side tests that runs the REAL
// UserState class (src/user-state.ts) on an in-memory storage. Like the real
// runtime, every request for one name reaches one object and is handled in
// turn (one queue per object); different names get separate objects.
//
// The Workers-runtime suite (test/workers/, vitest.workers.config.ts) runs the
// same class on the real Durable Objects runtime instead.
import { UserState } from "../../src/user-state.js";

export class MemoryStorage {
  readonly data = new Map<string, unknown>();
  alarm: number | null = null;
  async get<T>(key: string): Promise<T | undefined> {
    const v = this.data.get(key);
    return v === undefined ? undefined : (structuredClone(v) as T);
  }
  async put(key: string, value: unknown): Promise<void> {
    this.data.set(key, structuredClone(value));
  }
  async delete(key: string): Promise<boolean> {
    return this.data.delete(key);
  }
  async deleteAll(): Promise<void> {
    this.data.clear();
    this.alarm = null;
  }
  async getAlarm(): Promise<number | null> {
    return this.alarm;
  }
  async setAlarm(when: number | Date): Promise<void> {
    this.alarm = typeof when === "number" ? when : when.getTime();
  }
  async deleteAlarm(): Promise<void> {
    this.alarm = null;
  }
}

type Entry = { instance: UserState; storage: MemoryStorage; queue: Promise<unknown> };

export function makeUserStateNamespace() {
  const objects = new Map<string, Entry>();
  /** Ops that should fail with HTTP 500 (to simulate the object being unreachable). */
  const failOps = new Set<string>();
  const calls: { name: string; op: string }[] = [];

  function entry(name: string): Entry {
    let e = objects.get(name);
    if (!e) {
      const storage = new MemoryStorage();
      const ctx = { storage, blockConcurrencyWhile: <T>(fn: () => Promise<T>) => fn() };
      e = { instance: new UserState(ctx as never, {} as never), storage, queue: Promise.resolve() };
      objects.set(name, e);
    }
    return e;
  }

  function enqueue<T>(e: Entry, work: () => Promise<T>): Promise<T> {
    const next = e.queue.then(work, work);
    e.queue = next.catch(() => undefined);
    return next;
  }

  const namespace = {
    getByName(name: string) {
      const e = entry(name);
      return {
        fetch: (input: string, init?: RequestInit) =>
          enqueue(e, async () => {
            const op = (JSON.parse(String(init?.body ?? "{}")) as { op?: string }).op ?? "";
            calls.push({ name, op });
            if (failOps.has(op)) return new Response("unavailable", { status: 500 });
            return await e.instance.fetch(new Request(input, init));
          }),
      };
    },
  };

  return {
    namespace,
    objects,
    failOps,
    calls,
    storage: (name: string) => entry(name).storage,
    /** Run the object's alarm now, as the runtime would at its scheduled time. */
    runAlarm: (name: string) => enqueue(entry(name), () => entry(name).instance.alarm()),
  };
}
