// {§http-admission} Zero-dependency POSIX USTAR/PAX .tar.gz directory packer and
// traversal-safe streaming extractor for consistent share/digest archives.
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, open, readdir, stat, writeFile } from "node:fs/promises";
import { dirname, join, posix, resolve, sep } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as WebReadableStream } from "node:stream/web";
import { createGunzip, createGzip } from "node:zlib";

const BLOCK_SIZE = 512;
const ZERO_BLOCK = Buffer.alloc(BLOCK_SIZE, 0);

const writeOctal = (buf: Buffer, offset: number, length: number, value: number): void => {
    const str = Math.max(0, Math.floor(value)).toString(8).padStart(length - 1, "0");
    buf.write(str.slice(-(length - 1)), offset, length - 1, "ascii");
    buf[offset + length - 1] = 0;
};

const finalizeHeaderChecksum = (header: Buffer): Buffer => {
    header.fill(0x20, 148, 156);
    let sum = 0;
    for (let i = 0; i < BLOCK_SIZE; i += 1) {
        sum += header[i];
    }
    const oct = sum.toString(8).padStart(6, "0");
    header.write(oct, 148, 6, "ascii");
    header[154] = 0;
    header[155] = 0x20;
    return header;
};

const splitUstarPath = (entryPath: string): { readonly name: string; readonly prefix: string } | null => {
    if (!/^[\x20-\x7e]+$/u.test(entryPath)) return null;
    if (Buffer.byteLength(entryPath, "utf8") <= 100) {
        return { name: entryPath, prefix: "" };
    }
    const idx = entryPath.lastIndexOf("/", 155);
    if (idx <= 0) return null;
    const prefix = entryPath.slice(0, idx);
    const name = entryPath.slice(idx + 1);
    if (name.length === 0 || name.length > 100 || prefix.length > 155) return null;
    return { name, prefix };
};

const buildPaxRecord = (key: string, value: string): Buffer => {
    const suffix = ` ${key}=${value}\n`;
    const suffixBytes = Buffer.byteLength(suffix, "utf8");
    let len = String(suffixBytes + 1).length + suffixBytes;
    while (String(len).length + suffixBytes !== len) {
        len = String(len).length + suffixBytes;
    }
    return Buffer.from(`${len}${suffix}`, "utf8");
};

const buildUstarHeader = (args: {
    readonly name: string;
    readonly prefix?: string;
    readonly mode: number;
    readonly size: number;
    readonly mtimeSec: number;
    readonly typeflag: string;
}): Buffer => {
    const header = Buffer.alloc(BLOCK_SIZE, 0);
    header.write(args.name.slice(0, 100), 0, 100, "utf8");
    writeOctal(header, 100, 8, args.mode);
    writeOctal(header, 108, 8, 0);
    writeOctal(header, 116, 8, 0);
    writeOctal(header, 124, 12, args.size);
    writeOctal(header, 136, 12, args.mtimeSec);
    header.write(args.typeflag, 156, 1, "ascii");
    header.write("ustar\0", 257, 6, "ascii");
    header.write("00", 263, 2, "ascii");
    if (args.prefix && args.prefix.length > 0) {
        header.write(args.prefix.slice(0, 155), 345, 155, "utf8");
    }
    return finalizeHeaderChecksum(header);
};

interface TarWalkItem {
    readonly relPosixPath: string;
    readonly absPath: string;
    readonly isDirectory: boolean;
    readonly size: number;
    readonly mtimeSec: number;
}

const collectDirectoryEntries = async (rootDir: string, currentRel = ""): Promise<TarWalkItem[]> => {
    const absCurrent = currentRel === "" ? rootDir : join(rootDir, ...currentRel.split("/"));
    const dirents = (await readdir(absCurrent, { withFileTypes: true })).toSorted((a, b) =>
        a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    );
    const out: TarWalkItem[] = [];
    for (const dirent of dirents) {
        if (dirent.isSymbolicLink()) continue;
        const rel = currentRel === "" ? dirent.name : `${currentRel}/${dirent.name}`;
        const abs = join(absCurrent, dirent.name);
        const st = await stat(abs);
        const mtimeSec = Math.floor(st.mtimeMs / 1000);
        if (st.isDirectory()) {
            out.push({
                relPosixPath: `${rel}/`,
                absPath: abs,
                isDirectory: true,
                size: 0,
                mtimeSec,
            });
            out.push(...(await collectDirectoryEntries(rootDir, rel)));
        } else if (st.isFile()) {
            out.push({
                relPosixPath: rel,
                absPath: abs,
                isDirectory: false,
                size: st.size,
                mtimeSec,
            });
        }
    }
    return out;
};

