/**
 * @jest-environment jsdom
 */
// eslint-disable-next-line @typescript-eslint/no-require-imports
const shared = require("../../../extension/shared.js");

function visible(el: Element): void {
  el.getBoundingClientRect = () =>
    ({ width: 100, height: 20, top: 10, left: 10, right: 110, bottom: 30 }) as DOMRect;
}

function mount(html: string): HTMLElement {
  document.body.innerHTML = html;
  const els = document.body.querySelectorAll("input,textarea,select");
  els.forEach((e) => visible(e));
  return document.body;
}

function input(selector: string): HTMLInputElement {
  return document.querySelector(selector) as HTMLInputElement;
}

describe("getSkipReason", () => {
  it("accepts a visible text input", () => {
    mount('<input id="a" type="text">');
    expect(shared.getSkipReason(input("#a"))).toBeNull();
  });

  it.each([
    ['<input id="a" type="password">', "password"],
    ['<input id="a" type="file">', "file"],
    ['<input id="a" type="hidden">', "hidden"],
    ['<input id="a" disabled>', "disabled"],
    ['<input id="a" readonly>', "readonly"],
    ['<input id="a" autocomplete="cc-number">', "cc-number"],
    ['<input id="a" autocomplete="cc-csc">', "cc-csc"],
    ['<input id="a" autocomplete="one-time-code">', "otp"],
    ['<input id="a" style="display:none">', "display none"],
    ['<input id="a" style="visibility:hidden">', "visibility hidden"],
    ['<div style="display:none"><input id="a"></div>', "hidden ancestor"],
    ['<div aria-hidden="true"><input id="a"></div>', "aria-hidden ancestor"],
    ['<input id="a" autocomplete="off" tabindex="-1">', "honeypot"],
  ])("skips %s (%s)", (html) => {
    mount(html);
    expect(shared.getSkipReason(input("#a"))).not.toBeNull();
  });

  it("skips zero-size and off-screen inputs", () => {
    mount('<input id="a"><input id="b">');
    input("#a").getBoundingClientRect = () =>
      ({ width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0 }) as DOMRect;
    input("#b").getBoundingClientRect = () =>
      ({ width: 100, height: 20, top: 0, left: -500, right: -400, bottom: 20 }) as DOMRect;
    expect(shared.isSafeToUse(input("#a"))).toBe(false);
    expect(shared.isSafeToUse(input("#b"))).toBe(false);
  });

  it("a hidden input labelled SSN is not safe to scan or fill", () => {
    mount('<label for="ssn">SSN</label><input id="ssn" style="display:none">');
    expect(shared.isSafeToUse(input("#ssn"))).toBe(false);
  });
});

describe("normalizeApiBase", () => {
  it("accepts the production origin", () => {
    expect(shared.normalizeApiBase("https://formpilot-brown.vercel.app/", false)).toBe(
      "https://formpilot-brown.vercel.app"
    );
  });

  it.each([
    "http://evil.test",
    "https://evil.test",
    "http://formpilot-brown.vercel.app",
    "https://formpilot-brown.vercel.app.evil.test",
    "https://user:pw@formpilot-brown.vercel.app",
    "javascript:alert(1)",
    "not a url",
    "",
  ])("rejects %s", (url) => {
    expect(shared.normalizeApiBase(url, true)).toBeNull();
  });

  it("allows localhost only when allowDev is true", () => {
    expect(shared.normalizeApiBase("http://localhost:3300", true)).toBe("http://localhost:3300");
    expect(shared.normalizeApiBase("http://localhost:3300", false)).toBeNull();
  });
});

describe("DOM builders", () => {
  const payload = "<img src=x onerror=alert(1)>";

  it("renders a hostile label as text in the field card", () => {
    const card = shared.buildFieldCard(document, {
      label: payload, type: payload, explanation: payload, example: payload,
      commonMistakes: payload, value: payload, confidence: 0.9,
    });
    expect(card.querySelector("img")).toBeNull();
    expect(card.querySelector(".field-label").textContent).toBe(payload);
    expect(card.textContent).toContain(payload);
  });

  it("renders a hostile label as text in the tooltip", () => {
    const tip = shared.buildTooltip(document, { label: payload, explanation: payload, example: payload });
    expect(tip.querySelector("img")).toBeNull();
    expect(tip.querySelector(".formpilot-tooltip-header").textContent).toBe(payload);
  });

  it("renders skipped field labels as text in the fill summary", () => {
    const summary = shared.buildFillSummary(document, {
      filled: 1, updatedAfterReaction: 0, skipped: 1,
      skippedFields: [{ label: payload, reason: payload }],
    });
    expect(summary.querySelector("img")).toBeNull();
    expect(summary.textContent).toContain("1 field filled");
    expect(summary.querySelector("li strong").textContent).toBe(payload);
  });
});

describe("sensitive field detection", () => {
  it.each([
    [{ label: "x", profileKey: "ssn" }, true],
    [{ label: "x", profileKey: "annualIncome" }, true],
    [{ label: "Date of Birth" }, true],
    [{ label: "Driver's licence no." }, true],
    [{ label: "Tax ID (TIN)" }, true],
    [{ label: "Full name", profileKey: "firstName" }, false],
    [{ label: "Email" }, false],
  ])("isSensitiveField(%j) = %s", (fv, expected) => {
    expect(shared.isSensitiveField(fv, null)).toBe(expected);
  });

  it("masks previews", () => {
    expect(shared.maskPreview("123456789")).toBe("•••••6789");
    expect(shared.maskPreview("1234")).toBe("••••");
    expect(shared.maskPreview("ab")).toBe("••");
    expect(shared.maskPreview("")).toBe("");
  });
});
