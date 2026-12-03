import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { createServer } from "./server.ts";

/**
 * Stateless MCP transport only. The hosting platform must authenticate and authorize requests
 * before calling this function; it is not an authentication boundary.
 */
export async function handleMcpHttp(request: Request, create: () => McpServer = createServer): Promise<Response> {
  const server = create();
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  try {
    await server.connect(transport);
    return await transport.handleRequest(request);
  } finally {
    await server.close();
  }
}
