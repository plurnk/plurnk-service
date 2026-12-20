// {§auth-oauth} — shared origin-wide OAuth 2.1 / OIDC PKCE callback document (`/auth/callback`)
// and external browser module (`/auth/callback.js`), served under strict `script-src 'self'` CSP
// whenever `PLURNK_AUTH_ISSUER` is configured and `PLURNK_AUTH_CALLBACK` uses the daemon's own origin.
import {
    OIDC_BROADCAST_CHANNEL,
    OIDC_GRANT_STORAGE_KEY,
    OIDC_PKCE_STORAGE_KEY,
} from "@plurnk/plurnk-client-kit";

export const AUTH_CALLBACK_PATH = "/auth/callback";
export const AUTH_CALLBACK_SCRIPT_PATH = "/auth/callback.js";

export const CALLBACK_HTML = [
    "<!doctype html>",
    '<html lang="en">',
    "<head>",
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">',
    '<meta name="color-scheme" content="light dark">',
    '<meta name="robots" content="noindex, nofollow">',
    "<title>Sign in — Plurnk</title>",
    '<link rel="icon" href="data:,">',
    `<script type="module" src="${AUTH_CALLBACK_SCRIPT_PATH}"></script>`,
    "</head>",
    "<body>",
    '<main id="main" data-page="callback">',
    '<article id="auth-callback" aria-labelledby="callback-title">',
    '<header><h1 id="callback-title">Signing in…</h1></header>',
    '<p id="callback-message">Completing sign-in…</p>',
    '<footer id="callback-footer" hidden><a id="callback-return" href="/">Home</a></footer>',
    "</article>",
    "</main>",
    "</body>",
    "</html>",
    "",
].join("\n");

