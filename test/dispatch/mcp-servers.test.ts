import { expect, test } from "bun:test";
import {
  agent,
  client,
  PROTOCOL_VERSION,
  RequestError,
} from "@agentclientprotocol/sdk";
import { GenericAcpClient } from "../../src/direct-session.ts";
import {
  checkTransports,
  cliMcpServers,
} from "../../src/dispatch/mcp-servers.ts";

const server = {
  type: "sse" as const,
  name: "assistant",
  url: "https://example.invalid/sse",
  headers: [],
};
test("MCP SSE needs explicit transport support", () => {
  const servers = cliMcpServers(undefined, [server]) ?? [];
  expect(servers).toEqual([server]);
  expect(() =>
    checkTransports(servers, { mcpCapabilities: { http: true } }),
  ).toThrow("sse");
  expect(() =>
    checkTransports(servers, { mcpCapabilities: { sse: true } }),
  ).not.toThrow();
});
test("MCP validation never echoes credentials, accepts no caller impersonation or ambiguous registration", () => {
  for (const data of [
    [server, server],
    [{ ...server, name: "taube-caller" }],
    [{ ...server, type: "acp" }],
    [{ ...server, headers: [{ name: "Auth", value: "private\nvalue" }] }],
    [{ ...server, command: "/bin/false" }],
  ]) {
    expect(() => cliMcpServers(undefined, data)).toThrow("MCP");
  }
  expect(() => cliMcpServers(["{private"], undefined)).toThrow(
    "Invalid JSON in --mcp-server.",
  );
});

test.each([RequestError.authRequired(), RequestError.resourceNotFound()])(
  "MCP resume preserves %s without the adapter message or data",
  async (expected) => {
    const adapter = agent()
      .onRequest("initialize", () => ({
        protocolVersion: PROTOCOL_VERSION,
        agentCapabilities: {
          mcpCapabilities: { sse: true },
          sessionCapabilities: { resume: {} },
        },
      }))
      .onRequest("session/resume", ({ params }) => {
        throw new RequestError(expected.code, JSON.stringify(params), params);
      });
    await client().connectWith(adapter, async (context) => {
      const acp = new GenericAcpClient(context, [server]);
      const error = await acp
        .openSession("/", "prior")
        .catch((e: unknown) => e);
      expect(error).toBeInstanceOf(RequestError);
      expect(error).toMatchObject({
        code: expected.code,
        message: expected.message,
        data: undefined,
      });
    });
  },
);
