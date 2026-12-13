// Step 18: production and staging are the same code with different queue
// names (learn-mcp-step-20-events in production, learn-mcp-step-20-staging-events
// in staging; see wrangler.jsonc). So the queue() handler routes by the
// queue's ROLE, never by one exact name. A queue this Worker doesn't own
// gets null, and its messages are not processed.
export type QueueRole = "order-imports" | "order-imports-dlq" | "events" | "events-dlq";

const QUEUE_NAME = /^learn-mcp-step-20(?:-staging)?-(order-imports-dlq|order-imports|events-dlq|events)$/;

export function queueRole(name: string): QueueRole | null {
  return (QUEUE_NAME.exec(name)?.[1] as QueueRole | undefined) ?? null;
}
