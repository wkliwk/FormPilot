/**
 * @jest-environment jsdom
 */
/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-require-imports */
// Drives extension/content.js (FILL_FIELDS) with a mocked chrome API.
export {};
type Listener = (msg: unknown, sender: unknown, send: (r: unknown) => void) => unknown;

const FIELD_SELECTORS = "input,textarea,select";

function mount(html: string): void {
  document.body.innerHTML = html;
  document.body.querySelectorAll(FIELD_SELECTORS).forEach((e) => {
    e.getBoundingClientRect = () =>
      ({ width: 100, height: 20, top: 10, left: 10, right: 110, bottom: 30 }) as DOMRect;
  });
}

function loadContent(opts: { trusted?: boolean } = {}) {
  jest.resetModules();
  let listener: Listener | undefined;
  const sendMessage = jest.fn();
  const g = globalThis as any;
  g.chrome = {
    runtime: {
      id: "selfid",
      sendMessage,
      onMessage: { addListener: (l: Listener) => (listener = l) },
    },
    storage: { local: { get: jest.fn().mockResolvedValue({}), set: jest.fn() } },
  };
  g.FormPilotShared = require("../../../extension/shared.js");
  g.FormPilotShared.__requireTrustedClicks = opts.trusted ?? false;
  require("../../../extension/content.js");
  return { listener: listener as Listener, sendMessage };
}

function fill(listener: Listener, data: unknown[]): Promise<any> {
  jest.useFakeTimers();
  const p = new Promise((resolve) => listener({ type: "FILL_FIELDS", data }, {}, resolve));
  jest.advanceTimersByTime(600);
  jest.useRealTimers();
  return p;
}

const val = (sel: string) => (document.querySelector(sel) as HTMLInputElement).value;
const buttons = (label: string) =>
  Array.from(document.querySelectorAll<HTMLButtonElement>(".formpilot-confirm button")).filter((b) =>
    (b.textContent || "").startsWith(label)
  );

const FORM = `
  <input id="name" type="text">
  <input id="ssn" type="text">
  <input id="dob" type="text">
  <input id="inc" type="text">`;
const makeData = () => [
  { index: 0, label: "Full name", value: "Ada Lovelace", profileKey: "firstName" },
  { index: 1, label: "Social Security Number", value: "1234", profileKey: "ssn" },
  { index: 2, label: "Date of birth", value: "1990-01-02", profileKey: "dateOfBirth" },
  { index: 3, label: "Annual income", value: "85000", profileKey: "annualIncome" },
];

describe("sensitive field confirmation", () => {
  it("fills normal fields at once and leaves sensitive ones empty until confirmed", async () => {
    mount(FORM);
    const { listener } = loadContent();
    const res = await fill(listener, makeData());
    expect(val("#name")).toBe("Ada Lovelace");
    expect(val("#ssn")).toBe("");
    expect(val("#dob")).toBe("");
    expect(val("#inc")).toBe("");
    expect(res.stats.filled).toBe(1);
    expect(res.stats.needsConfirmation).toBe(3);
    // delayed re-scan must not bypass the prompt
    expect(val("#ssn")).toBe("");
  });

  it("fills only after the user presses Fill", async () => {
    mount(FORM);
    const { listener } = loadContent();
    await fill(listener, makeData());
    buttons("Fill")[0].click();
    expect(val("#ssn")).toBe("1234");
    expect(val("#dob")).toBe("");
  });

  it("leaves a skipped field empty", async () => {
    mount(FORM);
    const { listener } = loadContent();
    await fill(listener, makeData());
    buttons("Skip")[0].click();
    expect(val("#ssn")).toBe("");
    buttons("Fill")[0].click(); // next remaining prompt (dob)
    expect(val("#ssn")).toBe("");
    expect(val("#dob")).toBe("1990-01-02");
  });

  it("detects sensitive fields by label even without a profile key", async () => {
    mount('<input id="a" type="text">');
    const { listener } = loadContent();
    await fill(listener, [{ index: 0, label: "Passport No.", value: "X123" }]);
    expect(val("#a")).toBe("");
    expect(document.querySelectorAll(".formpilot-confirm").length).toBe(1);
  });

  it("never fills password or card fields, even after confirm", async () => {
    mount('<input id="p" type="password"><input id="c" autocomplete="cc-number">');
    const { listener } = loadContent();
    await fill(listener, [
      { index: 0, label: "Password", value: "pw" },
      { index: 1, label: "Card", value: "4111", profileKey: "creditCard" },
    ]);
    expect(document.querySelectorAll(".formpilot-confirm button").length).toBe(0);
    expect(val("#p")).toBe("");
    expect(val("#c")).toBe("");
  });

  it("does not put the full value in the page or send anything out", async () => {
    mount(FORM);
    const { listener, sendMessage } = loadContent();
    await fill(listener, makeData());
    expect(document.body.textContent).not.toContain("85000");
    expect(document.body.textContent).not.toContain("1990-01-02");
    expect(sendMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: "ANALYZE_FIELDS" }));
    const sent = JSON.stringify(sendMessage.mock.calls);
    expect(sent).not.toContain("1234");
    expect(sent).not.toContain("85000");
  });

  it("ignores untrusted (script-generated) clicks on the prompt", async () => {
    mount(FORM);
    const { listener } = loadContent({ trusted: true });
    await fill(listener, makeData());
    // dispatchEvent-created events are isTrusted=false
    buttons("Fill")[0].dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(val("#ssn")).toBe("");
  });
});
