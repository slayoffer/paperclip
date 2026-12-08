import { describe, expect, it } from "vitest";
import { buildBoardSelfView } from "../lib/board-self-view.js";

// SYNA-5939: `paperclipMe` called GET /agents/me with a board key and always got
// 401, so a board client could not ask "who am I". The route now answers a board
// actor from this projection; the test pins its shape and its redaction.
describe("buildBoardSelfView (GET /agents/me with a board key)", () => {
  it("identifies the board actor and its companies", () => {
    const view = buildBoardSelfView({
      userId: "u-1",
      userName: "Anton",
      userEmail: "a@example.test",
      companyIds: ["c-1", "c-2"],
      isInstanceAdmin: true,
      source: "board_key",
    });
    expect(view).toEqual({
      type: "board",
      userId: "u-1",
      userName: "Anton",
      userEmail: "a@example.test",
      companyIds: ["c-1", "c-2"],
      isInstanceAdmin: true,
      source: "board_key",
    });
  });

  it("defaults the optional fields without inventing values", () => {
    const view = buildBoardSelfView({ userId: "u-2" });
    expect(view.type).toBe("board");
    expect(view.companyIds).toEqual([]);
    expect(view.isInstanceAdmin).toBe(false);
    expect(view.userName).toBeNull();
    expect(view.source).toBe("board_key");
  });

  it("carries nothing that could authorize an action", () => {
    const view = buildBoardSelfView({ userId: "u-3", isInstanceAdmin: true });
    const serialized = JSON.stringify(view);
    for (const forbidden of ["keyId", "keyScope", "apiKey", "token", "secret", "password"]) {
      expect(serialized.toLowerCase()).not.toContain(forbidden.toLowerCase());
    }
  });
});
