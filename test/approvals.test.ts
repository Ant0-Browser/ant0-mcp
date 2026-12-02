import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { daemonClient } from "../src/daemon.js";
import { callTool, PAGE_TOOLS } from "../src/tools.js";
import { ID } from "./helpers.js";

const P = `/v1/profiles/${ID}/page`;
const AID = "apr_Abc-123";
const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

interface Seen {
  method: string;
  url: string;
  body: string;
}
async function daemon(respond: (res: ServerResponse, seen: Seen, req: IncomingMessage) => void) {
  const requests: Seen[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const seen = { method: req.method!, url: req.url!, body: Buffer.concat(chunks).toString() };
      requests.push(seen);
      respond(res, seen, req);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  closers.push(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  return {
    requests,
    client: () => daemonClient({ origin, token: "local-token" }, new AbortController().signal),
  };
}
const json = (res: ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
};
const run = (
  client: ReturnType<Awaited<ReturnType<typeof daemon>>["client"]>,
  n: string,
  a: unknown,
) => callTool(client, n, a, new AbortController().signal, undefined, {});

/** Every gated tool: a sample call, the daemon route it posts to, and the fields the daemon sees. */
const GATED: [tool: string, args: Record<string, unknown>, route: string][] = [
  ["ant0_page_navigate", { url: "https://a.test/" }, "navigate"],
  ["ant0_page_navigate", { action: "reload" }, "navigate"],
  ["ant0_page_click", { ref: "e1" }, "click"],
  ["ant0_page_type", { ref: "e1", text: "x" }, "type"],
  ["ant0_page_fill_form", { fields: [{ ref: "e1", value: "x" }] }, "fill"],
  ["ant0_page_select", { ref: "e1", value: "x" }, "select"],
  ["ant0_page_press_key", { key: "Enter", ref: "e1" }, "key"],
  ["ant0_page_hover", { ref: "e1" }, "hover"],
  ["ant0_page_drag", { from: "e1", to_ref: "e2" }, "drag"],
  ["ant0_page_scroll", { to: "end" }, "scroll"],
  ["ant0_page_upload", { ref: "e1", files: ["/tmp/a.txt"] }, "upload"],
  ["ant0_page_downloads", { action: "save", path: "/tmp/x.bin" }, "downloads/save"],
  ["ant0_page_evaluate", { expression: "1+1" }, "evaluate"],
  ["ant0_page_dialog", { action: "accept" }, "dialog"],
  ["ant0_tabs", { action: "new" }, "tabs"],
  ["ant0_tabs", { action: "select", tab: "ABCD1234-EF56" }, "tabs"],
  ["ant0_tabs", { action: "close", tab: "ABCD1234-EF56" }, "tabs"],
];

describe("gated page tools", () => {
  it.each(GATED)(
    "%s %j: pending maps to approval_required, nothing else",
    async (tool, args, route) => {
      const d = await daemon((res) => json(res, 200, { approval: { id: AID, state: "pending" } }));
      const r = await run(d.client(), tool, { profile_id: ID, ...args });
      expect(r.isError).toBeUndefined();
      expect(r.structuredContent).toEqual({
        approval_required: { approval_id: AID, state: "pending" },
      });
      expect(d.requests).toHaveLength(1);
      expect(d.requests[0]!.url).toBe(`${P}/${route}`);
      expect(JSON.parse(d.requests[0]!.body)).not.toHaveProperty("approval_id");
    },
  );

  it.each(GATED)("%s %j: approval_id is passed through", async (tool, args, route) => {
    const d = await daemon((res) =>
      json(res, 200, { approval: { id: "other", state: "pending" } }),
    );
    await run(d.client(), tool, { profile_id: ID, ...args, approval_id: AID });
    expect(d.requests[0]!.url).toBe(`${P}/${route}`);
    expect(JSON.parse(d.requests[0]!.body)).toMatchObject({ approval_id: AID });
  });

  it("every gated tool declares approval_id and the approval_required output", () => {
    const gated = new Set(GATED.map(([tool]) => tool));
    expect(gated.size).toBe(14);
    for (const tool of PAGE_TOOLS.filter((t) => gated.has(t.name))) {
      expect(JSON.stringify(tool.inputSchema)).toContain("approval_id");
      expect(JSON.stringify(tool.outputSchema)).toContain('"approval_required":{');
      expect(tool.description).toContain("approval_required");
      expect(tool.description).toContain("ant0_human_wait");
    }
    for (const tool of PAGE_TOOLS.filter((t) => !gated.has(t.name))) {
      expect(JSON.stringify(tool.inputSchema)).not.toContain("approval_id");
      expect(JSON.stringify(tool.outputSchema)).not.toContain('"approval_required":{');
    }
  });

  it("a list action refuses approval_id; a malformed id is refused before the wire", async () => {
    const d = await daemon((res) => json(res, 200, {}));
    for (const [tool, args] of [
      ["ant0_tabs", { action: "list", approval_id: AID }],
      ["ant0_page_downloads", { action: "list", approval_id: AID }],
      ["ant0_page_dialog", { action: "list", approval_id: AID }],
      ["ant0_page_click", { ref: "e1", approval_id: "../x" }],
      ["ant0_page_click", { ref: "e1", approval_id: "" }],
    ] as const)
      expect(
        (await run(d.client(), tool, { profile_id: ID, ...args })).structuredContent,
      ).toMatchObject({ error: "mcp.arguments" });
    expect(d.requests).toEqual([]);
  });

  it("a normal success still passes through", async () => {
    const d = await daemon((res) => json(res, 200, { ok: true }));
    const r = await run(d.client(), "ant0_page_click", { profile_id: ID, ref: "e1" });
    expect(r.structuredContent).toEqual({ ok: true });
  });

  it("a malformed pending answer is approval_required, never success", async () => {
    for (const body of [
      { approval: { id: AID, state: "approved" } },
      { approval: { id: "bad id!", state: "pending" } },
      { approval: { id: AID, state: "pending" }, ok: true },
      { ok: true, approval: { id: AID, state: "pending" } },
      { approval: null },
    ]) {
      const d = await daemon((res) => json(res, 200, body));
      const r = await run(d.client(), "ant0_page_click", { profile_id: ID, ref: "e1" });
      expect(r.isError).toBe(true);
      expect(r.structuredContent).toMatchObject({ error: "mcp.approval_required" });
    }
  });
});

describe("approval guard", () => {
  const NON_GATED: [string, Record<string, unknown>][] = [
    ["ant0_page_snapshot", {}],
    ["ant0_page_wait_for", { text: "x" }],
    ["ant0_page_text", {}],
    ["ant0_page_extract", { fields: { a: "h1" } }],
    ["ant0_page_console", {}],
    ["ant0_page_network", {}],
    ["ant0_tabs", { action: "list" }],
    ["ant0_page_dialog", { action: "list" }],
    ["ant0_page_downloads", { action: "list" }],
  ];

  it.each(NON_GATED)(
    "%s %j: an {approval} answer is the approval_required failure",
    async (tool, args) => {
      const d = await daemon((res) => json(res, 200, { approval: { id: AID, state: "pending" } }));
      const r = await run(d.client(), tool, { profile_id: ID, ...args });
      expect(r.isError).toBe(true);
      expect(r.structuredContent).toMatchObject({ error: "mcp.approval_required" });
      expect(JSON.stringify(r)).not.toContain(AID);
    },
  );

  it("an {approval} key riding on an otherwise valid result is refused too", async () => {
    const d = await daemon((res) =>
      json(res, 200, { items: [], approval: { id: AID, state: "pending" } }),
    );
    const r = await run(d.client(), "ant0_tabs", { profile_id: ID, action: "list" });
    expect(r.structuredContent).toMatchObject({ error: "mcp.approval_required" });
  });
});

describe("approval failures", () => {
  const CASES: [status: number, code: string, failure: string][] = [
    [409, "page.approval_stale", "mcp.approval_stale"],
    [403, "page.approval_denied", "mcp.approval_denied"],
    [409, "page.approval_unavailable", "mcp.approval_unavailable"],
    [409, "human.pending", "mcp.human_pending"],
    [403, "page.blocked_domain", "mcp.blocked_domain"],
    [409, "page.ref_required", "mcp.ref_required"],
    [409, "page.frame_target", "mcp.frame_target"],
    [409, "page.approval_target_mismatch", "mcp.approval_target_mismatch"],
    [409, "page.rules_unreadable", "mcp.rules_unreadable"],
    [409, "page.blocked_frame", "mcp.blocked_frame"],
  ];
  it.each(CASES)("%i %s maps to %s with nothing from the daemon", async (status, code, failure) => {
    const d = await daemon((res) =>
      json(res, status, { error: code, message: "SECRET-TEXT", details: { request_id: "SECRET" } }),
    );
    const r = await run(d.client(), "ant0_page_press_key", { profile_id: ID, key: "Enter" });
    expect(r.isError).toBe(true);
    expect(r.structuredContent).toMatchObject({ error: failure });
    expect(JSON.stringify(r)).not.toContain("SECRET");
  });

  it("ref_required tells the agent what to do", async () => {
    const d = await daemon((res) => json(res, 409, { error: "page.ref_required", message: "m" }));
    const r = await run(d.client(), "ant0_page_press_key", { profile_id: ID, key: "Enter" });
    expect(r.structuredContent).toMatchObject({
      message: "This profile has approval rules: pass the element's ref.",
    });
  });
});
