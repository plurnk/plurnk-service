// Db-backed implementation of the channel namespace in plurnk-schemes
// {§capability-ctx}.
// append/replace/setState over a single channel, addressed by pathname. Resolves
// pathname→entryId, then drives the ChannelWrite SQL. append grows existing
// content (token re-count deferred to render, per {§tokenomics}); replace swaps content
// and re-tokenizes at write. Absent entry or channel → 404.

import { Results, type ChannelCaps, type ChannelState, type SchemeResult } from "@plurnk/plurnk-schemes";
import ChannelSegments from "../ChannelSegments.ts";
import type { PlurnkSchemeContext } from "../scheme-types.ts";
import CapsResolve from "./CapsResolve.ts";
import { renderAddress } from "../../sql/plurnk-uri.ts";

export default class DbChannelCaps implements ChannelCaps {
    readonly #ctx: PlurnkSchemeContext;
    readonly #scheme: string;
    readonly #authority: string;

    constructor(ctx: PlurnkSchemeContext, scheme: string, authority: string) {
        this.#ctx = ctx;
        this.#scheme = scheme;
        this.#authority = authority;
    }

    #failure(code: string, detail: string, pathname: string, channel?: string): SchemeResult {
        const target = renderAddress({ scheme: this.#scheme, authority: this.#authority, pathname });
        return Results.failure(
            `scheme:${this.#scheme}`,
            code,
            404,
            detail,
            {},
            {
                target,
                ...(channel === undefined ? {} : { channel }),
            },
        );
    }

    async append(pathname: string, channel: string, content: string): Promise<SchemeResult> {
        const entryId = await CapsResolve.entryId(this.#ctx, this.#scheme, this.#authority, pathname);
        if (entryId === null) return this.#failure("entry-not-found", `No entry exists at ${renderAddress({ scheme: this.#scheme, authority: this.#authority, pathname })}.`, pathname);
        const segmented = await ChannelSegments.append(this.#ctx.db, {
            entryId,
            channel,
            chunk: content,
            ...(this.#ctx.weigh === undefined ? {} : { weigh: this.#ctx.weigh }),
        });
        if (segmented === null) {
            return this.#failure("channel-not-found", `Entry ${renderAddress({ scheme: this.#scheme, authority: this.#authority, pathname })} has no '${channel}' channel.`, pathname, channel);
        }
        if (segmented === "unsegmented") {
            const r = await this.#ctx.db.append_to_channel.all({ chunk: content, entry_id: entryId, channel });
            if (r.length === 0) {
                return this.#failure("channel-not-found", `Entry ${renderAddress({ scheme: this.#scheme, authority: this.#authority, pathname })} has no '${channel}' channel.`, pathname, channel);
            }
        }
        return Results.assert({ status: 200 });
    }

    async replace(pathname: string, channel: string, content: string): Promise<SchemeResult> {
        const { weigh } = this.#ctx;
        if (weigh === undefined) throw new Error("DbChannelCaps.replace: ctx.weigh is required for token accounting");
        const entryId = await CapsResolve.entryId(this.#ctx, this.#scheme, this.#authority, pathname);
        if (entryId === null) return this.#failure("entry-not-found", `No entry exists at ${renderAddress({ scheme: this.#scheme, authority: this.#authority, pathname })}.`, pathname);
        const segmented = await ChannelSegments.replace(this.#ctx.db, { entryId, channel, content, weigh });
        if (segmented === null) {
            return this.#failure("channel-not-found", `Entry ${renderAddress({ scheme: this.#scheme, authority: this.#authority, pathname })} has no '${channel}' channel.`, pathname, channel);
        }
        if (segmented === "unsegmented") {
            const r = await this.#ctx.db.replace_channel_content.all({
                content, weight: weigh(content), entry_id: entryId, channel,
            });
            if (r.length === 0) {
                return this.#failure("channel-not-found", `Entry ${renderAddress({ scheme: this.#scheme, authority: this.#authority, pathname })} has no '${channel}' channel.`, pathname, channel);
            }
        }
        return Results.assert({ status: 200 });
    }

    async setState(pathname: string, channel: string, state: ChannelState): Promise<SchemeResult> {
        const entryId = await CapsResolve.entryId(this.#ctx, this.#scheme, this.#authority, pathname);
        if (entryId === null) return this.#failure("entry-not-found", `No entry exists at ${renderAddress({ scheme: this.#scheme, authority: this.#authority, pathname })}.`, pathname);
        const r = await this.#ctx.db.set_channel_state.all({ state, entry_id: entryId, channel });
        return r.length > 0
            ? Results.assert({ status: 200 })
            : this.#failure("channel-not-found", `Entry ${renderAddress({ scheme: this.#scheme, authority: this.#authority, pathname })} has no '${channel}' channel.`, pathname, channel);
    }
}
