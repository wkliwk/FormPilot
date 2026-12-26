import http from "http";
import https from "https";
import zlib from "zlib";
import { Readable } from "stream";
import { isIP, type LookupFunction } from "net";

/**
 * HTTP(S) transport that connects ONLY to an already-validated IP address.
 *
 * The hostname stays in the URL, so the Host header and the TLS SNI/servername
 * (and therefore certificate validation) still use the original name, but the
 * socket lookup is replaced with a function that always returns the pinned IP.
 * DNS is never consulted again, so a changed answer cannot redirect the
 * connection (DNS rebinding).
 */

export interface PinnedTarget {
  address: string;
  family: 4 | 6;
}

export interface PinnedInit {
  method?: string;
  headers?: HeadersInit;
  body?: string | Uint8Array | null;
}

/** A `net` lookup function that ignores the hostname and returns the pinned address. */
export function createPinnedLookup(target: PinnedTarget): LookupFunction {
  return (_hostname, options, callback) => {
    if (options && (options as { all?: boolean }).all) {
      (callback as unknown as (e: null, a: { address: string; family: number }[]) => void)(null, [
        { address: target.address, family: target.family },
      ]);
    } else {
      callback(null, target.address, target.family);
    }
  };
}

const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);

function decode(res: http.IncomingMessage): Readable {
  const enc = String(res.headers["content-encoding"] ?? "").toLowerCase();
  if (enc === "gzip" || enc === "x-gzip") return res.pipe(zlib.createGunzip());
  if (enc === "deflate") return res.pipe(zlib.createInflate());
  if (enc === "br") return res.pipe(zlib.createBrotliDecompress());
  return res;
}

export function pinnedRequest(
  url: URL,
  target: PinnedTarget,
  init: PinnedInit,
  signal: AbortSignal
): Promise<Response> {
  return new Promise<Response>((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason ?? new Error("Aborted"));

    const isHttps = url.protocol === "https:";
    const hostname = url.hostname.replace(/^\[|\]$/g, "");
    const headers: Record<string, string> = {};
    new Headers(init.headers).forEach((v, k) => {
      headers[k] = v;
    });
    if (!headers["accept-encoding"]) headers["accept-encoding"] = "gzip, deflate, br";
    const body = init.body == null ? undefined : typeof init.body === "string" ? Buffer.from(init.body) : Buffer.from(init.body);
    if (body && !headers["content-length"]) headers["content-length"] = String(body.byteLength);

    const options: https.RequestOptions = {
      protocol: url.protocol,
      hostname,
      port: url.port || (isHttps ? 443 : 80),
      path: `${url.pathname}${url.search}`,
      method: init.method ?? "GET",
      headers,
      lookup: createPinnedLookup(target),
      ...(isHttps ? { servername: isIP(hostname) !== 0 ? undefined : hostname } : {}),
    };

    const req = (isHttps ? https : http).request(options, (res) => {
      const status = res.statusCode ?? 502;
      const outHeaders = new Headers();
      for (const [k, v] of Object.entries(res.headers)) {
        if (v === undefined) continue;
        if (["content-encoding", "content-length", "transfer-encoding"].includes(k)) continue;
        if (Array.isArray(v)) v.forEach((x) => outHeaders.append(k, x));
        else outHeaders.set(k, v);
      }
      if (NULL_BODY_STATUSES.has(status)) {
        res.resume();
        return resolve(new Response(null, { status, headers: outHeaders }));
      }
      const stream = decode(res);
      const web = Readable.toWeb(stream) as unknown as ReadableStream<Uint8Array>;
      resolve(new Response(web, { status, headers: outHeaders }));
    });

    const onAbort = () => req.destroy(signal.reason instanceof Error ? signal.reason : new Error("Aborted"));
    signal.addEventListener("abort", onAbort, { once: true });
    req.on("close", () => signal.removeEventListener("abort", onAbort));
    req.on("error", reject);
    req.end(body);
  });
}