export const CALLBACK_MODULE_JS = `const GRANT_KEY = ${JSON.stringify(OIDC_GRANT_STORAGE_KEY)};
const PKCE_KEY = ${JSON.stringify(OIDC_PKCE_STORAGE_KEY)};
const CHANNEL_NAME = ${JSON.stringify(OIDC_BROADCAST_CHANNEL)};

const isRecord = (v) => typeof v === "object" && v !== null && !Array.isArray(v);

const normalizeReturnTo = (raw) => {
    if (typeof raw !== "string" || raw.trim().length === 0) return "/";
    const trimmed = raw.trim();
    if (!trimmed.startsWith("/") || trimmed.startsWith("//") || trimmed.startsWith("/\\\\")) return "/";
    try {
        const parsed = new URL(trimmed, "http://plurnk.local");
        if (
            parsed.origin !== "http://plurnk.local"
            || parsed.pathname === "/auth/callback"
            || parsed.pathname.startsWith("/auth/callback/")
            || parsed.pathname === "/auth/callback.js"
        ) {
            return "/";
        }
        return parsed.pathname + parsed.search + parsed.hash;
    } catch {
        return "/";
    }
};

const selectBearerToken = (payload) => {
    const access = typeof payload.access_token === "string" && payload.access_token.trim().length > 0
        ? payload.access_token.trim()
        : null;
    const idToken = typeof payload.id_token === "string" && payload.id_token.trim().length > 0
        ? payload.id_token.trim()
        : null;
    if (access !== null && (access.split(".").length === 3 || idToken === null)) return access;
    return idToken;
};

const parseJwtExpiresAt = (token) => {
    const parts = token.split(".");
    if (parts.length !== 3 || parts[1].length === 0) return null;
    try {
        const normalized = parts[1].replace(/-/gu, "+").replace(/_/gu, "/");
        const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
        const binary = atob(padded);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
        const payload = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
        if (!isRecord(payload) || typeof payload.exp !== "number" || !Number.isFinite(payload.exp) || payload.exp <= 0) {
            return null;
        }
        return Math.floor(payload.exp * 1000);
    } catch {
        return null;
    }
};

const computeExpiresAt = (payload, token, now = Date.now()) => {
    const raw = typeof payload.expires_in === "number"
        ? payload.expires_in
        : typeof payload.expires_in === "string" && payload.expires_in.trim().length > 0
            ? Number(payload.expires_in)
            : Number.NaN;
    if (Number.isFinite(raw) && raw > 0) return now + Math.floor(raw * 1000);
    const jwtExp = parseJwtExpiresAt(token);
    return jwtExp !== null ? jwtExp : undefined;
};

export async function runAuthCallback(options = {}) {
    const search = options.search ?? globalThis.location?.search ?? "";
    const fetchImpl = options.fetchImpl ?? globalThis.fetch;
    const replace = options.replace ?? ((url) => { globalThis.location.replace(url); });
    const local = options.localStorage ?? globalThis.localStorage;
    const session = options.sessionStorage ?? globalThis.sessionStorage;

    let rawTx = null;
    try {
        rawTx = session?.getItem(PKCE_KEY) ?? null;
        session?.removeItem(PKCE_KEY);
    } catch {
        rawTx = null;
    }

    let tx = null;
    if (typeof rawTx === "string" && rawTx.length > 0) {
        try {
            const parsed = JSON.parse(rawTx);
            if (
                isRecord(parsed)
                && typeof parsed.state === "string" && parsed.state.length > 0
                && typeof parsed.verifier === "string" && parsed.verifier.length > 0
                && typeof parsed.acpOrigin === "string" && parsed.acpOrigin.length > 0
                && typeof parsed.issuer === "string" && parsed.issuer.length > 0
                && typeof parsed.clientId === "string" && parsed.clientId.length > 0
                && typeof parsed.tokenEndpoint === "string" && parsed.tokenEndpoint.length > 0
                && typeof parsed.redirectUri === "string" && parsed.redirectUri.length > 0
            ) {
                tx = {
                    state: parsed.state,
                    verifier: parsed.verifier,
                    returnTo: normalizeReturnTo(parsed.returnTo),
                    acpOrigin: parsed.acpOrigin,
                    issuer: parsed.issuer,
                    clientId: parsed.clientId,
                    tokenEndpoint: parsed.tokenEndpoint,
                    redirectUri: parsed.redirectUri,
                };
            }
        } catch {
            tx = null;
        }
    }

    const safeReturnTo = tx ? tx.returnTo : "/";
    const params = new URLSearchParams(search);
    const oauthError = params.get("error");
    if (oauthError) {
        const desc = params.get("error_description")?.trim();
        return { ok: false, returnTo: safeReturnTo, message: desc || \`Sign-in was refused (\${oauthError}).\` };
    }

    const stateParam = params.get("state") ?? "";
    const codeParam = params.get("code") ?? "";
    if (tx === null || stateParam === "" || stateParam !== tx.state || codeParam === "") {
        return {
            ok: false,
            returnTo: safeReturnTo,
            message: "Sign-in state did not match this browser tab. Start sign-in again from Home.",
        };
    }

    try {
        const body = new URLSearchParams({
            grant_type: "authorization_code",
            client_id: tx.clientId,
            code: codeParam,
            redirect_uri: tx.redirectUri,
            code_verifier: tx.verifier,
        });
        const res = await fetchImpl(tx.tokenEndpoint, {
            method: "POST",
            headers: { "content-type": "application/x-www-form-urlencoded" },
            body: body.toString(),
            cache: "no-store",
        });
        if (!res.ok) {
            return { ok: false, returnTo: safeReturnTo, message: \`Token exchange failed (\${res.status}).\` };
        }
        const payload = await res.json();
        if (!isRecord(payload)) {
            return { ok: false, returnTo: safeReturnTo, message: "The identity provider returned an invalid token response." };
        }
        const accessToken = selectBearerToken(payload);
        if (accessToken === null) {
            return { ok: false, returnTo: safeReturnTo, message: "The identity provider returned no bearer token." };
        }
        const expiresAt = computeExpiresAt(payload, accessToken);
        const refreshToken = typeof payload.refresh_token === "string" && payload.refresh_token.trim().length > 0
            ? payload.refresh_token.trim()
            : undefined;
        const grant = {
            acpOrigin: tx.acpOrigin,
            issuer: tx.issuer,
            clientId: tx.clientId,
            tokenEndpoint: tx.tokenEndpoint,
            accessToken,
            ...(refreshToken !== undefined ? { refreshToken } : {}),
            ...(expiresAt !== undefined ? { expiresAt } : {}),
        };
        try {
            local?.setItem(GRANT_KEY, JSON.stringify(grant));
        } catch {
            /* Web Storage unavailable */
        }
        if (typeof BroadcastChannel === "function") {
            try {
                const ch = new BroadcastChannel(CHANNEL_NAME);
                ch.postMessage("grant-changed");
                ch.close();
            } catch {
                /* BroadcastChannel unavailable */
            }
        }
        replace(safeReturnTo);
        return { ok: true, returnTo: safeReturnTo, grant };
    } catch {
        return { ok: false, returnTo: safeReturnTo, message: "Could not reach the identity provider token endpoint." };
    }
}

if (typeof document !== "undefined" && document.getElementById("auth-callback")) {
    const result = await runAuthCallback();
    if (!result.ok) {
        document.title = "Sign-in failed — Plurnk";
        const titleEl = document.getElementById("callback-title");
        const msgEl = document.getElementById("callback-message");
        const footerEl = document.getElementById("callback-footer");
        const returnLink = document.getElementById("callback-return");
        if (titleEl) titleEl.textContent = "⚠️ Sign-in failed";
        if (msgEl) msgEl.textContent = result.message;
        if (returnLink instanceof HTMLAnchorElement) returnLink.href = result.returnTo || "/";
        if (footerEl) footerEl.hidden = false;
    }
}
`;

export const callbackSecurityHeaders = (connectOrigins: readonly string[]): Record<string, string> => {
    const connectSources = ["'self'"];
    for (const origin of connectOrigins) {
        if (origin.length > 0 && !connectSources.includes(origin)) {
            connectSources.push(origin);
        }
    }
    const csp = [
        "default-src 'self'",
        "script-src 'self'",
        "style-src 'self'",
        `connect-src ${connectSources.join(" ")}`,
        "img-src 'self' data:",
        "object-src 'none'",
        "base-uri 'none'",
        "form-action 'self'",
        "frame-ancestors 'none'",
    ].join("; ");
    return {
        "cache-control": "no-store",
        "referrer-policy": "no-referrer",
        "x-content-type-options": "nosniff",
        "x-frame-options": "DENY",
        "content-security-policy": csp,
    };
};
