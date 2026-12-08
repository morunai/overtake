import { test } from "node:test";
import assert from "node:assert/strict";
import { PanelHub, type HubEnv } from "../../extension/src/background/panel-hub.ts";
import { isCurrentDetail } from "../../extension/src/panel/detail.ts";
import type { PanelRequest } from "../../extension/src/panel/types.ts";

function setup() {
  let onMessage!: (message: PanelRequest) => Promise<void>;
  let disconnect!: () => void;
  const messages: any[] = [];
  const port = {
    postMessage: (message: unknown) => messages.push(message),
    onMessage: { addListener: (listener: typeof onMessage) => { onMessage = listener; } },
    onDisconnect: { addListener: (listener: () => void) => { disconnect = listener; } },
  } as unknown as chrome.runtime.Port;
  const env: HubEnv = { space: () => null, toAgent: () => false, agentConnected: () => false, send: async <T>() => ({ body: "{}", base64Encoded: false }) as T };
  const hub = new PanelHub(env);
  hub.connect(port, async () => 1);
  return { hub, messages, request: (message: PanelRequest) => onMessage(message), disconnect: () => disconnect() };
}

test("panel masks JSON credentials before truncating large request payloads", async () => {
  const { hub, messages, request, disconnect } = setup();
  try {
    hub.onCdp(1, undefined, "Network.requestWillBeSent", {
      requestId: "large", type: "Fetch", request: {
        method: "POST", url: "https://example.test/login", headers: { "Content-Type": "application/json" },
        postData: JSON.stringify({ password: "dummy-password", token: "dummy-token", padding: "x".repeat(21_000) }),
      },
    });
    await request({ type: "detail", tabId: 1, id: "large" });
    const { detail } = messages.find((m) => m.type === "panel:detail");
    assert.ok(detail.postData.length <= 20_000);
    assert.doesNotMatch(detail.postData, /dummy-password|dummy-token/);
    assert.match(detail.postData, /redacted/);
  } finally { disconnect(); }
});

test("panel masks structured console credentials before clipping text", async () => {
  const { hub, messages, request, disconnect } = setup();
  try {
    hub.onCdp(1, undefined, "Runtime.consoleAPICalled", { type: "log", args: [
      { type: "string", value: JSON.stringify({ password: "dummy-password", padding: "x".repeat(5000) }) },
    ] });
    await request({ type: "watch", windowId: 7 });
    assert.doesNotMatch(messages.at(-1).console[0].text, /dummy-password/);
    hub.onCdp(1, undefined, "Runtime.consoleAPICalled", { type: "log", args: [
      { type: "object", preview: { properties: [{ name: "access_token", value: "dummy-token" }, { name: "status", value: "ok" }] } },
    ] });
    await request({ type: "watch", windowId: 7 });
    assert.doesNotMatch(messages.at(-1).console[1].text, /dummy-token/);
    assert.match(messages.at(-1).console[1].text, /status: ok/);
  } finally { disconnect(); }
});

test("panel detail replies carry tab and request context even when missing", async () => {
  const { messages, request, disconnect } = setup();
  try {
    await request({ type: "detail", tabId: 12, id: "gone", body: true });
    assert.deepEqual(messages, [{ type: "panel:detail", tabId: 12, id: "gone", detail: null }]);
  } finally { disconnect(); }
});


test("panel ignores late detail replies from another tab or request", () => {
  assert.equal(isCurrentDetail(2, "same-id", { tabId: 1, id: "same-id" }), false, "same id in the previous tab");
  assert.equal(isCurrentDetail(2, "new-id", { tabId: 2, id: "old-id" }), false, "previous selection in the same tab");
  assert.equal(isCurrentDetail(2, null, { tabId: 2, id: "old-id" }), false, "selection cleared on tab switch");
  assert.equal(isCurrentDetail(null, "id", { tabId: null, id: "id" }), false, "no active tab");
  assert.equal(isCurrentDetail(2, "id", { tabId: 2, id: "id" }), true);
});
