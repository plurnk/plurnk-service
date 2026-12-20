import { formatServiceUpdateReport } from "@plurnk/plurnk-client-kit";
import type { ApplicationServiceUpdateResult } from "@plurnk/plurnk-contracts";
import { Knob } from "@plurnk/plurnk-meta";
import { updateCatalogCache } from "@plurnk/plurnk-models";
import { getBuildInfo, type BuildInfo } from "../build-info.ts";
import HostPaths from "../config/HostPaths.ts";
import Results, { OperationFailureError } from "../sql/results.ts";

export interface ServiceUpdaterOptions {
    readonly env?: NodeJS.ProcessEnv;
    readonly hostPaths?: HostPaths;
    readonly buildInfo?: BuildInfo;
    readonly catalogUrl?: string;
    readonly fetch?: typeof globalThis.fetch;
}

const PACKAGE_UPGRADE_COMMAND = "npm install -g --ignore-scripts @plurnk/plurnk-service@latest @plurnk/plurnk@latest";

// {§startup-admission} Explicit operator-triggered model-catalog refresh.
export default class ServiceUpdater {
    static validateConfiguration(env: NodeJS.ProcessEnv = process.env): boolean {
        return Knob.flag("PLURNK_SERVICE_UPDATEABLE", env);
    }

    static async run(options: ServiceUpdaterOptions = {}): Promise<ApplicationServiceUpdateResult> {
        const env = options.env ?? process.env;
        if (!ServiceUpdater.validateConfiguration(env)) {
            throw new OperationFailureError(
                Results.failure(
                    "daemon:update",
                    "update-disabled",
                    403,
                    "Service update is disabled by operator policy.",
                    {},
                    { retryable: false },
                ),
            );
        }
        const hostPaths = options.hostPaths ?? new HostPaths({ env });
        const catalog = await updateCatalogCache(hostPaths.modelsCacheFile, {
            ...(options.catalogUrl === undefined ? {} : { url: options.catalogUrl }),
            ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
        });
        const info = options.buildInfo ?? await getBuildInfo();
        return {
            catalog,
            service: {
                package: info.package,
                version: info.version,
                artifact: info.artifact,
                upgradeCommand: PACKAGE_UPGRADE_COMMAND,
            },
        };
    }

    static formatReport(result: ApplicationServiceUpdateResult): string {
        return formatServiceUpdateReport(result);
    }
}
