// {§workspace-entries} {§workspace-files} Wire HTTP byte-download MIME resolution.
// Queries installed VM mimetype handlers first (`mimetypes.detect({ path })`), falls back to
// the runtime-neutral media extension taxonomy (`mimetypeForExtension(path)`), and guards
// non-binary candidates against NUL-bearing bytes ({§tokenomics}) without mutating VM
// `entry_channels` storage or collaborative text-editor classifications.
import { mimetypeForExtension } from "@plurnk/plurnk-contracts";
import type { Mimetypes } from "@plurnk/plurnk-mimetypes/runtime";
import { TEXT_PRIMITIVE_MIMETYPE, type ByteSource } from "@plurnk/plurnk-schemes";
import MimetypeBinary from "../content/mimetype-binary.ts";

export const resolveDownloadMimetype = async (args: {
    readonly path: string;
    readonly source: ByteSource | Uint8Array;
    readonly mimetypes: Mimetypes | undefined;
    readonly fallback: string;
}): Promise<{ readonly mimetype: string; readonly binary: boolean }> => {
    const detected = args.mimetypes !== undefined ? await args.mimetypes.detect({ path: args.path }) : null;
    const candidate = detected ?? mimetypeForExtension(args.path) ?? args.fallback;
    if (await MimetypeBinary.isBinaryMimetype(candidate, args.mimetypes)) {
        return { mimetype: candidate, binary: true };
    }
    const probe = args.source instanceof Uint8Array
        ? args.source.subarray(0, 8192)
        : await args.source.read(1, 8192);
    if (probe.includes(0)) {
        return { mimetype: "application/octet-stream", binary: true };
    }
    return { mimetype: candidate, binary: false };
};

export const refineTextEntryDownloadMimetype = async (args: {
    readonly path: string | null | undefined;
    readonly storedMimetype: string;
    readonly bytes: Uint8Array;
    readonly mimetypes: Mimetypes | undefined;
}): Promise<string> => {
    if (args.storedMimetype !== TEXT_PRIMITIVE_MIMETYPE || !args.path) {
        return args.storedMimetype;
    }
    const detected = args.mimetypes !== undefined ? await args.mimetypes.detect({ path: args.path }) : null;
    const candidate = detected ?? mimetypeForExtension(args.path);
    if (candidate === null || candidate === TEXT_PRIMITIVE_MIMETYPE) {
        return args.storedMimetype;
    }
    if (await MimetypeBinary.isBinaryMimetype(candidate, args.mimetypes)) {
        return args.storedMimetype;
    }
    return args.bytes.subarray(0, 8192).includes(0) ? args.storedMimetype : candidate;
};
