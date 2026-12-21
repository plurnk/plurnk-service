import { randomUUID } from "node:crypto";
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
    isRecord,
    sanitizeActorDisplayName,
    sanitizeActorHandle,
    type SignedWorkloadGrant,
    type VerifiedBearerClaims,
    type WorkloadGrantSignRequest,
} from "@plurnk/plurnk-contracts";
import {
    SignJWT,
    calculateJwkThumbprint,
    exportJWK,
    generateKeyPair,
    importJWK,
    jwtVerify,
    type CryptoKey,
    type JWK,
} from "jose";
import {
    extractActorClaimLocale,
    extractActorClaimPicture,
    extractActorClaimZoneinfo,
} from "./OidcVerifier.ts";

interface StoredKeypairRecord {
    readonly alg: "ES256";
    readonly kid: string;
    readonly privateJwk: JWK;
    readonly publicJwk: JWK;
}

interface LoadedKeypair {
    readonly kid: string;
    readonly privateKey: CryptoKey | Uint8Array;
    readonly publicKey: CryptoKey | Uint8Array;
    readonly publicJwk: Readonly<Record<string, unknown>>;
}

const KEY_FILE = "workload-signing-key.json";

const stripTrailingSlashes = (value: string): string => value.replace(/\/+$/u, "");

// {§workload-identity} {§auth-wag} — auto-managed ES256 workload signing keypair, `oauth-wag+jwt` grant signer,
// and local `at+jwt` minter/verifier for inbound WAG token exchange.
export default class WagIdentity {
    readonly #resolveStateDir: (() => Promise<string | null>) | undefined;
    readonly #defaultTtlSeconds: number;
    readonly #delegates: ReadonlySet<string>;
    readonly #mintedIssuers = new Set<string>();
    #keypairPromise: Promise<LoadedKeypair> | null = null;

    constructor(options: {
        readonly resolveStateDir?: () => Promise<string | null>;
        readonly defaultTtlSeconds?: number;
        readonly delegates?: readonly string[];
    } = {}) {
        this.#resolveStateDir = options.resolveStateDir;
        this.#defaultTtlSeconds = options.defaultTtlSeconds ?? 300;
        this.#delegates = new Set(options.delegates ?? []);
    }

    async #loadOrCreateKeypair(): Promise<LoadedKeypair> {
        const stateDir = await this.#resolveStateDir?.() ?? null;
        if (stateDir !== null) {
            const keyPath = join(stateDir, KEY_FILE);
            try {
                const raw = await readFile(keyPath, "utf8");
                const parsed: unknown = JSON.parse(raw);
                if (
                    isRecord(parsed) &&
                    parsed.alg === "ES256" &&
                    typeof parsed.kid === "string" &&
                    parsed.kid.length > 0 &&
                    isRecord(parsed.privateJwk) &&
                    isRecord(parsed.publicJwk)
                ) {
                    const privateKey = await importJWK(parsed.privateJwk as JWK, "ES256");
                    const publicKey = await importJWK(parsed.publicJwk as JWK, "ES256");
                    return {
                        kid: parsed.kid,
                        privateKey,
                        publicKey,
                        publicJwk: Object.freeze({
                            ...parsed.publicJwk,
                            kid: parsed.kid,
                            alg: "ES256",
                            use: "sig",
                        }),
                    };
                }
            } catch {
                // Generate and persist a fresh keypair below.
            }
        }

        const { privateKey, publicKey } = await generateKeyPair("ES256", { extractable: true });
        const privateJwk = await exportJWK(privateKey);
        const publicJwk = await exportJWK(publicKey);
        const kid = await calculateJwkThumbprint(publicJwk, "sha256");

