import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { HttpRequest, HttpResponse } from "@azure/functions";
import { z } from "zod";
import { getAzureMcpAuth, handleAzureMcp } from "../mcp/azure-function.ts";
import { createServer } from "../mcp/server.ts";
import { handleMcpHttp } from "../mcp/http.ts";

const record = z.record(z.string(), z.unknown());
const date = "2026-11-24";
const paths = {
  root: date,
  services: `${date}/index/services.json`,
  regions: `${date}/index/regions.json`,
  shards: `${date}/index/shards.json`,
  vmSkus: `${date}/index/vm-skus.json`,
  fx: `${date}/fx.json`,
  prices: `${date}/prices`,
};
const vmPath = `${paths.prices}/virtual-machines/westeurope.json`;
const fixture = new Map<string, unknown>([
  ["manifest.json", { schemaVersion: 1, pricesDate: date, source: { type: "fixture" }, paths }],
  [paths.services, [{ serviceName: "Virtual Machines", serviceFamily: "Compute", slug: "virtual-machines", regions: ["westeurope"] }]],
  [paths.regions, [{ key: "westeurope", displayName: "West Europe" }]],
  [paths.shards, { "virtual-machines": { westeurope: { parts: 1 } } }],
  [paths.vmSkus, { skus: { Standard_D2s_v5: { vCPUs: 2, memoryGB: 8 } } }],
  [paths.fx, { base: "USD", rates: { USD: 1 } }],
  [vmPath, {
    cols: ["meterId", "meterName", "productName", "skuName", "armSkuName", "unitOfMeasure", "type", "retailPrice"],
    rows: [
      ["compute-a", "D2s v5", "Virtual Machines Dsv5 Series", "D2s v5", "Standard_D2s_v5", "1 Hour", "Consumption", 0.125],
      ["compute-b", "D4s v5", "Virtual Machines Dsv5 Series", "D4s v5", "Standard_D4s_v5", "1 Hour", "Consumption", 0.25],
    ],
  }],
]);

const vm = { moduleId: "vm", region: "westeurope", config: {
  armSkuName: "Standard_D2s_v5", os: "linux", instances: 2, hoursPerMonth: 100,
} };

async function connect() {
  const reads: string[] = [];
  const files = new Map(fixture);
  const server = createServer(async (path) => {
    reads.push(path);
    if (!files.has(path)) throw new Error(`Missing snapshot file: ${path}`);
    return files.get(path);
  });
  const client = new Client({ name: "test-client", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return { client, reads, files, close: async () => { await client.close(); await server.close(); } };
}

test("the documented stdio entry point exposes tools without contacting the snapshot", async (t) => {
  const client = new Client({ name: "test-client", version: "1.0.0" });
  t.after(() => client.close());
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL("../mcp/server.ts", import.meta.url))],
  }));
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((tool) => tool.name).sort(), ["price_estimate", "search_catalog", "search_meters", "search_vm_sizes"]);
});

test("stateless MCP HTTP transport supports discovery and pricing across requests", async (t) => {
  const client = new Client({ name: "test-http-client", version: "1.0.0" });
  t.after(() => client.close());
  const transport = new StreamableHTTPClientTransport(new URL("https://mcp.example.test/mcp"), {
    fetch: async (input, init) => handleMcpHttp(new Request(input, init), () => createServer(async (path) => {
      if (!fixture.has(path)) throw new Error(`Missing snapshot file: ${path}`);
      return fixture.get(path);
    })),
  });
  await client.connect(transport);
  assert.equal((await client.listTools()).tools.length, 4);
  const quote = await client.callTool({ name: "price_estimate", arguments: { items: [vm] } });
  assert.notEqual(quote.isError, true);
  const data = record.parse(quote.structuredContent);
  assert.equal(data.complete, true);
  assert.equal(record.parse(data.totals).monthlyUsd, 25);
});

test("Azure Functions adapter forwards MCP requests and strips credentials", async (t) => {
  const client = new Client({ name: "test-function-client", version: "1.0.0" });
  t.after(() => client.close());
  const transport = new StreamableHTTPClientTransport(new URL("https://mcp.example.test/api/mcp"), {
    fetch: async (input, init) => {
      const request = new Request(input, init);
      const headers = Object.fromEntries(request.headers.entries());
      headers.authorization = "Bearer test-token";
      headers["x-functions-key"] = "test-key";
      headers["x-ms-token-aad-access-token"] = "test-platform-token";
      const url = new URL(request.url);
      url.searchParams.set("code", "test-query-key");
      const result = await handleAzureMcp(new HttpRequest({
        url: url.href,
        method: request.method,
        headers,
        body: request.method === "POST" ? { string: await request.text() } : undefined,
      }), (forwarded) => {
        assert.equal(forwarded.headers.has("authorization"), false);
        assert.equal(forwarded.headers.has("x-functions-key"), false);
        assert.equal(forwarded.headers.has("x-ms-token-aad-access-token"), false);
        assert.equal(new URL(forwarded.url).searchParams.has("code"), false);
        return handleMcpHttp(forwarded, () => createServer(async (path) => {
          if (!fixture.has(path)) throw new Error(`Missing snapshot file: ${path}`);
          return fixture.get(path);
        }));
      });
      const response = new HttpResponse(result);
      return new Response(await response.text(), {
        status: response.status,
        headers: Object.fromEntries(response.headers.entries()),
      });
    },
  });
  await client.connect(transport);
  assert.equal((await client.listTools()).tools.length, 4);
  const quote = await client.callTool({ name: "price_estimate", arguments: { items: [vm] } });
  assert.notEqual(quote.isError, true);
  assert.equal(record.parse(record.parse(quote.structuredContent).totals).monthlyUsd, 25);
});

