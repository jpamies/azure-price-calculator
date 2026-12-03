import { pathToFileURL } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { isStale, parseManifest, readCatalog, regionName } from "../src/data/catalog.ts";
import type { Catalog } from "../src/data/catalog.ts";
import { decodeShard, isColumnarDoc } from "../src/data/columnar.ts";
import { shardPlan } from "../src/data/shards.ts";
import { buildAssumptions } from "../src/domain/assumptions.ts";
import { listMeters, searchMeters } from "../src/domain/meters.ts";
import { asrConfigSchema, backupConfigSchema, disksConfigSchema, genericConfigSchema, sqlLicenseConfigSchema, vmConfigSchema } from "../src/domain/model.ts";
import type { Estimate } from "../src/domain/model.ts";
import { computeItem, getModule, shardsForItem } from "../src/domain/pricing/index.ts";
import { rankBy } from "../src/domain/search.ts";
import { matchService, SERVICE_MATCHERS } from "../src/domain/serviceMatch.ts";
import { estimateTotals } from "../src/domain/totals.ts";
import { refKey } from "../src/domain/types.ts";
import type { PriceRow, ShardRef } from "../src/domain/types.ts";
import { buildVmCatalog, filterVmSkus } from "../src/domain/vmCatalog.ts";

const DATA_URL = new URL("https://jpamies.com/azure-price-calculator/data/");
const CATALOG_TTL_MS = 5 * 60_000;
const MAX_CACHED_SHARDS = 16;

