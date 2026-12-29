// {§executor-policy} — optional host-owned external launcher argv prefix prepended
// to every subprocess runtime probe and execution under the daemon's host environment.
import { ConfigurationError } from "@plurnk/plurnk-meta";
import { CommandSyntaxError, tokenizeArgv } from "./tokenizeArgv.ts";

export const SPAWN_LAUNCHER = "PLURNK_EXECS_LAUNCHER";

export interface WrappedSpawn {
    readonly cmd: string;
    readonly args: string[];
    readonly useShell: boolean;
}

export default class SpawnLauncher {
    static argv(env: NodeJS.ProcessEnv = process.env): readonly string[] {
        const raw = env[SPAWN_LAUNCHER]?.trim() ?? "";
        if (raw.length === 0) return [];
        try {
            return tokenizeArgv(raw);
        } catch (cause) {
            if (cause instanceof CommandSyntaxError) {
                throw new ConfigurationError(
                    SPAWN_LAUNCHER,
                    `${SPAWN_LAUNCHER} has invalid argv syntax: ${cause.message}`,
                    { cause },
                );
            }
            throw cause;
        }
    }

    static wrap(
        cmd: string,
        args: readonly string[],
        useShell = false,
        env: NodeJS.ProcessEnv = process.env,
        shellPath = "/bin/sh",
    ): WrappedSpawn {
        const prefix = SpawnLauncher.argv(env);
        if (prefix.length === 0) {
            return { cmd, args: [...args], useShell };
        }
        if (useShell) {
            const commandLine = args.length === 0 ? cmd : `${cmd} ${args.join(" ")}`;
            return {
                cmd: prefix[0],
                args: [...prefix.slice(1), shellPath, "-c", commandLine],
                useShell: false,
            };
        }
        return {
            cmd: prefix[0],
            args: [...prefix.slice(1), cmd, ...args],
            useShell: false,
        };
    }
}
