/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-require-imports */
// Loads extension/background.js with a mocked chrome API and exercises SET_API_BASE.
type Listener = (msg: unknown, sender: unknown, send: (r: unknown) => void) => unknown;

function loadBackground(manifest: Record<string, unknown>) {
  jest.resetModules();
  let listener: Listener | undefined;
  const set = jest.fn().mockResolvedValue(undefined);
  const g = globalThis as any;
  g.importScripts = () => {
    g.FormPilotShared = require("../../../extension/shared.js");
  };
  g.chrome = {
    runtime: { id: "selfid", getManifest: () => manifest, onMessage: { addListener: (l: Listener) => (listener = l) } },
    action: { onClicked: { addListener: jest.fn() } },
    storage: { sync: { set, get: jest.fn().mockResolvedValue({}) } },
  };
  require("../../../extension/background.js");
  return { listener: listener as Listener, set };
}

function send(listener: Listener, msg: unknown, sender: unknown): Promise<any> {
  return new Promise((resolve) => {
    const ret = listener(msg, sender, resolve);
    if (ret !== true) setTimeout(() => resolve(undefined), 0);
  });
}

describe("SET_API_BASE", () => {
  it("rejects http://evil.test", async () => {
    const { listener, set } = loadBackground({});
    const res = await send(listener, { type: "SET_API_BASE", url: "http://evil.test" }, { id: "selfid" });
    expect(res.success).toBe(false);
    expect(set).not.toHaveBeenCalled();
  });

  it("rejects messages from another sender id or from a content script", async () => {
    const { listener, set } = loadBackground({});
    const url = "https://formpilot-brown.vercel.app";
    expect((await send(listener, { type: "SET_API_BASE", url }, { id: "other" })).success).toBe(false);
    expect((await send(listener, { type: "SET_API_BASE", url }, { id: "selfid", tab: { id: 1 } })).success).toBe(false);
    expect(set).not.toHaveBeenCalled();
  });

  it("accepts the production origin from the extension itself", async () => {
    const { listener, set } = loadBackground({});
    const res = await send(listener, { type: "SET_API_BASE", url: "https://formpilot-brown.vercel.app" }, { id: "selfid" });
    expect(res.success).toBe(true);
    expect(set).toHaveBeenCalledWith({ apiBase: "https://formpilot-brown.vercel.app" });
  });

  it("allows localhost only for unpacked (dev) builds", async () => {
    const dev = loadBackground({});
    expect((await send(dev.listener, { type: "SET_API_BASE", url: "http://localhost:3300" }, { id: "selfid" })).success).toBe(true);
    const packed = loadBackground({ update_url: "https://clients2.google.com/service/update2/crx" });
    expect((await send(packed.listener, { type: "SET_API_BASE", url: "http://localhost:3300" }, { id: "selfid" })).success).toBe(false);
  });
});
