import { promisify } from "node:util";
import zlib from "node:zlib";

const MIN_BYTES = 32 * 1024;
const capabilities = new Map<string, { supported: boolean; until: number }>();

function remember(endpoint: string, supported: boolean) {
  const now = Date.now();
  for (const [key, entry] of capabilities) {
    if (entry.until <= now) capabilities.delete(key);
  }
  capabilities.set(endpoint, { supported, until: now + (supported ? 60 : 10) * 60_000 });
}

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
    const allowed = mode === "zstd" || (cached?.supported && cached.until > Date.now());
    let outgoing = init;
    if (allowed && Buffer.byteLength(init.body) >= MIN_BYTES) {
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

    const response = await baseFetch(input, outgoing);
    if (mode === "auto" && !response.redirected) {
      if (response.status === 415 && outgoing !== init) {
        remember(endpoint, false);
      } else if (response.ok && capabilities.get(endpoint) === cached) {
        const declaration = response.headers.get("accept-encoding");
        if (declaration !== null && (!cached || cached.supported || cached.until <= Date.now())) {
          remember(endpoint, acceptsZstd(declaration));
        }
      }
    }
    return response;
  };
}
