import { closeRegisteredClients, createDb } from "@paperclipai/db";
import { resetAgentWorkspaceLeases } from "../services/agent-lease-reset.js";

// One explicit operator decision per agent (SYNA-6309 rev 5): clears the released SSH workspace
// leases that can never be proven stopped. Never automatic, never read as a stop proof.
const value = (flag: string) => process.argv.find(arg => arg.startsWith(`${flag}=`))?.slice(flag.length + 1);
const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL must explicitly select the database");
const agent = value("--agent");
const reason = value("--reason");
const actor = value("--actor");
if (!agent) throw new Error("--agent=<agentId> is required");
if (!reason) throw new Error("--reason=<text> is required: a reset without a reason must fail");
if (!actor) throw new Error("--actor=<operator> is required");
const db = createDb(url, { maxConnections: 2 });
try {
  const outcome = await resetAgentWorkspaceLeases(db, { agentId: agent, reason, actor });
  console.log(JSON.stringify({ agent, ...outcome }));
  if (!outcome.ok) process.exitCode = 1;
} finally {
  await closeRegisteredClients(url);
}
