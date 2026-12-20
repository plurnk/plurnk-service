// {§mcp-configuration} Test daemons receive explicit definitions and an isolated state home.
import type { TestContext } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import HostPaths from "../../src/config/HostPaths.ts";

export const MCP_FIXTURES = fileURLToPath(new URL("../../../plurnk-mcp/test/fixtures", import.meta.url));

// One stdio transport definition, before its alias is bound.
export const stdioEntry = (file: string, env?: Readonly<Record<string, string>>): object => ({
    type: "stdio",
    command: "node",
    args: [join(MCP_FIXTURES, file)],
    ...(env === undefined ? {} : { env: { ...env } }),
});

export const httpEntry = (url: string, headers?: Readonly<Record<string, string>>): object => ({
    type: "streamable-http",
    url,
    ...(headers === undefined ? {} : { headers: { ...headers } }),
});

export const mcpFixture = async (t: TestContext, servers: Readonly<Record<string, object>>): Promise<{ hostPaths: HostPaths; env: Record<string, string> }> => {
    const home = await mkdtemp(join(tmpdir(), "plurnk-mcp-home-"));
    t.after(() => rm(home, { recursive: true, force: true }));
    const hostPaths = new HostPaths({ home, env: { XDG_CONFIG_HOME: join(home, ".config"), XDG_DATA_HOME: join(home, ".local", "share"), XDG_STATE_HOME: join(home, ".local", "state") } });
    return { hostPaths, env: mcpEnvironment(servers) };
};

export const mcpEnvironment = (servers: Readonly<Record<string, object>>): Record<string, string> => ({
    ...MCP_CONTROLS,
    ...Object.fromEntries(Object.entries(servers).map(([name, definition]) => [
        `PLURNK_MCP_${name}`, JSON.stringify(definition),
    ])),
});

// The fixture-scaled host controls. No registry: a test that searches one names its own.
export const MCP_CONTROLS = {
    PLURNK_MCP_ENABLED: "1",
    PLURNK_MCP_CONNECT_TIMEOUT_MS: "30000",
    PLURNK_MCP_REQUEST_TIMEOUT_MS: "30000",
    PLURNK_MCP_RETRY_FLOOR_MS: "250",
    PLURNK_MCP_RETRY_CEILING_MS: "5000",
    PLURNK_MCP_REGISTRY_URL: "",
    PLURNK_MCP_REGISTRY_AUTH: "",
    PLURNK_MCP_REGISTRY_LIMIT: "20",
    PLURNK_MCP_WORKSPACE_TRANSPORTS: "stdio,streamable-http",
    PLURNK_MCP_PUBLIC_ONLY: "0",
    PLURNK_MCP_HTTPS_ONLY: "0",
    PLURNK_MCP_MAX_RESPONSE_BYTES: "67108864",
    PLURNK_MCP_TRACE_PROPAGATION: "0",
} as const;
