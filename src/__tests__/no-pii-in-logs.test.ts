/**
 * Regression tests for issue #445: user-entered values must never reach logs.
 */

import fs from "fs";
import path from "path";
import { PDFDocument } from "pdf-lib";
import { fillPDF } from "../lib/pdf/fill";
import { redactUrl, redactMessage } from "../lib/logger";
import type { FormField } from "../lib/ai/analyze-form";

const SENTINEL = "TEST-SSN-123-45-6789";

function field(id: string, label: string, value: string): FormField {
  return {
    id,
    label,
    type: "text",
    required: false,
    explanation: "",
    example: "",
    commonMistakes: "",
    value,
  } as FormField;
}

async function pdfWith(fieldNames: string[], checkbox?: string): Promise<Buffer> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([600, 800]);
  const form = doc.getForm();
  fieldNames.forEach((n, i) =>
    form.createTextField(n).addToPage(page, { x: 50, y: 750 - i * 30, width: 200, height: 20 })
  );
  if (checkbox) form.createCheckBox(checkbox).addToPage(page, { x: 50, y: 500, width: 20, height: 20 });
  return Buffer.from(await doc.save());
}

describe("fillPDF logging (#445)", () => {
  let captured: string[];
  const spies: jest.SpyInstance[] = [];

  beforeEach(() => {
    captured = [];
    const grab = (...args: unknown[]) => {
      captured.push(args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" "));
    };
    for (const m of ["log", "warn", "error", "info", "debug"] as const) {
      spies.push(jest.spyOn(console, m).mockImplementation(grab));
    }
    spies.push(
      jest.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
        captured.push(String(chunk));
        return true;
      })
    );
  });

  afterEach(() => {
    spies.splice(0).forEach((s) => s.mockRestore());
  });

  it("does not log matched values", async () => {
    const buf = await pdfWith(["Social Security Number"]);
    await fillPDF(buf, [field("ssn", "Social Security Number", SENTINEL)]);
    const out = captured.join("\n");
    expect(out).toContain("[fillPDF] matched");
    expect(out).not.toContain(SENTINEL);
  });

  it("does not log values on type mismatch", async () => {
    // Text value written to a checkbox: not a valid boolean, falls into the mismatch path.
    const buf = await pdfWith([], "Social Security Number");
    await fillPDF(buf, [field("ssn", "Social Security Number", SENTINEL)]);
    expect(captured.join("\n")).not.toContain(SENTINEL);
  });

  it("source has no value interpolation in log or unmatched calls", () => {
    const src = fs.readFileSync(path.join(__dirname, "../lib/pdf/fill.ts"), "utf8");
    const offenders = src
      .split("\n")
      .filter((l) => /console\.|log\.|unmatched\.push/.test(l))
      .filter((l) => /\b(match|fv|field)\.value\b(?!\.length)/.test(l));
    expect(offenders).toEqual([]);
  });
});

describe("log redaction helpers (#445)", () => {
  it("redactUrl strips query, fragment and credentials", () => {
    expect(redactUrl("https://user:pw@example.com/a/b?token=secret#frag")).toBe("https://example.com/a/b");
    expect(redactUrl("not a url")).toBe("[invalid-url]");
  });

  it("redactMessage redacts URLs in text and truncates", () => {
    const msg = redactMessage("failed GET https://api.x.com/v1?key=SECRET123 boom");
    expect(msg).not.toContain("SECRET123");
    expect(redactMessage("a".repeat(500)).length).toBeLessThanOrEqual(201);
  });
});
