import { INTERNAL_ROW_OPS, PLURNK_OPS, RUNTIME_TAG } from "@plurnk/plurnk-contracts";

const SHAPE = RUNTIME_TAG;
const SHAPE_TEXT = "[a-z][a-z0-9+._-]*";
// A runtime tag is also an execution's op on the wire; internal row and core operation names cannot collide.
const RESERVED = new Map([
    ["only", "PLURNK_EXECS_ONLY"],
    ["error_detail_limit", "PLURNK_EXECS_ERROR_DETAIL_LIMIT"],
    ["pipe_drain_ms", "PLURNK_EXECS_PIPE_DRAIN_MS"],
    ["spawn_user", "PLURNK_EXECS_SPAWN_USER"],
    ["launcher", "PLURNK_EXECS_LAUNCHER"],
    ["exec", "the execution scheme"],
    ...[...INTERNAL_ROW_OPS].map((op) => [op, `${op} rows`] as const),
    ...PLURNK_OPS.map((op) => [op, `core operation '${op}'`] as const),
]);

// One admission rule for installed and module-owned executor identities
// ({§executor-discovery}). A runtime tag is also its output URI
// scheme, so canonical lowercase scheme syntax prevents folded aliases and
// keeps package-owned docs beneath docs/<tag>.md.
export default class RuntimeTag {
    static is(value: unknown): value is string {
        return typeof value === "string" && SHAPE.test(value) && !RESERVED.has(value);
    }

    static assert(value: unknown, owner: string): string {
        if (typeof value !== "string" || value.length === 0) {
            throw new Error(`exec runtime declaration invalid: ${owner} must declare a string name matching ${SHAPE_TEXT} (lowercase URI-scheme syntax)`);
        }
        if (!SHAPE.test(value)) {
            throw new Error(`exec runtime declaration invalid: ${owner} name '${value}' must match ${SHAPE_TEXT} (lowercase URI-scheme syntax)`);
        }
        const configuration = RESERVED.get(value);
        if (configuration !== undefined) {
            throw new Error(`exec runtime declaration invalid: ${owner} name '${value}' is reserved by ${configuration}`);
        }
        return value;
    }
}
