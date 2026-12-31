// {§contract-representations} Zero-dependency, browser-safe MIME essence normalization,
// binary/text heuristic classification, and common media extension <-> MIME mapping.

export interface MimeClassification {
    readonly binary: boolean;
    readonly source: "handler" | "heuristic";
}

const TEXT_APPLICATION = new Set([
    "application/json",
    "application/jsonc",
    "application/yaml",
    "application/x-yaml",
    "application/toml",
    "application/xml",
    "application/javascript",
    "application/ecmascript",
    "application/typescript",
    "application/sql",
    "application/jsonl",
    "application/x-ndjson",
    "application/csv",
    "application/markdown",
]);

const TEXT_SUFFIXES = ["+json", "+xml", "+yaml", "+toml"] as const;

const MIME_TO_EXT: Readonly<Record<string, string>> = Object.freeze({
    "text/markdown": ".md",
    "text/plain": ".txt",
    "text/html": ".html",
    "text/css": ".css",
    "text/csv": ".csv",
    "text/tab-separated-values": ".tsv",
    "text/xml": ".xml",
    "text/yaml": ".yaml",
    "text/javascript": ".js",
    "application/json": ".json",
    "application/jsonc": ".jsonc",
    "application/sarif+json": ".sarif",
    "application/jsonl": ".jsonl",
    "application/x-ndjson": ".ndjson",
    "application/xml": ".xml",
    "application/xhtml+xml": ".xhtml",
    "application/yaml": ".yaml",
    "application/x-yaml": ".yaml",
    "application/toml": ".toml",
    "application/javascript": ".js",
    "application/typescript": ".ts",
    "application/sql": ".sql",
    "application/pdf": ".pdf",
    "application/zip": ".zip",
    "application/gzip": ".gz",
    "application/x-tar": ".tar",
    "image/jpeg": ".jpg",
    "image/jpg": ".jpg",
    "image/png": ".png",
    "image/gif": ".gif",
    "image/webp": ".webp",
    "image/avif": ".avif",
    "image/svg+xml": ".svg",
    "image/bmp": ".bmp",
    "image/tiff": ".tiff",
    "image/vnd.microsoft.icon": ".ico",
    "image/x-icon": ".ico",
    "audio/mpeg": ".mp3",
    "audio/mp3": ".mp3",
    "audio/mp4": ".m4a",
    "audio/x-m4a": ".m4a",
    "audio/ogg": ".ogg",
    "audio/opus": ".opus",
    "audio/wav": ".wav",
    "audio/wave": ".wav",
    "audio/x-wav": ".wav",
    "audio/webm": ".webm",
    "audio/aac": ".aac",
    "audio/flac": ".flac",
    "audio/x-flac": ".flac",
    "video/mp4": ".mp4",
    "video/webm": ".webm",
    "video/ogg": ".ogv",
    "video/quicktime": ".mov",
});

const EXT_TO_MIME: Readonly<Record<string, string>> = Object.freeze({
    ".md": "text/markdown",
    ".markdown": "text/markdown",
    ".txt": "text/plain",
    ".html": "text/html",
    ".htm": "text/html",
    ".xhtml": "application/xhtml+xml",
    ".css": "text/css",
    ".csv": "text/csv",
    ".tsv": "text/tab-separated-values",
    ".json": "application/json",
    ".jsonc": "application/jsonc",
    ".sarif": "application/sarif+json",
    ".sarif.json": "application/sarif+json",
    ".jsonl": "application/jsonl",
    ".ndjson": "application/x-ndjson",
    ".xml": "application/xml",
    ".yaml": "application/yaml",
    ".yml": "application/yaml",
    ".toml": "application/toml",
    ".js": "application/javascript",
    ".mjs": "application/javascript",
    ".cjs": "application/javascript",
    ".ts": "application/typescript",
    ".mts": "application/typescript",
    ".cts": "application/typescript",
    ".sql": "application/sql",
    ".pdf": "application/pdf",
    ".zip": "application/zip",
    ".gz": "application/gzip",
    ".tar": "application/x-tar",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".png": "image/png",
    ".gif": "image/gif",
    ".webp": "image/webp",
    ".avif": "image/avif",
    ".svg": "image/svg+xml",
    ".bmp": "image/bmp",
    ".tif": "image/tiff",
    ".tiff": "image/tiff",
    ".ico": "image/vnd.microsoft.icon",
    ".mp3": "audio/mpeg",
    ".m4a": "audio/mp4",
    ".ogg": "audio/ogg",
    ".oga": "audio/ogg",
    ".opus": "audio/opus",
    ".wav": "audio/wav",
    ".weba": "audio/webm",
    ".aac": "audio/aac",
    ".flac": "audio/flac",
    ".mp4": "video/mp4",
    ".webm": "video/webm",
    ".ogv": "video/ogg",
    ".mov": "video/quicktime",
});

export const stripMimetypeParameters = (mimetype: string): string => {
    const semi = mimetype.indexOf(";");
    return (semi === -1 ? mimetype : mimetype.slice(0, semi)).trim().toLowerCase();
};

const isBinaryHeuristic = (rawMimetype: string): boolean => {
    const essence = stripMimetypeParameters(rawMimetype);
    if (essence.length === 0) return false;
    const slash = essence.indexOf("/");
    if (slash === -1) return true;
    if (essence.slice(0, slash) === "text") return false;
    if (TEXT_APPLICATION.has(essence)) return false;
    return !TEXT_SUFFIXES.some((s) => essence.endsWith(s));
};

export const classifyMimetype = (mimetype: string): MimeClassification => ({
    binary: isBinaryHeuristic(mimetype),
    source: "heuristic",
});

export const classifyWithHandler = (
    _mimetype: string,
    declared: { readonly binary: boolean },
): MimeClassification => ({
    binary: declared.binary,
    source: "handler",
});

export const isBinaryMimetype = (mimetype: string): boolean => isBinaryHeuristic(mimetype);

export const extensionForMimetype = (mimetype: string): string => {
    const essence = stripMimetypeParameters(mimetype);
    if (essence.length === 0) return "";
    const known = MIME_TO_EXT[essence];
    if (known !== undefined) return known;
    const slash = essence.indexOf("/");
    if (slash < 0) return "";
    let subtype = essence.slice(slash + 1);
    if (subtype.startsWith("x-")) subtype = subtype.slice(2);
    const plus = subtype.indexOf("+");
    if (plus > 0) subtype = subtype.slice(0, plus);
    return /^[a-z0-9]{1,8}$/u.test(subtype) ? `.${subtype}` : "";
};

export const mimetypeForExtension = (extOrPath: string): string | null => {
    const trimmed = extOrPath.trim();
    if (trimmed.length === 0) return null;
    if (trimmed.startsWith(".") && !trimmed.includes("/") && !trimmed.includes("\\")) {
        const direct = EXT_TO_MIME[trimmed.toLowerCase()];
        if (direct !== undefined) return direct;
        if (trimmed.indexOf(".", 1) === -1) return null;
    }
    const normalized = trimmed.replaceAll("\\", "/");
    const lastSlash = normalized.lastIndexOf("/");
    const leaf = lastSlash === -1 ? normalized : normalized.slice(lastSlash + 1);
    for (let dot = leaf.indexOf(".", 1); dot > 0; dot = leaf.indexOf(".", dot + 1)) {
        const matched = EXT_TO_MIME[leaf.slice(dot).toLowerCase()];
        if (matched !== undefined) return matched;
    }
    return null;
};
