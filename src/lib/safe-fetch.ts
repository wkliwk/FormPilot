import { lookup } from "dns/promises";
import { isIP } from "net";
import { pinnedRequest, type PinnedTarget } from "@/lib/pinned-request";

/**
 * SSRF guard: validate and fetch user-supplied URLs.
 *
 * The hostname is resolved exactly once per hop. Every returned address must be
 * public, and the connection is then made to that validated IP (see
 * pinned-request.ts), so a second, different DNS answer cannot be used to
 * reach an internal address (DNS rebinding). Host/SNI keep the original name.
 */

export class UnsafeUrlError extends Error {
  constructor(message = "URL not allowed") {
    super(message);
    this.name = "UnsafeUrlError";
  }
}

const BLOCKED_HOST_SUFFIXES = [".localhost", ".internal", ".local", ".localdomain", ".home.arpa"];

function parseIPv4(ip: string): number[] | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  const nums = parts.map((p) => (/^\d{1,3}$/.test(p) ? Number(p) : NaN));
  if (nums.some((n) => Number.isNaN(n) || n > 255)) return null;
  return nums;
}

function isBlockedIPv4Octets([a, b, c]: number[]): boolean {
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 0 && c === 0) ||
    (a === 192 && b === 0 && c === 2) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) ||
    (a === 198 && b === 51 && c === 100) ||
    (a === 203 && b === 0 && c === 113) ||
    a >= 224
  );
}

/** Expand an IPv6 literal (no brackets, no zone) into 8 16-bit groups. */
function parseIPv6(ip: string): number[] | null {
  let addr = ip.split("%")[0].toLowerCase();
  const lastColon = addr.lastIndexOf(":");
  const tail = addr.slice(lastColon + 1);
  if (tail.includes(".")) {
    const v4 = parseIPv4(tail);
    if (!v4) return null;
    addr =
      addr.slice(0, lastColon + 1) +
      ((v4[0] << 8) | v4[1]).toString(16) +
      ":" +
      ((v4[2] << 8) | v4[3]).toString(16);
  }
  const halves = addr.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":") : [];
  const rest = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const missing = 8 - head.length - rest.length;
  if (halves.length === 1 ? head.length !== 8 : missing < 1) return null;
  const groups = [...head, ...(halves.length === 2 ? Array(missing).fill("0") : []), ...rest];
  const nums = groups.map((g) => (/^[0-9a-f]{1,4}$/.test(g) ? parseInt(g, 16) : NaN));
  if (nums.length !== 8 || nums.some((n) => Number.isNaN(n))) return null;
  return nums;
}

const embeddedV4 = (hi: number, lo: number): number[] => [hi >> 8, hi & 255, lo >> 8, lo & 255];

