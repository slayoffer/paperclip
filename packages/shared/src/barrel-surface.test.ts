import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import * as access from "./barrel/access.js";
import * as agent from "./barrel/agent.js";
import * as billing from "./barrel/billing.js";
import * as connections from "./barrel/connections.js";
import * as decisions from "./barrel/decisions.js";
import * as documents from "./barrel/documents.js";
import * as execution from "./barrel/execution.js";
import * as issues from "./barrel/issues.js";
import * as platformApps from "./barrel/platform-apps.js";
import * as platformConfig from "./barrel/platform-config.js";
import * as tools from "./barrel/tools.js";
import * as shared from "./index.js";

// The root barrel is the shared public surface: thousands of files import from
// "@paperclipai/shared". A dropped re-export used to fail only inside a
// consumer's build, so these pins fail here instead.
//
// Regenerate the pin only for a deliberate public-API change (from the repo root):
//   node --import ./server/node_modules/tsx/dist/loader.mjs -e 'import("./packages/shared/src/index.ts").then(async (m) => { const { createHash } = await import("node:crypto"); const k = Object.keys(m).sort(); console.log(k.length, createHash("sha256").update(k.join("\n")).digest("hex")); })'
const EXPECTED_RUNTIME_EXPORT_COUNT = 1891;
const EXPECTED_RUNTIME_EXPORT_SHA256 =
  "c4c38edf8d5ea9fe4e8eb0601faff36ea55be71598fc155531def61d3865f604";

const PARTS = {
  access,
  agent,
  billing,
  connections,
  decisions,
  documents,
  execution,
  issues,
  "platform-apps": platformApps,
  "platform-config": platformConfig,
  tools,
};

describe("shared barrel surface", () => {
  it("keeps every runtime export", () => {
    const names = Object.keys(shared).sort();
    const digest = createHash("sha256").update(names.join("\n")).digest("hex");

    expect({
      count: names.length,
      sha256: digest,
    }).toEqual({
      count: EXPECTED_RUNTIME_EXPORT_COUNT,
      sha256: EXPECTED_RUNTIME_EXPORT_SHA256,
    });
  });

  it("re-exports every barrel part through the root", () => {
    const root = new Set(Object.keys(shared));
    const missing = Object.entries(PARTS).flatMap(([part, exports]) =>
      Object.keys(exports)
        .filter((name) => !root.has(name))
        .map((name) => `${part}.${name}`),
    );

    expect(missing).toEqual([]);
  });
});
