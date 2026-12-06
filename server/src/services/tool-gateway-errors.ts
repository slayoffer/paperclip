export class ToolGatewayHttpError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly reasonCode: string,
    public readonly details: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

export const MAX_REMOTE_MCP_RESPONSE_BYTES = 1_000_000;

export function responseTooLargeError() {
  return new ToolGatewayHttpError(
    502,
    "Remote MCP response exceeded the gateway size limit. Request a smaller result, for example a narrower query or a smaller page size.",
    "mcp_remote_response_too_large",
    { maxBytes: MAX_REMOTE_MCP_RESPONSE_BYTES, hint: "Narrow the query or request fewer results." },
  );
}

export async function readBoundedRemoteResponse(
  response: Response,
  onBytes?: (bytes: number) => void,
  maxBytes = MAX_REMOTE_MCP_RESPONSE_BYTES,
): Promise<string> {
  const contentLength = response.headers.get("content-length");
  if (
    contentLength &&
    Number(contentLength) > maxBytes
  ) {
    throw responseTooLargeError();
  }
  const reader = response.body?.getReader();
  // Injected HTTP transports can expose a buffered text response rather than a
  // Web ReadableStream. Keep the same size check for that form.
  if (!reader) {
    const body = await response.text();
    onBytes?.(Buffer.byteLength(body, "utf8"));
    if (Buffer.byteLength(body, "utf8") > maxBytes) {
      throw responseTooLargeError();
    }
    return body;
  }
  // Count each chunk as it arrives, so a body that fails partway still
  // reports the bytes that were read.
  const decoder = new TextDecoder();
  let body = "";
  let bytes = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      onBytes?.(bytes);
      if (bytes > maxBytes) throw responseTooLargeError();
      body += decoder.decode(value, { stream: true });
    }
    return body + decoder.decode();
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

export function malformedRemoteMcpResponse(): ToolGatewayHttpError {
  return new ToolGatewayHttpError(
    502,
    "Remote MCP server returned a malformed tools/call response",
    "remote_mcp_malformed_response",
  );
}
