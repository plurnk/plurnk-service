import { addAbortListener, once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { TestContext } from "node:test";
import type { McpHttpHandler } from "@modelcontextprotocol/server";

export interface ReceivedRequest {
    readonly headers: Headers;
    readonly body: unknown;
}

const requestBody = async (request: IncomingMessage): Promise<Buffer> => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    return Buffer.concat(chunks);
};

const writeResponse = async (
    response: Response,
    target: ServerResponse,
    signal: AbortSignal,
): Promise<void> => {
    if (target.headersSent || target.writableEnded || target.destroyed) return;
    const isEventStream = (response.headers.get("content-type") ?? "")
        .toLowerCase()
        .includes("text/event-stream");
    if (isEventStream) {
        target.socket?.setTimeout(0);
    }
    target.writeHead(response.status, Object.fromEntries(response.headers));
    if (isEventStream) {
        target.flushHeaders();
    }
    if (response.body === null) {
        target.end();
        return;
    }
    const reader = response.body.getReader();
    const abortSub = addAbortListener(signal, () => {
        void reader.cancel().catch(() => undefined);
    });
    let completed = false;
    try {
        while (true) {
            const { value, done } = await reader.read();
            if (done) {
                completed = true;
                break;
            }
            if (target.destroyed || target.writableEnded) break;
            if (!target.write(Buffer.from(value))) {
                await once(target, "drain", { signal });
            }
        }
    } finally {
        abortSub[Symbol.dispose]();
        if (completed) reader.releaseLock();
        else await reader.cancel().catch(() => undefined);
        if (!target.destroyed && !target.writableEnded) target.end();
    }
};

export const serveMcpHttp = async (
    t: TestContext,
    handler: McpHttpHandler,
    route: (request: Request) => Response | null | Promise<Response | null> = () => null,
): Promise<{ url: string; requests: ReceivedRequest[] }> => {
    const requests: ReceivedRequest[] = [];
    const activeExchanges = new Set<Promise<void>>();
    const server = createServer((incoming, outgoing) => {
        const socket = incoming.socket;
        const controller = new AbortController();
        const abort = (): void => {
            if (!controller.signal.aborted) {
                controller.abort(new Error("HTTP test client disconnected."));
            }
        };
        const onOutgoingClose = (): void => {
            if (!outgoing.writableEnded) abort();
        };
        incoming.once("aborted", abort);
        outgoing.once("close", onOutgoingClose);
        socket.once("end", abort);
        socket.once("close", abort);
        socket.once("error", abort);
        const task = (async () => {
            try {
                const body = await requestBody(incoming);
                if (socket.destroyed || socket.readableEnded) {
                    abort();
                }
                const request = new Request(
                    new URL(incoming.url ?? "/", `http://${incoming.headers.host}`).href,
                    {
                        method: incoming.method,
                        headers: incoming.headers as HeadersInit,
                        signal: controller.signal,
                        ...(body.length === 0 ? {} : { body: body.toString("utf8") }),
                    },
                );
                let parsed: unknown = null;
                if (body.length > 0) {
                    parsed = request.headers.get("content-type")?.startsWith("application/json") === true
                        ? JSON.parse(body.toString("utf8"))
                        : body.toString("utf8");
                }
                requests.push({ headers: request.headers, body: parsed });
                const routed = await route(request);
                await writeResponse(routed ?? await handler.fetch(request), outgoing, controller.signal);
            } finally {
                incoming.off("aborted", abort);
                outgoing.off("close", onOutgoingClose);
                socket.off("end", abort);
                socket.off("close", abort);
                socket.off("error", abort);
            }
        })().catch((cause: unknown) => {
            outgoing.destroy(cause instanceof Error ? cause : new Error(String(cause)));
        });
        activeExchanges.add(task);
        void task.finally(() => {
            activeExchanges.delete(task);
        });
    });
    server.on("connection", (socket) => {
        socket.setKeepAlive(true, 1_000);
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const { port } = server.address() as AddressInfo;
    t.after(async () => {
        await handler.close();
        await Promise.allSettled(activeExchanges);
        await new Promise<void>((resolve) => setImmediate(resolve));
        server.closeIdleConnections();
        server.closeAllConnections();
        await new Promise<void>((resolve, reject) => {
            server.close((error) => {
                if (error === undefined) resolve();
                else reject(error);
            });
        });
    });
    return { url: `http://127.0.0.1:${port}/mcp`, requests };
};