test("Azure Functions adapter rejects cross-origin and oversized requests", async () => {
  const origin = await handleAzureMcp(new HttpRequest({
    url: "https://mcp.example.test/api/mcp",
    method: "POST",
    headers: { origin: "https://other.example.test" },
    body: { string: "{}" },
  }));
  assert.equal(origin.status, 403);

  const oversized = await handleAzureMcp(new HttpRequest({
    url: "https://mcp.example.test/api/mcp",
    method: "POST",
    body: { string: "x".repeat(1024 * 1024 + 1) },
  }));
  assert.equal(oversized.status, 413);
});

test("Entra mode fails closed and only accepts explicitly allowed App Service identities", async () => {
  const allowedId = "11111111-1111-4111-8111-111111111111";
  const otherId = "22222222-2222-4222-8222-222222222222";
  assert.deepEqual(getAzureMcpAuth({}), { mode: "function" });
  assert.throws(() => getAzureMcpAuth({ MCP_AUTH_MODE: "entra" }), /requires App Service authentication/);
  assert.throws(() => getAzureMcpAuth({ MCP_AUTH_MODE: "entra", WEBSITE_AUTH_ENABLED: "true" }), /requires valid object IDs/);
  assert.throws(() => getAzureMcpAuth({ MCP_AUTH_MODE: "invalid" }), /MCP_AUTH_MODE/);
  const auth = getAzureMcpAuth({
    MCP_AUTH_MODE: "entra", WEBSITE_AUTH_ENABLED: "True", MCP_ALLOWED_PRINCIPAL_IDS: allowedId,
  });
  const request = (objectId?: string) => new HttpRequest({
    url: "https://mcp.example.test/api/mcp",
    method: "POST",
    body: { string: "{}" },
    headers: objectId ? {
      "x-ms-client-principal": Buffer.from(JSON.stringify({
        claims: [{ typ: "http://schemas.microsoft.com/identity/claims/objectidentifier", val: objectId }],
      })).toString("base64"),
      "x-ms-client-principal-id": objectId,
      "x-ms-client-principal-name": "test",
      "x-ms-client-principal-idp": "aad",
    } : {},
  });
  const handle = async () => new Response("ok");
  assert.equal((await handleAzureMcp(request(), handle, auth)).status, 401);
  assert.equal((await handleAzureMcp(request(otherId), handle, auth)).status, 403);
  assert.equal((await handleAzureMcp(request(allowedId), handle, auth)).status, 200);
});

test("MCP discovers regional SKUs and meters and prices a mixed estimate with the shared engine", async (t) => {
  const { client, reads, close } = await connect();
  t.after(close);
  const regions = await client.callTool({ name: "search_catalog", arguments: { kind: "regions", query: "West Europe" } });
  assert.deepEqual(record.parse(regions.structuredContent).matches, [{ key: "westeurope", displayName: "West Europe" }]);
  assert.ok(!reads.includes(vmPath));
  const sizes = await client.callTool({ name: "search_vm_sizes", arguments: { region: "westeurope" } });
  assert.deepEqual(record.parse(sizes.structuredContent).matches, [
    { armSkuName: "Standard_D2s_v5", label: "D2s v5", vCPUs: 2, memoryGB: 8 },
    { armSkuName: "Standard_D4s_v5", label: "D4s v5", vCPUs: 4, memoryGB: null },
  ]);
  const meters = await client.callTool({ name: "search_meters", arguments: {
    serviceName: "Virtual Machines", region: "westeurope", query: "compute-a", limit: 1,
  } });
  assert.deepEqual(record.parse(meters.structuredContent).matches, [{
    meterId: "compute-a", meterName: "D2s v5", productName: "Virtual Machines Dsv5 Series", skuName: "D2s v5",
    type: "Consumption", reservationTerm: "", unitOfMeasure: "1 Hour",
  }]);
  const quote = await client.callTool({ name: "price_estimate", arguments: { items: [
    vm,
    { moduleId: "generic", region: "westeurope", config: {
      serviceName: "Virtual Machines", meterId: "compute-a", hoursPerMonth: 100, quantity: 1,
    } },
  ] } });
  assert.notEqual(quote.isError, true);
  const data = record.parse(quote.structuredContent);
  assert.equal(data.complete, true);
  assert.equal(data.currency, "USD");
  assert.deepEqual(data.snapshot, { pricesDate: date, source: "fixture", stale: true });
  const totals = record.parse(data.totals);
  assert.equal(totals.monthlyUsd, 37.5);
  assert.equal(totals.annualUsd, 450);
  assert.equal(reads.filter((path) => path === vmPath).length, 1);
});

test("MCP rejects invalid input, reports partial pricing and retries a failed shard", async (t) => {
  const { client, files, reads, close } = await connect();
  t.after(close);
  const price = (items: unknown[]) => client.callTool({ name: "price_estimate", arguments: { items } });
  const invalid = await price([{ ...vm, config: { ...vm.config, hourPerMonth: 12 } }]);
  assert.equal(invalid.isError, true);
  assert.deepEqual(reads, []);

  files.delete(vmPath);
  const failed = await price([vm]);
  assert.equal(failed.isError, true);
  assert.match(JSON.stringify(failed.content), /Missing snapshot file/);
  files.set(vmPath, fixture.get(vmPath));
  const partial = await price([vm, { ...vm, config: { ...vm.config, armSkuName: "Standard_Nonexistent" } }]);
  assert.notEqual(partial.isError, true);
  const data = record.parse(partial.structuredContent);
  assert.equal(data.complete, false);
  assert.deepEqual(record.parse(data.totals).unavailableItems, [{ id: "2", title: "Virtual Machines" }]);
  assert.equal(reads.filter((path) => path === vmPath).length, 2);
});
