import zlib from "node:zlib";
import { describe, expect, it, vi } from "vitest";
import { createZstdFetch } from "./requestCompression";

const supported = typeof zlib.zstdCompress === "function";
const url = "https://gateway.test/v1/responses";
const body = JSON.stringify({ input: "中文🌐".repeat(5000) });
const headers = { "content-type": "application/json; charset=utf-8", authorization: "Bearer test" };
const init = { method: "POST", headers, body };

it.skipIf(supported)("rejects an explicit opt-in on old Node", () => {
  expect(() => createZstdFetch()).toThrow(/OPENAI_REQUEST_COMPRESSION=off/);
  expect(createZstdFetch(fetch, "auto")).toBe(fetch);
});

describe.runIf(supported)("model request compression", () => {
  it("learns on a small POST, isolates paths, and backs off after 415 without replay", async () => {
    const ok = new Response(null, { headers: { "Accept-Encoding": "gzip, ZSTD;q=0.7" } });
    const base = vi.fn<typeof fetch>().mockResolvedValue(ok);
    const send = createZstdFetch(base, "auto");
    const endpoint = "https://auto.test/v1/responses";
    const small = { ...init, body: "{}" };
    await send(endpoint, small);
    expect(base.mock.calls[0]?.[1]).toBe(small);
    await send("https://auto.test/v1/chat/completions", small);
    expect(base.mock.calls[1]?.[1]).toBe(small);
    base.mockResolvedValueOnce(new Response(null, { status: 415 }));
    expect((await send(`${endpoint}?v=2`, init)).status).toBe(415);
    expect(base.mock.calls[2]?.[1]?.body).toBeInstanceOf(Buffer);
    await send(endpoint, init);
    expect(base.mock.calls[3]?.[1]).toBe(init);
    expect(base).toHaveBeenCalledTimes(4);
  });

  it.each([
    "*",
    "gzip",
    "gzip, zstd;q=0",
    "zstd;q=bad",
    "zstd;q=0.000, *",
  ])("never infers support from %s", async (value) => {
    const endpoint = `https://test.invalid/${encodeURIComponent(value)}/responses`;
    const response = new Response(null, { headers: { "accept-encoding": value } });
    const base = vi.fn<typeof fetch>().mockResolvedValue(response);
    const send = createZstdFetch(base, "auto");
    await send(endpoint, { ...init, body: "{}" });
    await send(endpoint, init);
    expect(base.mock.calls[1]?.[1]).toBe(init);
  });

  it.each([
    "responses",
    "chat/completions",
  ])("shares a nonce probe and compresses the first large %s requests", async (path) => {
    const endpoint = `https://probe.test/${path}`;
    const base = vi.fn<typeof fetch>().mockResolvedValue(new Response());
    base.mockImplementationOnce(async (_, options) => {
      const raw = zlib.zstdDecompressSync(options?.body as Buffer).toString();
      const { model } = JSON.parse(raw);
      return Response.json({ error: { message: `Unknown model ${model}` } }, { status: 400 });
    });
    const send = createZstdFetch(base, "auto");
    await Promise.all([send(endpoint, init), send(endpoint, init)]);
    expect(base).toHaveBeenCalledTimes(3);
    const raw = zlib.zstdDecompressSync(base.mock.calls[0]?.[1]?.body as Buffer).toString();
    expect(raw).not.toContain(JSON.parse(raw).model);
    expect(raw).not.toContain("中文");
    for (const [, options] of base.mock.calls.slice(1)) {
      expect(zlib.zstdDecompressSync(options?.body as Buffer).toString()).toBe(body);
    }
  });

  it("backs off on inconclusive probes and expires both decisions", async () => {
    const endpoint = "https://ttl.test/v1/responses";
    const ok = new Response(null, { headers: { "accept-encoding": "zstd" } });
    const base = vi.fn<typeof fetch>().mockResolvedValue(new Response());
    const send = createZstdFetch(base, "auto");
    const clock = vi.spyOn(Date, "now").mockReturnValue(1000);
    try {
      base.mockResolvedValueOnce(
        Response.json({ error: { message: "invalid JSON" } }, { status: 400 }),
      );
      await send(endpoint, init);
      await send(endpoint, init);
      expect(base.mock.calls[1]?.[1]).toBe(init);
      expect(base.mock.calls[2]?.[1]).toBe(init);
      clock.mockReturnValue(602000);
      base.mockResolvedValueOnce(ok);
      await send(endpoint, { ...init, body: "{}" });
      await send(endpoint, init);
      expect(base.mock.calls[4]?.[1]?.body).toBeInstanceOf(Buffer);
      clock.mockReturnValue(4203000);
      base.mockRejectedValueOnce(new Error("timeout"));
      await send(endpoint, init);
      expect(base.mock.calls[6]?.[1]).toBe(init);
    } finally {
      clock.mockRestore();
    }
  });

  it.each(["responses", "chat/completions"])("preserves JSON bytes and SSE on %s", async (path) => {
    const response = new Response("data: test\n\n", {
      headers: { "content-type": "text/event-stream" },
    });
    const base = vi.fn<typeof fetch>().mockResolvedValue(response);
    const signal = new AbortController().signal;
    const original = new Headers(headers);
    original.set("content-length", String(Buffer.byteLength(body)));
    const result = await createZstdFetch(base)(`https://gateway.test/v1/${path}?v=1`, {
      ...init,
      signal,
      headers: original,
    });
    expect(result).toBe(response);
    const sent = base.mock.calls[0]?.[1];
    const outgoing = new Headers(sent?.headers);
    expect(sent?.signal).toBe(signal);
    expect(outgoing.get("authorization")).toBe(headers.authorization);
    expect(outgoing.get("content-encoding")).toBe("zstd");
    expect(outgoing.has("content-length")).toBe(false);
    expect(original.has("content-encoding")).toBe(false);
    expect(zlib.zstdDecompressSync(sent?.body as Buffer).equals(Buffer.from(body))).toBe(true);
  });

  it("passes unrelated, small, binary or already encoded requests through unchanged", async () => {
    const base = vi.fn<typeof fetch>().mockResolvedValue(new Response());
    const wrapped = createZstdFetch(base);
    for (const options of [
      { ...init, body: "{}" },
      { ...init, body: Buffer.from(body) },
      { ...init, method: "PUT" },
      { ...init, headers: { ...headers, "content-encoding": "gzip" } },
      { ...init, headers: { "content-type": "text/plain" } },
    ]) {
      await wrapped(url, options);
      expect(base.mock.calls.at(-1)?.[1]).toBe(options);
    }
    await wrapped(`${url}/other`, init);
    expect(base.mock.calls.at(-1)?.[1]).toBe(init);
  });

  it("does not send after cancellation or replay a rejected POST", async () => {
    const base = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 415 }));
    const wrapped = createZstdFetch(base);
    const ctrl = new AbortController();
    const pending = wrapped(url, { ...init, signal: ctrl.signal });
    ctrl.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(base).not.toHaveBeenCalled();
    expect((await wrapped(url, init)).status).toBe(415);
    expect(base).toHaveBeenCalledTimes(1);
  });
});
