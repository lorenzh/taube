// External MCP servers are explicit grants to the adapter, independent of
// Taube's optional in-process caller tools. Never log the input on rejection.
import { isAbsolute } from "node:path";
import type { AgentCapabilities, McpServer } from "@agentclientprotocol/sdk";
import { DispatchError } from "../dispatch-error.ts";
import { isRecord } from "../shared/record.ts";

function text(value: unknown): value is string {
  return typeof value === "string" && !value.includes("\0");
}

function pairs(value: unknown, headers: boolean) {
  if (!Array.isArray(value)) return false;
  return value.every(
    (item) =>
      isRecord(item) &&
      text(item.name) &&
      text(item.value) &&
      (headers
        ? /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(item.name) &&
          !/[\r\n]/.test(item.value)
        : !!item.name && !item.name.includes("=")),
  );
}

function validServer(server: unknown): server is McpServer {
  if (
    !isRecord(server) ||
    !text(server.name) ||
    !server.name.trim() ||
    server.name === "taube-caller"
  )
    return false;
  if (server.type === "http" || server.type === "sse") {
    const url = text(server.url) && URL.parse(server.url);
    return (
      !!url &&
      ["http:", "https:"].includes(url.protocol) &&
      !("command" in server) &&
      pairs(server.headers, true)
    );
  }
  return (
    (server.type === undefined || server.type === "stdio") &&
    text(server.command) &&
    isAbsolute(server.command) &&
    Array.isArray(server.args) &&
    server.args.every(text) &&
    pairs(server.env, false)
  );
}

export function parseMcpServers(input: unknown): McpServer[] | undefined {
  if (input === undefined) return;
  if (!Array.isArray(input) || !input.every(validServer))
    throw new Error(
      "Expected MCP servers with a non-reserved name and valid HTTP, SSE or stdio settings.",
    );
  if (new Set(input.map((server) => server.name)).size !== input.length)
    throw new Error("MCP server names must be unique.");
  if (!input.length) return;
  // The ACP stdio variant has no type discriminator.
  return input.map((server) => {
    if ("command" in server)
      return {
        name: server.name,
        command: server.command,
        args: server.args,
        env: server.env,
        _meta: server._meta,
      };
    return server;
  });
}

export function cliMcpServers(values: string[] | undefined, defaults: unknown) {
  if (!values) return parseMcpServers(defaults);
  const servers = values.map((value) => {
    try {
      return JSON.parse(value);
    } catch {
      throw new Error("Invalid JSON in --mcp-server.");
    }
  });
  return parseMcpServers(servers);
}

export function checkTransports(
  servers: McpServer[],
  capabilities?: AgentCapabilities | null,
) {
  for (const server of servers) {
    if (!("type" in server)) continue;
    if (capabilities?.mcpCapabilities?.[server.type] !== true)
      throw new DispatchError(
        `The adapter does not support MCP transport ${server.type}.`,
        { code: "mcp_transport_unsupported" },
      );
  }
}
