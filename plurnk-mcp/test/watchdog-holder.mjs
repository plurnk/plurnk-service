#!/usr/bin/env node
// {§mcp-transports} acceptance holder — boots two ServerConnections sharing one
// workspace StdioWatchdog and idles. The test SIGKILLs THIS process; the single
// multiplexed watchdog must remain one supervisor process and take both fixture
// server process groups (and any grandchildren) down with it.
import { setTimeout as delay } from "node:timers/promises";
import ServerConnection from "../src/client.ts";
import { StdioWatchdog } from "../src/stdioWatchdog.ts";
import { stdioServer } from "./definitions.ts";

const fixture = process.argv[2];
const workingDirectory = process.argv[3];
if (!fixture || !workingDirectory) {
    console.error("holder: usage: holder.mjs <fixture-path> <working-directory>");
    process.exit(64);
}
const watchdog = new StdioWatchdog();
const connA = new ServerConnection(stdioServer("watchdog-probe-a", [fixture], { cwd: workingDirectory }), process.env, {
    alias: "probe-a",
    watchdog,
});
const connB = new ServerConnection(stdioServer("watchdog-probe-b", [fixture], { cwd: workingDirectory }), process.env, {
    alias: "probe-b",
    watchdog,
});
try {
    const [catA, catB] = await Promise.all([connA.catalog(), connB.catalog()]);
    console.log(`HOLDER-READY tools=${catA.tools.length + catB.tools.length} watchdogPid=${watchdog.pid} pid=${process.pid}`);
} catch (error) {
    console.error("holder: catalog failed:", error.message);
    process.exit(1);
}
for (;;) await delay(60_000);
