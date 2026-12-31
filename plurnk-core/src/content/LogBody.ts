import { TurnDisposition, isExecutionOp, isRecord, isSafeInteger } from "@plurnk/plurnk-contracts";
import {
    assertEditReceipt,
    assertResourceEffects,
    type EditReceipt,
} from "./edit-receipt.ts";
import { TextCoordinates } from "@plurnk/plurnk-mimetypes/runtime";
import LogVisibility, { type LogFoldRanges } from "./LogVisibility.ts";
import LineSelection from "./line-selection.ts";
import ByteView from "./byte-view.ts";

export interface LogBodyRow {
    readonly op: string | null;
    readonly attrs?: unknown;
    readonly tx: unknown;
    readonly rx: unknown;
    readonly mimetypeTx?: string;
    readonly mimetypeRx?: string;
}

export interface ResolvedLogBody {
    readonly provenance: "authored" | "returned";
    readonly content: string;
    readonly mimetype: string;
    readonly startLine: number | null;
    readonly lineOrdinals?: readonly number[];
}

export type ActionlessLogKind = "emissionAttempt";

const EMPTY_BODY: ResolvedLogBody = Object.freeze({
    provenance: "returned",
    content: "",
    mimetype: "text/plain",
    startLine: 1,
});

// The durable log row has one canonical body regardless of how it is consumed.
// Packet, retrieval, and search apply their visibility selection to it.
// Storage envelopes and tx/rx placement
// are persistence details and must not change what the row means.
export default class LogBody {
    static readable(row: LogBodyRow, trimmed: LogFoldRanges): ResolvedLogBody & { lineOrdinals: readonly number[]; totalLines: number; partial: boolean } {
        const body = LogBody.resolve(row);
        const totalLines = TextCoordinates.lineCount(body.content);
        const ordinals = LogVisibility.visibleLineOrdinals(trimmed, totalLines);
        const partial = ordinals.length < totalLines || (row.op === "read" && LogBody.#isPartialRead(
            LogBody.#decode(row.rx, row.mimetypeRx),
            LogBody.#decode(row.tx, row.mimetypeTx),
        ));
        return { ...body, content: LineSelection.retain(body.content, ordinals).content, lineOrdinals: ordinals, totalLines, partial };
    }

    static #isPartialRead(rx: unknown, tx: unknown): boolean {
        if (isRecord(tx) && tx.matcher !== null && tx.matcher !== undefined) return true;
        if (!isRecord(rx) || typeof rx.content !== "string") return false;
        if (typeof rx.startLine === "number" && rx.startLine > 1) return true;
        if (isRecord(rx.region)) return true;
        if (Array.isArray(rx.matches)) return true;
        if (Array.isArray(rx.lineOrdinals)) {
            const lineCount = TextCoordinates.lineCount(rx.content);
            if (rx.lineOrdinals.length !== lineCount) return true;
            if (rx.lineOrdinals.some((ord, idx) => ord !== idx + 1)) return true;
        }
        if (isRecord(rx.range)) {
            if (rx.range.truncated === true) return true;
            const total = typeof rx.range.total === "number" ? rx.range.total : null;
            if (total !== null && total > 0) {
                if (Array.isArray(rx.range.returned) && rx.range.returned.length >= 2) {
                    if (rx.range.returned[0] !== 1 || Number(rx.range.returned[1]) < total) return true;
                } else if (Array.isArray(rx.range.requested) && rx.range.requested.length >= 2) {
                    if (rx.range.requested[0] !== 1 || (Number(rx.range.requested[1]) >= 0 && Number(rx.range.requested[1]) < total)) return true;
                }
                if ((rx.range.unit === undefined || rx.range.unit === "line" || rx.range.unit === "lines")
                    && TextCoordinates.lineCount(rx.content) < total) {
                    return true;
                }
            }
        }
        return false;
    }

    static weight(row: LogBodyRow, weighContent: (text: string) => number): number {
        const { content } = LogBody.resolve(row);
        return content.length === 0 ? 0 : weighContent(content);
    }

    static #decode(value: unknown, mimetype: string | undefined): unknown {
        if (typeof value !== "string" || mimetype !== "application/json") return value;
        try {
            return JSON.parse(value) as unknown;
        } catch {
            return value;
        }
    }

    static #contentBody(body: unknown, fallbackMimetype: string | undefined): ResolvedLogBody | null {
        if (!isRecord(body) || typeof body.content !== "string") return null;
        const lineOrdinals = LogBody.#lineOrdinals(body.lineOrdinals, body.content);
        return {
            provenance: "returned",
            content: body.content,
            mimetype: body.projection === ByteView.PROJECTION ? "text/plain"
                : typeof body.mimetype === "string" ? body.mimetype : (fallbackMimetype ?? "text/plain"),
            startLine: body.startLine === null ? null : (typeof body.startLine === "number" ? body.startLine : 1),
            ...(lineOrdinals === undefined ? {} : { lineOrdinals }),
        };
    }

    // A sparse receipt's ordinals: one increasing source ordinal per body line, or none at all.
    static #lineOrdinals(value: unknown, content: string): number[] | undefined {
        if (value === undefined) return undefined;
        if (!Array.isArray(value) || value.length !== TextCoordinates.lineCount(content)
            || !value.every((line, index): line is number => isSafeInteger(line) && line >= 1 && (index === 0 || line > value[index - 1]))) {
            throw new TypeError("A sparse receipt requires one increasing source ordinal per body line.");
        }
        return value;
    }

    static #receiptBody(receipts: readonly EditReceipt[]): ResolvedLogBody {
        // {§edit-result-receipt-projection} — the canonical row body is the bounded landed
        // context, not the authored mutation text: each distinct boundary context once, one after
        // another. Every line of it carries its coordinate, so no blank line may separate them.
        if (receipts.length === 0) return EMPTY_BODY;
        const contexts = new Set(receipts
            .map((receipt) => "effect" in receipt
                ? receipt.effect.context
                : receipt.replacement?.context ?? "")
            .filter((context) => context.length > 0));
        return {
            provenance: "returned",
            content: [...contexts].join("\n"),
            mimetype: "text/plain",
            startLine: null,
        };
    }

    static actionlessKind(row: Pick<LogBodyRow, "op" | "attrs">): ActionlessLogKind | null {
        if (row.op !== null) return null;
        const attrs = typeof row.attrs === "string"
            ? LogBody.#decode(row.attrs, "application/json")
            : row.attrs;
        const kind = attrs !== null && typeof attrs === "object"
            ? (attrs as { kind?: unknown }).kind
            : undefined;
        if (kind !== "emissionAttempt") {
            throw new TypeError("An actionless log body must carry attrs.kind=emissionAttempt.");
        }
        return kind;
    }

    static resolve(row: LogBodyRow): ResolvedLogBody {
        const attrs = typeof row.attrs === "string"
            ? LogBody.#decode(row.attrs, "application/json")
            : row.attrs;
        const tx = LogBody.#decode(row.tx, row.mimetypeTx);
        const rx = LogBody.#decode(row.rx, row.mimetypeRx);
        const contentBody = LogBody.#contentBody(rx, row.mimetypeRx);

        if (row.op === null) {
            LogBody.actionlessKind({ op: row.op, attrs });
            return { ...(contentBody ?? EMPTY_BODY), provenance: "authored" };
        }

        if (row.op === "read" || row.op === "find" || row.op === "bare") {
            return contentBody ?? EMPTY_BODY;
        }

        // Historical reply receipts remain readable after their former operation is retired.
        const reply = isRecord(rx) && Array.isArray(rx.repliedTo);
        if (row.op === "edit" || row.op === "kill" && !reply) {
            if (isRecord(rx)) {
                const result = rx;
                if (Object.hasOwn(result, "receipt")) {
                    // {§edit-pattern} — a pattern batch keeps the first landed span as its receipt
                    // and the last as `last`; the row shows both boundaries.
                    const last = result.last;
                    const receipt = assertEditReceipt(result.receipt);
                    return LogBody.#receiptBody([
                        receipt,
                        ...(last !== undefined && last !== null ? [assertEditReceipt({ ...receipt, effect: last })] : []),
                    ]);
                }
                if (row.op === "edit" && typeof result.span === "string") {
                    return {
                        provenance: "returned",
                        content: result.span,
                        mimetype: "text/plain",
                        startLine: null,
                    };
                }
            }
            return EMPTY_BODY;
        }

        if (row.op === "copy" || row.op === "move") {
            if (isRecord(rx)) {
                const result = rx;
                if (Object.hasOwn(result, "effects")) {
                    const receipts = assertResourceEffects(result.effects)
                        .flatMap(({ receipt }) => receipt === undefined ? [] : [receipt]);
                    return LogBody.#receiptBody(receipts);
                }
            }
            return EMPTY_BODY;
        }

        if (isExecutionOp(row.op) && tx !== null && typeof tx === "object") {
            const body = (tx as { body?: unknown }).body;
            if (typeof body === "string") {
                return {
                    provenance: "authored",
                    content: body,
                    mimetype: "text/plain",
                    startLine: 1,
                };
            }
        }

        if (row.op !== null && (TurnDisposition.isOp(row.op) || row.op === "note")) {
            const body = tx !== null && typeof tx === "object"
                ? (tx as { body?: unknown }).body
                : undefined;
            if (body !== null && typeof body !== "string") throw new TypeError(`A durable ${row.op} row carries a non-text body.`);
            return {
                provenance: "authored",
                content: body ?? "",
                mimetype: "text/plain",
                startLine: 1,
            };
        }

        if (row.op === "send" || row.op === "done" || row.op === "fail" || row.op === "kill" || row.op === "work" || row.op === "fork") {
            if (tx !== null && typeof tx === "object") {
                const body = (tx as { body?: unknown }).body;
                const content = typeof body === "string"
                    ? body
                    : isRecord(body) && typeof body.raw === "string"
                        ? body.raw
                        : "";
                if (content.length > 0) {
                    return {
                        provenance: "authored",
                        content,
                        mimetype: "text/plain",
                        startLine: 1,
                    };
                }
            }
            if ((row.op === "send" || row.op === "done" || row.op === "fail") && typeof rx === "string" && rx.length > 0) {
                return {
                    provenance: "returned",
                    content: rx,
                    mimetype: row.mimetypeRx ?? "text/plain",
                    startLine: 1,
                };
            }
        }

        if (row.op === "error" && rx !== null && typeof rx === "object") {
            const message = (rx as { message?: unknown }).message;
            if (typeof message === "string" && message.length > 0) {
                return {
                    provenance: "returned",
                    content: message,
                    mimetype: "text/plain",
                    startLine: 1,
                };
            }
        }

        // Extension rows use the same durable result/statement envelopes as
        // built-in operations. Keep the fallback structural so a new producer
        // cannot require a packet-renderer branch merely to expose its body.
        if (contentBody !== null) return contentBody;
        if (tx !== null && typeof tx === "object") {
            const body = (tx as { body?: unknown }).body;
            if (typeof body === "string" && body.length > 0) {
                return {
                    provenance: "authored",
                    content: body,
                    mimetype: row.mimetypeTx ?? "text/plain",
                    startLine: 1,
                };
            }
        }

        return EMPTY_BODY;
    }
}