/** True if the IP literal is not a safe public unicast address. Unparseable input is blocked. */
export function isBlockedIp(raw: string): boolean {
  const ip = raw.replace(/^\[|\]$/g, "");
  const family = isIP(ip.split("%")[0]);
  if (family === 4) {
    const o = parseIPv4(ip);
    return !o || isBlockedIPv4Octets(o);
  }
  if (family === 6) {
    const g = parseIPv6(ip);
    if (!g) return true;
    const [g0, g1, g2, g3, g4, g5, g6, g7] = g;
    if (g.every((x) => x === 0)) return true; // ::
    if (g.slice(0, 7).every((x) => x === 0) && g7 === 1) return true; // ::1
    if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && (g5 === 0xffff || g5 === 0)) {
      return true; // IPv4-mapped (::ffff:a.b.c.d) and deprecated IPv4-compatible (::a.b.c.d)
    }
    if (g0 === 0x64 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
      return isBlockedIPv4Octets(embeddedV4(g6, g7)); // NAT64
    }
    if (g0 === 0x2002) return isBlockedIPv4Octets(embeddedV4(g1, g2)); // 6to4
    if ((g0 & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
    if ((g0 & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
    if ((g0 & 0xffc0) === 0xfec0) return true; // fec0::/10 site-local
    if ((g0 & 0xff00) === 0xff00) return true; // multicast
    if (g0 === 0x2001 && g1 === 0x0db8) return true; // documentation
    if (g0 === 0x0100 && g1 === 0 && g2 === 0 && g3 === 0) return true; // discard
    return false;
  }
  return true;
}

export interface ResolvedPublicUrl {
  url: URL;
  /** The validated address the connection must be pinned to. */
  target: PinnedTarget;
}

/**
 * Parse and validate a URL: http(s) only, no credentials, and every address
 * the host resolves to must be public. Resolves DNS once and returns the
 * validated address to connect to.
 */
export async function resolvePublicHttpUrl(raw: string): Promise<ResolvedPublicUrl> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new UnsafeUrlError();
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new UnsafeUrlError();
  if (url.username || url.password) throw new UnsafeUrlError();

  const host = url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
  if (!host) throw new UnsafeUrlError();

  const literalFamily = isIP(host);
  if (literalFamily) {
    if (isBlockedIp(host)) throw new UnsafeUrlError();
    return { url, target: { address: host, family: literalFamily === 6 ? 6 : 4 } };
  }

  if (host === "localhost" || BLOCKED_HOST_SUFFIXES.some((s) => host.endsWith(s))) {
    throw new UnsafeUrlError();
  }

  let addresses: { address: string; family: number }[];
  try {
    addresses = await lookup(host, { all: true, verbatim: true });
  } catch {
    throw new UnsafeUrlError("Host could not be resolved");
  }
  if (addresses.length === 0 || addresses.some((a) => isBlockedIp(a.address))) {
    throw new UnsafeUrlError();
  }
  const first = addresses[0];
  return { url, target: { address: first.address, family: first.family === 6 ? 6 : 4 } };
}

/** Validate a URL (see resolvePublicHttpUrl) and return it. */
export async function assertPublicHttpUrl(raw: string): Promise<URL> {
  return (await resolvePublicHttpUrl(raw)).url;
}

export interface SafeFetchOptions {
  init?: { method?: string; headers?: HeadersInit; body?: string | Uint8Array | null };
  /** Max redirect hops to follow (each is re-validated). 0 = never follow. Default 3. */
  maxRedirects?: number;
  /** Overall timeout across all hops and body read. Default 10s. */
  timeoutMs?: number;
  /** Response body is truncated at this many bytes. Default 512 KB. */
  maxBytes?: number;
}

export interface SafeFetchResult {
  status: number;
  ok: boolean;
  headers: Headers;
  body: Uint8Array;
  finalUrl: string;
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

async function readCapped(res: Response, maxBytes: number): Promise<Uint8Array> {
  if (!res.body) return new Uint8Array(0);
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (total < maxBytes) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    total += value.byteLength;
  }
  await reader.cancel().catch(() => {});
  const out = new Uint8Array(Math.min(total, maxBytes));
  let offset = 0;
  for (const c of chunks) {
    const slice = c.subarray(0, Math.min(c.byteLength, out.byteLength - offset));
    out.set(slice, offset);
    offset += slice.byteLength;
    if (offset >= out.byteLength) break;
  }
  return out;
}

/** HTTP fetch with SSRF validation and IP pinning on the first URL and on every redirect hop. */
export async function safeFetch(rawUrl: string, opts: SafeFetchOptions = {}): Promise<SafeFetchResult> {
  const { init, maxRedirects = 3, timeoutMs = 10_000, maxBytes = 512 * 1024 } = opts;
  const signal = AbortSignal.timeout(timeoutMs);
  let current = rawUrl;

  for (let hop = 0; ; hop++) {
    // Resolve + validate once, then connect to exactly that IP (no second DNS lookup).
    const { url, target } = await resolvePublicHttpUrl(current);
    const res = await pinnedRequest(url, target, init ?? {}, signal);

    if (REDIRECT_STATUSES.has(res.status) && maxRedirects > 0) {
      const location = res.headers.get("location");
      await res.body?.cancel().catch(() => {});
      if (!location) throw new UnsafeUrlError("Redirect without Location");
      if (hop >= maxRedirects) throw new UnsafeUrlError("Too many redirects");
      try {
        current = new URL(location, url).toString();
      } catch {
        throw new UnsafeUrlError();
      }
      continue;
    }

    const body = await readCapped(res, maxBytes);
    return { status: res.status, ok: res.ok, headers: res.headers, body, finalUrl: url.toString() };
  }
}
