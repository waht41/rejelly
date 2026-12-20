import { promisify } from "node:util";
import zlib from "node:zlib";

const MIN_BYTES = 32 * 1024;
type Capability = { supported: boolean; retryAt?: number; rejected?: boolean };
const capabilities = new Map<string, Capability>();

// Require explicit support; neither a wildcard nor response Content-Encoding is enough.
function acceptsZstd(value: string): boolean {
  let found = false;
  for (const token of value.split(",")) {
    if (!/^zstd\s*(?:;|$)/i.test(token.trim())) continue;
    const match = /^zstd(?:\s*;\s*q\s*=\s*(0(?:\.\d{0,3})?|1(?:\.0{0,3})?))?$/i.exec(token.trim());
    if (!match || Number(match[1] ?? 1) === 0) return false;
    found = true;
  }
  return found;
}

const probes = new Set<string>();

async function probe(send: typeof fetch, url: URL, original: Headers, signal?: AbortSignal | null) {
  try {
    const nonce = crypto.randomUUID();
    const model = `compression-probe-${nonce}`;
    const payload = /\/responses\/?$/.test(url.pathname)
      ? { model, input: "Hi", max_output_tokens: 16, store: false }
      : { model, messages: [{ role: "user", content: "Hi" }], max_tokens: 1 };
    // A raw body echo must not count as evidence of JSON parsing.
    const escaped = Array.from(
      nonce,
      (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`,
    ).join("");
    const headers = new Headers({ "content-type": "application/json" });
    for (const name of [
      "authorization",
      "api-key",
      "x-api-key",
      "openai-organization",
      "openai-project",
    ]) {
      const value = original.get(name);
      if (value) headers.set(name, value);
    }
    headers.set("accept", "application/json");
    headers.set("content-encoding", "zstd");
    const timeout = AbortSignal.timeout(3000);
    const response = await send(url, {
      method: "POST",
      headers,
      body: zlib.zstdCompressSync(Buffer.from(JSON.stringify(payload).replace(nonce, escaped))),
      redirect: "error",
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    if (response.redirected || ![400, 404, 422].includes(response.status)) {
      await response.body?.cancel();
      return response.status >= 500 || response.status === 408 || response.status === 429
        ? ("retry" as const)
        : false;
    }
    const data = (await response.json()) as { error?: { message?: unknown }; message?: unknown };
    const message = data?.error?.message ?? data?.message;
    return typeof message === "string" && message.includes(nonce);
  } catch (error) {
    return error instanceof SyntaxError ? false : ("retry" as const);
  }
}

/** Wrap only the model SDK's fetch, after it has serialized the final JSON payload. */
export function createZstdFetch(
  baseFetch = globalThis.fetch,
  mode: "auto" | "zstd" = "zstd",
): typeof fetch {
  if (typeof zlib.zstdCompress !== "function") {
    if (mode === "auto") return baseFetch;
    throw new Error(
      "OPENAI_REQUEST_COMPRESSION=zstd requires native Node.js Zstd support. Upgrade Node (22.15+ or 24+) or set OPENAI_REQUEST_COMPRESSION=off.",
    );
  }
  const compress = promisify(zlib.zstdCompress);
  return async (input, init) => {
    if (
      init?.method?.toUpperCase() !== "POST" ||
      typeof init.body !== "string" ||
      input instanceof Request ||
      !/\/(responses|chat\/completions)\/?$/.test(new URL(input).pathname)
    ) {
      return baseFetch(input, init);
    }

    const headers = new Headers(init.headers);
    if (
      headers.has("content-encoding") ||
      headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json"
    ) {
      return baseFetch(input, init);
    }

    const url = new URL(input);
    const endpoint = url.origin + url.pathname;
    const cached = capabilities.get(endpoint);
    const large = Buffer.byteLength(init.body) >= MIN_BYTES;
    const discover =
      mode === "auto" &&
      large &&
      (!cached || (cached.retryAt !== undefined && cached.retryAt <= Date.now()));
    if (discover) init.signal?.throwIfAborted();
    let outgoing = init;
    if (large && (mode === "zstd" || cached?.supported)) {
      init.signal?.throwIfAborted();
      const raw = Buffer.from(init.body);
      const compressed = await compress(raw);
      init.signal?.throwIfAborted();
      if (compressed.length < raw.length) {
        headers.set("content-encoding", "zstd");
        headers.delete("content-length");
        outgoing = { ...init, headers, body: compressed };
      }
    }

    const real = baseFetch(input, outgoing);
    if (discover && !probes.has(endpoint)) {
      probes.add(endpoint);
      void probe(baseFetch, url, headers, init.signal)
        .then((supported) => {
          if (capabilities.get(endpoint) === cached && !init.signal?.aborted) {
            capabilities.set(
              endpoint,
              supported === "retry"
                ? { supported: false, retryAt: Date.now() + 10 * 60_000 }
                : { supported },
            );
          }
        })
        .finally(() => probes.delete(endpoint));
    }
    const response = await real;
    if (mode === "auto" && !response.redirected) {
      if (response.status === 415 && outgoing !== init) {
        capabilities.set(endpoint, { supported: false, rejected: true });
      } else if (response.ok) {
        const current = capabilities.get(endpoint);
        const declaration = response.headers.get("accept-encoding");
        // A real compressed POST rejection overrides even a conflicting advertisement.
        if (declaration !== null && !current?.rejected) {
          capabilities.set(endpoint, { supported: acceptsZstd(declaration) });
        }
      }
    }
    return response;
  };
}
