/**
 * "Desktop-local" Streamable HTTP mode: a separate mode from the OAuth resource server in
 * `http.ts`, started by the Ant0 desktop app as a supervised child:
 *
 *   ant0 mcp serve --http --port <N> --token-stdin
 *
 * Contract with the parent (the Rust shell):
 * - It writes the MCP bearer token plus a newline to this process's stdin and then KEEPS stdin
 *   open. The token is never passed in argv, env or a query string.
 * - Stdin EOF (or close) means "the parent is gone": the server closes and the process exits.
 * - Port in use gives a fixed failure (PortInUseFailure) and no other port is tried.
 *
 * Auth is one static bearer (`ant0_mcp_v1_` + 256 random bits, base64url), compared in constant
 * time. The adapter then talks to ant0d with the LOCAL daemon token, so every local tool
 * (identity and page tools included) is listed. That lift exists only here: the OAuth mode in
 * `http.ts` still refuses the local token.
 *
 * Network rules: 127.0.0.1 only (no host setting); the Host header must be exactly
 * `127.0.0.1:<port>` or `localhost:<port>`; any Origin header at all is refused with 403. Host
 * and Origin are checked before auth on every route, including 404 and 405. No CORS headers,
 * no OAuth metadata route (404), and a 401 challenge without `resource_metadata`.
 */
