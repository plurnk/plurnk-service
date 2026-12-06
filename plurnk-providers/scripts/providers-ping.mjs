#!/usr/bin/env node

import { benchmarksRoot } from "../../scripts/lib/benchmarks-root.mjs";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { join } from "node:path";

import {
    aggregateProviderAccounting,
    catalogEfforts,
    instantiateProvider,
    parseAliasesFromEnv,
    ProviderError,
    scopeEnvToAlias,
} from "../src/index.ts";
import {
    lookupProvider,
    providerCatalogSnapshot,
    resolveModel,
} from "@plurnk/plurnk-models";
import { usage } from "../../scripts/lib/usage.mjs";
import { applyRealModelEnvironment } from "../../scripts/lib/environment.mjs";

usage(import.meta, `
usage: npm run probe:providers   (from plurnk-providers)
Sends one tiny request through every declared alias's provider and reports readiness, latency and cost.
Reads: PLURNK_MODEL_<alias> declarations and the credentials of the login shell.
Writes: a report under the benchmark home ({§test-artifact-retention}) and a summary to stdout.
`);
await applyRealModelEnvironment();

const PING_INPUT_WEIGHT = 16;
const PING_MAX_TOKENS = 16;
const PING_REASONING_MAX_TOKENS = 256;
const PING_TIMEOUT_MS = 120_000;
const CREDENTIAL_NAME = /(?:^|_)(?:API_KEY|TOKEN|SECRET|ACCESS_KEY|PASSWORD|CREDENTIAL)(?:_|$)/;
const SENSITIVE_NAME = /(?:^|_)(?:API_KEY|TOKEN|SECRET|ACCESS_KEY|PASSWORD|CREDENTIAL|ACCOUNT|PROJECT_ID|TENANT|ORGANIZATION|BASE_URL)(?:_|$)/;

const envPrefix = (provider) => provider.replaceAll(/[^a-zA-Z0-9]/g, "_").toUpperCase();

const configuredCredentialNames = (provider, env, catalog) => {
    const fileKey = `PLURNK_PROVIDERS_PROVIDER_${envPrefix(provider)}_API_KEY_FILE`;
    if (typeof env[fileKey] === "string" && env[fileKey].length > 0) return [fileKey];
    const configured = env[`PLURNK_PROVIDERS_PROVIDER_${envPrefix(provider)}_API_KEY_ENV`];
    const names = configured === undefined || configured.length === 0
        ? catalog?.env ?? []
        : configured.split(",").map((name) => name.trim()).filter(Boolean);
    return names.filter((name) => CREDENTIAL_NAME.test(name));
};

const providerDescriptor = (provider, env) => {
    const catalog = lookupProvider(provider);
    return {
        id: catalog?.id ?? provider,
        credentialNames: configuredCredentialNames(provider, env, catalog),
    };
};

const hasCredential = (names, env) => names.some((name) => {
    const value = env[name];
    if (value === undefined || value.length === 0) return false;
    if (name.endsWith("_API_KEY_FILE")) {
        try {
            return readFileSync(value.trim(), "utf8").replace(/\r?\n$/u, "").length > 0;
        } catch {
            return false;
        }
    }
    return true;
});

const routeScore = ({ provider, model }) => {
    const cost = resolveModel(provider, model)?.info.cost;
    return cost === undefined
        ? null
        : (PING_INPUT_WEIGHT * cost.inputPer1M + PING_MAX_TOKENS * cost.outputPer1M) / 1_000_000;
};

const selectRoute = (id, aliases) => {
    const priced = aliases
        .map((alias) => ({ alias, score: routeScore(alias) }))
        .filter(({ score }) => score !== null)
        .toSorted((a, b) => a.score - b.score || a.alias.alias.localeCompare(b.alias.alias));
    if (priced.length > 0) {
        return { ...priced[0].alias, selection: "Models.dev rates" };
    }

    const named = aliases.filter(({ alias, provider }) => alias === provider || alias === id);
    if (named.length === 1) return { ...named[0], selection: "provider-named alias" };
    if (aliases.length === 1) return { ...aliases[0], selection: "only declared route" };
    return null;
};

