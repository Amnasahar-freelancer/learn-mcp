// Shared by the three widgets: the connection to the host through the
// standard MCP Apps client (@modelcontextprotocol/ext-apps), formatting, and
// the loading, error and empty states.
//
// Everything shown here comes from tool results, so it is untrusted text:
// React renders it as text. No widget ever turns a string into page markup
// (book lesson 20.7); widgets/test/render.test.tsx checks the source for it.
import * as React from "react";
import { useApp, useHostStyles, type App } from "@modelcontextprotocol/ext-apps/react";

/** The part of a CallToolResult the widgets read. */
export type ToolResultLike = {
  content?: { type: string; text?: string }[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
};

/** The first text block of a result, which every tool on this server sends. */
export function resultText(result: ToolResultLike | null | undefined): string {
  const block = result?.content?.find((c) => c.type === "text");
  return typeof block?.text === "string" ? block.text : "";
}

/**
 * Connect to the host and listen for this widget's tool input and result.
 * The handlers are set in onAppCreated, before connect(), so the first
 * result is never missed. useHostStyles applies the host's theme
 * (data-theme) and its standard style variables, and follows changes.
 */
export function useToolWidget(name: string) {
  const [result, setResult] = React.useState<ToolResultLike | null>(null);
  const [toolInput, setToolInput] = React.useState<Record<string, unknown>>({});
  const { app, isConnected, error } = useApp({
    appInfo: { name, version: "1.0.0" },
    capabilities: {},
    autoResize: true,
    onAppCreated: (created: App) => {
      created.ontoolinput = (params) => setToolInput(params.arguments ?? {});
      created.ontoolresult = (params) => setResult(params as ToolResultLike);
    },
  });
  useHostStyles(app, app?.getHostContext());
  return { app, isConnected, connectError: error, result, toolInput };
}

/**
 * Call one of this server's tools from inside the widget. The host sends the
 * call with the user's own sign-in, so the server checks the company again
 * on every call: a widget can never reach another company's data.
 */
export async function callTool(app: App, name: string, args: Record<string, unknown>): Promise<ToolResultLike> {
  try {
    return (await app.callServerTool({ name, arguments: args })) as ToolResultLike;
  } catch (error) {
    return { isError: true, content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }] };
  }
}

const MONEY = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
const COUNT = new Intl.NumberFormat("en-US");

export function money(value: unknown): string {
  const n = Number(value);
  return Number.isFinite(n) ? MONEY.format(n) : "–";
}

export function count(value: unknown): string {
  const n = Number(value);
  return Number.isFinite(n) ? COUNT.format(n) : "–";
}

export function text(value: unknown): string {
  return value == null ? "" : String(value);
}

/**
 * What to show before there is data: waiting, a connection error, a tool
 * error, or "this company has no sales data yet". Returns null when the
 * widget has data to show.
 */
export function StatusView(props: { title: string; connectError?: Error | null; result: ToolResultLike | null }) {
  const { title, connectError, result } = props;
  if (connectError) {
    return (
      <div className="widget">
        <h1>{title}</h1>
        <p className="error" role="alert">Could not connect to the chat app: {connectError.message}</p>
      </div>
    );
  }
  if (!result) {
    return (
      <div className="widget" aria-busy="true">
        <h1>{title}</h1>
        <p className="notice">Loading…</p>
      </div>
    );
  }
  if (result.isError) {
    return (
      <div className="widget">
        <h1>{title}</h1>
        <p className="error" role="alert">{resultText(result) || "The tool returned an error."}</p>
      </div>
    );
  }
  if (result.structuredContent?.hasData === false) {
    return (
      <div className="widget">
        <h1>{title}</h1>
        <p className="notice">{resultText(result)}</p>
      </div>
    );
  }
  return null;
}
