import { app } from "@azure/functions";
import type { HttpRequest, HttpResponseInit } from "@azure/functions";
import { handleMcpHttp } from "./http.ts";

const MAX_REQUEST_BYTES = 1024 * 1024;
const OBJECT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type AuthConfig =
  | { mode: "function" }
  | { mode: "entra"; allowedPrincipalIds: ReadonlySet<string> };

export function getAzureMcpAuth(env: NodeJS.ProcessEnv = process.env): AuthConfig {
  const mode = env.MCP_AUTH_MODE ?? "function";
  if (mode === "function") return { mode };
  if (mode !== "entra") throw new Error("MCP_AUTH_MODE must be 'function' or 'entra'.");
  if (env.WEBSITE_AUTH_ENABLED?.toLowerCase() !== "true") {
    throw new Error("Entra mode requires App Service authentication to be enabled.");
  }
  const ids = (env.MCP_ALLOWED_PRINCIPAL_IDS ?? "").split(",").map((id) => id.trim().toLowerCase());
  if (ids.length === 0 || ids.some((id) => !OBJECT_ID.test(id))) {
    throw new Error("Entra mode requires valid object IDs in MCP_ALLOWED_PRINCIPAL_IDS.");
  }
  return { mode, allowedPrincipalIds: new Set(ids) };
}

function entraObjectId(request: HttpRequest): string | undefined {
  const user = request.user;
  if (user?.type !== "AppService" || user.identityProvider.toLowerCase() !== "aad") return undefined;
  const claims = user.claimsPrincipalData.claims;
  if (!Array.isArray(claims)) return undefined;
  for (const claim of claims) {
    if (typeof claim !== "object" || claim === null || !("typ" in claim) || !("val" in claim)) continue;
    if ((claim.typ === "oid" || claim.typ === "http://schemas.microsoft.com/identity/claims/objectidentifier")
      && typeof claim.val === "string") return claim.val.toLowerCase();
  }
  return undefined;
}

export async function handleAzureMcp(
  request: HttpRequest,
  handle: typeof handleMcpHttp = handleMcpHttp,
  auth: AuthConfig = getAzureMcpAuth(),
): Promise<HttpResponseInit> {
  if (auth.mode === "entra") {
    const objectId = entraObjectId(request);
    if (!objectId) return { status: 401, body: "Authentication required." };
    if (!auth.allowedPrincipalIds.has(objectId)) return { status: 403, body: "Identity not authorized." };
  }

  const origin = request.headers.get("origin");
  if (origin && origin !== new URL(request.url).origin) {
    return { status: 403, body: "Cross-origin requests are not allowed." };
  }

  const method = request.method.toUpperCase();
  const body = method === "POST" ? await request.arrayBuffer() : undefined;
  if (body && body.byteLength > MAX_REQUEST_BYTES) {
    return { status: 413, body: "Request body too large." };
  }

  const headers = new Headers();
  for (const name of ["accept", "content-type", "host", "last-event-id", "mcp-protocol-version", "mcp-session-id", "origin"]) {
    const value = request.headers.get(name);
    if (value) headers.set(name, value);
  }
  const url = new URL(request.url);
  url.searchParams.delete("code");
  const response = await handle(new Request(url, { method, headers, body }));
  return {
    status: response.status,
    headers: Object.fromEntries(response.headers.entries()),
    body: await response.text(),
  };
}

const auth = getAzureMcpAuth();
app.http("mcp", {
  route: "mcp",
  methods: ["GET", "POST", "DELETE"],
  authLevel: auth.mode === "entra" ? "anonymous" : "function",
  handler: (request) => handleAzureMcp(request, handleMcpHttp, auth),
});
