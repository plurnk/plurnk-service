// {§share} Worker-thread execution of WAL-safe SQLite snapshots, `.tar.gz` digest exports,
// and Harbor ATIF-v1.7 `trajectory.json` projections so `GET /share` never blocks the daemon's main event loop.
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { parentPort, workerData } from "node:worker_threads";
import { isRecord } from "@plurnk/plurnk-contracts";
import { packTarGzDirectory, type ShareExportFormat } from "@plurnk/plurnk-contracts/port";
import { AtifSelectionError, Share } from "@plurnk/plurnk-digest";
import EvidenceReader from "../evidence/EvidenceReader.ts";

interface ShareWorkerInput {
    readonly dbPath: string;
    readonly artifactPath: string;
    readonly scratchDir: string;
    readonly format: ShareExportFormat;
    readonly workspaceId?: number;
    readonly session?: string;
    readonly agentVersion?: string;
}

const parseWorkerInput = (raw: unknown): ShareWorkerInput => {
    if (!isRecord(raw)) throw new Error("Invalid share worker input.");
    const { dbPath, artifactPath, scratchDir, format, workspaceId, session, agentVersion } = raw;
    if (typeof dbPath !== "string" || typeof artifactPath !== "string" || typeof scratchDir !== "string") {
        throw new Error("Invalid share worker path configuration.");
    }
    if (format !== "sqlite" && format !== "digest-tar" && format !== "atif") {
        throw new Error("Invalid share worker format.");
    }
    if (workspaceId !== undefined && typeof workspaceId !== "number") {
        throw new Error("Invalid share worker workspaceId.");
    }
    if (session !== undefined && typeof session !== "string") {
        throw new Error("Invalid share worker session.");
    }
    if (agentVersion !== undefined && typeof agentVersion !== "string") {
        throw new Error("Invalid share worker agentVersion.");
    }
    return {
        dbPath,
        artifactPath,
        scratchDir,
        format,
        ...(workspaceId === undefined ? {} : { workspaceId }),
        ...(session === undefined ? {} : { session }),
        ...(agentVersion === undefined ? {} : { agentVersion }),
    };
};

const input = parseWorkerInput(workerData);
try {
    if (input.format === "sqlite") {
        Share.snapshot(input.dbPath, input.artifactPath);
    } else if (input.format === "atif") {
        Share.atif({
            openEvidence: EvidenceReader.open,
            dbPath: input.dbPath,
            dest: input.artifactPath,
            ...(input.workspaceId === undefined ? {} : { workspaceId: input.workspaceId }),
            ...(input.session === undefined ? {} : { session: input.session }),
            ...(input.agentVersion === undefined ? {} : { agentVersion: input.agentVersion }),
        });
    } else {
        const digestDir = join(input.scratchDir, "digest");
        await Share.write({
            openEvidence: EvidenceReader.open,
            dbPath: input.dbPath,
            folder: digestDir,
            ...(input.workspaceId === undefined ? {} : { workspaceId: input.workspaceId }),
        });
        try {
            await packTarGzDirectory(digestDir, input.artifactPath);
        } finally {
            await rm(digestDir, { recursive: true, force: true });
        }
    }
} catch (cause) {
    if (cause instanceof AtifSelectionError) {
        parentPort?.postMessage(
            {
                selectionError: {
                    code: cause.code,
                    status: cause.status,
                    detail: cause.message,
                },
            },
            [],
        );
        process.exitCode = 1;
    } else {
        throw cause;
    }
}
