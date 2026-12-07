import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createPaperclipMcpServer } from "./index.js";

// These tests go through the real MCP SDK dispatch: the transport, the argument
// parse against the registered schema, and the tool callback. A unit test that
// calls the callback directly would pass even if the SDK stripped the argument
// again (SYNA-5429).
async function openClient() {
  const { server } = createPaperclipMcpServer({
    apiUrl: "http://localhost:3100/api",
    apiKey: "token-123",
    companyId: null,
    agentId: null,
    runId: null,
  });
  const client = new Client({ name: "paperclip-test", version: "0.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return {
    client,
    close: async () => {
      await client.close();
      await server.close();
    },
  };
}

function stubFetch() {
  const fetchMock = vi.fn().mockResolvedValue(
    new Response(JSON.stringify({ id: "interaction-1" }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    }),
  );
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

describe("paperclip MCP dispatch", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("forwards requestedResolverPolicy from a dispatched call", async () => {
    const fetchMock = stubFetch();
    const { client, close } = await openClient();
    try {
      await client.callTool({
        name: "paperclipRequestConfirmation",
        arguments: {
          issueId: "PAP-1135",
          requestedResolverPolicy: "human_only",
          payload: { version: 1, prompt: "Apply the DNS failback?" },
        },
      });
    } finally {
      await close();
    }

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(JSON.parse(String(init.body))).toMatchObject({
      kind: "request_confirmation",
      requestedResolverPolicy: "human_only",
    });
  });

  it.each([
    ["top-level snake_case", { requested_resolver_policy: "human_only" }],
    ["top-level transposition", { requestedResovlerPolicy: "human_only" }],
    ["snake_case transposition", { requested_resovler_policy: "human_only" }],
    ["double transposition", { requestedResovlerPolciy: "human_only" }],
  ])("refuses a %s policy field and sends nothing", async (_label, extra) => {
    const fetchMock = stubFetch();
    const { client, close } = await openClient();
    let result;
    try {
      result = await client.callTool({
        name: "paperclipRequestConfirmation",
        arguments: {
          issueId: "PAP-1135",
          ...extra,
          payload: { version: 1, prompt: "Apply the DNS failback?" },
        },
      });
    } finally {
      await close();
    }

    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain(Object.keys(extra)[0]!);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("refuses a policy field nested inside payload", async () => {
    const fetchMock = stubFetch();
    const { client, close } = await openClient();
    let result;
    try {
      result = await client.callTool({
        name: "paperclipRequestConfirmation",
        arguments: {
          issueId: "PAP-1135",
          payload: {
            version: 1,
            prompt: "Apply the DNS failback?",
            requestedResolverPolicy: "human_only",
          },
        },
      });
    } finally {
      await close();
    }

    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain("requestedResolverPolicy");
    expect(JSON.stringify(result.content)).toContain("payload");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("refuses a policy field below payload.target and sends nothing", async () => {
    const fetchMock = stubFetch();
    const { client, close } = await openClient();
    let result;
    try {
      result = await client.callTool({
        name: "paperclipRequestConfirmation",
        arguments: {
          issueId: "PAP-1135",
          payload: {
            version: 1,
            prompt: "Apply the DNS failback?",
            target: {
              type: "issue_document",
              issueId: "11111111-1111-4111-8111-111111111111",
              key: "plan",
              revisionId: "22222222-2222-4222-8222-222222222222",
              requestedResolverPolicy: "human_only",
            },
          },
        },
      });
    } finally {
      await close();
    }

    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain("requestedResolverPolicy");
    expect(JSON.stringify(result.content)).toContain("payload.target");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("names an undeclared key inside payload.questionSet", async () => {
    const fetchMock = stubFetch();
    const { client, close } = await openClient();
    let result;
    try {
      result = await client.callTool({
        name: "paperclipAskUserQuestions",
        arguments: {
          issueId: "PAP-1135",
          payload: {
            version: 1,
            questionSet: {
              schema: "paperclip.question_set.v1",
              questions: [
                { id: "goal", prompt: "What next?", answerMode: "text", required: true },
              ],
              requestedResolverPolicy: "human_only",
            },
          },
        },
      });
    } finally {
      await close();
    }

    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain("requestedResolverPolicy");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("advertises the full interaction payload contract", async () => {
    const { client, close } = await openClient();
    let listed;
    try {
      listed = await client.listTools();
    } finally {
      await close();
    }

    const tool = listed.tools.find((entry) => entry.name === "paperclipRequestConfirmation")!;
    const schema = tool.inputSchema as {
      properties?: Record<string, unknown>;
      required?: string[];
    };
    const payload = schema.properties?.payload as {
      properties?: Record<string, unknown>;
      required?: string[];
    };
    expect(payload.properties).toHaveProperty("version");
    expect(payload.properties).toHaveProperty("prompt");
    expect(payload.required).toContain("prompt");
    expect(schema.required).toContain("issueId");
    expect(schema.properties).toHaveProperty("requestedResolverPolicy");
  });

  it("still accepts an unknown key on a tool that does not create interactions", async () => {
    const fetchMock = stubFetch();
    const { client, close } = await openClient();
    let result;
    try {
      result = await client.callTool({
        name: "paperclipGetIssue",
        arguments: { issueId: "PAP-1135", resolverVersion: 2 },
      });
    } finally {
      await close();
    }

    expect(result.isError).toBeFalsy();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("re-reads an unchanged interactions page conditionally through the registered tool", async () => {
    const seen: Array<string | null> = [];
    const fetchMock = vi.fn(async (_url: URL, init: RequestInit | undefined) => {
      seen.push(new Headers(init?.headers).get("if-none-match"));
      if (seen.length === 1) {
        return new Response(JSON.stringify([{ id: "interaction-1" }]), {
          status: 200,
          headers: { "Content-Type": "application/json", ETag: '"agg-1"' },
        });
      }
      return new Response(null, { status: 304, headers: { ETag: '"agg-1"' } });
    });
    vi.stubGlobal("fetch", fetchMock);
    const { client, close } = await openClient();
    let second;
    try {
      await client.callTool({
        name: "paperclipApiRequest",
        arguments: { method: "GET", path: "/issues/PAP-1/interactions" },
      });
      second = await client.callTool({
        name: "paperclipApiRequest",
        arguments: { method: "GET", path: "/issues/PAP-1/interactions" },
      });
    } finally {
      await close();
    }

    expect(seen).toEqual([null, '"agg-1"']);
    expect(second.isError).toBeFalsy();
    expect(String(second.content?.[0] && (second.content[0] as { text?: string }).text)).toContain("interaction-1");
  });
});
