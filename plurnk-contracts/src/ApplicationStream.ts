import { isRecord } from "./guards.ts";
import type { ClientEntryChannel } from "./types.generated.ts";

/** {§methods} A stream the session holds open: what it is, the operation that opened it, and
 *  the state of each of its channels. Identity and coordinates are named as `stream/event` names them. */
export interface ApplicationStream {
    readonly entryId: number;
    /** The initiating Session ({§subscriptions}). */
    readonly sessionId: number;
    /** The canonical resource URI ({§execution-output-identity}). */
    readonly target: string;
    /** ISO-8601 UTC timestamp when the subscription opened ({§subscriptions}). */
    readonly openedAt?: string;
    /** The causal log item, when the stream began in a turn. */
    readonly op?: string;
    readonly aside?: string;
    readonly loopSeq?: number;
    readonly turnSeq?: number;
    readonly sequence?: number;
    /** Every channel of the stream's entry, written or not, by name. */
    readonly channels: readonly ApplicationStreamChannel[];
}

export interface ApplicationStreamChannel {
    readonly channel: string;
    readonly state: ClientEntryChannel["state"];
    readonly mimetype: string;
}

export interface ExecutionChannelSummary {
    readonly stdout?: string;
    readonly stderr?: string;
    readonly content?: string;
    readonly errored: boolean;
}

/** {§execution-output-identity} Resolve the canonical `exec:///` or `attrs.stream` target URI for a
 *  dispatched statement from its operation result and recorded log entry attributes. */
export const resolveExecutionStreamTarget = (
    statement: { readonly op?: string | undefined; readonly runtime?: string | undefined } | undefined,
    opResult?: Readonly<Record<string, unknown>>,
    logRow?: { readonly attrs?: unknown },
): string | null => {
    const mergedAttrs: Record<string, unknown> = {
        ...(opResult !== undefined && isRecord(opResult.attrs) ? opResult.attrs : {}),
        ...(logRow !== undefined && isRecord(logRow.attrs) ? logRow.attrs : {}),
    };
    if (typeof mergedAttrs.stream === "string" && mergedAttrs.stream.length > 0) {
        return mergedAttrs.stream;
    }
    if (
        typeof statement?.runtime === "string" &&
        statement.runtime.length > 0 &&
        typeof mergedAttrs.pathname === "string" &&
        mergedAttrs.pathname.length > 0
    ) {
        return mergedAttrs.pathname.startsWith("/")
            ? `exec://${mergedAttrs.pathname}`
            : `exec:///${statement.runtime}/${mergedAttrs.pathname}`;
    }
    return null;
};

/** {§execution-output-identity} Summarize settled entry channels (`results`/`result`, `stdout`/`stderr`,
 *  or arbitrary named channels) into combined output text and channel error status. */
export const summarizeExecutionChannels = (
    channels:
        | Readonly<
              Record<
                  string,
                  ClientEntryChannel | { readonly content: string; readonly state: ClientEntryChannel["state"] }
              >
          >
        | undefined,
): ExecutionChannelSummary => {
    if (channels === undefined) {
        return { errored: false };
    }
    const resultChannel = channels.results ?? channels.result;
    if (resultChannel !== undefined) {
        return {
            content: resultChannel.content,
            errored: resultChannel.state === "errored",
        };
    }
    if ("stdout" in channels || "stderr" in channels) {
        const stdout = channels.stdout?.content ?? "";
        const stderr = channels.stderr?.content ?? "";
        const content =
            stdout.length > 0 && stderr.length > 0
                ? stdout.endsWith("\n")
                    ? `${stdout}${stderr}`
                    : `${stdout}\n${stderr}`
                : stdout || stderr;
        return {
            stdout,
            stderr,
            content,
            errored: channels.stdout?.state === "errored" || channels.stderr?.state === "errored",
        };
    }
    const parts: string[] = [];
    let errored = false;
    for (const ch of Object.values(channels)) {
        if (ch.content.length > 0) parts.push(ch.content);
        if (ch.state === "errored") errored = true;
    }
    return {
        ...(parts.length > 0 ? { content: parts.join("\n") } : {}),
        errored,
    };
};
