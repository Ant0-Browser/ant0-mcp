import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { daemonClient, requestTimeoutMs } from "../src/daemon.js";
import { keyScopes, type KeyGrant } from "../src/key-contract.js";
import { LIMITS } from "../src/limits.js";
import { LOCAL_ROUTES, matchLocalRoute } from "../src/local-routes.js";
import {
  HUMAN_TOOLS,
  TOOLS,
  assertToolAllowed,
  callTool,
  toolsForCredential,
} from "../src/tools.js";
import { ID } from "./helpers.js";

const RID = "req_AbCd1234";
const names = HUMAN_TOOLS.map((tool) => tool.name);
const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

interface Seen {
  method: string;
  url: string;
  body: string;
  consumer: string | string[] | undefined;
}
async function daemon(respond: (req: IncomingMessage, res: ServerResponse, seen: Seen) => void) {
  const requests: Seen[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const seen = {
        method: req.method!,
        url: req.url!,
        body: Buffer.concat(chunks).toString(),
        consumer: req.headers["x-ant0-consumer"],
      };
      requests.push(seen);
      respond(req, res, seen);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  closers.push(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const client = () => daemonClient({ origin, token: "local-token" }, new AbortController().signal);
  return { requests, client };
}
const json = (res: ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
};
const run = (
  client: ReturnType<Awaited<ReturnType<typeof daemon>>["client"]>,
  name: string,
  args: unknown,
  credential?: KeyGrant,
) => callTool(client, name, args, new AbortController().signal, credential, {});
const grant: KeyGrant = { id: ID, credential: "cred", scopes: keyScopes };

describe("hand-off tools", () => {
  it("are two local-only tools that no API key sees or calls", async () => {
    expect(names).toEqual(["ant0_request_human", "ant0_human_wait"]);
    expect(TOOLS.length).toBe(44);
    expect(toolsForCredential(grant).map((t) => t.name)).not.toEqual(expect.arrayContaining(names));
    for (const name of names) {
      expect(() => assertToolAllowed(name, grant)).toThrow();
      expect(toolsForCredential(undefined).map((t) => t.name)).toContain(name);
    }
    const d = await daemon((_req, res) => json(res, 200, {}));
    for (const [name, args] of [
      ["ant0_request_human", { profile_id: ID, reason: "log in" }],
      ["ant0_human_wait", { request_id: RID }],
    ] as const) {
      expect((await run(d.client(), name, args, grant)).structuredContent).toMatchObject({
        error: "mcp.forbidden",
      });
    }
    expect(d.requests).toHaveLength(0);
  });

  it("request_human posts the exact body with the default hold and the consumer header", async () => {
    const d = await daemon((_req, res) => json(res, 200, { request_id: RID, status: "pending" }));
    const r = await run(d.client(), "ant0_request_human", {
      profile_id: ID,
      reason: "Please sign in",
      tab: "ABCD1234-EF56",
    });
    expect(r.isError).not.toBe(true);
    expect(r.structuredContent).toEqual({ request_id: RID, status: "pending" });
    expect(d.requests).toHaveLength(1);
    expect(d.requests[0]).toMatchObject({
      method: "POST",
      url: `/v1/profiles/${ID}/human`,
      consumer: "mcp",
    });
    expect(JSON.parse(d.requests[0]!.body)).toEqual({
      reason: "Please sign in",
      tab: "ABCD1234-EF56",
      wait_s: 40,
    });
  });

  it("human_wait posts to the request route with the given hold", async () => {
    const d = await daemon((_req, res) => json(res, 200, { request_id: RID, status: "done" }));
    const r = await run(d.client(), "ant0_human_wait", { request_id: RID, wait_s: 50 });
    expect(r.structuredContent).toEqual({ request_id: RID, status: "done" });
    expect(d.requests[0]).toMatchObject({ method: "POST", url: `/v1/human/${RID}/wait` });
    expect(JSON.parse(d.requests[0]!.body)).toEqual({ wait_s: 50 });
  });

  it("returns every documented status and rejects an unknown one", async () => {
    for (const status of [
      "pending",
      "done",
      "cancelled",
      "expired",
      "profile_stopped",
      "approved",
      "denied",
    ]) {
      const d = await daemon((_req, res) => json(res, 200, { request_id: RID, status }));
      expect(
        (await run(d.client(), "ant0_human_wait", { request_id: RID })).structuredContent,
      ).toEqual({ request_id: RID, status });
    }
    const d = await daemon((_req, res) => json(res, 200, { request_id: RID, status: "maybe" }));
    expect(
      (await run(d.client(), "ant0_human_wait", { request_id: RID })).structuredContent,
    ).toMatchObject({ error: "mcp.response" });
  });

  it("an unknown request id (404) is expired, but an unknown profile stays not found", async () => {
    const d = await daemon((_req, res) => json(res, 404, { error: "not_found", message: "x" }));
    expect(
      (await run(d.client(), "ant0_human_wait", { request_id: RID })).structuredContent,
    ).toEqual({ request_id: RID, status: "expired" });
    expect(
      (await run(d.client(), "ant0_request_human", { profile_id: ID, reason: "x" }))
        .structuredContent,
    ).toMatchObject({ error: "mcp.not_found" });
  });

  it("maps the daemon's 409s to fixed failures that carry nothing from the daemon", async () => {
    const cases: [string, string, string][] = [
      ["ant0_request_human", "human.pending", "mcp.human_pending"],
      ["ant0_request_human", "human.headless", "mcp.human_headless"],
      ["ant0_request_human", "human.no_approver", "mcp.human_no_approver"],
      ["ant0_page_click", "page.human_pending", "mcp.page_human_pending"],
    ];
    for (const [tool, code, expected] of cases) {
      const d = await daemon((_req, res) =>
        json(res, 409, {
          error: code,
          message: "SECRET-TEXT",
          details: { request_id: "SECRET-ID" },
        }),
      );
      const args =
        tool === "ant0_page_click"
          ? { profile_id: ID, ref: "e1" }
          : { profile_id: ID, reason: "login" };
      const r = await run(d.client(), tool, args);
      expect(r.isError).toBe(true);
      expect(r.structuredContent).toMatchObject({ error: expected });
      expect(JSON.stringify(r)).not.toContain("SECRET");
    }
    const d = await daemon((_req, res) => json(res, 409, { error: "human.pending", message: "m" }));
    const r = await run(d.client(), "ant0_request_human", { profile_id: ID, reason: "x" });
    expect((r.structuredContent as { message: string }).message).toContain("ant0_human_wait");
  });

  it("accepts an exact profile name (encoded in the path) and maps an ambiguous one", async () => {
    const d = await daemon((_req, res) => json(res, 200, { request_id: RID, status: "pending" }));
    await run(d.client(), "ant0_request_human", { profile_id: "My profile", reason: "x" });
    expect(d.requests[0]!.url).toBe("/v1/profiles/My%20profile/human");
    const a = await daemon((_req, res) =>
      json(res, 409, { error: "profile.ambiguous_name", message: "SECRET" }),
    );
    expect(
      (await run(a.client(), "ant0_request_human", { profile_id: "dup", reason: "x" }))
        .structuredContent,
    ).toMatchObject({ error: "mcp.ambiguous_name" });
  });

  it("rejects bad input before any daemon call", async () => {
    const d = await daemon((_req, res) => json(res, 200, {}));
    const bad: [string, unknown][] = [
      ["ant0_request_human", { profile_id: "bad\nname", reason: "x" }],
      ["ant0_request_human", { profile_id: ID, reason: "" }],
      ["ant0_request_human", { profile_id: ID, reason: "x".repeat(201) }],
      ["ant0_request_human", { profile_id: ID, reason: "a\nb" }],
      ["ant0_request_human", { profile_id: ID, reason: "x", wait_s: 51 }],
      ["ant0_request_human", { profile_id: ID, reason: "x", wait_s: 0 }],
      ["ant0_request_human", { profile_id: ID, reason: "x", expires_s: 60 }],
      ["ant0_human_wait", { request_id: "../x" }],
      ["ant0_human_wait", { request_id: RID, wait_s: 51 }],
      ["ant0_human_wait", {}],
    ];
    for (const [name, args] of bad)
      expect((await run(d.client(), name, args)).structuredContent).toMatchObject({
        error: "mcp.arguments",
      });
    expect(d.requests).toHaveLength(0);
  });

  it("describes the person, the polling and the refusals in plain words", () => {
    for (const tool of HUMAN_TOOLS) {
      const d = tool.description!;
      expect(d).toContain("ant0_human_wait");
      expect(d).toContain("headless");
      expect(d).toContain("Ant0 app is not running");
      expect(d).toContain("approves nothing");
    }
  });

  it("registers exactly the two routes, as local-bearer POSTs with a JSON body", () => {
    const human = LOCAL_ROUTES.filter((r) => r.human);
    expect(human).toHaveLength(2);
    expect(matchLocalRoute("POST", `/v1/profiles/${ID}/human`)?.human).toBe(true);
    expect(matchLocalRoute("POST", `/v1/human/${RID}/wait`)?.human).toBe(true);
    expect(matchLocalRoute("GET", `/v1/human/${RID}/wait`)).toBeUndefined();
    expect(matchLocalRoute("POST", `/v1/human/${RID}/resolve`)).toBeUndefined();
    expect(matchLocalRoute("POST", "/v1/human/approver")).toBeUndefined();
  });

  it("sizes the request timeout from wait_s", () => {
    const create = `/v1/profiles/${ID}/human`;
    const wait = `/v1/human/${RID}/wait`;
    for (const path of [create, wait]) {
      expect(requestTimeoutMs("POST", path, "{}")).toBe(50_000);
      expect(requestTimeoutMs("POST", path, JSON.stringify({ wait_s: 50 }))).toBe(60_000);
      expect(requestTimeoutMs("POST", path, JSON.stringify({ wait_s: 1 }))).toBe(11_000);
      expect(requestTimeoutMs("POST", path, JSON.stringify({ wait_s: 51 }))).toBe(LIMITS.httpMs);
      expect(requestTimeoutMs("POST", path, JSON.stringify({ wait_s: "9" }))).toBe(LIMITS.httpMs);
    }
    expect(requestTimeoutMs("POST", `/v1/profiles/${ID}/page/click`, "{}")).toBe(70_000);
  });

  it("waits for a slow daemon answer", async () => {
    const d = await daemon((_req, res) =>
      setTimeout(() => json(res, 200, { request_id: RID, status: "pending" }), 300),
    );
    const r = await run(d.client(), "ant0_human_wait", { request_id: RID, wait_s: 1 });
    expect(r.structuredContent).toEqual({ request_id: RID, status: "pending" });
  });
});
