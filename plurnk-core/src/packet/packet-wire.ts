// Packet → wire markdown projection. Single source of truth for how the
// Packet's ordered list of sections renders to ChatMessage.content
// strings the LLM receives. Engine imports this for the wire payload; the
// digest tool imports it to write byte-identical <stem>.{system,user}.md
// files. No second implementation, no drift.
//
// Format and omission rules are owned by {§packet}. Section producers
// supply names and typed content; this projection preserves their ordered evidence.

import type { PacketAttachment, RequestPacket } from "./StoredPacket.ts";
import type { ChatContentPart, ChatMessage, UserCachePrefix, WireToolCall } from "@plurnk/plurnk-providers";
import { isRecord, isSafeInteger, type ExteriorActorProfile, type Notice } from "@plurnk/plurnk-contracts";
import type { GitStatus } from "../schemes/git-state.ts";
import LogBody from "../content/LogBody.ts";
import LogEntryProjection from "../content/LogEntryProjection.ts";
import LogVisibility from "../content/LogVisibility.ts";
import type { PacketSectionDraft } from "@plurnk/plurnk-schemes";
import { LineAnchors } from "../content/index.ts";
import ByteView from "../content/byte-view.ts";
import { contentWeight } from "../sql/content-weight.ts";
// {§log-wire-format} — the attachment kinds and their readout weights live in one table.
import { audioWeight, imageWeight, pdfWeight } from "./attachments.ts";
import PacketRowFacts, { type ActionTarget, type RowIdentity, type StatementTx } from "./packet-row-facts.ts";
import PacketBodyFormat, { type RowBody, type VisibleLogBody } from "./packet-body-format.ts";

// One `log_entries` row joined to its loop and turn, as `engine_render_log` yields it.
export interface StoredLogRow {
    id: number | null; loop_seq: number; turn_seq: number; sequence: number;
    origin: string; op: string | null; signal: string | null;
    scheme: string | null; username: string | null; password: string | null;
    hostname: string | null; port: number | null; pathname: string | null;
    query: string | null; fragment: string | null;
    status_rx: number; rx: string; mimetype_rx: string;
    tx: string; mimetype_tx: string; initial_folded: string; folded: string; source: string | null; attrs: string | null;
    producer: string;
    turn_kind?: string;
}

export interface LogEntryView {
    id?: number | null;
    coordinate?: unknown;
    signal?: unknown;
    op?: unknown;
    origin?: unknown;
    status?: unknown;
    target?: ActionTarget | null;
    tx?: StatementTx | string | null;
    mimetype_tx?: unknown;
    rx?: unknown;
    mimetype_rx?: unknown;
    folded?: unknown;
    initial_folded?: unknown;
    source?: unknown;
    attrs?: unknown;
    // {§turn-source-resources}: the producer of the row's turn, which authored an emission row's emission.
    producer?: unknown;
    turnKind?: unknown;
    lineAnchors?: readonly string[];
    lineNumberWidth?: number;
}

// One thing the session holds open ({§child-orientation}): its status or sender, the path the model acts on, and a detail.
export interface OpenWorkPointer {
    readonly status?: number | string;
    readonly path: string;
    readonly origin?: "user";
    readonly source?: string;
    readonly actor?: ExteriorActorProfile;
    readonly detail?: string;
    readonly outputSchema?: string;
}
// {§packet-inject} Rooted workspace membership and optional Git summary rendered under `## Members`.
export interface MembersStatusView {
    readonly members: number;
    readonly rules: number;
    readonly autoAdd: boolean;
    readonly rootNonMembers: {
        readonly files: number;
        readonly dirs: number;
    };
    readonly git: GitStatus | null;
}

// Loose view of a section re-parsed from `turns.packet` JSON (the digest path).
interface SectionView { name?: unknown; slot?: unknown; header?: unknown; content?: unknown; weight?: unknown }
interface Packet { sections?: SectionView[]; assistantReplay?: RequestPacket["assistantReplay"] }
interface ToolSectionMeta { readonly toolCallId: string; readonly isError: boolean }
interface MessageSections { role: ChatMessage["role"]; sections: SectionView[]; toolMeta?: ToolSectionMeta }
type WeighContent = (text: string) => number;

const toolSectionMetaOf = (section: SectionView): ToolSectionMeta | null => {
    if (typeof section.name !== "string") return null;
    if (section.name.startsWith("tool-result/")) {
        return { toolCallId: section.name.slice("tool-result/".length), isError: false };
    }
    if (section.name.startsWith("tool-error/")) {
        return { toolCallId: section.name.slice("tool-error/".length), isError: true };
    }
    return null;
};

