import Validator, { InvalidOperationResultError, InvalidProblemDetailsError } from "./Validator.ts";
import { isRecord } from "./guards.ts";
import type { ProblemDetails, ProblemProjection } from "./types.generated.ts";

const TYPE_ROOT = "https://problems.plurnk.xyz";
const OWNER = /^[a-z][a-z0-9+._-]*(?::[a-z][a-z0-9+._-]*)*$/;
const CODE = /^[a-z][a-z0-9-]*$/;

export interface ProblemOptions {
    readonly title?: string;
}

export interface ProblemProjectionContext {
    readonly status: number;
    readonly row?: Readonly<Record<string, unknown>>;
}

const sameFact = (left: unknown, right: unknown): boolean => {
    if (Object.is(left, right)) return true;
    if (Array.isArray(left) || Array.isArray(right)) {
        return Array.isArray(left)
            && Array.isArray(right)
            && left.length === right.length
            && left.every((value, index) => sameFact(value, right[index]));
    }
    if (!isRecord(left) || !isRecord(right)) return false;
    const leftEntries = Object.entries(left);
    const rightRecord = right;
    return leftEntries.length === Object.keys(rightRecord).length
        && leftEntries.every(([key, value]) => Object.hasOwn(rightRecord, key) && sameFact(value, rightRecord[key]));
};

export default class Problems {
    static fromError(error: unknown, seen = new Set<unknown>()): ProblemDetails | null {
        if (typeof error !== "object" || error === null || seen.has(error)) return null;
        seen.add(error);
        const result = (error as { result?: unknown }).result;
        try {
            if (result !== undefined) return Validator.assertOperationResult(result).problem ?? null;
            const problem = (error as { problem?: unknown }).problem;
            if (problem !== undefined) return Validator.assertProblemDetails(problem);
            const data = (error as { data?: unknown }).data;
            if (isRecord(data)) {
                const candidate = isRecord(data.plurnk) && data.plurnk.problem !== undefined
                    ? data.plurnk.problem
                    : data.problem !== undefined
                      ? data.problem
                      : data;
                return Validator.assertProblemDetails(candidate);
            }
            if ("type" in error && "status" in error && "title" in error && "detail" in error) {
                return Validator.assertProblemDetails(error);
            }
        } catch (cause) {
            // {§diagnostic-observation}: recognition rejects malformed carriers; the
            // caller still owns the original exception and its complete cause.
            if (!(cause instanceof InvalidOperationResultError) && !(cause instanceof InvalidProblemDetailsError)) {
                throw cause;
            }
            return null;
        }
        const cause = (error as { cause?: unknown }).cause;
        return cause !== undefined ? Problems.fromError(cause, seen) : null;
    }

    static create(
        owner: string,
        code: string,
        status: number,
        detail: string,
        extensions: Readonly<Record<string, unknown>> = {},
        options: ProblemOptions = {},
    ): ProblemDetails {
        if (!OWNER.test(owner)) {
            throw new Error(`problem owner must be a colon-delimited lowercase identifier; got ${JSON.stringify(owner)}`);
        }
        if (!CODE.test(code)) {
            throw new Error(`problem code must be a lowercase kebab-case identifier; got ${JSON.stringify(code)}`);
        }
        const definedExtensions = Object.fromEntries(
            Object.entries(extensions).filter(([, value]) => value !== undefined),
        );
        const title = options.title ?? code.charAt(0).toUpperCase() + code.slice(1).replaceAll("-", " ");
        return Validator.assertProblemDetails({
            ...definedExtensions,
            type: `${TYPE_ROOT}/${owner.replaceAll(":", "/")}/${code}`,
            title,
            status,
            detail,
        });
    }

    static project(problem: ProblemDetails, context: ProblemProjectionContext): ProblemProjection {
        Validator.assertProblemDetails(problem);
        if (problem.status !== context.status) {
            throw new TypeError(`Problem status ${problem.status} does not match enclosing status ${context.status}.`);
        }
        const projection: Record<string, unknown> = {
            type: problem.type,
            detail: problem.detail,
        };
        for (const [key, value] of Object.entries(problem)) {
            if (key === "type" || key === "title" || key === "status" || key === "detail" || key === "instance") continue;
            if (context.row !== undefined && Object.hasOwn(context.row, key) && sameFact(value, context.row[key])) continue;
            projection[key] = value;
        }
        return Validator.assertProblemProjection(projection);
    }
}
