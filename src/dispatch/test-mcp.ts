// Exercises the modern Codex-style discovery and listing exchange in the scripted adapter.
import { randomUUID } from "node:crypto";
import type {
  AgentContext,
  McpServer,
  MessageMcpResponse,
} from "@agentclientprotocol/sdk";
import { isRecord } from "../shared/record.ts";

export const modernMeta = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientCapabilities": {},
  "io.modelcontextprotocol/clientInfo": {
    name: "test-acp",
    version: "1",
  },
};

export async function probeModernDiscovery(
  client: AgentContext,
  servers: McpServer[],
) {
  const descriptor = servers.find(
    (item) => "type" in item && item.type === "acp",
  );
  if (!descriptor || !("serverId" in descriptor)) return;
  for (const method of ["server/discover", "tools/list"]) {
    const response = await client.request<MessageMcpResponse, unknown>(
      "mcp/message",
      {
        serverId: descriptor.serverId,
        requestId: randomUUID(),
        method,
        params: { _meta: modernMeta },
      },
    );
    if (
      !("result" in response) ||
      !isRecord(response.result) ||
      response.result.resultType !== "complete"
    )
      throw new Error(`The modern MCP exchange failed at ${method}.`);
  }
  return descriptor.serverId;
}