const parseAssistantToolCalls = (section: SectionView): WireToolCall[] | null => {
    if (typeof section.name !== "string" || !section.name.startsWith("emission-history/")) return null;
    if (typeof section.content !== "string" || section.content.trim().length === 0) return null;
    const chunks = section.content.split("\n\n");
    const calls: WireToolCall[] = [];
    for (const chunk of chunks) {
        const trimmed = chunk.trim();
        if (!trimmed.startsWith("{")) return null;
        try {
            const parsed: unknown = JSON.parse(trimmed);
            if (!isRecord(parsed) || typeof parsed.id !== "string" || typeof parsed.name !== "string" || !isRecord(parsed.arguments)) {
                return null;
            }
            calls.push({ id: parsed.id, name: parsed.name, arguments: parsed.arguments });
        } catch {
            return null;
        }
    }
    return calls.length > 0 ? calls : null;
};

export interface ReplayedOperation {
    readonly tokens: number;
}

export interface RenderLogOptions {
    readonly acceptedAttachmentKinds?: ReadonlySet<PacketAttachment["kind"]>;
    // {§fs-namespace} Base for project-relative receipt addresses; null is headless.
    readonly projectRoot?: string | null;
    // {§emission-history}: operation weight on its first receipt, zero on subsequent fan-out receipts.
    readonly paired?: ReadonlyMap<string, ReplayedOperation>;
}

interface ReclaimableLogItem {
    readonly path: string;
    readonly tokens: number;
}

export interface RenderedLog {
    readonly content: string;
    // {§packet} — the records `content` joins with one blank line, in order.
    readonly records: readonly string[];
    readonly curationTargets: readonly ReclaimableLogItem[];
    // {§log-wire-format} — native deliveries selected for this request, in row order.
    readonly attachments: readonly PacketAttachment[];
    // Retained unfolded native attachment kinds present in the log prior to route filtering.
    readonly availableAttachmentKinds: readonly PacketAttachment["kind"][];
}

interface RenderedLogRow {
    readonly content: string;
    readonly curationTarget: ReclaimableLogItem | null;
    readonly attachment: PacketAttachment | null;
    readonly availableAttachmentKind: PacketAttachment["kind"] | null;
}

export default class PacketWire {
    // {§packet} Render the sections in `slot` to one ChatMessage.content
    // string. Sections render in list order; empties are omitted (no empty headers on the wire);
    // JSON follows its H2 directly; other content has one blank line (null header is bare),
    // trailing newlines stripped, joined with a blank line.
    static renderSlot(sections: SectionView[], slot: PacketSectionDraft["slot"]): string {
        return sections
            .filter((s) => s.slot === slot)
            .map((s) => PacketWire.renderSection(s))
            .filter((p) => p.length > 0)
            .join("\n\n");
    }

    // One section → its markdown block, trailing newlines stripped. Empty
    // content renders to "" so renderSlot drops it. This is the unit the
    // per-section `weight` is measured over.
    static renderSection(s: SectionView): string {
        if (typeof s.content !== "string" || s.content.length === 0) return "";
        const header = typeof s.header === "string" && s.header.length > 0 ? s.header : null;
        const separator = s.content.startsWith("{") || s.content.startsWith("[") ? "\n" : "\n\n";
        return (header ? `## ${header}${separator}${s.content}` : s.content).replace(/\n+$/, "");
    }

    // {§operation-results} — one-turn observations and log-derived notices rendered as a canonical
    // `Notice[]` JSON array (one schema-projected object per line, omitted completely when empty).
    static renderNotices(notices: readonly Notice[]): string {
        if (notices.length === 0) return "";
        const normalize = (value: unknown): string | undefined => {
            if (typeof value !== "string") return undefined;
            const trimmed = value.replace(/\s+/g, " ").trim();
            return trimmed.length > 0 ? trimmed : undefined;
        };
        const items = notices.map((notice) => {
            const directive = normalize(notice.directive);
            const message = normalize(notice.message);
            const position = notice.position?.type === "content-offset"
                ? { type: "content-offset" as const, line: notice.position.line, column: notice.position.column }
                : notice.position?.type === "log-coordinate"
                    ? {
                        type: "log-coordinate" as const,
                        coordinate: notice.position.coordinate,
                        ...(typeof notice.position.op === "string" && notice.position.op.length > 0 ? { op: notice.position.op } : {}),
                    }
                    : undefined;
            return JSON.stringify({
                level: notice.level,
                kind: typeof notice.kind === "string" && notice.kind.length > 0 ? notice.kind : "notice",
                source: notice.source,
                ...(directive === undefined ? {} : { directive }),
                ...(message === undefined ? {} : { message }),
                ...(position === undefined ? {} : { position }),
            });
        });
        return `[${items.join(",\n")}]`;
    }

