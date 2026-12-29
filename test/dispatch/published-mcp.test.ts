import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { callerMcp } from "../../src/dispatch/caller-mcp.ts";

// Execute only the verified package's pure discovery and encoding functions.
// The full package's external runtime dependencies are not needed for this comparison.
function declaration(source: string, start: string, end: string) {
  const offset = source.indexOf(start);
  const close = source.indexOf(end, offset + start.length);
  if (offset < 0 || close < 0)
    throw new Error(`Missing published declaration: ${start}`);
  return source.slice(offset, close + end.length);
}

const root = process.env.TAUBE_PUBLISHED_MCP_SERVER;

test.skipIf(!root)(
  "stateless results match the published MCP 2.5.0 discovery and encoder",
  async () => {
    const metadata = JSON.parse(
      await readFile(join(root ?? "", "package.json"), "utf8"),
    );
    expect(metadata).toMatchObject({
      name: "@modelcontextprotocol/server",
      version: "2.5.0",
    });
    const [handler, codec] = await Promise.all([
      readFile(join(root ?? "", "dist/mcp-CmoAeoeF.mjs"), "utf8"),
      readFile(join(root ?? "", "dist/src-DVkcFPAa.mjs"), "utf8"),
    ]);
    const constants = [
      declaration(codec, "const FIRST_MODERN_PROTOCOL_VERSION =", ";"),
      declaration(codec, "const CACHEABLE_RESULT_METHODS =", "];"),
      declaration(codec, "const EXTENDED_RESULT_TYPE_METHODS =", "];"),
      ...[
        "RESULT_CACHE_HINT_FALLBACK",
        "DEFAULT_CACHE_TTL_MS",
        "DEFAULT_CACHE_SCOPE",
      ].map((name) => declaration(codec, `const ${name} =`, ";")),
    ];
    const functions = [
      "isModernProtocolVersion",
      "modernProtocolVersions",
      "isCacheableResultMethod",
      "cacheHintFallbackOf",
      "isValidCacheTtlMs",
      "isValidCacheScope",
      "stampResultType",
      "fillCacheFields",
      "isPlainObject$5",
      "stampServerInfoMeta",
      "resolveTtlMs",
      "resolveCacheScope",
      "stripCacheHintFallback",
      "isPlainObject$4",
      "enforceDeletedFields",
    ].map((name) => declaration(codec, `function ${name}(`, "\n}"));
    const reference = runInNewContext(
      `${constants.join("\n")}\n${functions.join("\n")}\n${declaration(handler, "function discoverAdvertisedCapabilities(", "\n}")}
    ({
      ${declaration(handler, "\t_ondiscover() {", "\n\t}")},
      ${declaration(codec, "\tencodeResult(method, result, serverInfo) {", "\n\t}")}
    })`,
      { SERVER_INFO_META_KEY: "io.modelcontextprotocol/serverInfo" },
      { timeout: 100 },
    );
    const toolResult = { content: [{ type: "text", text: "accepted" }] };
    const carrier = callerMcp({
      ask: false,
      onRegistered: async () => {},
      sessionId: () => "active",
      call: () => toolResult,
    });
    const [{ serverId }] = carrier.advertise();
    const serverInfo = { name: "taube-caller", version: "1" };
    const _meta = {
      "io.modelcontextprotocol/protocolVersion": "2026-07-28",
      "io.modelcontextprotocol/clientCapabilities": {},
    };
    const call = (method: string, args = {}, sessionId?: string) =>
      carrier.handle({
        serverId,
        requestId: method,
        method,
        params: { _meta, ...args },
        sessionId,
      });

    expect(await call("server/discover")).toEqual({
      result: reference.encodeResult(
        "server/discover",
        reference._ondiscover.call({
          _supportedProtocolVersions: ["2025-03-26", "2026-07-28"],
          getCapabilities: () => ({ tools: {} }),
        }),
        serverInfo,
      ),
    });
    const catalog = await call("tools/list");
    if (!("result" in catalog)) throw new Error("Missing tool catalog.");
    const { tools } = catalog.result as { tools: { name: string }[] };
    expect(tools.map(({ name }) => name)).toEqual(["progress", "brief"]);
    expect(catalog).toEqual({
      result: reference.encodeResult("tools/list", { tools }, serverInfo),
    });
    expect(await call("tools/call", { name: "progress" }, "active")).toEqual({
      result: reference.encodeResult("tools/call", toolResult, serverInfo),
    });
    expect(await call("tools/call", { name: "progress" })).toHaveProperty(
      "error.code",
      -32602,
    );
    expect(
      await call("tools/call", { name: "progress" }, "foreign"),
    ).toHaveProperty("error.code", -32602);
    expect(await call("initialize")).toHaveProperty("error.code", -32601);
    expect(
      await carrier.handle({
        serverId,
        requestId: "downgrade",
        method: "tools/call",
        params: { name: "progress" },
      }),
    ).toHaveProperty("error.code", -32602);
  },
);
