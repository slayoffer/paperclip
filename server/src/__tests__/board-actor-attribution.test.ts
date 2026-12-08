import { describe, expect, it } from "vitest";
import { boardActorAuditDetails } from "../routes/issues.js";

// SYNA-5911: 42 status changes by the shared board owner in 13 minutes could not be
// attributed to a client because a board-key write records only the user id. The key
// id the request already carries must land on the write.

const request = (actor: Record<string, unknown>) => ({ actor } as never);

describe("board actor attribution", () => {
  it("records the board key that wrote", () => {
    expect(boardActorAuditDetails(request({
      type: "board", source: "board_key", userId: "u-1", keyId: "key-42",
    }))).toEqual({ actorSource: "board_key", actorKeyId: "key-42" });
  });

  it("records nothing for the local implicit board actor", () => {
    expect(boardActorAuditDetails(request({ type: "board", source: "local_implicit", userId: "u-1" }))).toEqual({});
  });

  it("records nothing for an agent write", () => {
    expect(boardActorAuditDetails(request({ type: "agent", source: "agent_key", agentId: "a-1", keyId: "key-9" }))).toEqual({});
  });

  it("records nothing when a board-key actor carries no key id", () => {
    expect(boardActorAuditDetails(request({ type: "board", source: "board_key", userId: "u-1" }))).toEqual({});
  });
});
