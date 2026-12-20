import type { ParseIssueTransition, ProjectedBinary, ProjectedText, ProjectionCaps } from "@plurnk/plurnk-schemes";
import { isMimetypeInputError, Mimetypes } from "@plurnk/plurnk-mimetypes/runtime";
import type { PlurnkSchemeContext } from "../scheme-types.ts";
import ErrorDetail from "../../sql/ErrorDetail.ts";

// Consumer-owned MIME projection for DB-free sibling schemes. The scheme owns
// acquisition; core owns the configured mimetype readers and therefore the exact
// text the model, FIND, and weights consume.
export default class DbProjectionCaps implements ProjectionCaps {
    readonly #ctx: PlurnkSchemeContext;

    constructor(ctx: PlurnkSchemeContext) {
        this.#ctx = ctx;
    }

    async readable(content: string, mimetype: string): Promise<ProjectedText | null> {
        const mimetypes = this.#ctx.mimetypes;
        if (mimetypes === undefined) throw new Error("projection.readable: mimetype registry is required");
        const projected = await mimetypes.projectReadable({ content, hint: mimetype });
        return projected === null ? null : { ...projected, mimetype: "text/markdown" };
    }

    async binary(chunks: AsyncIterable<Uint8Array>, mimetype: string): Promise<ProjectedBinary> {
        const mimetypes = this.#ctx.mimetypes;
        if (mimetypes === undefined) throw new Error("projection.binary: mimetype registry is required");
        const bytes = await Mimetypes.collectBinary(chunks, mimetype);
        const projected = await mimetypes.projectReadable({ content: bytes, hint: mimetype });
        return {
            bytes,
            readable: projected === null ? null : { ...projected, mimetype: "text/markdown" },
            projectionIdentity: projected?.projectionIdentity ?? await mimetypes.projectionIdentity(mimetype),
        };
    }

    async identity(mimetype: string): Promise<string> {
        const mimetypes = this.#ctx.mimetypes;
        if (mimetypes === undefined) throw new Error("projection.identity: mimetype registry is required");
        return mimetypes.projectionIdentity(mimetype);
    }

    async isBinary(mimetype: string): Promise<boolean> {
        const mimetypes = this.#ctx.mimetypes;
        if (mimetypes === undefined) throw new Error("projection.isBinary: mimetype registry is required");
        return (await mimetypes.classify(mimetype)).binary;
    }

    async parseIssues(content: string, mimetype: string): Promise<number | undefined> {
        try {
            const mimetypes = this.#ctx.mimetypes;
            if (mimetypes === undefined) {
                throw new Error("configured mimetype registry is required");
            }
            const result = await mimetypes.process(
                { content, hint: mimetype },
                { channels: [], parseIssues: true },
            );
            for (const notice of result.notices ?? []) this.#ctx.pushNotice?.(notice);
            if (!result.ok || result.grammarMissing !== undefined) return undefined;
            return result.parseIssues ?? 0;
        } catch (cause) {
            if (isMimetypeInputError(cause)) return 1;
            const detail = ErrorDetail.preview(cause);
            const notice = {
                source: "engine:mimetype",
                kind: "parse_issues_unavailable",
                level: "warn" as const,
                message: `Parser recovery evidence unavailable for ${mimetype}: ${detail}`,
            };
            if (this.#ctx.pushNotice === undefined) {
                console.error(notice.message, cause);
            } else {
                this.#ctx.pushNotice(notice);
            }
            return undefined;
        }
    }

    async validateContent(
        content: string,
        mimetype: string,
        original: string | null = null,
    ): Promise<string | null> {
        if (content.length === 0) return null;
        const mimetypes = this.#ctx.mimetypes;
        if (mimetypes === undefined) return null;
        if (original !== null && original.length > 0 && (await this.validateContent(original, mimetype, null)) !== null) {
            return null;
        }
        try {
            await mimetypes.process({ content, hint: mimetype }, { channels: [] });
            return null;
        } catch (cause) {
            if (isMimetypeInputError(cause)) {
                return ErrorDetail.preview(cause.cause ?? cause);
            }
            return null;
        }
    }

    async parseIssueTransition(
        original: string | null,
        updated: string,
        mimetype: string,
    ): Promise<ParseIssueTransition | undefined> {
        const after = await this.parseIssues(updated, mimetype);
        if (after === undefined) return undefined;
        const before = original === null ? 0 : await this.parseIssues(original, mimetype);
        if (before === undefined || (before === 0 && after === 0)) return undefined;
        return { before, after };
    }
}
