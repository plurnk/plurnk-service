// Packet Token Floor decomposition report ({§tokenomics}, {§teaching-corpus}).
// `teaching-corpus.test.ts` gates the Turn-0 `chars/2` ceiling; this script prints
// the human-readable per-op decomposition at the end of the drill.
//
// The metric: input weight of the FIRST model call for a fresh session in an
// empty project under the selected config — the price of existing, before any work.
// Decomposed with the packet's own per-row accounting (tokens is the
// daemon's exact weigher, embedded in each Markdown-framed log record).
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Mock } from "@plurnk/plurnk-providers";
import { connect, rpcCall, runLoopToTerminal, withDaemon } from "../test/intg/_rpc.ts";
import { parseLogRecords } from "../test/LogRecords.ts";
import { contentWeight } from "../src/sql/content-weight.ts";
import { usage } from "../../scripts/lib/usage.mjs";

usage(import.meta, `
usage: npm run report:floor   (from plurnk-core)
Measures and decomposes the packet token floor: the input weight of a fresh session's first model call in an empty project under the selected configuration ({§tokenomics}, {§teaching-corpus}; Turn-0 ceiling gated in teaching-corpus.test.ts).
Reads: the Mock-tier bootstrap and .env.defaults.
Writes: the report to stdout.
`);

class Capture extends Mock {
    requests = [];
    generate(...args) {
        this.requests.push(args[0]);
        return super.generate(...args);
    }
}

const approxTokens = (text) => Math.round(text.length / 3.8);

try {
    const provider = new Capture({
        contextWindow: 65536,
        responses: [{
            assistant: {
                content: "",
                reasoning: null,
                toolCalls: [{ id: "floor_0", name: "mcp", arguments: { server: "plurnk", tool: "done", arguments: { text: "ok" } } }],
            },
        }],
    });
    const root = await mkdtemp(join(tmpdir(), "plurnk-floor-"));
    try {
        await withDaemon(provider, async (_db, _daemon, addr) => {
            const ws = await connect(addr);
            try {
                await rpcCall(ws, 1, "workspace.create", {
                    name: `floor-${crypto.randomUUID()}`,
                    projectRoot: root,
                });
                await runLoopToTerminal(ws, 2, { prompt: "ping" });
            } finally {
                ws.close();
            }
        });
    } finally {
        await rm(root, { recursive: true, force: true });
    }

    const first = provider.requests[0];
    if (first === undefined) throw new Error("no model request was captured");
    const messages = first.messages ?? [];
    const system = messages.filter((m) => m.role === "system").map((m) => m.content).join("\n");
    // {§packet-assembly}: the packet's user and tool receipt text spans the user and tool messages; assistant holds Turn 0 toolCalls.
    const user = messages.filter((m) => m.role === "user" || m.role === "tool").map((m) => m.content).join("\n\n");
    const assistant = messages.filter((m) => m.role === "assistant").map((m) => m.content).join("\n\n");

    // Measure the visible body here; the packet carries only its complete-row charge.
    const logSection = /(?:^|\n)## Log\n([\s\S]*?)(?=\n## |$)/.exec(user);
    if (logSection === null) throw new Error("first request has no Log section");
    const logContent = logSection[1].trim();
    const rows = parseLogRecords(logContent).map((row) => {
        const active = row.tokens ?? 0;
        const body = typeof row.body === "string" ? contentWeight(row.body.trimEnd()) : 0;
        return { logPath: row.logPath, active, metadata: active - body };
    });
    const byOp = new Map();
    for (const row of rows) {
        const op = row.logPath.split("/").pop() ?? "?";
        byOp.set(op, (byOp.get(op) ?? 0) + row.active);
    }
    const rowActive = rows.reduce((sum, row) => sum + row.active, 0);
    const rowMetadata = rows.reduce((sum, row) => sum + row.metadata, 0);
    const systemTokens = approxTokens(system);
    const userTokens = approxTokens(user) + approxTokens(assistant);

    console.log("packet token floor (fresh session, empty project, mock model; ceiling gated in teaching-corpus.test.ts)");
    console.log(`  system prompt : ~${systemTokens} tok (${system.length} chars)`);
    console.log(`  user packet   : ~${userTokens} tok (${user.length} chars)`);
    console.log(`    log rows    : ${rows.length} rows, ${rowActive} tok active, ${rowMetadata} metadata — daemon-weighed (mock weigher; ratios comparable, scale differs from the ~ estimates)`);
    console.log(`    by op       : ${[...byOp].map(([op, tok]) => `${op} ${tok}`).join(" · ")}`);
    console.log(`  FLOOR (approx): ~${systemTokens + userTokens} tok`);
} catch (error) {
    console.log(`floor report unavailable (never fails the drill): ${error instanceof Error ? error.message : String(error)}`);
}
process.exit(0);
