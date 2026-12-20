import { type FindStatement, type ParsedPath, type UrlPath } from "@plurnk/plurnk-contracts";
import type { SchemeManifest } from "@plurnk/plurnk-schemes";
import { CoreSchemeAdapterBase, type CoreRepresentationProvider, type CoreRepresentationResolution, type CoreSchemeCallContext } from "./CoreSchemeServices.ts";
import Results from "../sql/results.ts";
import type { Db } from "../sql/Db.ts";
import { contentWeight } from "../sql/content-weight.ts";
import { TextCoordinates } from "@plurnk/plurnk-mimetypes/runtime";
import Matcher, { type CandidateMatch } from "../content/matcher.ts";
import EntryFts from "../content/_entry-fts.ts";
import TerminalResult from "../session/TerminalResult.ts";
import { loopOutcome } from "../session/LoopOutcome.ts";
import EntryGraph from "../content/_entry-graph.ts";
import { emptyFindFields, projectFindResult, type FindResult, type FindProjectionResource } from "./_entry-find.ts";
import { pathScope, pathScopeMatches, pathFolderSummaries } from "./_path-scope.ts";
import { resolveSearchCandidates } from "../content/_search-candidate.ts";
import { renderAddress } from "../sql/plurnk-uri.ts";

type Source = { authority: string; pathname: string; content: string; deep_hash: string | null };

// {§turn-source-resources}: immutable, session-qualified history within a workspace.
export default class TurnSource extends CoreSchemeAdapterBase implements CoreRepresentationProvider {
    readonly manifest: SchemeManifest;
    readonly #kind: "ops" | "reasoning" | "note";
    readonly #mimetype: string;

    static manifestFor(kind: "ops" | "reasoning" | "note"): SchemeManifest {
        return {
            name: kind,
            authority: "resource",
            channels: kind === "ops" ? { body: "text/vnd.plurnk", json: "application/json" } : { body: "text/plain" },
            defaultChannel: "body", category: "logging", writableBy: [], volatile: false, modelVisible: true,
            folderScopes: true, textEditScopes: true,
        };
    }

    constructor(kind: "ops" | "reasoning" | "note") {
        super();
        this.#kind = kind;
        this.#mimetype = kind === "ops" ? "text/vnd.plurnk" : "text/plain";
        this.manifest = TurnSource.manifestFor(kind);
    }