import { createHash, timingSafeEqual } from "node:crypto";
import { createServer, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { Readable } from "node:stream";
import { createMcpHandler, type McpHttpHandler } from "@modelcontextprotocol/server";
import { resolveHome } from "./api/index.js";
import { CallPermits } from "./call-permits.js";
import { discoverConnection, keyMode, type DiscoveryOptions } from "./connection.js";
import { daemonClient } from "./daemon.js";
import { McpFailure, safeFailure } from "./errors.js";
import { startExportSweeper } from "./export-files.js";
import { MAX_TOKEN_CHARS, boundedBody, sanitizeResponse, webHeaders } from "./http.js";
import { buildServer } from "./server.js";
import { toolsForCredential } from "./tools.js";

/** `ant0_mcp_v1_` then 32 random bytes as unpadded base64url (43 characters). */
export const DESKTOP_TOKEN_PATTERN = /^ant0_mcp_v1_[A-Za-z0-9_-]{43}$/;
const ENDPOINT_PATH = "/mcp";
const HOST = "127.0.0.1";
const TOKEN_LINE_MAX = 256;
const TOKEN_DEADLINE_MS = 10_000;

/** The listen port is taken. Fixed text only; the caller reports it and does not retry. */
export class PortInUseFailure extends McpFailure {
  readonly reason = "port_in_use" as const;
  constructor() {
    super("configuration");
  }
}

export interface DesktopLocalOptions extends Pick<DiscoveryOptions, "home" | "env"> {
  /** The bearer token clients must present. Must match DESKTOP_TOKEN_PATTERN. */
  token: string;
  /** 1024-65535, never the daemon's port. 0 (a free port) is for programmatic use and tests. */
  listenPort: number;
  /** Largest accepted request body in bytes. Default 1 MiB. */
  maxBodyBytes?: number;
  signal?: AbortSignal;
}

export interface DesktopLocalHandle {
  readonly url: string;
  readonly port: number;
  close(): Promise<void>;
}

function refuse(reason: string): never {
  process.stderr.write(`ant0-mcp: ${reason}\n`);
  throw new McpFailure("configuration");
}

const digest = (value: string) => createHash("sha256").update(value, "utf8").digest();

/** Constant-time bearer check: both sides are hashed first, so lengths never leak. */
export function bearerMatches(expected: string, presented: string): boolean {
  if (presented.length > MAX_TOKEN_CHARS) return false;
  return timingSafeEqual(digest(expected), digest(presented));
}

/** The bearer from a header value, or undefined unless it is exactly `Bearer <token>`. */
function bearerFrom(header: unknown): string | undefined {
  if (typeof header !== "string" || header.length > MAX_TOKEN_CHARS + 7) return undefined;
  const match = /^Bearer ([!-~]+)$/i.exec(header);
  return match?.[1];
}

/** Serve the desktop-local endpoint on 127.0.0.1. See the file comment for the contract. */
export async function serveDesktopLocalHttp(
  options: DesktopLocalOptions,
): Promise<DesktopLocalHandle> {
  if (!DESKTOP_TOKEN_PATTERN.test(options.token)) refuse("the MCP token has an invalid format");
  const { listenPort } = options;
  if (
    !Number.isInteger(listenPort) ||
    (listenPort !== 0 && (listenPort < 1024 || listenPort > 65535))
  )
    refuse("the MCP port must be 1024-65535");
  const maxBody = options.maxBodyBytes ?? 1024 * 1024;
  const expected = options.token;
  const lifetime = new AbortController();
  const permits = new CallPermits();
  let stopSweeper: (() => void) | undefined;
  let server: HttpServer | undefined;
  let handler: McpHttpHandler | undefined;
  let boundPort = -1;
  const closeAll = async () => {
    lifetime.abort();
    stopSweeper?.();
    await handler?.close().catch(() => {});
    if (server?.listening)
      await new Promise<void>((resolve) => {
        server!.close(() => resolve());
        server!.closeAllConnections();
      });
  };
  try {
    // Never pass a port, credential file or API key: this mode always uses the local token.
    const connection = discoverConnection({
      ...(options.home !== undefined ? { home: options.home } : {}),
      ...(options.env !== undefined ? { env: options.env } : {}),
    });
    if (keyMode(connection))
      refuse("desktop-local mode uses the local daemon token; unset ANT0_API_KEY");
    if (listenPort !== 0 && new URL(connection.origin).port === String(listenPort))
      refuse("the MCP port must not be the daemon's port");
    const home = resolveHome({
      ...(options.home !== undefined ? { home: options.home } : {}),
      env: options.env ?? process.env,
    });
    stopSweeper = startExportSweeper(home);
    const client = daemonClient(connection, lifetime.signal);
    const tools = toolsForCredential(undefined);

    handler = createMcpHandler(
      () =>
        buildServer({
          client,
          tools,
          grant: undefined,
          home,
          permits,
          lifetime: lifetime.signal,
        }),
      { maxRequestBodySize: maxBody, legacy: "stateless" },
    );
    const mcp = handler;

    server = createServer(
      {
        maxHeaderSize: 16 * 1024,
        requestTimeout: 30_000,
        headersTimeout: 10_000,
        keepAliveTimeout: 5_000,
      },
      (req, res) => {
        void (async () => {
          const send = async (response: Response) => {
            res.statusCode = response.status;
            response.headers.forEach((value, name) => res.setHeader(name, value));
            res.setHeader("Cache-Control", "no-store");
            res.setHeader("X-Content-Type-Options", "nosniff");
            if (!response.body) return void res.end();
            const reader = response.body.getReader();
            res.on("close", () => void reader.cancel().catch(() => {}));
            try {
              for (;;) {
                const { done, value } = await reader.read();
                if (done) break;
                if (!res.write(value)) await new Promise((resolve) => res.once("drain", resolve));
              }
            } catch {
              // The peer went away; the SDK cancels the exchange from the aborted signal.
            }
            res.end();
          };
          const status = (code: number, headers: Record<string, string> = {}) =>
            send(new Response(null, { status: code, headers }));
          // DNS-rebinding and cross-site defences first, on every route and method.
          const authority = req.headers.host?.toLowerCase();
          if (authority !== `127.0.0.1:${boundPort}` && authority !== `localhost:${boundPort}`)
            return void (await status(403));
          if (req.headers.origin !== undefined) return void (await status(403));
          let url: URL;
          try {
            url = new URL(req.url ?? "/", `http://127.0.0.1:${boundPort}`);
          } catch {
            return void (await status(400));
          }
          if (url.pathname !== ENDPOINT_PATH) return void (await status(404));
          // The 2026-07-28 endpoint is POST only: no GET stream, no DELETE session.
          if (req.method !== "POST") return void (await status(405, { Allow: "POST" }));
          const presented = bearerFrom(req.headers.authorization);
          if (presented === undefined || !bearerMatches(expected, presented))
            return void (await status(401, { "WWW-Authenticate": 'Bearer error="invalid_token"' }));
          const body = await boundedBody(req, maxBody);
          if (body === undefined) return void (await status(413));
          let peeked: { id?: unknown; method?: unknown } | undefined;
          try {
            const parsed: unknown = JSON.parse(body.toString("utf8"));
            if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed))
              peeked = parsed as typeof peeked;
          } catch {
            // Not JSON: the SDK answers it.
          }
          // No listChanged capability is advertised; a listen stream would only pin a slot.
          if (peeked?.method === "subscriptions/listen")
            return void (await send(
              Response.json(
                {
                  jsonrpc: "2.0",
                  id:
                    typeof peeked.id === "string" || typeof peeked.id === "number"
                      ? peeked.id
                      : null,
                  error: { code: -32601, message: "MCP request rejected" },
                },
                { status: 200 },
              ),
            ));
          const abort = new AbortController();
          res.on("close", () => abort.abort());
          const headers = webHeaders(req);
          // No token passthrough: the bearer is not visible to the MCP layer's request.
          headers.delete("authorization");
          // Fixed base origin plus path and query only: an absolute-form request target
          // (POST http://evil.test/mcp) can never change the URL the SDK sees.
          const request = new Request(`http://${HOST}:${boundPort}${url.pathname}${url.search}`, {
            method: "POST",
            headers,
            body: new Uint8Array(body),
            signal: abort.signal,
          });
          let response: Response;
          try {
            response = await mcp.fetch(request, {
              authInfo: {
                token: "",
                clientId: "desktop-local",
                scopes: ["ant0.read", "ant0.run"],
                expiresAt: Math.floor(Date.now() / 1000) + 3600,
              },
            });
          } catch {
            response = Response.json(
              {
                jsonrpc: "2.0",
                id: null,
                error: { code: -32603, message: "MCP request rejected" },
              },
              { status: 500 },
            );
          }
          await send(await sanitizeResponse(response));
        })().catch(() => {
          if (!res.headersSent) res.statusCode = 500;
          res.end();
        });
      },
    );
    server.maxConnections = 64;
    await new Promise<void>((resolve, reject) => {
      server!.once("error", reject);
      // No `exclusive: false`, no host choice and no port fallback.
      server!.listen(listenPort, HOST, () => resolve());
    }).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException | undefined)?.code === "EADDRINUSE")
        throw new PortInUseFailure();
      throw error;
    });
    boundPort = (server.address() as AddressInfo).port;
    if (listenPort === 0 && String(boundPort) === new URL(connection.origin).port)
      refuse("the MCP port must not be the daemon's port");
    options.signal?.addEventListener("abort", () => void closeAll(), { once: true });
    if (options.signal?.aborted) void closeAll();
    return {
      url: `http://${HOST}:${boundPort}${ENDPOINT_PATH}`,
      port: boundPort,
      close: closeAll,
    };
  } catch (error) {
    await closeAll();
    throw error instanceof McpFailure ? error : safeFailure(error);
  }
}

