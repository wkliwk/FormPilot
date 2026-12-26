/**
 * Security headers applied to every route via next.config.ts `headers()`.
 *
 * Verified from source before restricting anything (issue #442):
 * - No page in this app is meant to be embedded by other sites: share pages
 *   (/share/**) and /api/share-packet are plain pages/links, and the Chrome
 *   extension talks to the API via fetch (CORS), never via an iframe of the
 *   app. So frame-ancestors is 'none' everywhere.
 * - Google sign-in is a top-level redirect (NextAuth), Stripe checkout and
 *   billing portal are `window.location.href` redirects to Stripe-hosted
 *   pages. Neither needs script/frame allowances.
 * - Sentry (browser SDK + Replay) posts to *.ingest.sentry.io and uses a
 *   blob: worker for Replay compression.
 * - Fonts come from next/font/google, which self-hosts at build time.
 * - Images use blob: (upload previews) and data: (QR code).
 * - The webhook settings page does a browser fetch (no-cors) to a
 *   user-supplied https URL, so connect-src must allow https:.
 *
 * The CSP is shipped as Report-Only first: Next.js inline scripts need
 * 'unsafe-inline' without a nonce setup, and an enforcing policy could break
 * sign-in, Stripe or Sentry in ways we can only confirm in a real browser
 * session on a preview deployment.
 */

const isDev = process.env.NODE_ENV !== "production";

export function buildCsp(): string {
  const directives: Record<string, string[]> = {
    "default-src": ["'self'"],
    "script-src": ["'self'", "'unsafe-inline'", ...(isDev ? ["'unsafe-eval'"] : [])],
    "style-src": ["'self'", "'unsafe-inline'"],
    "img-src": ["'self'", "data:", "blob:"],
    "font-src": ["'self'", "data:"],
    "connect-src": [
      "'self'",
      "https://*.ingest.sentry.io",
      "https://*.ingest.us.sentry.io",
      "https://*.ingest.de.sentry.io",
      // Webhook "send test" fetches a user-configured URL from the browser.
      "https:",
    ],
    "worker-src": ["'self'", "blob:"],
    "frame-src": ["'none'"],
    "object-src": ["'none'"],
    "base-uri": ["'self'"],
    "form-action": ["'self'"],
    "frame-ancestors": ["'none'"],
  };
  return Object.entries(directives)
    .map(([k, v]) => `${k} ${v.join(" ")}`)
    .join("; ");
}

export function securityHeaders(): { key: string; value: string }[] {
  return [
    { key: "Content-Security-Policy-Report-Only", value: buildCsp() },
    { key: "X-Frame-Options", value: "DENY" },
    { key: "X-Content-Type-Options", value: "nosniff" },
    { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
    {
      key: "Permissions-Policy",
      value: "camera=(), microphone=(), geolocation=(), payment=(), usb=()",
    },
    {
      key: "Strict-Transport-Security",
      value: "max-age=63072000; includeSubDomains",
    },
  ];
}
