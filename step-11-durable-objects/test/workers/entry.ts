// Test entry for the Workers-runtime suite: the real UserState class, and a
// fetch handler that is never used by the tests.
export { UserState } from "../../src/user-state.js";

export default {
  async fetch(): Promise<Response> {
    return new Response("UserState test worker", { status: 200 });
  },
};