/**
 * Reads the token line from `stdin`, serves, and resolves once the server is closed: on stdin
 * EOF/close/error (the parent is gone), or when `signal` aborts. The token line must end in a
 * newline and is at most 256 bytes; anything after it is discarded.
 */
export async function serveDesktopLocalFromStdin(
  stdin: Readable,
  options: Omit<DesktopLocalOptions, "token"> & {
    /** How long to wait for the token line. Default 10 s; no token means a fixed refusal. */
    tokenDeadlineMs?: number;
  },
  onListening?: (handle: DesktopLocalHandle) => void,
): Promise<void> {
  let ended = false;
  const endedPromise = new Promise<void>((resolve) => {
    const done = () => {
      ended = true;
      resolve();
    };
    stdin.once("end", done);
    stdin.once("close", done);
    stdin.once("error", done);
  });
  const { tokenDeadlineMs = TOKEN_DEADLINE_MS, ...serveOptions } = options;
  const token = await new Promise<string | undefined>((resolve) => {
    let text = "";
    const timer = setTimeout(() => onStop(), tokenDeadlineMs);
    const onData = (chunk: Buffer | string) => {
      text += typeof chunk === "string" ? chunk : chunk.toString("latin1");
      const nl = text.indexOf("\n");
      if (nl !== -1 || text.length > TOKEN_LINE_MAX) {
        cleanup();
        resolve(
          nl !== -1 && nl <= TOKEN_LINE_MAX ? text.slice(0, nl).replace(/\r$/, "") : undefined,
        );
      }
    };
    const onStop = () => {
      cleanup();
      resolve(undefined);
    };
    const cleanup = () => {
      clearTimeout(timer);
      stdin.off("data", onData);
      stdin.off("end", onStop);
      stdin.off("close", onStop);
      stdin.off("error", onStop);
    };
    stdin.on("data", onData);
    stdin.once("end", onStop);
    stdin.once("close", onStop);
    stdin.once("error", onStop);
  });
  const drain = () => {};
  try {
    if (token === undefined) refuse("the MCP token was not received on stdin");
    // Keep draining so EOF is observed, but never keep anything after the token line.
    stdin.on("data", drain);
    if (ended) refuse("stdin closed before the server started");
    const handle = await serveDesktopLocalHttp({ ...serveOptions, token });
    onListening?.(handle);
    const aborted = new Promise<void>((resolve) => {
      if (serveOptions.signal?.aborted) return resolve();
      serveOptions.signal?.addEventListener("abort", () => resolve(), { once: true });
    });
    await Promise.race([endedPromise, aborted]);
    await handle.close();
  } finally {
    // A failed start must not leave an open stdin keeping the process alive.
    stdin.off("data", drain);
    stdin.pause();
  }
}