    // The Open Work section ({§child-orientation}) — the OPPOSITE of advice: terse `{status, path}`
    // JSON pointers to the live things the session holds open: its
    // unconcluded sessions and its open streams. The model SEES them each turn and reasons for itself
    // (READ / SEND / KILL via the path). Orienting state, never an instruction; every list renders every
    // turn, `[]` when empty ({§child-orientation}).
    static renderOpenWork(
        sessions: readonly OpenWorkPointer[],
        streams: readonly OpenWorkPointer[],
        messages: readonly OpenWorkPointer[] = [],
    ): string {
        // {§message-arrival} {§loop-completion} — live child/correspondent sessions, open streams, and unclosed inbound messages.
        return `{"sessions":${PacketWire.#pointers(sessions)},\n"streams":${PacketWire.#pointers(streams)},\n"messages":${PacketWire.#pointers(messages)}}`;
    }

    static #pointers(rows: readonly OpenWorkPointer[]): string {
        const pointers = rows.map((r) => JSON.stringify({
            ...(r.status === undefined ? {} : { status: r.status }),
            path: r.path,
            ...(typeof r.origin === "string" && r.origin.length > 0 ? { origin: r.origin } : {}),
            ...(typeof r.source === "string" && r.source.length > 0 ? { source: r.source } : {}),
            ...(r.actor === undefined ? {} : { actor: r.actor }),
            ...(typeof r.detail === "string" && r.detail.length > 0 ? { detail: r.detail } : {}),
            ...(typeof r.outputSchema === "string" && r.outputSchema.length > 0 ? { outputSchema: r.outputSchema } : {}),
        }));
        return pointers.length === 0 ? "[]" : `[${pointers.join(",\n")}]`;
    }

    // The members section content: active member/rule counts, autoAdd posture, non-member root inventory, and Git counts JSON. "" when headless or disabled.
    static renderMembers(status: MembersStatusView | null): string {
        if (status === null) return "";
        return JSON.stringify({
            members: status.members,
            rules: status.rules,
            autoAdd: status.autoAdd,
            rootNonMembers: {
                files: status.rootNonMembers.files,
                dirs: status.rootNonMembers.dirs,
            },
            git:
                status.git === null
                    ? null
                    : {
                          branch: status.git.branch,
                          ...(status.git.unborn === true ? { unborn: true } : {}),
                          ahead: status.git.ahead,
                          behind: status.git.behind,
                          staged: status.git.staged,
                          unstaged: status.git.unstaged,
                          untracked: status.git.untracked,
                      },
        });
    }

    // The log section's content: the model's curated rows as Markdown-framed records ({§log-wire-format}).
    // Data only — no prose leads the records (the log carries rules for no one). Empty log → ""
    // (the section is omitted).
    static renderLog(entries: readonly LogEntryView[], weighContent: WeighContent, options: RenderLogOptions = {}): string {
        return PacketWire.renderLogWithAccounting(entries, weighContent, options).content;
    }

    // {§tokenomics} — the wire row and its reclaimable-body accounting come from one render
    // pass; packet assembly never re-parses its text.
    static renderLogWithAccounting(entries: readonly LogEntryView[], weighContent: WeighContent, options: RenderLogOptions = {}): RenderedLog {
        if (entries.length === 0) {
            return { content: "", records: [], curationTargets: [], attachments: [], availableAttachmentKinds: [] };
        }
        const rows = PacketWire.#renderLogEntries(entries, weighContent, options);
        const records = rows.map(({ content }) => content);
        return {
            content: records.join("\n\n"),
            records,
            curationTargets: rows.flatMap(({ curationTarget }) =>
                curationTarget === null ? [] : [curationTarget]),
            attachments: rows.flatMap(({ attachment }) => attachment === null ? [] : [attachment]),
            availableAttachmentKinds: [
                ...new Set(rows.flatMap(({ availableAttachmentKind }) =>
                    availableAttachmentKind === null ? [] : [availableAttachmentKind])),
            ],
        };
    }

    // Read one section's content by name off a packet (Engine's or re-parsed).
    // The legible accessor — consumers name the section they want instead of
    // indexing a fixed shape. Missing section / non-string content → "".
    static sectionContent(packet: Packet, name: string): string {
        return (packet.sections ?? [])
            .filter((section) => PacketWire.#isSection(section, name) && typeof section.content === "string" && section.content.length > 0)
            .map(({ content }) => content).join("\n\n");
    }

    static #isSection(section: SectionView, name: string): boolean {
        return section.name === name || typeof section.name === "string" && section.name.startsWith(`${name}/`);
    }

    // {§packet-assembly}: retained roles and order, not today's section names, define a
    // historical request. Each `tool-result/*` or `tool-error/*` section projects as its own
    // `role: "tool"` message; an absent previous program leaves adjacent user sections together.
    static #messageSections(packet: Packet): MessageSections[] {
        const sections = packet.sections ?? [];
        const messages: MessageSections[] = [{ role: "system", sections: sections.filter(({ slot }) => slot === "system") }];
        for (const section of sections) {
            if (section.slot === "system" || PacketWire.renderSection(section).length === 0) continue;
            if (section.slot !== "user" && section.slot !== "assistant") throw new TypeError("packet section has an invalid message role");
            const toolMeta = section.slot === "user" ? toolSectionMetaOf(section) : null;
            if (toolMeta !== null) {
                messages.push({ role: "tool", sections: [section], toolMeta });
                continue;
            }
            const last = messages.at(-1)!;
            if (last.role === section.slot) last.sections.push(section);
            else messages.push({ role: section.slot, sections: [section] });
        }
        if (messages.length === 1) messages.push({ role: "user", sections: [] });
        return messages;
    }

    static packetToWireMessages(packet: Packet): Array<ChatMessage & { content: string }> {
        return PacketWire.#messageSections(packet).map(({ role, sections, toolMeta }) => {
            const slot: PacketSectionDraft["slot"] = role === "tool" ? "user" : role;
            const content = PacketWire.renderSlot(sections, slot);
            if (role === "tool" && toolMeta !== undefined) {
                return {
                    role: "tool",
                    toolCallId: toolMeta.toolCallId,
                    toolName: "mcp",
                    ...(toolMeta.isError ? { isError: true } : {}),
                    content,
                };
            }
            if (role === "assistant") {
                const turnReplay = sections
                    .map((section) => typeof section.name === "string" ? packet.assistantReplay?.[section.name] : undefined)
                    .find((candidate) => candidate !== undefined);
                const toolCalls = sections.flatMap((section) => {
                    const parsed = parseAssistantToolCalls(section);
                    if (parsed === null) return [];
                    const sigs = typeof section.name === "string"
                        ? packet.assistantReplay?.[section.name]?.toolCallSignatures
                        : undefined;
                    if (sigs === undefined) return parsed;
                    return parsed.map((call) => {
                        const sig = sigs[call.id];
                        return typeof sig === "string" && sig.length > 0
                            ? { ...call, thoughtSignature: sig }
                            : call;
                    });
                });
                const replay = turnReplay === undefined
                    ? undefined
                    : {
                        api: turnReplay.api,
                        provider: turnReplay.provider,
                        model: turnReplay.model,
                        ...(turnReplay.thinking !== undefined && turnReplay.thinking.length > 0 ? { thinking: turnReplay.thinking } : {}),
                        ...(turnReplay.textSignature !== undefined ? { textSignature: turnReplay.textSignature } : {}),
                    };
                if (toolCalls.length > 0) {
                    return {
                        role: "assistant",
                        content,
                        toolCalls,
                        ...(replay === undefined ? {} : { replay }),
                    };
                }
                if (replay !== undefined) {
                    return { role: "assistant", content, replay };
                }
            }
            return { role, content };
        });
    }

    // {§packet-assembly} — durable log boundaries across `user` messages: each replayed turn's
    // pre-emission `log` prefix in historical `user` messages, and the leading `log` prefix before
    // the volatile per-turn status clump (`git`, `budget`, `session`, `work`, `notices`)
    // in the final `user` message.
    static userCachePrefixes(
        packet: RequestPacket,
        accepts: (kind: PacketAttachment["kind"]) => boolean = () => false,
    ): (UserCachePrefix | undefined)[] | undefined {
        const groups = PacketWire.#messageSections(packet);
        const attachments = (packet.attachments ?? []).filter(({ kind }) => accepts(kind));
        if (attachments.length > 0 && attachments.every(({ section }) => section === undefined)) {
            return undefined;
        }
        const sectionPartsCount = (section: SectionView): number => {
            const rendered = PacketWire.renderSection(section);
            return 1 + attachments
                .filter((candidate) => candidate.section === section.name)
                .reduce((acc, candidate) => acc + (rendered === PacketWire.attachmentCaption(candidate) ? 1 : 2), 0);
        };
        const prefixes: (UserCachePrefix | undefined)[] = groups.map((group, index) => {
            if (group.role !== "user" || group.sections.length === 0) return undefined;
            const hasBoundAttachmentsInGroup = attachments.some(({ section }) =>
                section !== undefined && group.sections.some(({ name }) => name === section));
            if (index === groups.length - 1) {
                let leadingLogCount = 0;
                while (leadingLogCount < group.sections.length && PacketWire.#isSection(group.sections[leadingLogCount], "log")) {
                    leadingLogCount += 1;
                }
                const leadingLogSections = group.sections.slice(0, leadingLogCount);
                if (hasBoundAttachmentsInGroup) {
                    const count = leadingLogSections.reduce((sum, section) => sum + sectionPartsCount(section), 0);
                    return { kind: "parts", count };
                }
                return {
                    kind: "chars",
                    length: leadingLogCount === 0 ? 0 : PacketWire.renderSlot(leadingLogSections, "user").length,
                };
            }
            const nextGroup = groups[index + 1];
            const firstAssistantSection = nextGroup?.role === "assistant" ? nextGroup.sections[0]?.name : undefined;
            const emissionCoord = typeof firstAssistantSection === "string" && firstAssistantSection.startsWith("emission-history/")
                ? firstAssistantSection.slice("emission-history/".length)
                : undefined;
            if (emissionCoord === undefined) {
                return undefined;
            }
            const preEmissionSections = group.sections.at(-1)?.name === `log/${emissionCoord}`
                ? group.sections.slice(0, -1)
                : group.sections;
            if (hasBoundAttachmentsInGroup) {
                const count = preEmissionSections.reduce((sum, section) => sum + sectionPartsCount(section), 0);
                return { kind: "parts", count };
            }
            const length = PacketWire.renderSlot(preEmissionSections, "user").length;
            return length > 0 ? { kind: "chars", length } : undefined;
        });
        return prefixes.some((prefix) => prefix !== undefined) ? prefixes : undefined;
    }

    // {§log-wire-format} Orientation precedes telemetry on every receipt.
    static #canonicalJson(obj: Record<string, unknown>): string {
        return JSON.stringify(Object.fromEntries(Object.keys(obj).toSorted().map((key) => [key, obj[key]])));
    }

    // {§message-arrival} — an inbound SEND row: harness-published, the sender's statement as its
    // sent side. {§message-arrival}: a `source` names the actor; absence is the owner.
    static isArrival(e: { readonly op?: unknown; readonly origin?: unknown; readonly attrs?: unknown }): boolean {
        return PacketRowFacts.isArrival(e);
    }

    static #renderLogEntries(entries: readonly LogEntryView[], weighContent: WeighContent, options: RenderLogOptions): RenderedLogRow[] {
        const bodies = entries.map((e) => {
            const op = typeof e.op === "string" && e.op.length > 0 ? e.op : null;
            return LogBody.resolve({
                op,
                attrs: e.attrs,
                tx: e.tx,
                rx: e.rx,
                mimetypeTx: typeof e.mimetype_tx === "string" ? e.mimetype_tx : undefined,
                mimetypeRx: typeof e.mimetype_rx === "string" ? e.mimetype_rx : undefined,
            });
        });
        const visibility = entries.map((entry, index) =>
            PacketBodyFormat.visibleBody(entry, bodies[index]));
        return entries.map((e, index) => {
            const identity = PacketRowFacts.rowIdentity(e, options);
            // Parse rx once — reused for the matcher/items enrichment and the body.
            const parsedRx = typeof e.rx === "string" ? PacketRowFacts.safeParse(e.rx) : e.rx;
            const rx = isRecord(parsedRx) ? parsedRx : null;
            const facts = PacketRowFacts.rowResultFacts(identity, e, rx, bodies[index]);
            const paired = options.paired?.has(String(e.coordinate)) ?? false;
            const projected = paired && bodies[index].provenance === "authored"
                ? { body: "", projectedLineCount: 0, display: "folded" as const }
                : PacketBodyFormat.rowBody(identity, e, bodies[index], visibility[index], facts);
            return PacketWire.#rowAccounting(identity, e, visibility[index], projected, weighContent, options);
        });
    }

    // One stored log row as the renderer sees it: the durable columns decoded once, a transient
    // open row rendered open ({§emission-admission}).
    static entryView(r: StoredLogRow, transientOpenLogEntryId: number | null = null): LogEntryView {
        const parsedTx: unknown = r.mimetype_tx === "application/json" ? JSON.parse(r.tx) : r.tx;
        const tx = isRecord(parsedTx) ? parsedTx : typeof parsedTx === "string" ? parsedTx : null;
        const rx: unknown = r.mimetype_rx === "application/json" ? JSON.parse(r.rx) : r.rx;
        // {§tokenomics} — a READ row's anchors ride with its lines whatever its status: a receipt that
        // carries a prefix carries the prefix's anchors.
        const readResult = LogEntryProjection.op(r) === "read" && isRecord(rx) && typeof rx.content === "string" ? rx : null;
        const rawLineAnchors = readResult !== null && Object.hasOwn(readResult, "lineAnchors") ? readResult.lineAnchors : undefined;
        if (rawLineAnchors !== undefined && !(Array.isArray(rawLineAnchors) && rawLineAnchors.every((anchor): anchor is string => typeof anchor === "string"))) {
            throw new TypeError("A READ result's lineAnchors field must be an array of strings.");
        }
        const lineAnchors: readonly string[] | undefined = rawLineAnchors;
        const rawLineNumberWidth = readResult !== null && Object.hasOwn(readResult, "lineNumberWidth") ? readResult.lineNumberWidth : undefined;
        if (rawLineNumberWidth !== undefined && !LineAnchors.isLineNumberWidth(rawLineNumberWidth)) {
            throw new TypeError("A READ result's lineNumberWidth field must be a valid decimal line width.");
        }
        if ((rawLineAnchors === undefined) !== (rawLineNumberWidth === undefined)) {
            throw new TypeError("A READ result's lineAnchors and lineNumberWidth fields must appear together.");
        }
        return {
            id: r.id,
            coordinate: `${r.loop_seq}/${r.turn_seq}/${r.sequence}`,
            origin: r.origin,
            op: r.op,
            signal: r.signal === null ? null : JSON.parse(r.signal),
            target: {
                scheme: r.scheme,
                username: r.username, password: r.password,
                hostname: r.hostname, port: r.port,
                pathname: r.pathname,
                query: r.query,
                fragment: r.fragment,
            },
            status: r.status_rx,
            rx,
            mimetype_rx: r.mimetype_rx,
            tx,
            mimetype_tx: r.mimetype_tx,
            initial_folded: r.id === transientOpenLogEntryId ? LogVisibility.OPEN : LogVisibility.parse(r.initial_folded),
            folded: LogVisibility.parse(r.folded),
            source: r.source,
            attrs: r.attrs === null ? null : JSON.parse(r.attrs),
            producer: r.producer,
            ...(typeof r.turn_kind === "string" ? { turnKind: r.turn_kind } : {}),
            ...(lineAnchors === undefined ? {} : { lineAnchors }),
            ...(rawLineNumberWidth === undefined ? {} : { lineNumberWidth: rawLineNumberWidth }),
        };
    }

    // {§tokenomics} — the tokens one row would charge the packet, rendered exactly as the log
    // would render it, so the fit test and the gauge agree.
    static rowTokens(view: LogEntryView, weighContent: WeighContent, options: RenderLogOptions = {}): number {
        const [row] = PacketWire.#renderLogEntries([view], weighContent, options);
        if (row === undefined) throw new Error("rowTokens: one view renders one row");
        return row.curationTarget?.tokens ?? 0;
    }

    // {§tokenomics} {§binary-parity} (#1891) — exact converged row tokens for a `[start, end]` hex
    // byte-view slice without materializing `end - start + 1` lines.
    static byteWindowRowTokens(
        view: LogEntryView,
        start: number,
        end: number,
        weighContent: WeighContent,
        options: RenderLogOptions = {},
    ): number {
        if (weighContent !== contentWeight) {
            throw new TypeError("PacketWire.byteWindowRowTokens requires the canonical contentWeight ruler.");
        }
        const op = typeof view.op === "string" && view.op.length > 0 ? view.op : null;
        const body = LogBody.resolve({
            op,
            attrs: view.attrs,
            tx: view.tx,
            rx: view.rx,
            mimetypeTx: typeof view.mimetype_tx === "string" ? view.mimetype_tx : undefined,
            mimetypeRx: typeof view.mimetype_rx === "string" ? view.mimetype_rx : undefined,
        });
        const bodyVisibility = PacketBodyFormat.visibleBody(view, body);
        const identity = PacketRowFacts.rowIdentity(view, options);
        const parsedRx = typeof view.rx === "string" ? PacketRowFacts.safeParse(view.rx) : view.rx;
        const rx = isRecord(parsedRx) ? parsedRx : null;
        PacketRowFacts.rowResultFacts(identity, view, rx, body);
        const { meta, coordinate, path, target } = identity;
        const nativeCandidate = op === "read" && typeof view.status === "number" && view.status >= 200 && view.status < 300
            ? PacketWire.#attachmentOf(view.rx, view.target, coordinate, target) : null;
        const native = nativeCandidate !== null && (options.acceptedAttachmentKinds?.has(nativeCandidate.kind) ?? true)
            ? nativeCandidate : null;
        const unfit = PacketRowFacts.attrsOf(view).unfit;
        if (unfit !== null && typeof unfit === "object") meta.size = unfit;
        const unfolded = !(bodyVisibility.totalLines > 0 && bodyVisibility.fullyFolded);
        const part = unfolded ? native : null;
        const bodyChars = unfolded ? ByteView.renderedHexBodyChars(start, end) : 0;
        if (part !== null) meta.tokensAttachment = part.weight;
        else delete meta.tokensAttachment;
        const renderHead = (tokens: number): string => {
            const lines = [`### ${path}${identity.description === null ? "" : ` ${identity.description}`} · ${tokens}`];
            if (Object.keys(meta).length > 0) lines.push(PacketWire.#canonicalJson(meta));
            return lines.join("\n");
        };
        let tokens = 0;
        for (let pass = 0; pass < 8; pass += 1) {
            const headChars = renderHead(tokens).length;
            const totalChars = bodyChars > 0 ? headChars + 1 + bodyChars : headChars;
            const next = Math.ceil(totalChars / 2) + (part?.weight ?? 0) + (options.paired?.get(String(view.coordinate))?.tokens ?? 0);
            if (next === tokens) return tokens;
            tokens = next;
        }
        throw new Error("packet log row accounting did not converge");
    }

    // The row's native attachment, a landed-unfit arrival's size, and the accounting field that
    // participates in the row it measures: iterate until its decimal width and therefore the
    // rendered row's curation weight are stable. {§log-wire-format}
    static #rowAccounting(
        identity: RowIdentity,
        e: LogEntryView,
        bodyVisibility: VisibleLogBody,
        projected: RowBody,
        weighContent: WeighContent,
        options: RenderLogOptions,
    ): RenderedLogRow {
        const { meta, op, coordinate, path, target } = identity;
        const { body, display } = projected;
        const nativeCandidate = op === "read" && typeof e.status === "number" && e.status >= 200 && e.status < 300
            ? PacketWire.#attachmentOf(e.rx, e.target, coordinate, target) : null;
        const native = nativeCandidate !== null && (options.acceptedAttachmentKinds?.has(nativeCandidate.kind) ?? true)
            ? nativeCandidate : null;
        // {§tokenomics} — an arrival that did not fit landed folded with its size beside it: the lines
        // and tokens of the body the model can READ at this row's address.
        const unfit = PacketRowFacts.attrsOf(e).unfit;
        if (unfit !== null && typeof unfit === "object") meta.size = unfit;
        // {§log-wire-format}: retained native content shares the row's curation lifetime.
        const unfolded = !(bodyVisibility.totalLines > 0 && bodyVisibility.fullyFolded);
        const availableAttachmentKind = unfolded && nativeCandidate !== null ? nativeCandidate.kind : null;
        const attachment = unfolded ? native : null;
        // {§log-wire-format}: one descriptive heading, the facts, the body.
        const render = (open: boolean, tokens: number): string => {
            const lines = [`### ${path}${identity.description === null ? "" : ` ${identity.description}`} · ${tokens}`];
            if (Object.keys(meta).length > 0) lines.push(PacketWire.#canonicalJson(meta));
            if (open) lines.push(body);
            return lines.join("\n");
        };
        const converge = (open: boolean, part: PacketAttachment | null): { content: string; tokens: number } => {
            if (part !== null) meta.tokensAttachment = part.weight;
            else delete meta.tokensAttachment;
            let tokens = 0;
            for (let pass = 0; pass < 8; pass += 1) {
                const next = weighContent(render(open, tokens)) + (part?.weight ?? 0) + (options.paired?.get(String(e.coordinate))?.tokens ?? 0);
                if (next === tokens) return { content: render(open, tokens), tokens };
                tokens = next;
            }
            throw new Error("packet log row accounting did not converge");
        };
        const rendered = converge(display === "open", attachment);
        return { content: rendered.content, curationTarget: { path, tokens: rendered.tokens }, attachment, availableAttachmentKind };
    }

    static #attachmentOf(
        rx: unknown,
        target: ActionTarget | null | undefined,
        coordinate: string | null,
        path: string | null,
    ): PacketAttachment | null {
        if (!isRecord(rx) || typeof rx.nativeContentHash !== "string") return null;
        const contentHash = rx.nativeContentHash;
        const pathname = typeof target?.pathname === "string" && target.pathname.length > 0
            ? target.pathname
            : typeof target?.raw === "string" ? target.raw : null;
        if (pathname === null || coordinate === null || path === null) return null;
        const scheme = target?.scheme ?? "file";
        const image = rx.image;
        if (isRecord(image) && typeof image.mimetype === "string" && isSafeInteger(image.width) && isSafeInteger(image.height)) {
            const { width, height } = image;
            return { contentHash, coordinate, path, scheme, pathname, mimetype: image.mimetype, kind: "image", width, height, weight: imageWeight(width, height) };
        }
        const document = rx.document;
        if (isRecord(document) && typeof document.mimetype === "string" && isSafeInteger(document.bytes)) {
            const pages = isSafeInteger(document.pages) ? document.pages : null;
            return {
                contentHash, coordinate, path, scheme, pathname, mimetype: document.mimetype, kind: "pdf",
                ...(pages === null ? {} : { pages }),
                weight: pdfWeight(pages, document.bytes),
            };
        }
        const audio = rx.audio;
        if (isRecord(audio) && typeof audio.mimetype === "string" && isSafeInteger(audio.bytes)) {
            const duration = typeof audio.duration === "number" && Number.isFinite(audio.duration) && audio.duration >= 0 ? audio.duration : null;
            return {
                contentHash, coordinate, path, scheme, pathname, mimetype: audio.mimetype, kind: "audio",
                ...(duration === null ? {} : { duration }),
                weight: audioWeight(duration, audio.bytes),
            };
        }
        return null;
    }

    // {§log-wire-format} — project retained native parts at their recorded user boundaries.
    static async wireMessages(
        packet: RequestPacket,
        bytesOf: (attachment: PacketAttachment) => Promise<Uint8Array>,
        accepts: (kind: PacketAttachment["kind"]) => boolean = () => true,
    ): Promise<ChatMessage[]> {
        const messages: ChatMessage[] = PacketWire.packetToWireMessages(packet);
        const attachments = (packet.attachments ?? []).filter(({ kind }) => accepts(kind));
        if (attachments.length === 0) return messages;
        const groups = PacketWire.#messageSections(packet);
        // {§log-wire-format}: current packets bind each native part to the section
        // ending at its READ. Preserve the recorded placement of older, unbound packets below.
        if (attachments.some(({ section }) => section !== undefined)) {
            for (const attachment of attachments) {
                if (attachment.section === undefined || !groups.some(({ role, sections }) => role === "user" && sections.some(({ name }) => name === attachment.section))) {
                    throw new Error("native packet attachment requires its recorded user section");
                }
            }
            return Promise.all(groups.map(async ({ role, sections }, index) => {
                if (!sections.some(({ name }) => attachments.some(({ section }) => section === name))) return messages[index];
                const parts: ChatContentPart[] = [];
                for (const [at, section] of sections.entries()) {
                    const rendered = PacketWire.renderSection(section);
                    parts.push({ type: "text", text: `${at === 0 ? "" : "\n\n"}${rendered}` });
                    for (const attachment of attachments.filter((candidate) => candidate.section === section.name)) {
                        const caption = PacketWire.attachmentCaption(attachment);
                        if (rendered !== caption) {
                            parts.push({ type: "text", text: `\n\n${caption}` });
                        }
                        parts.push({ type: "file", data: await bytesOf(attachment), mediaType: attachment.mimetype });
                    }
                }
                return { role, content: parts };
            }));
        }
        const logIndex = groups.findIndex(({ role, sections }) => role === "user" && sections.some(({ name }) => name === "log"));
        const index = logIndex < 0 ? groups.findIndex(({ role }) => role === "user") : logIndex;
        if (index < 0) throw new Error("native packet attachments require a user message");
        // {§log-wire-format}: native evidence belongs to the log's message. A retained
        // packet may also hold its previous program in that message; keep its recorded tail.
        const preceding = groups[index].sections.filter(({ name }) => name !== "emission-history");
        const previous = groups[index].sections.find(({ name }) => name === "emission-history");
        const parts: ChatContentPart[] = [{ type: "text", text: PacketWire.renderSlot(preceding, "user") }];
        for (const attachment of attachments) {
            const bytes = await bytesOf(attachment);
            parts.push({ type: "text", text: PacketWire.attachmentCaption(attachment) });
            parts.push({ type: "file", data: bytes, mediaType: attachment.mimetype });
        }
        const tail = previous === undefined ? "" : PacketWire.renderSection(previous);
        if (tail.length > 0) parts.push({ type: "text", text: `\n\n${tail}` });
        return messages.map((message, at) => at === index ? { role: "user", content: parts } : message);
    }

    // {§log-wire-format} — the part's identity: a native part on the user turn otherwise reads as
    // an arrival, and the model cannot tell that the read row is what keeps it in the packet.
    static attachmentCaption(attachment: PacketAttachment): string {
        const facts = [attachment.mimetype];
        if (attachment.width !== undefined && attachment.height !== undefined) facts.push(`${attachment.width}×${attachment.height} px`);
        if (attachment.pages !== undefined) facts.push(`${attachment.pages} pages`);
        if (attachment.duration !== undefined) facts.push(`${attachment.duration} s`);
        return `log:///${attachment.coordinate}/read (${attachment.path}) (${facts.join(", ")}): the bytes of that read row, retained until it is killed. Not a new arrival.`;
    }
}