async function* generateTarBlocks(rootDir: string): AsyncGenerator<Buffer> {
    const items = await collectDirectoryEntries(rootDir);
    let paxSeq = 0;
    for (const item of items) {
        const split = splitUstarPath(item.relPosixPath);
        if (split === null) {
            paxSeq += 1;
            const paxPayload = buildPaxRecord("path", item.relPosixPath);
            yield buildUstarHeader({
                name: `PaxHeader/${paxSeq}`,
                mode: 0o644,
                size: paxPayload.byteLength,
                mtimeSec: item.mtimeSec,
                typeflag: "x",
            });
            yield paxPayload;
            const paxRem = paxPayload.byteLength % BLOCK_SIZE;
            if (paxRem > 0) yield ZERO_BLOCK.subarray(0, BLOCK_SIZE - paxRem);
        }
        const fallbackName = item.relPosixPath.slice(-99).replace(/[^\x20-\x7e]/gu, "_");
        yield buildUstarHeader({
            name: split !== null ? split.name : fallbackName,
            prefix: split?.prefix,
            mode: item.isDirectory ? 0o755 : 0o644,
            size: item.isDirectory ? 0 : item.size,
            mtimeSec: item.mtimeSec,
            typeflag: item.isDirectory ? "5" : "0",
        });

        if (!item.isDirectory && item.size > 0) {
            let written = 0;
            for await (const chunk of createReadStream(item.absPath)) {
                const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
                written += buf.byteLength;
                yield buf;
            }
            const rem = written % BLOCK_SIZE;
            if (rem > 0) yield ZERO_BLOCK.subarray(0, BLOCK_SIZE - rem);
        }
    }
    yield ZERO_BLOCK;
    yield ZERO_BLOCK;
}

export const packTarGzDirectory = async (sourceDir: string, archivePath: string): Promise<void> => {
    const resolvedSource = resolve(sourceDir);
    await mkdir(dirname(resolve(archivePath)), { recursive: true });
    await pipeline(
        Readable.from(generateTarBlocks(resolvedSource)),
        createGzip({ level: 6 }),
        createWriteStream(archivePath),
    );
};

const readNullTerminated = (buf: Buffer, start: number, length: number): string => {
    const end = start + length;
    let cursor = start;
    while (cursor < end && buf[cursor] !== 0) cursor += 1;
    return buf.subarray(start, cursor).toString("utf8");
};

const parseTarOctal = (buf: Buffer, start: number, length: number): number => {
    const raw = readNullTerminated(buf, start, length).trim();
    if (raw.length === 0) return 0;
    const parsed = Number.parseInt(raw, 8);
    if (!Number.isSafeInteger(parsed) || parsed < 0) {
        throw new Error(`Invalid tar octal header field: ${JSON.stringify(raw)}`);
    }
    return parsed;
};

const parsePaxPath = (payload: Buffer): string | null => {
    const text = payload.toString("utf8");
    let offset = 0;
    let found: string | null = null;
    while (offset < text.length) {
        const spaceIdx = text.indexOf(" ", offset);
        if (spaceIdx <= offset) break;
        const recordByteLen = Number.parseInt(text.slice(offset, spaceIdx), 10);
        if (!Number.isSafeInteger(recordByteLen) || recordByteLen <= 0) break;
        const restBytes = Buffer.from(text.slice(offset), "utf8");
        if (restBytes.byteLength < recordByteLen) break;
        const recordStr = restBytes.subarray(0, recordByteLen).toString("utf8");
        const eqIdx = recordStr.indexOf("=");
        if (eqIdx > spaceIdx - offset && recordStr.endsWith("\n")) {
            const key = recordStr.slice(recordStr.indexOf(" ") + 1, eqIdx);
            const val = recordStr.slice(eqIdx + 1, -1);
            if (key === "path") found = val;
        }
        offset += recordStr.length;
    }
    return found;
};

const assertSafeRelativeTarPath = (rawPath: string): string => {
    const trimmed = rawPath.replace(/\\/gu, "/").replace(/^\/+/u, "");
    if (trimmed.length === 0 || trimmed.includes("\0")) {
        throw new Error(`Unsafe tar entry path: ${JSON.stringify(rawPath)}`);
    }
    const isDir = trimmed.endsWith("/");
    const clean = posix.normalize(isDir ? trimmed.slice(0, -1) : trimmed);
    if (clean === "" || clean === "." || clean === ".." || clean.startsWith("../") || clean.includes("/../")) {
        throw new Error(`Tar entry escapes target directory: ${JSON.stringify(rawPath)}`);
    }
    return isDir ? `${clean}/` : clean;
};