async function readPublishedJson(path: string, label: string): Promise<unknown> {
  const url = new URL(path, DATA_URL);
  if (url.origin !== DATA_URL.origin || !url.pathname.startsWith(DATA_URL.pathname)) {
    throw new Error(`Invalid snapshot path for ${label}.`);
  }
  const manifest = path === "manifest.json";
  if (manifest) url.searchParams.set("t", String(Date.now()));
  const response = await fetch(url, {
    redirect: "error",
    cache: manifest ? "no-store" : "default",
    signal: AbortSignal.timeout(15_000),
  }).catch((cause: unknown) => {
    throw new Error(`Could not download ${label}: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
  });
  if (!response.ok) throw new Error(`Could not download ${label} (HTTP ${response.status}).`);
  return response.json().catch((cause: unknown) => {
    throw new Error(`Invalid JSON for ${label}.`, { cause });
  });
}

type ReadJson = typeof readPublishedJson;

function snapshot({ manifest }: Catalog) {
  return {
    pricesDate: manifest.pricesDate,
    source: manifest.source.type,
    stale: isStale(manifest.pricesDate),
  };
}

function toolResult(data: Record<string, unknown>) {
  return { structuredContent: data, content: [{ type: "text" as const, text: JSON.stringify(data) }] };
}

const regionSchema = z.string().trim().min(1).max(64).describe("Exact region key from search_catalog, e.g. westeurope.");
const nameSchema = z.string().trim().min(1).max(200);
const searchFields = {
  query: z.string().trim().max(200).default(""),
  limit: z.number().int().min(1).max(50).default(20),
};
const itemFields = { name: nameSchema.optional(), region: regionSchema };
const estimateItem = z.discriminatedUnion("moduleId", [
  z.strictObject({ ...itemFields, moduleId: z.literal("vm"), config: vmConfigSchema.extend({ armSkuName: nameSchema }).strict() }),
  z.strictObject({ ...itemFields, moduleId: z.literal("disks"), config: disksConfigSchema.strict() }),
  z.strictObject({ ...itemFields, moduleId: z.literal("backup"), config: backupConfigSchema.strict() }),
  z.strictObject({ ...itemFields, moduleId: z.literal("asr"), config: asrConfigSchema.strict() }),
  z.strictObject({ ...itemFields, moduleId: z.literal("sqlLicense"), config: sqlLicenseConfigSchema.strict() }),
  z.strictObject({
    ...itemFields,
    moduleId: z.literal("generic"),
    config: genericConfigSchema.extend({ serviceName: nameSchema, meterId: nameSchema }).strict(),
  }),
]);
const readOnly = { readOnlyHint: true, openWorldHint: true };

export function createServer(readJson: ReadJson = readPublishedJson): McpServer {
  const server = new McpServer({ name: "azure-price-calculator", version: "0.1.0" });
  let catalog: Catalog | undefined;
  let refreshAt = 0;
  let refresh: Promise<Catalog> | undefined;
  const shardCaches = new WeakMap<Catalog, Map<string, Promise<PriceRow[]>>>();

  function getCatalog(): Promise<Catalog> {
    if (catalog && Date.now() < refreshAt) return Promise.resolve(catalog);
    refresh ??= (async () => {
      const manifest = parseManifest(await readJson("manifest.json", "the price manifest"));
      if (!catalog || catalog.manifest.pricesDate !== manifest.pricesDate || catalog.manifest.generatedAt !== manifest.generatedAt) {
        catalog = await readCatalog(manifest, readJson);
      }
      refreshAt = Date.now() + CATALOG_TTL_MS;
      return catalog;
    })().finally(() => { refresh = undefined; });
    return refresh;
  }

  function getRows(catalog: Catalog, ref: ShardRef): Promise<PriceRow[]> {
    const plan = shardPlan(catalog, ref);
    if (!plan) return Promise.resolve([]);
    let cache = shardCaches.get(catalog);
    if (!cache) shardCaches.set(catalog, cache = new Map());
    const entries = cache;
    const key = refKey(ref);
    const hit = entries.get(key);
    if (hit) return hit;
    if (entries.size >= MAX_CACHED_SHARDS) {
      const oldest = entries.keys().next();
      if (!oldest.done) entries.delete(oldest.value);
    }
    const pending = Promise.all(plan.files.map(async (file) => {
      const path = `${catalog.manifest.paths.prices}/${encodeURIComponent(plan.slug)}/${encodeURIComponent(file)}`;
      const doc = await readJson(path, `price shard ${plan.slug}/${file}`);
      if (!isColumnarDoc(doc)) throw new Error(`Invalid price shard ${plan.slug}/${file}.`);
      return decodeShard(doc);
    })).then((parts) => parts.flat()).catch((error: unknown) => {
      if (entries.get(key) === pending) entries.delete(key);
      throw error;
    });
    entries.set(key, pending);
    return pending;
  }

  function requireRegion(catalog: Catalog, region: string) {
    if (!catalog.regions.some(({ key }) => key === region)) {
      throw new Error(`Unknown region "${region}". Use search_catalog for region keys.`);
    }
  }

  server.registerTool("search_catalog", {
    description: "Find Azure service names or region keys in the unofficial calculator's published snapshot.",
    inputSchema: { kind: z.enum(["services", "regions"]), ...searchFields },
    annotations: readOnly,
  }, async ({ kind, query, limit }) => {
    const catalog = await getCatalog();
    const matches = kind === "services"
      ? rankBy(catalog.services, query, (s) => [s.serviceName, s.slug, s.serviceFamily], limit)
        .map(({ serviceName, serviceFamily }) => ({ serviceName, serviceFamily }))
      : rankBy(catalog.regions, query, (r) => [r.key, r.displayName, r.geography], limit)
        .map(({ key, displayName }) => ({ key, displayName }));
    return toolResult({ snapshot: snapshot(catalog), matches });
  });

  server.registerTool("search_vm_sizes", {
    description: "Find VM ARM SKU names and specs for a region before pricing a VM. Missing RAM is unknown, not zero.",
    inputSchema: { region: regionSchema, ...searchFields },
    annotations: readOnly,
  }, async ({ region, query, limit }) => {
    const catalog = await getCatalog();
    requireRegion(catalog, region);
    const service = matchService(catalog.services, SERVICE_MATCHERS.vm);
    const rows = service ? await getRows(catalog, { serviceName: service.serviceName, regionKey: region }) : [];
    const matches = filterVmSkus(buildVmCatalog(rows, catalog.vmSpecs), { query }).slice(0, limit)
      .map(({ armSkuName, label, vCPUs, memoryGB }) => ({
        armSkuName, label, vCPUs: vCPUs ?? null, memoryGB: memoryGB ?? null,
      }));
    return toolResult({ snapshot: snapshot(catalog), region, matches });
  });

  server.registerTool("search_meters", {
    description: "Find meters for a generic estimate item. Copy the exact meter fields from a match; use _global for regionless meters.",
    inputSchema: { serviceName: nameSchema, region: regionSchema, ...searchFields },
    annotations: readOnly,
  }, async ({ serviceName, region, query, limit }) => {
    const catalog = await getCatalog();
    requireRegion(catalog, region);
    if (!catalog.services.some((s) => s.serviceName === serviceName)) {
      throw new Error(`Unknown service "${serviceName}". Use search_catalog for exact service names.`);
    }
    const rows = await getRows(catalog, { serviceName, regionKey: region });
    const matches = searchMeters(listMeters(rows), query, limit).map(
      ({ meterId, type, reservationTerm, productName, skuName, meterName, unitOfMeasure }) =>
        ({ meterId, type, reservationTerm, productName, skuName, meterName, unitOfMeasure }),
    );
    return toolResult({ snapshot: snapshot(catalog), serviceName, region, matches });
  });

  server.registerTool("price_estimate", {
    description: "Calculate an unofficial Azure retail estimate in USD using the web calculator's pricing rules. Check complete and item messages before quoting totals. Use explicit workload settings; omitted config fields use calculator defaults.",
    inputSchema: {
      items: z.array(estimateItem).min(1).max(25),
    },
    annotations: readOnly,
  }, async ({ items }) => {
    const catalog = await getCatalog();
    const { manifest } = catalog;
    const now = new Date().toISOString();
    const estimate: Estimate = {
      id: "estimate", name: "MCP estimate", currency: "USD", createdAt: now, updatedAt: now,
      items: items.map((item, index) => ({ ...item, id: String(index + 1), name: item.name ?? "", collapsed: false })),
    };
    const priced = [];
    for (const item of estimate.items) {
      requireRegion(catalog, item.region);
      const refs = shardsForItem(item, catalog.services);
      const shards = Object.fromEntries(await Promise.all(refs.map(async (ref) => [refKey(ref), await getRows(catalog, ref)] as const)));
      const result = computeItem(item, {
        region: item.region, regionName: regionName(catalog, item.region), services: catalog.services,
        vmSpecs: catalog.vmSpecs, hasSavingsPlan: manifest.hasSavingsPlan, shards,
      });
      priced.push({ id: item.id, name: item.name, moduleId: item.moduleId, region: item.region, config: item.config, result });
    }
    const results = Object.fromEntries(priced.map(({ id, result }) => [id, result]));
    const totals = estimateTotals(estimate, results, (item) => item.moduleId === "generic"
      ? item.config.serviceName : getModule(item.moduleId).title);
    return toolResult({
      snapshot: snapshot(catalog), currency: "USD",
      complete: priced.every(({ result }) => result.status === "ok"),
      totals, items: priced,
      assumptions: buildAssumptions({
        estimate, results, currency: "USD", pricesDate: manifest.pricesDate,
        hasSavingsPlan: manifest.hasSavingsPlan, sourceType: manifest.source.type,
      }),
    });
  });
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await createServer().connect(new StdioServerTransport());
}