export const planProviderPings = (env = process.env) => {
    const aliases = parseAliasesFromEnv(env);
    const byProvider = new Map();
    for (const alias of aliases) {
        const descriptor = providerDescriptor(alias.provider, env);
        const group = byProvider.get(descriptor.id) ?? {
            id: descriptor.id,
            display: alias.provider,
            credentialNames: new Set(),
            aliases: [],
        };
        for (const name of descriptor.credentialNames) group.credentialNames.add(name);
        group.aliases.push(alias);
        byProvider.set(descriptor.id, group);
    }

    const keyed = new Set();
    for (const [id, catalog] of Object.entries(providerCatalogSnapshot())) {
        const names = catalog.env.filter((name) => CREDENTIAL_NAME.test(name));
        if (hasCredential(names, env)) keyed.add(id);
    }
    for (const group of byProvider.values()) {
        if (hasCredential([...group.credentialNames], env)) keyed.add(group.id);
    }

    const routes = [];
    const unkeyed = [];
    const unrouted = [];
    for (const group of byProvider.values()) {
        if (!keyed.has(group.id)) {
            unkeyed.push(group.display);
            continue;
        }
        keyed.delete(group.id);
        const selected = selectRoute(group.id, group.aliases);
        if (selected === null) {
            unrouted.push(group.display);
            continue;
        }
        routes.push(selected);
    }
    unrouted.push(...keyed);

    return {
        routes: routes.toSorted((a, b) => a.provider.localeCompare(b.provider)),
        unkeyed: [...new Set(unkeyed)].toSorted(),
        unrouted: [...new Set(unrouted)].toSorted(),
    };
};

export const responseShape = (value, seen = new WeakSet()) => {
    if (value === null) return "null";
    if (Array.isArray(value)) {
        const shapes = value.map((item) => responseShape(item, seen));
        return [...new Map(shapes.map((shape) => [JSON.stringify(shape), shape])).values()];
    }
    if (typeof value !== "object") return typeof value;
    if (seen.has(value)) return "circular";
    seen.add(value);
    return Object.fromEntries(Object.entries(value)
        .toSorted(([a], [b]) => a.localeCompare(b))
        .map(([key, item]) => [key, responseShape(item, seen)]));
};

