import { lookup } from "dns/promises";
import { pinnedRequest } from "@/lib/pinned-request";
import { assertPublicHttpUrl, isBlockedIp, safeFetch, UnsafeUrlError } from "@/lib/safe-fetch";

jest.mock("dns/promises", () => ({ lookup: jest.fn() }));
jest.mock("@/lib/pinned-request", () => ({ pinnedRequest: jest.fn() }));
const lookupMock = lookup as unknown as jest.Mock;

// Stand-in for the pinned transport: (url, target, init, signal) => Response
const fetchMock = pinnedRequest as unknown as jest.Mock;
beforeEach(() => {
  jest.resetAllMocks();
  lookupMock.mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
});

const HOSTILE = [
  "http://localhost/",
  "http://LOCALHOST:3000/",
  "http://foo.localhost/",
  "http://127.0.0.1/",
  "http://127.1/",
  "http://0x7f.1/",
  "http://2130706433/",
  "http://0/",
  "http://0.0.0.0/",
  "http://[::1]/",
  "http://[::]/",
  "http://[::ffff:7f00:1]/",
  "http://[::ffff:127.0.0.1]/",
  "http://[fd00::1]/",
  "http://[fe80::1]/",
  "http://[64:ff9b::7f00:1]/",
  "http://[2002:7f00:1::]/",
  "http://169.254.169.254/latest/meta-data/",
  "http://metadata.google.internal/",
  "http://printer.local/",
  "http://10.0.0.5/",
  "http://172.16.0.1/",
  "http://192.168.1.1/",
  "http://100.64.0.1/",
  "http://user:pass@example.com/",
  "http://user@example.com/",
  "ftp://example.com/",
  "file:///etc/passwd",
  "javascript:alert(1)",
  "not a url",
];

describe("assertPublicHttpUrl", () => {
  it.each(HOSTILE)("rejects %s", async (u) => {
    await expect(assertPublicHttpUrl(u)).rejects.toBeInstanceOf(UnsafeUrlError);
  });

  it("rejects a hostname that resolves to a private address", async () => {
    lookupMock.mockResolvedValue([{ address: "10.0.0.5", family: 4 }]);
    await expect(assertPublicHttpUrl("http://evil.example/")).rejects.toBeInstanceOf(UnsafeUrlError);
  });

  it("rejects if ANY resolved address is private", async () => {
    lookupMock.mockResolvedValue([
      { address: "93.184.216.34", family: 4 },
      { address: "::1", family: 6 },
    ]);
    await expect(assertPublicHttpUrl("http://mixed.example/")).rejects.toBeInstanceOf(UnsafeUrlError);
  });

  it("rejects unresolvable hosts", async () => {
    lookupMock.mockRejectedValue(new Error("ENOTFOUND"));
    await expect(assertPublicHttpUrl("http://nope.example/")).rejects.toBeInstanceOf(UnsafeUrlError);
  });

  it("allows public hostnames and public IP literals", async () => {
    await expect(assertPublicHttpUrl("https://example.com/form")).resolves.toBeInstanceOf(URL);
    await expect(assertPublicHttpUrl("http://93.184.216.34/")).resolves.toBeInstanceOf(URL);
    await expect(assertPublicHttpUrl("http://[2606:2800:220:1::1]/")).resolves.toBeInstanceOf(URL);
  });
});

describe("isBlockedIp", () => {
  it("handles public and malformed input", () => {
    expect(isBlockedIp("8.8.8.8")).toBe(false);
    expect(isBlockedIp("2001:4860:4860::8888")).toBe(false);
    expect(isBlockedIp("garbage")).toBe(true);
  });
});

