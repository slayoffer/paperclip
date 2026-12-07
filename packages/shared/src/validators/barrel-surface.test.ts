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
import * as validators from "./index.js";

// The validators barrel is the single public entry for schema exports: server,
// UI and plugins import from "@paperclipai/shared". This test pins the runtime
// surface so a dropped re-export fails here instead of inside a consumer build.
//
// Regenerate the pin only for a deliberate public-API change (from the repo root):
//   node --import ./server/node_modules/tsx/dist/loader.mjs -e 'import("./packages/shared/src/validators/index.ts").then(async (m) => { const { createHash } = await import("node:crypto"); const k = Object.keys(m).sort(); console.log(k.length, createHash("sha256").update(k.join("\n")).digest("hex")); })'
const EXPECTED_RUNTIME_EXPORT_COUNT = 747;
const EXPECTED_RUNTIME_EXPORT_SHA256 =
  "7617ca3f3b289219f86be425e24cbd2f963981add848a38fc3957d3e2a14644d";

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

describe("validators barrel surface", () => {
  it("keeps every runtime export", () => {
    const names = Object.keys(validators).sort();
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
    const root = new Set(Object.keys(validators));
    const missing = Object.entries(PARTS).flatMap(([part, exports]) =>
      Object.keys(exports)
        .filter((name) => !root.has(name))
        .map((name) => `${part}.${name}`),
    );

    expect(missing).toEqual([]);
  });
});