export const redactText = (value, sensitiveValues) => {
    let redacted = String(value);
    for (const sensitive of [...new Set(sensitiveValues)]
        .filter((item) => item.length >= 4)
        .toSorted((a, b) => b.length - a.length)) {
        redacted = redacted.replaceAll(sensitive, "__redacted__");
    }
    return redacted
        .replaceAll(/([a-z][a-z0-9+.-]*:\/\/)[^/\s?#]*@/gi, "$1__redacted__@")
        .replaceAll(/([?&][^=\s&#]+)=([^&#\s]*)/g, "$1=__redacted__");
};

export const sensitiveValuesFromEnv = (env) => {
    const names = new Set(Object.keys(env).filter((name) => SENSITIVE_NAME.test(name)));
    for (const provider of Object.values(providerCatalogSnapshot())) {
        for (const name of provider.env) names.add(name);
    }
    const fileSecrets = [];
    for (const [name, value] of Object.entries(env)) {
        if (name.startsWith("PLURNK_PROVIDERS_PROVIDER_") && name.endsWith("_API_KEY_ENV")) {
            for (const declared of value?.split(",") ?? []) names.add(declared.trim());
        } else if (name.startsWith("PLURNK_PROVIDERS_PROVIDER_") && name.endsWith("_API_KEY_FILE") && typeof value === "string" && value.trim().length > 0) {
            names.add(name);
            try {
                const secret = readFileSync(value.trim(), "utf8").replace(/\r?\n$/u, "");
                if (secret.length >= 4) fileSecrets.push(secret);
            } catch {
                // Unreadable or absent file has no secret value to redact.
            }
        }
    }
    return [
        ...[...names].flatMap((name) => {
            const value = env[name];
            return value === undefined || value.length < 4 ? [] : [value];
        }),
        ...fileSecrets,
    ];
};

const safeSegment = (value) => value.replaceAll(/[^a-zA-Z0-9._-]+/g, "-") || "provider";

export const writePingRecord = async (directory, record, sensitiveValues) => {
    const json = `${JSON.stringify(record, null, 2)}\n`;
    if (sensitiveValues.some((value) => value.length >= 4 && json.includes(value))) {
        throw new Error("refusing to persist sensitive provider-ping evidence");
    }
    const path = join(directory, `${safeSegment(record.provider)}.json`);
    await writeFile(path, json, { flag: "wx" });
    return path;
};

export const executePingRoutes = async (routes, execute) => Promise.all(routes.map(execute));

export const pingRunIsRed = (plan, records) =>
    plan.unrouted.length > 0
    || (plan.routes !== undefined && records.length !== plan.routes.length)
    || records.some(({ status, retained = true }) => status !== "response" || !retained);

export const selectPingEffort = (route, env = process.env) => {
    const catalog = lookupProvider(route.provider);
    const resolved = resolveModel(route.provider, route.model);
    if (catalog === null || resolved === null) return "off";
    const scoped = route.alias === undefined ? env : scopeEnvToAlias(env, route.alias);
    const efforts = catalogEfforts(catalog, resolved.info, scoped);
    if (efforts.includes("off")) return "off";
    if (efforts.includes("low")) return "low";
    return "adaptive";
};

const pingEnvironment = (env, alias, effort) => ({
    ...env,
    [`PLURNK_PROVIDERS_RAWBODY_${alias}`]: "1",
    [`PLURNK_PROVIDERS_EFFORT_${alias}`]: effort,
    [`PLURNK_PROVIDERS_RETRY_ATTEMPTS_${alias}`]: "0",
    [`PLURNK_PROVIDERS_TOP_LOGPROBS_${alias}`]: "off",
});

const pingRequest = (route, effort) => {
    const sessionId = `providers-ping-${route.provider}`;
    return {
        messages: [{ role: "user", content: "Reply with OK." }],
        sessionId,
        callKind: "bare",
        signal: AbortSignal.timeout(PING_TIMEOUT_MS),
        maxOutputTokens: effort === "off" ? PING_MAX_TOKENS : PING_REASONING_MAX_TOKENS,
    };
};

const accountingEvidence = (requests) => {
    return { accounting: aggregateProviderAccounting(requests) };
};

const responseEvidence = (response) => {
    const raw = response.rawBody ?? response.assistantRaw;
    return {
        returnedModel: response.assistant.model,
        finishReason: response.assistant.finishReason,
        ...accountingEvidence(response.accounting),
        responseShape: responseShape(raw),
        responseShapeSource: response.rawBody === undefined ? "assistantRaw" : "rawBody",
    };
};

const errorEvidence = (cause, sensitiveValues) => ({
    name: cause instanceof Error ? cause.name : typeof cause,
    ...(cause instanceof ProviderError ? { kind: cause.kind, status: cause.status } : {}),
    message: redactText(cause instanceof Error ? cause.message : String(cause), sensitiveValues),
});

const invokeRoute = async (route, env, sensitiveValues) => {
    const startedAt = new Date().toISOString();
    let provider;
    try {
        const effort = selectPingEffort(route, env);
        provider = await instantiateProvider(
            route.provider,
            pingEnvironment(env, route.alias, effort),
            route.model,
            undefined,
            undefined,
            route.baseUrl,
            route.alias,
        );
        const response = await provider.generate(pingRequest(route, effort));
        return {
            provider: route.provider,
            alias: route.alias,
            model: route.model,
            selection: route.selection,
            startedAt,
            finishedAt: new Date().toISOString(),
            status: "response",
            ...responseEvidence(response),
        };
    } catch (cause) {
        const attempt = cause instanceof ProviderError ? cause.attempt : undefined;
        return {
            provider: route.provider,
            alias: route.alias,
            model: route.model,
            selection: route.selection,
            startedAt,
            finishedAt: new Date().toISOString(),
            status: "error",
            ...(cause instanceof ProviderError
                ? {
                    ...accountingEvidence(cause.accounting),
                    ...(attempt === undefined ? {} : responseEvidence(attempt)),
                }
                : accountingEvidence([])),
            error: errorEvidence(cause, sensitiveValues),
        };
    }
};

// {§test-artifact-retention} — the one benchmark home, resolved by the one resolver.
const artifactRoot = (env) => benchmarksRoot(env);

const formatCost = (costUsd) => costUsd === null ? "unknown" : `${costUsd} USD`;

const main = async () => {
    const plan = planProviderPings(process.env);
    const root = artifactRoot(process.env);
    await mkdir(root, { recursive: true });
    const directory = await mkdtemp(join(root, "providers-ping-"));
    const sensitiveValues = sensitiveValuesFromEnv(process.env);

    process.stdout.write(`provider pings: evidence ${directory}\n`);
    for (const route of plan.routes) {
        process.stdout.write(`CALL ${route.provider}/${route.model} (alias ${route.alias}; ${route.selection})\n`);
    }
    for (const provider of plan.unkeyed) process.stdout.write(`SKIP ${provider}: no credential configured\n`);
    for (const provider of plan.unrouted) process.stdout.write(`RED ${provider}: credential configured but no unambiguous declared route\n`);

    const records = await executePingRoutes(plan.routes, async (route) => {
        const record = await invokeRoute(route, process.env, sensitiveValues);
        try {
            const path = await writePingRecord(directory, record, sensitiveValues);
            process.stdout.write(
                `${record.status === "response" ? "PASS" : "RED"} ${route.provider}/${route.model}: `
                + `${formatCost(record.accounting.costUsd)}; evidence ${path}\n`,
            );
            return { ...record, retained: true };
        } catch (cause) {
            process.stderr.write(`RED ${route.provider}/${route.model}: evidence retention failed (${redactText(cause, sensitiveValues)})\n`);
            return { ...record, retained: false };
        }
    });

    const red = plan.routes.length === 0 || pingRunIsRed(plan, records);
    process.stdout.write(
        `provider pings: ${records.filter(({ status }) => status === "response").length} response, `
        + `${records.filter(({ status }) => status !== "response").length} error, `
        + `${plan.unkeyed.length} skipped, ${plan.unrouted.length} unrouted; ${red ? "RED" : "PASS"}\n`,
    );
    process.exitCode = red ? 1 : 0;
};

if (import.meta.main) await main();
