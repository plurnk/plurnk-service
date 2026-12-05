// {§share} Worker-thread execution of WAL-safe SQLite snapshots and `.tar.gz` digest exports
// so `GET /share` never blocks the daemon's main event loop.
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { workerData } from "node:worker_threads";
import { isRecord } from "@plurnk/plurnk-contracts";
import { packTarGzDirectory, type ShareExportFormat } from "@plurnk/plurnk-contracts/port";
import { Share } from "@plurnk/plurnk-digest";
import EvidenceReader from "../evidence/EvidenceReader.ts";

interface ShareWorkerInput {
    readonly dbPath: string;
    readonly artifactPath: string;
    readonly scratchDir: string;
    readonly format: ShareExportFormat;
    readonly workspaceId?: number;
}

const parseWorkerInput = (raw: unknown): ShareWorkerInput => {
    if (!isRecord(raw)) throw new Error("Invalid share worker input.");
    const { dbPath, artifactPath, scratchDir, format, workspaceId } = raw;
    if (typeof dbPath !== "string" || typeof artifactPath !== "string" || typeof scratchDir !== "string") {
        throw new Error("Invalid share worker path configuration.");
    }
    if (format !== "sqlite" && format !== "digest-tar") {
        throw new Error("Invalid share worker format.");
    }
    if (workspaceId !== undefined && typeof workspaceId !== "number") {
        throw new Error("Invalid share worker workspaceId.");
    }
    return {
        dbPath,
        artifactPath,
        scratchDir,
        format,
        ...(workspaceId === undefined ? {} : { workspaceId }),
    };
};

const input = parseWorkerInput(workerData);
if (input.format === "sqlite") {
    Share.snapshot(input.dbPath, input.artifactPath);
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
