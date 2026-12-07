import type { PaperclipMcpConfig } from "./config.js";

export class PaperclipApiError extends Error {
  readonly status: number;
  readonly method: string;
  readonly path: string;
  readonly body: unknown;

  constructor(input: {
    status: number;
    method: string;
    path: string;
    body: unknown;
    message: string;
  }) {
    super(input.message);
    this.name = "PaperclipApiError";
    this.status = input.status;
    this.method = input.method;
    this.path = input.path;
    this.body = input.body;
  }
}

export interface JsonRequestOptions {
  body?: unknown;
  includeRunId?: boolean;
}

function isWriteMethod(method: string): boolean {
  return !["GET", "HEAD"].includes(method.toUpperCase());
}

function buildErrorMessage(method: string, path: string, status: number, body: unknown): string {
  if (body && typeof body === "object" && "error" in body && typeof body.error === "string") {
    return `${method} ${path} failed with ${status}: ${body.error}`;
  }
  return `${method} ${path} failed with ${status}`;
}

async function parseResponseBody(response: Response): Promise<unknown> {
  const text = await response.text();
  if (!text) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

interface ConditionalCacheEntry {
  etag: string;
  body: unknown;
}

// Bounded per-process cache of validated GET bodies. Only responses that carry an
// ETag participate, so today that is the interactions route; the server answers a
// matching If-None-Match with 304 and no body, and the client serves the body it
// already has (SYNA-5906).
const CONDITIONAL_CACHE_LIMIT = 256;

export class PaperclipApiClient {
  private readonly conditionalCache = new Map<string, ConditionalCacheEntry>();

  constructor(private readonly config: PaperclipMcpConfig) {}

  get defaults() {
    return {
      companyId: this.config.companyId,
      agentId: this.config.agentId,
      runId: this.config.runId,
    };
  }

  resolveCompanyId(companyId?: string | null): string {
    const resolved = companyId?.trim() || this.config.companyId;
    if (!resolved) {
      throw new Error("companyId is required because PAPERCLIP_COMPANY_ID is not set");
    }
    return resolved;
  }

  resolveAgentId(agentId?: string | null): string {
    const resolved = agentId?.trim() || this.config.agentId;
    if (!resolved) {
      throw new Error("agentId is required because PAPERCLIP_AGENT_ID is not set");
    }
    return resolved;
  }

  async requestJson<T>(method: string, path: string, options: JsonRequestOptions = {}): Promise<T> {
    if (!path.startsWith("/")) {
      throw new Error(`API path must start with "/": ${path}`);
    }

    const url = new URL(path.slice(1), `${this.config.apiUrl}/`);
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.config.apiKey}`,
      Accept: "application/json",
    };
    if (options.body !== undefined) {
      headers["Content-Type"] = "application/json";
    }
    if ((options.includeRunId ?? isWriteMethod(method)) && this.config.runId) {
      headers["X-Paperclip-Run-Id"] = this.config.runId;
    }
    const upperMethod = method.toUpperCase();
    const cacheKey = `${upperMethod} ${path}`;
    const cached = upperMethod === "GET" ? this.conditionalCache.get(cacheKey) : undefined;
    if (cached) {
      headers["If-None-Match"] = cached.etag;
    }

    const response = await fetch(url, {
      method,
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
    });
    if (response.status === 304) {
      if (cached) return cached.body as T;
      throw new PaperclipApiError({
        status: 304,
        method: upperMethod,
        path,
        body: null,
        message: `${upperMethod} ${path} failed with 304`,
      });
    }
    const parsedBody = await parseResponseBody(response);

    if (!response.ok) {
      throw new PaperclipApiError({
        status: response.status,
        method: upperMethod,
        path,
        body: parsedBody,
        message: buildErrorMessage(upperMethod, path, response.status, parsedBody),
      });
    }

    if (upperMethod === "GET") {
      const etag = response.headers.get("etag");
      const cacheControl = (response.headers.get("cache-control") ?? "").toLowerCase();
      this.conditionalCache.delete(cacheKey);
      // Express adds a default ETag to JSON bodies; only responses that allow a
      // cached copy participate (no-store responses never do).
      if (etag && !cacheControl.includes("no-store")) {
        this.conditionalCache.set(cacheKey, { etag, body: parsedBody });
        if (this.conditionalCache.size > CONDITIONAL_CACHE_LIMIT) {
          const oldest = this.conditionalCache.keys().next().value;
          if (oldest !== undefined) this.conditionalCache.delete(oldest);
        }
      }
    }

    return parsedBody as T;
  }
}