describe("safeFetch", () => {
  const html = () => new Response("<form></form>", { status: 200, headers: { "content-type": "text/html" } });
  const redirect = (to: string, status = 302) => new Response(null, { status, headers: { location: to } });

  it("fetches a public URL, pinned to the validated address", async () => {
    fetchMock.mockResolvedValueOnce(html());
    const r = await safeFetch("https://example.com/");
    expect(r.ok).toBe(true);
    expect(new TextDecoder().decode(r.body)).toBe("<form></form>");
    expect(fetchMock.mock.calls[0][0].toString()).toBe("https://example.com/");
    expect(fetchMock.mock.calls[0][1]).toEqual({ address: "93.184.216.34", family: 4 });
  });

  describe("DNS rebinding", () => {
    it("connects to the first validated IP; a later private DNS answer is never used", async () => {
      lookupMock
        .mockResolvedValueOnce([{ address: "93.184.216.34", family: 4 }])
        .mockResolvedValue([{ address: "169.254.169.254", family: 4 }]);
      fetchMock.mockResolvedValueOnce(html());
      await safeFetch("https://rebind.example/");
      expect(lookupMock).toHaveBeenCalledTimes(1);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(fetchMock.mock.calls[0][1]).toEqual({ address: "93.184.216.34", family: 4 });
    });

    it("pins IPv6 answers with family 6", async () => {
      lookupMock.mockResolvedValue([{ address: "2606:2800:220:1::1", family: 6 }]);
      fetchMock.mockResolvedValueOnce(html());
      await safeFetch("https://v6.example/");
      expect(fetchMock.mock.calls[0][1]).toEqual({ address: "2606:2800:220:1::1", family: 6 });
    });

    it("pins IP-literal URLs to the literal", async () => {
      fetchMock.mockResolvedValueOnce(html());
      await safeFetch("http://93.184.216.34/");
      expect(lookupMock).not.toHaveBeenCalled();
      expect(fetchMock.mock.calls[0][1]).toEqual({ address: "93.184.216.34", family: 4 });
    });

    it("re-resolves and re-pins each redirect hop independently", async () => {
      lookupMock.mockImplementation(async (h: string) => [
        { address: h === "b.example" ? "8.8.4.4" : "93.184.216.34", family: 4 },
      ]);
      fetchMock.mockResolvedValueOnce(redirect("https://b.example/")).mockResolvedValueOnce(html());
      await safeFetch("https://a.example/");
      expect(fetchMock.mock.calls[0][1].address).toBe("93.184.216.34");
      expect(fetchMock.mock.calls[1][1].address).toBe("8.8.4.4");
    });

    it("rejects when a redirect hop resolves to a private address (first hop public)", async () => {
      lookupMock.mockImplementation(async (h: string) => [
        { address: h === "evil.example" ? "10.0.0.5" : "93.184.216.34", family: 4 },
      ]);
      fetchMock.mockResolvedValueOnce(redirect("https://evil.example/"));
      await expect(safeFetch("https://a.example/")).rejects.toBeInstanceOf(UnsafeUrlError);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
  });

  it("blocks a redirect from a public host to a private IP", async () => {
    fetchMock.mockResolvedValueOnce(redirect("http://127.0.0.1/admin"));
    await expect(safeFetch("https://example.com/")).rejects.toBeInstanceOf(UnsafeUrlError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("blocks a redirect to an IPv6 loopback and to a host resolving privately", async () => {
    fetchMock.mockResolvedValueOnce(redirect("http://[::1]/"));
    await expect(safeFetch("https://example.com/")).rejects.toBeInstanceOf(UnsafeUrlError);

    fetchMock.mockReset();
    lookupMock.mockImplementation(async (h: string) => [
      { address: h === "internal.example" ? "10.0.0.5" : "93.184.216.34", family: 4 },
    ]);
    fetchMock.mockResolvedValueOnce(redirect("http://internal.example/"));
    await expect(safeFetch("https://example.com/")).rejects.toBeInstanceOf(UnsafeUrlError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("follows safe relative redirects up to the hop limit", async () => {
    fetchMock
      .mockResolvedValueOnce(redirect("/a"))
      .mockResolvedValueOnce(redirect("/b"))
      .mockResolvedValueOnce(html());
    const r = await safeFetch("https://example.com/");
    expect(r.finalUrl).toBe("https://example.com/b");
  });

  it("rejects more than 3 redirect hops", async () => {
    fetchMock.mockImplementation(async () => redirect("/loop"));
    await expect(safeFetch("https://example.com/")).rejects.toBeInstanceOf(UnsafeUrlError);
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it("rejects redirects without Location and does not follow when maxRedirects is 0", async () => {
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 302 }));
    await expect(safeFetch("https://example.com/")).rejects.toBeInstanceOf(UnsafeUrlError);

    fetchMock.mockReset();
    fetchMock.mockResolvedValueOnce(redirect("https://example.com/next"));
    const r = await safeFetch("https://example.com/", { maxRedirects: 0 });
    expect(r.status).toBe(302);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("rejects an invalid redirect Location", async () => {
    fetchMock.mockResolvedValueOnce(redirect("http://[bad"));
    await expect(safeFetch("https://example.com/")).rejects.toBeInstanceOf(UnsafeUrlError);
  });

  it("caps the response body", async () => {
    fetchMock.mockResolvedValueOnce(new Response("x".repeat(5000), { status: 200 }));
    const r = await safeFetch("https://example.com/", { maxBytes: 100 });
    expect(r.body.byteLength).toBe(100);
  });

  it("never calls fetch for a hostile first URL", async () => {
    await expect(safeFetch("http://[::ffff:7f00:1]/")).rejects.toBeInstanceOf(UnsafeUrlError);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
