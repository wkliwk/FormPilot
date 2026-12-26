/**
 * Tests for the IP-pinned transport used by safeFetch (DNS rebinding defence).
 * A real local HTTP server stands in for the "validated" target; the hostname
 * in the URL is never resolvable, so a successful request proves the pinned
 * address was used and DNS was not consulted.
 */
import http from "http";
import https from "https";
import zlib from "zlib";
import type { AddressInfo } from "net";
import { pinnedRequest, createPinnedLookup } from "@/lib/pinned-request";

let server: http.Server;
let port: number;
let seen: { host?: string; method?: string; body: string }[] = [];

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      seen.push({ host: req.headers.host, method: req.method, body: Buffer.concat(chunks).toString() });
      if (req.url === "/redirect") {
        res.writeHead(302, { location: "http://127.0.0.1/admin" });
        return res.end();
      }
      if (req.url === "/gzip") {
        res.writeHead(200, { "content-encoding": "gzip", "content-type": "text/plain" });
        return res.end(zlib.gzipSync("hello zipped"));
      }
      if (req.url === "/empty") {
        res.writeHead(204);
        return res.end();
      }
      if (req.url === "/slow") return; // never respond
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("hello");
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  port = (server.address() as AddressInfo).port;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((r) => server.close(() => r()));
});

beforeEach(() => {
  seen = [];
});

const target = { address: "127.0.0.1", family: 4 as const };
const signal = () => AbortSignal.timeout(5000);

describe("pinnedRequest", () => {
  it("connects to the pinned IP while keeping the original Host header (no DNS lookup)", async () => {
    const res = await pinnedRequest(new URL(`http://never-resolves.invalid:${port}/x`), target, {}, signal());
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("hello");
    expect(seen[0].host).toBe(`never-resolves.invalid:${port}`);
  });

  it("sends method, headers and string body", async () => {
    const res = await pinnedRequest(
      new URL(`http://never-resolves.invalid:${port}/hook`),
      target,
      { method: "POST", headers: { "Content-Type": "application/json" }, body: '{"a":1}' },
      signal()
    );
    expect(res.status).toBe(200);
    expect(seen[0]).toMatchObject({ method: "POST", body: '{"a":1}' });
  });

  it("returns redirects as-is (does not follow)", async () => {
    const res = await pinnedRequest(new URL(`http://never-resolves.invalid:${port}/redirect`), target, {}, signal());
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("http://127.0.0.1/admin");
    expect(seen).toHaveLength(1);
  });

  it("decodes gzip bodies and handles empty (204) responses", async () => {
    const gz = await pinnedRequest(new URL(`http://never-resolves.invalid:${port}/gzip`), target, {}, signal());
    expect(await gz.text()).toBe("hello zipped");
    const empty = await pinnedRequest(new URL(`http://never-resolves.invalid:${port}/empty`), target, {}, signal());
    expect(empty.status).toBe(204);
  });

  it("aborts when the signal fires", async () => {
    await expect(
      pinnedRequest(new URL(`http://never-resolves.invalid:${port}/slow`), target, {}, AbortSignal.timeout(100))
    ).rejects.toBeDefined();
  });

  it("rejects if the signal is already aborted", async () => {
    await expect(
      pinnedRequest(new URL(`http://never-resolves.invalid:${port}/`), target, {}, AbortSignal.abort())
    ).rejects.toBeDefined();
  });

  it("uses the hostname as TLS servername so certificates validate against it", async () => {
    const spy = jest.spyOn(https, "request");
    await pinnedRequest(new URL("https://example.com:1/"), target, {}, signal()).catch(() => undefined);
    const opts = spy.mock.calls[0][0] as https.RequestOptions;
    expect(opts.hostname).toBe("example.com");
    expect(opts.servername).toBe("example.com");
    expect(opts.rejectUnauthorized).not.toBe(false);
    spy.mockRestore();
  });
});

describe("createPinnedLookup", () => {
  it("always answers with the pinned address, in both callback shapes", () => {
    const lookup = createPinnedLookup({ address: "93.184.216.34", family: 4 });
    const single = jest.fn();
    lookup("anything.example", {}, single);
    expect(single).toHaveBeenCalledWith(null, "93.184.216.34", 4);
    const all = jest.fn();
    lookup("anything.example", { all: true }, all);
    expect(all).toHaveBeenCalledWith(null, [{ address: "93.184.216.34", family: 4 }]);
  });
});
