import express from "express";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { privateJsonEtag } from "../middleware/private-json-etag.js";

describe("privateJsonEtag", () => {
  it("returns 304 for unchanged private JSON and changes when the payload changes", async () => {
    let revision = 1;
    const app = express();
    app.get("/issue", privateJsonEtag(), (_req, res) => res.json({ revision }));

    const first = await request(app).get("/issue");
    expect(first.status).toBe(200);
    expect(first.headers["cache-control"]).toBe("private, must-revalidate");
    expect(first.headers.etag).toBeTruthy();

    const unchanged = await request(app).get("/issue").set("If-None-Match", first.headers.etag);
    expect(unchanged.status).toBe(304);
    expect(unchanged.text).toBe("");

    revision = 2;
    const changed = await request(app).get("/issue").set("If-None-Match", first.headers.etag);
    expect(changed.status).toBe(200);
    expect(changed.headers.etag).not.toBe(first.headers.etag);
  });

  it("keeps an ETag the route computed from its own change token", async () => {
    const app = express();
    app.get("/issue", privateJsonEtag(), (_req, res) => {
      res.setHeader("ETag", '"route-token"');
      res.json({ revision: 1 });
    });

    const first = await request(app).get("/issue");
    expect(first.status).toBe(200);
    expect(first.headers.etag).toBe('"route-token"');

    const unchanged = await request(app).get("/issue").set("If-None-Match", '"route-token"');
    expect(unchanged.status).toBe(304);
  });
});
