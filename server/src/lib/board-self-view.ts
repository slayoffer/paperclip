/**
 * Self view for a board (user) key (SYNA-5939). Mirrors the agent self view on
 * the fields a client needs to answer "who am I" and nothing that authorizes
 * anything: no key material, no scope objects, no email of other users.
 */
export function buildBoardSelfView(actor: {
  userId?: string;
  userName?: string | null;
  userEmail?: string | null;
  companyIds?: string[];
  isInstanceAdmin?: boolean;
  source?: string;
}): Record<string, unknown> {
  return {
    type: "board",
    userId: actor.userId,
    userName: actor.userName ?? null,
    userEmail: actor.userEmail ?? null,
    companyIds: actor.companyIds ?? [],
    isInstanceAdmin: actor.isInstanceAdmin === true,
    source: actor.source ?? "board_key",
  };
}

