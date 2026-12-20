import {
    BaseHandler,
    QueryParseFailureError,
    TextCoordinates,
    type HandlerContent,
    type JsonQueryTarget,
    type MimeSymbol,
    type QueryMatch,
} from "@plurnk/plurnk-mimetypes/runtime";

// {§csv-records}: the tokenizer owns both field values and physical record boundaries.
export default class TextCsv extends BaseHandler {
    override validate(content: string): void {
        const records = parseRecords(content);
        if (records.length === 0) return;
        const expected = records[0].fields.length;
        for (let i = 1; i < records.length; i += 1) {
            if (records[i].fields.length !== expected) {
                throw new SyntaxError(
                    `CSV row ${i + 1} has ${records[i].fields.length} columns; header has ${expected}`,
                );
            }
        }
    }

    override extractRaw(content: string): MimeSymbol[] {
        const records = parseRecords(content);
        if (records.length === 0) return [];
        const endLine = new TextCoordinates(content).regionFromOffsets(0, records[0].end)?.endLine ?? 1;
        return records[0].fields.map((name) => ({
            name,
            kind: "field" as const,
            line: 1,
            endLine,
        }));
    }

    override deepJson(content: HandlerContent): unknown {
        if (typeof content !== "string") return null;
        return toRowObjects(parseRecords(content));
    }

    protected override jsonQueryTarget(content: HandlerContent, mode: "query" | "xml"): JsonQueryTarget | null {
        const text = this.requireStringQueryContent(content, mode);
        if (text === null) return null;
        let records: CsvRecord[];
        try {
            records = parseRecords(text);
        } catch (cause) {
            if (mode === "query") throw new QueryParseFailureError({ mimetype: this.mimetype, cause });
            throw cause;
        }
        return {
            value: toRowObjects(records),
            regions: sourceRegions(text, records),
        };
    }
}

function toRowObjects(records: CsvRecord[]): Array<Record<string, string>> {
    if (records.length < 2) return [];
    const headers = records[0].fields;
    return records.slice(1).map(({ fields }) => Object.fromEntries(headers.map((name, i) => [name, fields[i] ?? ""])));
}

function sourceRegions(content: string, records: CsvRecord[]): (pointer: string) => QueryMatch["regions"] {
    const coordinates = new TextCoordinates(content);
    return (pointer) => {
        const match = /^\/(\d+)(?:\/([^/]*))?$/u.exec(pointer);
        const record = pointer === "" ? { start: 0, end: content.length } : match ? records[Number(match[1]) + 1] : undefined;
        if (record === undefined) return undefined;
        const key = match?.[2]?.replace(/~1/g, "/").replace(/~0/g, "~");
        const selected = key === undefined ? record
            : "spans" in record ? record.spans[records[0].fields.lastIndexOf(key)] : undefined;
        if (selected === undefined) return undefined;
        const region = coordinates.regionFromOffsets(selected.start, selected.end);
        return region === null ? undefined : [region];
    };
}

interface CsvRecord {
    fields: string[];
    spans: Array<{ start: number; end: number }>;
    start: number;
    end: number;
}

// RFC 4180 tokenizer. Walks character by character, tracking quoted state,
// handling escaped double-quotes inside quoted fields, accepting CR/LF/CRLF
// line endings between unquoted records, and treating commas inside quoted
// fields as literal characters. Throws on unbalanced quotes.
function parseRecords(content: string): CsvRecord[] {
    const records: CsvRecord[] = [];
    let row: string[] = [];
    let field = "";
    let inQuotes = false;
    let i = 0;
    let start = 0;
    let fieldStart = 0;
    let spans: CsvRecord["spans"] = [];

    while (i < content.length) {
        const ch = content[i];

        if (inQuotes) {
            if (ch === '"') {
                if (i + 1 < content.length && content[i + 1] === '"') {
                    // Escaped double-quote inside a quoted field.
                    field += '"';
                    i += 2;
                    continue;
                }
                // End of quoted field.
                inQuotes = false;
                i += 1;
                continue;
            }
            field += ch;
            i += 1;
            continue;
        }

        if (ch === '"') {
            inQuotes = true;
            i += 1;
            continue;
        }
        if (ch === ",") {
            row.push(field);
            spans.push({ start: fieldStart, end: i });
            field = "";
            i += 1;
            fieldStart = i;
            continue;
        }
        if (ch === "\r" || ch === "\n") {
            row.push(field);
            spans.push({ start: fieldStart, end: i });
            field = "";
            records.push({ fields: row, spans, start, end: i });
            row = [];
            spans = [];
            i += 1;
            if (ch === "\r" && content[i] === "\n") i += 1;
            start = i;
            fieldStart = i;
            continue;
        }
        field += ch;
        i += 1;
    }

    if (inQuotes) {
        throw new SyntaxError("Unbalanced quote in CSV content");
    }

    // Flush the final partial row if there's content (handles files without
    // a trailing newline).
    if (start < content.length) {
        row.push(field);
        spans.push({ start: fieldStart, end: content.length });
        records.push({ fields: row, spans, start, end: content.length });
    }

    return records;
}
