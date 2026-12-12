
import { describe, it, expect } from "vitest";
import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

function createServer() {
  const server = new McpServer({
    name: "learn-mcp-step-01",
    version: "1.0.0",
  });

  server.registerTool(
    "greet",
    {
      description: "Give a friendly greeting to a person.",
      inputSchema: z.object({
        name: z.string().min(1),
      }),
    },
    async ({ name }) => ({
      content: [
        {
          type: "text",
          text: `Hello, ${name}! Welcome to our MCP server.`,
        },
      ],
    }),
  );

  return server;
}

describe("MCP Server - Step 01", () => {
  it("creates an MCP server", () => {
    expect(createServer()).toBeDefined();
  });

  it("creates 20 independent servers concurrently", async () => {
    const servers = await Promise.all(
      Array.from({ length: 20 }, () => Promise.resolve(createServer())),
    );

    expect(servers).toHaveLength(20);
    expect(new Set(servers).size).toBe(20);
  });
});
