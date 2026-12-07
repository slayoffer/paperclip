import { createHash } from "node:crypto";
import type { RequestHandler } from "express";

function matchesEtag(header: string | undefined, etag: string) {
  if (!header) return false;
  return header.split(",").some((candidate) => {
    const normalized = candidate.trim();
    return normalized === "*" || normalized === etag || normalized === `W/${etag}`;
  });
}

export function privateJsonEtag(): RequestHandler {
  return (req, res, next) => {
    if (req.method !== "GET") {
      next();
      return;
    }

    const originalSend = res.send.bind(res);
    res.send = ((body: unknown) => {
      const contentType = res.getHeader("Content-Type");
      if (
        res.statusCode < 200
        || res.statusCode >= 300
        || typeof contentType !== "string"
        || !contentType.includes("application/json")
      ) return originalSend(body);
      // A route that computed its own change token (one aggregate instead of the
      // serialized body) owns the ETag; hashing the body here would replace that
      // token and make the next conditional read miss its early 304 (SYNA-5906).
      const presetEtag = res.getHeader("ETag");
      if (typeof presetEtag === "string") {
        if (matchesEtag(req.header("if-none-match"), presetEtag)) {
          res.status(304).end();
          return res;
        }
        return originalSend(body);
      }
      const serialized = typeof body === "string" ? body : JSON.stringify(body);
      const etag = `"${createHash("sha256").update(serialized).digest("base64url")}"`;
      res.setHeader("Cache-Control", "private, must-revalidate");
      res.setHeader("ETag", etag);
      if (matchesEtag(req.header("if-none-match"), etag)) {
        res.status(304).end();
        return res;
      }
      return originalSend(body);
    }) as typeof res.send;
    next();
  };
}
