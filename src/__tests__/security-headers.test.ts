import nextConfig from "../../next.config";
import { buildCsp } from "@/lib/security-headers";

async function headersFor(path: string): Promise<Record<string, string>> {
  const rules = (await nextConfig.headers?.()) ?? [];
  const out: Record<string, string> = {};
  for (const rule of rules) {
    // Only the catch-all rule is used; make sure it matches the path.
    const re = new RegExp("^" + rule.source.replace(/\(\.\*\)/g, ".*") + "$");
    if (re.test(path)) for (const h of rule.headers) out[h.key.toLowerCase()] = h.value;
  }
  return out;
}

describe("security headers (#442)", () => {
  it.each(["/", "/login", "/api/stats", "/share/fill/abc"])("sets all headers on %s", async (path) => {
    const h = await headersFor(path);
    expect(h["content-security-policy-report-only"]).toContain("frame-ancestors 'none'");
    expect(h["x-frame-options"]).toBe("DENY");
    expect(h["x-content-type-options"]).toBe("nosniff");
    expect(h["referrer-policy"]).toBe("strict-origin-when-cross-origin");
    expect(h["permissions-policy"]).toMatch(/camera=\(\)/);
    const hsts = /max-age=(\d+)/.exec(h["strict-transport-security"] ?? "");
    expect(Number(hsts?.[1])).toBeGreaterThanOrEqual(31536000);
  });

  it("CSP is report-only and restricts objects, base-uri and sentry origin", () => {
    const csp = buildCsp();
    expect(csp).toContain("object-src 'none'");
    expect(csp).toContain("base-uri 'self'");
    expect(csp).toContain("https://*.ingest.sentry.io");
  });
});