export const extractTarGzStream = async (
    source: Readable | ReadableStream<Uint8Array> | WebReadableStream<Uint8Array>,
    targetDir: string,
): Promise<{ readonly files: number; readonly bytes: number }> => {
    const resolvedTarget = resolve(targetDir);
    const targetPrefix = resolvedTarget.endsWith(sep) ? resolvedTarget : `${resolvedTarget}${sep}`;
    await mkdir(resolvedTarget, { recursive: true });

    const nodeReadable = source instanceof Readable
        ? source
        : Readable.fromWeb(source as WebReadableStream<Uint8Array>);
    const gunzip = createGunzip();
    nodeReadable.on("error", (err) => gunzip.destroy(err));
    nodeReadable.pipe(gunzip);

    type TarParseState =
        | { readonly kind: "header"; readonly paxPath: string | null }
        | { readonly kind: "pax"; readonly size: number; readonly padded: number }
        | { readonly kind: "skip"; readonly padded: number }
        | {
            readonly kind: "file";
            readonly handle: Awaited<ReturnType<typeof open>>;
            readonly remainingData: number;
            readonly paddingAfter: number;
        };

    let buffer = Buffer.alloc(0);
    let state: TarParseState = { kind: "header", paxPath: null };

    let files = 0;
    let totalBytes = 0;

    try {
        for await (const rawChunk of gunzip) {
            const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
            buffer = buffer.byteLength === 0 ? chunk : Buffer.concat([buffer, chunk]);

            while (buffer.byteLength > 0) {
                if (state.kind === "header") {
                    if (buffer.byteLength < BLOCK_SIZE) break;
                    const header = buffer.subarray(0, BLOCK_SIZE);
                    buffer = buffer.subarray(BLOCK_SIZE);

                    let allZero = true;
                    for (let i = 0; i < BLOCK_SIZE; i += 1) {
                        if (header[i] !== 0) {
                            allZero = false;
                            break;
                        }
                    }
                    if (allZero) continue;

                    const name = readNullTerminated(header, 0, 100);
                    const prefix = readNullTerminated(header, 345, 155);
                    const size = parseTarOctal(header, 124, 12);
                    const typeflag = header[156] === 0 ? "0" : String.fromCharCode(header[156]);
                    const padded = Math.ceil(size / BLOCK_SIZE) * BLOCK_SIZE;

                    if (typeflag === "x" || typeflag === "g") {
                        state = typeflag === "x"
                            ? { kind: "pax", size, padded }
                            : { kind: "skip", padded };
                        continue;
                    }

                    const rawEntryPath = state.paxPath ?? (prefix.length > 0 ? `${prefix}/${name}` : name);
                    const safeRel = assertSafeRelativeTarPath(rawEntryPath);
                    const destPath = resolve(resolvedTarget, ...safeRel.replace(/\/$/u, "").split("/"));
                    if (destPath !== resolvedTarget && !destPath.startsWith(targetPrefix)) {
                        throw new Error(`Tar entry escapes target directory: ${JSON.stringify(rawEntryPath)}`);
                    }

                    if (typeflag === "5" || safeRel.endsWith("/")) {
                        await mkdir(destPath, { recursive: true });
                        state = padded > 0 ? { kind: "skip", padded } : { kind: "header", paxPath: null };
                        continue;
                    }

                    if (typeflag !== "0") {
                        throw new Error(`Unsupported tar entry type '${typeflag}' for '${safeRel}'.`);
                    }

                    await mkdir(dirname(destPath), { recursive: true });
                    files += 1;
                    if (size === 0) {
                        await writeFile(destPath, Buffer.alloc(0));
                        state = { kind: "header", paxPath: null };
                    } else {
                        const handle = await open(destPath, "w", 0o644);
                        state = {
                            kind: "file",
                            handle,
                            remainingData: size,
                            paddingAfter: padded - size,
                        };
                    }
                    continue;
                }

                if (state.kind === "pax") {
                    if (buffer.byteLength < state.padded) break;
                    const paxPayload = buffer.subarray(0, state.size);
                    buffer = buffer.subarray(state.padded);
                    state = { kind: "header", paxPath: parsePaxPath(paxPayload) };
                    continue;
                }

                if (state.kind === "skip") {
                    if (state.padded === 0) {
                        state = { kind: "header", paxPath: null };
                        continue;
                    }
                    const consume = Math.min(buffer.byteLength, state.padded);
                    buffer = buffer.subarray(consume);
                    const left: number = state.padded - consume;
                    state = left === 0 ? { kind: "header", paxPath: null } : { kind: "skip", padded: left };
                    continue;
                }

                if (state.kind === "file") {
                    const writeLen = Math.min(buffer.byteLength, state.remainingData);
                    if (writeLen > 0) {
                        const slice = buffer.subarray(0, writeLen);
                        buffer = buffer.subarray(writeLen);
                        await state.handle.write(slice);
                        totalBytes += writeLen;
                    }
                    const nextRemaining: number = state.remainingData - writeLen;
                    if (nextRemaining > 0) {
                        state = { ...state, remainingData: nextRemaining };
                        break;
                    }
                    await state.handle.close();
                    state = state.paddingAfter > 0
                        ? { kind: "skip", padded: state.paddingAfter }
                        : { kind: "header", paxPath: null };
                }
            }
        }
    } finally {
        if (state.kind === "file") {
            await state.handle.close().catch(() => undefined);
        }
    }

    if (state.kind !== "header") {
        throw new Error("Truncated tar archive stream.");
    }
    return { files, bytes: totalBytes };
};
