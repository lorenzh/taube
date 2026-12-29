// Implements the MCP 2026-07-28 envelope for Taube's stateless tool methods.
import type { MessageMcpResponse } from "@agentclientprotocol/sdk";
import { isRecord } from "../shared/record.ts";

const revision = "2026-07-28";
const versionKey = "io.modelcontextprotocol/protocolVersion";
const capabilitiesKey = "io.modelcontextprotocol/clientCapabilities";
const infoKey = "io.modelcontextprotocol/clientInfo";
const requestLimit = 64 * 1024;
export const statelessResultLimit = 1024 * 1024;
const serverInfoKey = "io.modelcontextprotocol/serverInfo";

export function statelessClaim(method: string, params: unknown) {
  return (
    method === "server/discover" ||
    (isRecord(params) &&
      isRecord(params._meta) &&
      Object.hasOwn(params._meta, versionKey))
  );
}

export function statelessEnvelope(
  params: unknown,
): MessageMcpResponse | undefined {
  const meta = isRecord(params) ? params._meta : undefined;
  if (
    !isRecord(meta) ||
    !isRecord(meta[capabilitiesKey]) ||
    typeof meta[versionKey] !== "string" ||
    Buffer.byteLength(JSON.stringify(params)) > requestLimit
  )
    return {
      error: {
        code: -32602,
        message: "Invalid stateless MCP request metadata or size.",
      },
    };
  if (meta[versionKey] !== revision)
    return {
      error: {
        code: -32022,
        message: "Unsupported MCP revision.",
        data: { supported: [revision], requested: meta[versionKey] },
      },
    };
  const client = meta[infoKey];
  if (
    client !== undefined &&
    (!isRecord(client) ||
      typeof client.name !== "string" ||
      typeof client.version !== "string")
  )
    return { error: { code: -32602, message: "Invalid MCP client identity." } };
}

export function discoveryResult() {
  return { supportedVersions: [revision], capabilities: { tools: {} } };
}

export function statelessResult(
  method: string,
  response: MessageMcpResponse,
  name: string,
): MessageMcpResponse {
  if ("error" in response) return response;
  const { result } = response;
  if (!isRecord(result))
    return { error: { code: -32603, message: "Invalid MCP result." } };
  const encoded = stampResult(method, result, name);
  if (Buffer.byteLength(JSON.stringify(encoded)) > statelessResultLimit)
    return {
      error: {
        code: -32603,
        message: "MCP result exceeds the provider limit.",
      },
    };
  return { result: encoded };
}

export function stampResult(
  method: string,
  result: Record<string, unknown>,
  name: string,
) {
  return {
    ...result,
    resultType: "complete",
    ...((method === "server/discover" || method === "tools/list") && {
      ttlMs: 0,
      cacheScope: "private",
    }),
    _meta: { [serverInfoKey]: { name, version: "1" } },
  };
}
