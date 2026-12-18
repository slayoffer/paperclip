import { afterEach, describe, expect, it, vi } from "vitest";
import { PaperclipApiClient } from "./client.js";
import type { PaperclipMcpConfig } from "./config.js";

function makeClient(): PaperclipApiClient {
  const config = {
    apiUrl: "http://localhost:3100/api",
    apiKey: "test-key",
    companyId: "company-1",
    agentId: "agent-1",
    runId: "run-1",
  } as PaperclipMcpConfig;
  return new PaperclipApiClient(config);
}

function jsonResponse(body: unknown, init: ResponseInit = {}): Response {
  const headers = new Headers(init.headers);
  if (body !== null && !headers.has("content-type")) headers.set("content-type", "application/json");
  return new Response(body === null ? null : JSON.stringify(body), { ...init, headers });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("PaperclipApiClient conditional GETs", () => {
  it("sends If-None-Match on a repeat GET and serves the cached body on 304", async () => {
    const calls: Array<{ method: string; ifNoneMatch: string | null }> = [];
    const fetchMock = vi.fn(async (_url: URL, init: RequestInit | undefined) => {
      const method = String(init?.method ?? "GET");
      const ifNoneMatch = new Headers(init?.headers).get("if-none-match");
      calls.push({ method, ifNoneMatch });
      if (calls.length === 1) {
        return jsonResponse([{ id: "i1" }], { status: 200, headers: { etag: '"abc"' } });
      }
      return new Response(null, { status: 304, headers: { etag: '"abc"' } });
    });
    vi.stubGlobal("fetch", fetchMock);

    const client = makeClient();
    const first = await client.requestJson<Array<{ id: string }>>("GET", "/issues/PAP-1/interactions");
    const second = await client.requestJson<Array<{ id: string }>>("GET", "/issues/PAP-1/interactions");

    expect(first).toEqual([{ id: "i1" }]);
    expect(second).toEqual([{ id: "i1" }]);
    expect(calls).toHaveLength(2);
    expect(calls[0].ifNoneMatch).toBeNull();
    expect(calls[1].ifNoneMatch).toBe('"abc"');
  });

  it("refreshes the cache when the server returns a new etag", async () => {
    let call = 0;
    const fetchMock = vi.fn(async () => {
      call += 1;
      if (call === 1) return jsonResponse([{ id: "i1" }], { status: 200, headers: { etag: '"a"' } });
      if (call === 2) return jsonResponse([{ id: "i1" }, { id: "i2" }], { status: 200, headers: { etag: '"b"' } });
      return new Response(null, { status: 304, headers: { etag: '"b"' } });
    });
    vi.stubGlobal("fetch", fetchMock);

    const client = makeClient();
    expect(await client.requestJson("GET", "/issues/PAP-2/interactions")).toEqual([{ id: "i1" }]);
    expect(await client.requestJson("GET", "/issues/PAP-2/interactions")).toEqual([{ id: "i1" }, { id: "i2" }]);
    expect(await client.requestJson("GET", "/issues/PAP-2/interactions")).toEqual([{ id: "i1" }, { id: "i2" }]);
  });

  it("does not cache writes and does not reuse another path's etag", async () => {
    const seen: Array<{ path: string; ifNoneMatch: string | null }> = [];
    const fetchMock = vi.fn(async (url: URL, init: RequestInit | undefined) => {
      seen.push({ path: String(url), ifNoneMatch: new Headers(init?.headers).get("if-none-match") });
      return jsonResponse({ ok: true }, { status: 200, headers: { etag: '"w"' } });
    });
    vi.stubGlobal("fetch", fetchMock);

    const client = makeClient();
    await client.requestJson("POST", "/issues/PAP-3/interactions", { body: { kind: "request_confirmation" } });
    await client.requestJson("POST", "/issues/PAP-3/interactions", { body: { kind: "request_confirmation" } });
    await client.requestJson("GET", "/issues/PAP-3/interactions");

    expect(seen.map((entry) => entry.ifNoneMatch)).toEqual([null, null, null]);
  });

  it("throws on 304 when it has no cached body", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 304 })));
    const client = makeClient();
    await expect(client.requestJson("GET", "/issues/PAP-4/interactions")).rejects.toThrow(/304/);
  });

  it("never caches a no-store response even when Express supplied an etag", async () => {
    const ifNoneMatches: Array<string | null> = [];
    const fetchMock = vi.fn(async (_url: URL, init: RequestInit | undefined) => {
      ifNoneMatches.push(new Headers(init?.headers).get("if-none-match"));
      return jsonResponse({ log: [] }, {
        status: 200,
        headers: { etag: '"default-express-hash"', "cache-control": "no-store" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    const client = makeClient();
    await client.requestJson("GET", "/workspaces/ws-1/operations");
    await client.requestJson("GET", "/workspaces/ws-1/operations");

    expect(ifNoneMatches).toEqual([null, null]);
  });
});
