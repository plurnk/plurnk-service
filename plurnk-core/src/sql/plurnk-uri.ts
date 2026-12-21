// {§scheme-address} — registered non-network scheme authorities mechanically fold
// into the stored pathname. Rendering uses the canonical empty-authority form.
// Network schemes instead restore the stored host to the authority slot.

import { extractMessageId, PathSyntax, type ParsedPath } from "@plurnk/plurnk-contracts";
import { EntryCoordinates, NetworkAddress, type EntryCoordinate } from "@plurnk/plurnk-schemes";
import FileAddress from "./FileAddress.ts";

export interface RenderTargetParts {
    readonly scheme: string | null | undefined;
    readonly hostname?: string | null;
    readonly port?: number | null;
    readonly pathname: string | null | undefined;
    readonly query?: string | null;
    readonly fragment?: string | null;
}

// {§scheme-address} Bare paths (no scheme) default to workspace-relative file paths;
// file:/// remains an explicit form for absolute paths.
export function schemeNameOf(path: ParsedPath | null): string | null {
    if (path === null) return null;
    // {§scheme-address}: handler aliases route https through http and ws through wss
    // without collapsing the addressed scheme's resource identity.
    if (path.kind === "url") {
        return routedSchemeName(path.scheme);
    }
    return "file";  // local (bare) → file
}

function routedSchemeName(addressedScheme: string): string {
    if (addressedScheme === "http") return "https";
    if (addressedScheme === "ws") return "wss";
    return addressedScheme;
}

export const foldAuthorityIntoPath = EntryCoordinates.foldAuthority;
export const entryCoordinateOf = EntryCoordinates.resolve;

export function authorityParts(authority: string): { hostname: string | null; port: number | null } {
    if (authority.length === 0) return { hostname: null, port: null };
    const parsed = new URL(`plurnk-authority://${authority}/`);
    if (parsed.username.length > 0 || parsed.password.length > 0 || parsed.hostname.length === 0) {
        throw new TypeError(`Invalid resource authority ${JSON.stringify(authority)}.`);
    }
    return {
        hostname: parsed.hostname,
        port: parsed.port.length === 0 ? null : Number(parsed.port),
    };
}

export function renderAddress(address: EntryCoordinate & { readonly scheme: string }): string {
    if (NetworkAddress.supports(address.scheme)) return NetworkAddress.render(address);
    const { scheme, authority, pathname } = address;
    return PathSyntax.escapeTarget(`${scheme}://${authority}${pathname}`);
}

// {§fs-namespace} — what an address lacks is an entry, and in `file` an entry is a
// member. Where disk occupancy is not probed, this sentence states membership alone.
export function missDetail(scheme: string | null, target: string): string {
    return scheme === "file" ? `No member of this workspace is at '${target}'.` : `No entry exists at ${target}.`;
}

// {§fs-namespace} — a file member renders its literal key as a reusable path;
// every other scheme renders its URI.
export function entryAddress(scheme: string, authority: string, pathname: string, projectRoot: string | null = null): string {
    if (scheme === "file") return FileAddress.render(pathname, projectRoot);
    return renderAddress({ scheme, authority, pathname });
}

export function missExtensions(_scheme: string | null, target: string): { readonly target: string } {
    return { target };
}

/** Render one stored target without exposing credentials or request metadata. {§scheme-address} */
export function renderTarget(target: RenderTargetParts, projectRoot: string | null = null, authored: ParsedPath | null = null): string | null {
    if (target.pathname === null || target.pathname === undefined) return null;

    const hostname = target.hostname ?? null;
    const scheme = target.scheme ?? null;
    let address: string;
    if (scheme === null) {
        const key = target.pathname.replace(/^\//, "");
        address = authored !== null && FileAddress.isPattern(authored)
            ? FileAddress.renderSelector(key, authored)
            : entryAddress("file", "", key, projectRoot);
    } else if (hostname !== null && hostname.length > 0) {
        const port = target.port === null || target.port === undefined ? "" : `:${target.port}`;
        address = PathSyntax.escapeTarget(`${scheme}://${hostname}${port}${target.pathname}`);
    } else {
        const authority = hostname === null || hostname.length === 0
            ? ""
            : `${hostname}${target.port === null || target.port === undefined ? "" : `:${target.port}`}`;
        address = renderAddress({ scheme, authority, pathname: target.pathname });
    }

    if (target.query !== null && target.query !== undefined) {
        address += `?${PathSyntax.escapeTarget(target.query)}`;
    }
    if (target.fragment !== null && target.fragment !== undefined && target.fragment.length > 0) {
        address += `#${PathSyntax.escapeTarget(target.fragment)}`;
    }
    return address.length === 0 ? null : address;
}

// Authored local syntax is not a bound file identity: it can contain selectors or home expansion.
export function renderAuthoredTarget(target: ParsedPath): string {
    if (target.kind === "url") return renderTarget(target)!;
    const path = PathSyntax.escapeTarget(target.raw);
    return target.fragment ? `${path}#${PathSyntax.escapeTarget(target.fragment)}` : path;
}

export interface LogOriginMessageColumns {
    readonly origin: string;
    readonly op: string | null;
    readonly source: string | null;
    readonly session_name: string;
    readonly loop_prompt_source?: string | null;
    readonly arrival_message_source?: string | null;
    readonly open_message_count?: number | null;
    readonly open_message_source?: string | null;
    readonly prior_message_count?: number | null;
}

export const deriveLogOriginMessageId = (
    row: LogOriginMessageColumns,
    repliedSources: readonly string[],
    repliedMessageSources: readonly string[] = repliedSources,
): string | null => {
    if (row.origin === "_plurnk" && row.op === "send") {
        return extractMessageId(row.arrival_message_source ?? row.source, row.session_name);
    }
    const effectiveReplied = repliedMessageSources.length > 0 ? repliedMessageSources : repliedSources;
    if (effectiveReplied.length > 0) {
        const uniqueIds = [
            ...new Set(
                effectiveReplied
                    .map((src) => extractMessageId(src, row.session_name))
                    .filter((id): id is string => id !== null),
            ),
        ];
        return uniqueIds.length === 1 ? (uniqueIds[0] ?? null) : null;
    }
    if (typeof row.open_message_count === "number") {
        if (row.open_message_count === 1) {
            return extractMessageId(row.open_message_source ?? null, row.session_name);
        }
        if (row.open_message_count > 1) {
            return null;
        }
        return (row.prior_message_count ?? 0) <= 1
            ? extractMessageId(row.loop_prompt_source ?? null, row.session_name)
            : null;
    }
    return extractMessageId(row.loop_prompt_source ?? null, row.session_name);
};
