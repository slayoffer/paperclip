import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { PaperclipApiClient } from "./client.js";
import { readConfigFromEnv, type PaperclipMcpConfig } from "./config.js";
import { createToolDefinitions } from "./tools.js";

/**
 * The MCP SDK parses call arguments against this schema before the tool callback
 * runs. Loose objects keep unknown keys visible to the tool's own guard, which
 * refuses a misspelled resolver policy field by name instead of letting the SDK
 * strip it (SYNA-5429); the nested `payload` is loosened for the same reason.
 * The tool then parses its own strict schema as before.
 */
export function toolRegistrationSchema(tool: { schema: z.ZodObject }) {
  const shape: Record<string, z.ZodTypeAny> = { ...tool.schema.shape };
  const payload = shape.payload;
  if (payload instanceof z.ZodObject) {
    shape.payload = payload.catchall(z.unknown());
  }
  return z.object(shape).loose();
}

export function createPaperclipMcpServer(config: PaperclipMcpConfig = readConfigFromEnv()) {
  const server = new McpServer({
    name: "paperclip",
    version: "0.1.0",
  });

  const client = new PaperclipApiClient(config);
  const tools = createToolDefinitions(client);
  for (const tool of tools) {
    server.registerTool(
      tool.name,
      { description: tool.description, inputSchema: toolRegistrationSchema(tool) },
      tool.execute,
    );
  }

  return {
    server,
    tools,
    client,
  };
}

export async function runServer(config: PaperclipMcpConfig = readConfigFromEnv()) {
  const { server } = createPaperclipMcpServer(config);
  const transport = new StdioServerTransport();
  await server.connect(transport);
}
