
import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";

// Server configuration
const SERVER_NAME = "learn-mcp-step-01";
const SERVER_VERSION = "1.0.0";
const DEFAULT_TIMEZONE = "UTC";
const MAX_NAME_LENGTH = 100;

// Create a fresh MCP server for each request.
function createServer() {
  const server = new McpServer({
    name: SERVER_NAME,
    version: SERVER_VERSION,
  });

  // Tool 1: Greet
  server.registerTool(
    "greet",
    {
      description:
        "Use when the user asks to be greeted or says hello. Returns a friendly personalized greeting.",
      inputSchema: z.object({
        name: z
          .string()
          .trim()
          .min(1, "Name cannot be empty.")
          .max(
            MAX_NAME_LENGTH,
            `Name must not exceed ${MAX_NAME_LENGTH} characters.`,
          )
          .describe("The person's name"),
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

  // Tool 2: Get Current Time
  server.registerTool(
    "get_time",
    {
      description:
        "Use this tool when the user asks for the current time or date. Returns the current date and time in the requested IANA timezone, defaulting to UTC.",
      inputSchema: z.object({
        timezone: z
          .string()
          .trim()
          .min(1, "Timezone cannot be empty.")
          .optional()
          .describe(
            "An IANA timezone, such as Asia/Karachi or America/New_York. Defaults to UTC.",
          ),
      }),
    },
    async ({ timezone }) => {
      const tz = timezone ?? DEFAULT_TIMEZONE;

      try {
        const currentTime = new Intl.DateTimeFormat("en-US", {
          dateStyle: "full",
          timeStyle: "long",
          timeZone: tz,
        }).format(new Date());

        return {
          content: [
            {
              type: "text",
              text: `Current time (${tz}): ${currentTime}`,
            },
          ],
        };
      } catch (error) {
        if (!(error instanceof RangeError)) {
          throw error;
        }

        return {
          content: [
            {
              type: "text",
              text: `Invalid timezone: ${tz}. Please provide a valid IANA timezone, such as Asia/Karachi.`,
            },
          ],
          isError: true,
        };
      }
    },
  );

  return server;
}

// Create the MCP handler once at module level.
const handler = createMcpHandler(createServer);

// Cloudflare Worker entry point.
export default {
  fetch: handler,
};
