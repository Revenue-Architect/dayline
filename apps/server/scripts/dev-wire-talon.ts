/**
 * Dev: register Dayline's MCP shim in a local Talon config (spec §8.4). The work is src/cli/connect-talon.ts.
 * Usage: tsx scripts/dev-wire-talon.ts <TALON_HOME> [mcpUrl]
 */
import { connectTalon } from "../src/cli/connect-talon.js";

const home = process.argv[2]; const mcpUrl = process.argv[3] ?? "http://127.0.0.1:4400/mcp";
if (!home) throw new Error("usage: dev-wire-talon.ts <TALON_HOME> [mcpUrl]");
await connectTalon(home, mcpUrl);
console.log("Talon config updated (backup beside it)");
