import assert from "node:assert/strict";
import { test } from "node:test";
import { ScriptedGateway } from "../src/agent/scripted.ts";
import { Store } from "../src/domain/store.ts";
import { ShiftleadMcpServer } from "../src/mcp/server.ts";
import { TOOLS } from "../src/tools/index.ts";

const fixedClock = () => "2026-12-09T10:00:00.000Z";

test("the MCP endpoint lists the same tools and enforces the bound user's permissions", async () => {
  const store = new Store(fixedClock);
  const server = new ShiftleadMcpServer();
  const port = await server.listen(0);
  const calls: string[] = [];
  const endpoint = server.bind("t1", {
    store, user: store.personByName("Marta Ruiz")!, model: new ScriptedGateway([]), rootDir: process.cwd(), noteCache: new Map(),
  }, { onCall: (_id, name) => calls.push(name) });
  const rpc = async (method: string, params: unknown, id: number | null = 1) => {
    const res = await fetch(`http://127.0.0.1:${port}${endpoint}`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", ...(id === null ? {} : { id }), method, params }),
    });
    return res.status === 202 ? undefined : ((await res.json()) as any);
  };
  try {
    const init = await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } });
    assert.equal(init.result.protocolVersion, "2025-06-18");
    assert.equal(await rpc("notifications/initialized", {}, null), undefined);

    const list = await rpc("tools/list", {});
    assert.deepEqual(list.result.tools.map((t: any) => t.name), TOOLS.map((t) => t.definition.name));

    const denied = await rpc("tools/call", { name: "get_sales", arguments: { location_id: "MAD-CEN", date_from: "2026-12-01", date_to: "2026-12-07" } });
    assert.equal(denied.result.isError, true);
    assert.match(denied.result.content[0].text, /cannot see or change MAD-CEN/);

    const own = await rpc("tools/call", { name: "get_stock", arguments: { location_id: "VLC-RUZ", only_below_par: true } });
    assert.equal(own.result.isError, false);
    assert.deepEqual(calls, ["get_sales", "get_stock"]);

    const other = await fetch(`http://127.0.0.1:${port}/mcp/unknown`, { method: "POST", body: "{}" });
    assert.equal(other.status, 404);
  } finally {
    await server.close();
  }
});
