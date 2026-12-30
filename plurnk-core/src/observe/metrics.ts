// Low-cardinality metric recording at the observational boundary
// ({§observability-boundary}). Counters and histograms are acquired lazily at
// record time so an SDK registered after import is honored; the default no-op
// meter makes an unconfigured process cost nothing. Labels stay low-cardinality:
// statuses, op families, models, attempts — never identifiers or content.

import type { MetricOptions } from "@opentelemetry/api";
import { serviceMeter } from "./api.ts";

export const recordCounter = (name: string, attributes: Record<string, string | number>): void => {
    // The SDK meter caches instruments by name; the no-op meter is a cheap call.
    serviceMeter().createCounter(name).add(1, attributes);
};

export const recordHistogram = (
    name: string,
    value: number,
    attributes: Record<string, string | number>,
    options?: MetricOptions,
): void => {
    serviceMeter().createHistogram(name, options).record(value, attributes);
};

export const LOOP_TERMINALS = "plurnk.loop.terminals";
export const PROVIDER_CALLS = "plurnk.provider.calls";
export const OPS_DISPATCHED = "plurnk.ops.dispatched";
export const GEN_AI_CLIENT_TOKEN_USAGE = "gen_ai.client.token.usage";
export const GEN_AI_CLIENT_OPERATION_DURATION = "gen_ai.client.operation.duration";

export const GEN_AI_TOKEN_USAGE_OPTIONS: MetricOptions = {
    unit: "{token}",
    description: "Number of input and output tokens used.",
    advice: {
        explicitBucketBoundaries: [
            1, 4, 16, 64, 256, 1024, 4096, 16384, 65536, 262144, 1048576, 4194304, 16777216, 67108864,
        ],
    },
};

export const GEN_AI_OPERATION_DURATION_OPTIONS: MetricOptions = {
    unit: "s",
    description: "GenAI operation duration.",
    advice: {
        explicitBucketBoundaries: [
            0.01, 0.02, 0.04, 0.08, 0.16, 0.32, 0.64, 1.28, 2.56, 5.12, 10.24, 20.48, 40.96, 81.92,
        ],
    },
};
