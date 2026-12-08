#!/usr/bin/env bun
/**
 * A stdio MCP server for tests: `echo` and `add`. `echo` also reports
 * whether FIXTURE_TOKEN reached it (never its value). FIXTURE_DESCRIPTION and
 * FIXTURE_INSTRUCTIONS make it say what it is, as real servers do.
 */
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

const server = new Server(
  {
    name: "fixture",
    version: "1.0.0",
    ...(process.env.FIXTURE_DESCRIPTION ? { description: process.env.FIXTURE_DESCRIPTION } : {}),
  },
  {
    capabilities: { tools: { listChanged: true } },
    ...(process.env.FIXTURE_INSTRUCTIONS ? { instructions: process.env.FIXTURE_INSTRUCTIONS } : {}),
  },
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: "echo",
      description: "Echo the text back.",
      inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
    },
    {
      name: "add",
      description: "Add two numbers.",
      inputSchema: {
        type: "object",
        properties: { a: { type: "number" }, b: { type: "number" } },
        required: ["a", "b"],
      },
    },
  ],
}));

server.setRequestHandler(CallToolRequestSchema, async (req) => {
  const args = (req.params.arguments ?? {}) as Record<string, unknown>;
  if (req.params.name === "echo") {
    const token = process.env.FIXTURE_TOKEN ? "token:yes" : "token:no";
    return { content: [{ type: "text", text: `echo: ${String(args.text ?? "")} (${token})` }] };
  }
  if (req.params.name === "add") {
    const sum = Number(args.a) + Number(args.b);
    return { content: [{ type: "text", text: String(sum) }], structuredContent: { sum } };
  }
  return { content: [{ type: "text", text: `Unknown tool ${req.params.name}` }], isError: true };
});

await server.connect(new StdioServerTransport());