        if (stateDir !== null) {
            await mkdir(stateDir, { recursive: true, mode: 0o700 });
            const keyPath = join(stateDir, KEY_FILE);
            const stagePath = join(stateDir, `.${KEY_FILE}.${randomUUID()}.tmp`);
            const record: StoredKeypairRecord = {
                alg: "ES256",
                kid,
                privateJwk,
                publicJwk,
            };
            await writeFile(stagePath, `${JSON.stringify(record, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
            await chmod(stagePath, 0o600);
            await rename(stagePath, keyPath);
        }

        return {
            kid,
            privateKey,
            publicKey,
            publicJwk: Object.freeze({
                ...publicJwk,
                kid,
                alg: "ES256",
                use: "sig",
            }),
        };
    }

    #keypair(): Promise<LoadedKeypair> {
        if (this.#keypairPromise === null) {
            const pending = this.#loadOrCreateKeypair().catch((error: unknown) => {
                if (this.#keypairPromise === pending) this.#keypairPromise = null;
                throw error;
            });
            this.#keypairPromise = pending;
        }
        return this.#keypairPromise;
    }

    async jwks(): Promise<{ readonly keys: ReadonlyArray<Readonly<Record<string, unknown>>> }> {
        const { publicJwk } = await this.#keypair();
        return { keys: [publicJwk] };
    }

    async signGrant(issuer: string, request: WorkloadGrantSignRequest): Promise<SignedWorkloadGrant> {
        const cleanIssuer = stripTrailingSlashes(issuer.trim());
        if (cleanIssuer.length === 0) {
            throw new Error("Outbound WAG grant signing requires a configured workload issuer URL (`PLURNK_AUTH_WAG_ISSUER` or an active HTTP listener).");
        }
        const subject = request.subject.trim();
        if (subject.length === 0) {
            throw new Error("Workload grant subject must be non-empty.");
        }
        const audience = request.audience.trim();
        if (audience.length === 0) {
            throw new Error("Workload grant audience must be non-empty.");
        }
        const { kid, privateKey } = await this.#keypair();
        const now = Math.floor(Date.now() / 1000);
        const requestedTtl = request.ttlSeconds ?? this.#defaultTtlSeconds;
        const ttl = Math.max(1, Math.min(Math.floor(requestedTtl), this.#defaultTtlSeconds));
        const exp = now + ttl;
        const jti = randomUUID();
        const scope = request.scope?.trim();

        const assertion = await new SignJWT(scope !== undefined && scope.length > 0 ? { scope } : {})
            .setProtectedHeader({ alg: "ES256", typ: "oauth-wag+jwt", kid })
            .setIssuer(cleanIssuer)
            .setSubject(subject)
            .setAudience(audience)
            .setIssuedAt(now)
            .setExpirationTime(exp)
            .setJti(jti)
            .sign(privateKey);

        return {
            assertion,
            issuer: cleanIssuer,
            subject,
            audience,
            jti,
            expiresAt: exp * 1000,
        };
    }

    async verifyLocalOperatorGrant(
        assertion: string,
        options: {
            readonly allowedIssuers: readonly string[];
            readonly allowedAudiences: readonly string[];
            readonly maxTokenAgeSeconds: number;
        },
    ): Promise<{
        readonly issuer: string;
        readonly subject: "operator";
        readonly jti: string;
        readonly exp: number;
        readonly scope?: string;
        readonly nickname?: string;
        readonly name?: string;
        readonly picture?: string;
        readonly locale?: string;
        readonly zoneinfo?: string;
    } | null> {
        const { kid, publicKey } = await this.#keypair();
        let payload: Awaited<ReturnType<typeof jwtVerify>>["payload"];
        let protectedHeader: Awaited<ReturnType<typeof jwtVerify>>["protectedHeader"];
        try {
            ({ payload, protectedHeader } = await jwtVerify(assertion, publicKey, {
                algorithms: ["ES256"],
                issuer: [...options.allowedIssuers],
                audience: [...options.allowedAudiences],
                maxTokenAge: `${options.maxTokenAgeSeconds}s`,
                requiredClaims: ["iss", "sub", "aud", "exp", "iat", "jti"],
            }));
        } catch {
            return null;
        }
        const typ = protectedHeader.typ?.trim().toLowerCase();
        if (typ !== "oauth-wag+jwt" && typ !== "application/oauth-wag+jwt") {
            return null;
        }
        if (protectedHeader.kid !== undefined && protectedHeader.kid !== kid) {
            return null;
        }
        if (payload.sub !== "operator") {
            return null;
        }
        const iss = typeof payload.iss === "string" ? stripTrailingSlashes(payload.iss.trim()) : "";
        const jti = typeof payload.jti === "string" ? payload.jti.trim() : "";
        const exp = typeof payload.exp === "number" ? payload.exp : 0;
        if (iss.length === 0 || jti.length === 0 || exp <= 0) {
            return null;
        }
        const scope = typeof payload.scope === "string" && payload.scope.trim().length > 0
            ? payload.scope.trim()
            : undefined;
        const nickname = typeof payload.nickname === "string" && payload.nickname.trim().length > 0
            ? payload.nickname.trim()
            : undefined;
        const name = typeof payload.name === "string" && payload.name.trim().length > 0
            ? payload.name.trim()
            : undefined;
        const picture = extractActorClaimPicture(payload.picture);
        const locale = extractActorClaimLocale(payload.locale);
        const zoneinfo = extractActorClaimZoneinfo(payload.zoneinfo);
        return {
            issuer: iss,
            subject: "operator",
            jti,
            exp,
            ...(scope !== undefined ? { scope } : {}),
            ...(nickname !== undefined ? { nickname } : {}),
            ...(name !== undefined ? { name } : {}),
            ...(picture !== undefined ? { picture } : {}),
            ...(locale !== undefined ? { locale } : {}),
            ...(zoneinfo !== undefined ? { zoneinfo } : {}),
        };
    }

    async mintAccessToken(args: {
        readonly issuer: string;
        readonly subject: string;
        readonly scopes: readonly string[];
        readonly nickname?: string;
        readonly name?: string;
        readonly picture?: string;
        readonly locale?: string;
        readonly zoneinfo?: string;
        readonly ttlSeconds?: number;
    }): Promise<{ readonly accessToken: string; readonly expiresIn: number }> {
        const cleanIssuer = stripTrailingSlashes(args.issuer.trim());
        this.#mintedIssuers.add(cleanIssuer);
        const { kid, privateKey } = await this.#keypair();
        const now = Math.floor(Date.now() / 1000);
        const ttl = Math.max(1, Math.min(Math.floor(args.ttlSeconds ?? this.#defaultTtlSeconds), this.#defaultTtlSeconds));
        const exp = now + ttl;
        const picture = extractActorClaimPicture(args.picture);
        const locale = extractActorClaimLocale(args.locale);
        const zoneinfo = extractActorClaimZoneinfo(args.zoneinfo);

        const accessToken = await new SignJWT({
            scope: args.scopes.join(" "),
            ...(args.nickname !== undefined ? { nickname: args.nickname } : {}),
            ...(args.name !== undefined ? { name: args.name } : {}),
            ...(picture !== undefined ? { picture } : {}),
            ...(locale !== undefined ? { locale } : {}),
            ...(zoneinfo !== undefined ? { zoneinfo } : {}),
        })
            .setProtectedHeader({ alg: "ES256", typ: "at+jwt", kid })
            .setIssuer(cleanIssuer)
            .setSubject(args.subject)
            .setAudience(cleanIssuer)
            .setIssuedAt(now)
            .setExpirationTime(exp)
            .setJti(randomUUID())
            .sign(privateKey);

        return { accessToken, expiresIn: ttl };
    }

    async verifyAccessToken(token: string, expectedIssuer?: string): Promise<VerifiedBearerClaims | null> {
        const trimmed = token.trim();
        if (trimmed.length === 0) return null;
        const { publicKey } = await this.#keypair();
        let payload: Awaited<ReturnType<typeof jwtVerify>>["payload"];
        try {
            ({ payload } = await jwtVerify(trimmed, publicKey, {
                typ: "at+jwt",
                algorithms: ["ES256"],
                requiredClaims: ["iss", "aud", "sub", "exp"],
            }));
        } catch {
            return null;
        }
        const tokenIss = typeof payload.iss === "string" ? stripTrailingSlashes(payload.iss.trim()) : "";
        if (tokenIss.length === 0) return null;
        const allowedIssuer = expectedIssuer !== undefined
            ? tokenIss === stripTrailingSlashes(expectedIssuer.trim()) || this.#mintedIssuers.has(tokenIss)
            : this.#mintedIssuers.has(tokenIss);
        if (!allowedIssuer) return null;
        const audList = Array.isArray(payload.aud)
            ? payload.aud
            : typeof payload.aud === "string"
                ? [payload.aud]
                : [];
        if (!audList.some((aud) => stripTrailingSlashes(aud) === tokenIss)) return null;
        const sub = typeof payload.sub === "string" ? payload.sub.trim() : "";
        if (sub.length === 0) return null;
        const rawScope = typeof payload.scope === "string" ? payload.scope : "";
        const scopes = rawScope
            .split(/\s+/u)
            .map((s) => s.trim())
            .filter((s) => s.length > 0);
        const name = typeof payload.name === "string" ? sanitizeActorDisplayName(payload.name) : undefined;
        const handle =
            (typeof payload.nickname === "string" ? sanitizeActorHandle(payload.nickname) : undefined) ??
            (name !== undefined ? sanitizeActorHandle(name, { lowercase: true }) : undefined) ??
            (sub.includes("/") ? sanitizeActorHandle(sub) : undefined);

        const picture = extractActorClaimPicture(payload.picture);
        const locale = extractActorClaimLocale(payload.locale);
        const zoneinfo = extractActorClaimZoneinfo(payload.zoneinfo);

        return {
            subject: sub,
            ...(handle !== undefined ? { handle } : {}),
            ...(name !== undefined ? { name } : {}),
            ...(picture !== undefined ? { picture } : {}),
            ...(locale !== undefined ? { locale } : {}),
            ...(zoneinfo !== undefined ? { zoneinfo } : {}),
            ...(scopes.length > 0 ? { scopes } : {}),
            ...(typeof payload.exp === "number" ? { expiresAt: payload.exp * 1000 } : {}),
            ...(this.#delegates.has(sub) ? { canDelegateActor: true } : {}),
        };
    }
}