    #failure(status: number, code: string, detail: string) {
        return Results.failure(`scheme:${this.#kind}`, code, status, detail, { content: null, mimetype: null, channel: null });
    }

    #named(target: ParsedPath | null): target is UrlPath & { hostname: string } {
        return target?.kind === "url" && target.hostname !== null && target.hostname.length > 0
            && [target.username, target.password, target.port, target.query].every((value) => value === null);
    }

    async resolveCoreRepresentation(target: ParsedPath | null, context: CoreSchemeCallContext): Promise<CoreRepresentationResolution> {
        const { db, workspaceId } = this.coreContext(context);
        const pathname = target?.kind === "url" ? target.pathname : target?.raw;
        const loop = this.#kind === "ops" ? /^\/(\d+)\/?$/.exec(pathname ?? "") : null;
        if (loop !== null && this.#named(target)) return await this.#answer(target, Number(loop[1]), db, workspaceId);
        const coordinate = (this.#kind === "note" ? /^\/(\d+)\/(\d+)\/(\d+)\/?$/ : /^\/(\d+)\/(\d+)\/?$/).exec(pathname ?? "");
        if (!this.#named(target) || coordinate === null) return { result: this.#failure(
            400, "coordinate-malformed", `Expected ${this.#kind}://<session>/<loop>/<turn>${this.#kind === "note" ? "/<item>" : ""}, without userinfo, a port, or a query.`,
        ) };
        const row = await db.turn_source_read.get<{ content: string | null; payloads_purged_at: string | null }>({
            workspace_id: workspaceId, session_name: target.hostname,
            loop_seq: Number(coordinate[1]), turn_seq: Number(coordinate[2]), kind: this.#kind,
            sequence: Number(coordinate[3] ?? 0),
        });
        if (row === undefined) return { result: this.#failure(404, "entry-not-found", `No ${this.#kind} source exists at ${target.raw}.`) };
        if (row.payloads_purged_at !== null) {
            return {
                result: Results.failure(
                    `scheme:${this.#kind}`,
                    "payload-purged",
                    410,
                    `Turn source ${target.raw} was purged after its turn was retired.`,
                    {},
                    { target: target.raw, purgedAt: row.payloads_purged_at, retryable: false },
                ),
            };
        }
        // An existing turn without a source of this kind is empty, not missing: the coordinate is
        // real, the provider simply returned nothing there.
        return {
            identity: renderAddress({ scheme: this.#kind, authority: target.hostname, pathname: `/${coordinate.slice(1).join("/")}` }),
            representation: { channels: { body: { content: row.content ?? "", mimetype: this.#mimetype, state: "static" } } },
        };
    }

    // {§message-completion} ops://<session>/<loop> is what the loop said: the latest reply to the message
    // that started it. Still running without one is 425; ended without one is the loop's outcome.
    async #answer(target: UrlPath & { hostname: string }, loopSeq: number, db: Db, workspaceId: number): Promise<CoreRepresentationResolution> {
        if (!Number.isSafeInteger(loopSeq) || loopSeq < 1) {
            return { result: this.#failure(400, "coordinate-malformed", "A loop coordinate is a positive safe-integer sequence.") };
        }
        const outcome = await loopOutcome(db, workspaceId, target.hostname, loopSeq);
        if (outcome === null) return { result: this.#failure(404, "entry-not-found", `No loop exists at ${target.raw}.`) };
        // A running loop refuses; every settled outcome — an answer or a failure — is a representation,
        // so the reader sees what the loop said or how it broke, with its own status ({§message-completion}).
        if (outcome.result.status === 425) return { result: outcome.result };
        return {
            identity: outcome.resource,
            representation: TerminalResult.representation(outcome.result, outcome.resource, outcome.terminatedBy),
        };
    }

    async find(statement: FindStatement, context: CoreSchemeCallContext): Promise<FindResult> {
        const core = this.coreContext(context);
        const { db, workspaceId, mimetypes } = core;
        if (mimetypes === undefined) throw new Error("TurnSource.find requires mimetypes.");
        const target = statement.target;
        const failed = (status: number, code: string, detail: string): FindResult => ({ ...this.#failure(status, code, detail), ...emptyFindFields() });
        if (!this.#named(target)) return failed(400, "coordinate-malformed", `Expected ${this.#kind}://<session>/ with loop/turn coordinates or a path pattern, without userinfo, a port, or a query.`);
        const pathname = target.pathname;
        const authorityScope = pathScope(target.hostname, false);
        // {§message-completion}: `ops://<session>/<loop>` is both a folder of that loop's emissions and the
        // loop's own answer, so a loop coordinate selects the turns beneath it and the answer itself.
        const loopItself = this.#kind === "ops" && /^\/\d+$/.test(pathname) ? pathname : null;
        const scope = pathScope(loopItself !== null ? `${pathname}/` : pathname, true);
        // SQL receives only the literal prefix and returns a safe superset. The
        // path matcher owns the shell-glob truth below: unlike SQLite GLOB, `*`
        // cannot cross `/`, while `**` can. A declared folder scope remains a
        // recursive prefix independent of glob syntax. {§find}
        const load = async (scopePrefix: string | null) => (await db.turn_source_candidates.all<Source>({
            workspace_id: workspaceId,
            authority: authorityScope.kind === "exact" ? authorityScope.pathname : null,
            kind: this.#kind,
            scope_prefix: scopePrefix,
        })).filter((row) => authorityScope.kind !== "glob" || pathScopeMatches(authorityScope, row.authority)).map((row) => ({
            ...row, key: renderAddress({ scheme: this.#kind, authority: row.authority, pathname: row.pathname }),
        }));
        const matcher = statement.matcher;
        const relation = matcher !== null && (matcher.dialect === "fts" || matcher.dialect === "graph") ? matcher : null;
        // {§message-completion}: a loop's answer is a projection of rows the index already covers, not a
        // derived source of its own, so relation matchers read the turns beneath it.
        const loadMatchable = async (scopePrefix: string | null) =>
            (await load(scopePrefix)).filter((row) => relation === null || !/^\/\d+$/.test(row.pathname));
        const candidatePrefix = loopItself ?? scope.candidatePrefix;
        let all = await loadMatchable(candidatePrefix);
        if (relation !== null && all.some(({ deep_hash }) => deep_hash === null) && core.settleDerivations !== undefined) {
            await core.settleDerivations();
            all = await loadMatchable(candidatePrefix);
        }
        const selected = scope.kind === "glob"
            ? all.filter((row) => pathScopeMatches(scope, row.pathname))
            : all;
        if (authorityScope.kind === "exact" && scope.kind === "exact" && selected.length === 0) return failed(404, "entry-not-found", `No ${this.#kind} source exists at ${target.raw}.`);
        const projections = selected.map(({ key, content }) => ({ key, content, mimetype: this.#mimetype }));
        let matches: CandidateMatch[];
        if (relation !== null) {
            const candidates = resolveSearchCandidates(selected.map(({ key, deep_hash: deepHash }) => ({ key, deepHash })));
            if (candidates.state !== "ready") return failed(503, "search-index-incomplete", "The persistent search index does not yet cover the selected history.");
            if (relation.dialect === "fts") {
                const result = await EntryFts.rankCandidates(db, candidates.candidates, relation.raw.slice(1), core.signal);
                if (result.status !== 200) return { ...result, ...emptyFindFields() };
                matches = result.matches;
            } else {
                const universe = resolveSearchCandidates((await loadMatchable(null)).map(({ key, deep_hash: deepHash }) => ({ key, deepHash })));
                if (universe.state !== "ready") return failed(503, "search-index-incomplete", "The persistent search index does not yet cover the selected history.");
                const result = await EntryGraph.matchCandidates(db, universe.candidates, candidates.candidates, relation.raw);
                if (result.status !== 200) return { ...result, ...emptyFindFields() };
                matches = result.matches;
            }
        } else if (statement.matcher !== null) {
            const result = await Matcher.matchCandidates(statement.matcher, projections, mimetypes);
            if (result.status !== 200) return { ...result, ...emptyFindFields() };
            matches = result.matches;
        } else {
            matches = selected.map(({ key }) => ({ key, matches: [] }));
        }
        const weigh = core.weigh ?? contentWeight;
        const byPath = new Map(all.map((row) => [row.key, row]));
        const resources: FindProjectionResource[] = matches.map(({ key, matches: evidence }) => {
            const row = byPath.get(key)!;
            return {
                item: [{ path: key, mimetype: this.#mimetype, weight: weigh(row.content), lines: TextCoordinates.lineCount(row.content) }],
                match: { pathname: key, matches: evidence },
            };
        });
        const folders = statement.matcher === null ? [...Map.groupBy(all, (row) => row.authority)]
            .flatMap(([authority, rows]) => pathFolderSummaries(scope, rows.map((row) => row.pathname))
                .map(({ selector, pathnames }) => ({
                    path: renderAddress({ scheme: this.#kind, authority, pathname: selector }), items: pathnames.length,
                    weight: pathnames.reduce((sum, member) => sum + weigh(byPath.get(renderAddress({ scheme: this.#kind, authority, pathname: member }))!.content), 0),
                }))) : [];
        const projectionScope = authorityScope.kind === "glob" ? authorityScope : scope;
        return projectFindResult(statement, projectionScope, resources, folders);
    }
}
