import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanupStaleClipboardImages, saveWindowsClipboardImage } from "./clipboardImage";

describe("clipboard images", () => {
  const roots: string[] = [];

  afterEach(async () => {
    await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
  });

  it("saves native screenshots without launching PowerShell but prefers Explorer originals", async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "evil-clipboard-native-"));
    roots.push(directory);
    const target = path.join(directory, "clipboard-test.png");
    const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB";
    const clipboard = {
      hasFiles: () => false,
      hasImage: () => true,
      getImageBase64: vi.fn(async () => png),
    };
    const fallback = vi.fn(
      async () => ({ ok: true, path: target, mimeType: "image/png" }) as const,
    );
    const paste = () => saveWindowsClipboardImage(target, () => clipboard, fallback);
    await expect(paste()).resolves.toMatchObject({ ok: true, path: target });
    expect(await fs.readFile(target, "base64")).toBe(png);
    expect(fallback).not.toHaveBeenCalled();

    clipboard.hasFiles = () => true;
    await paste();
    expect(fallback).toHaveBeenCalledOnce();
    expect(clipboard.getImageBase64).toHaveBeenCalledOnce();
  });

  it("removes only stale owned image files within the bounded application directory", async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "evil-clipboard-cleanup-"));
    roots.push(directory);
    const stale = path.join(directory, "clipboard-stale.png");
    const staleJpeg = path.join(directory, "clipboard-stale.jpeg");
    const fresh = path.join(directory, "clipboard-fresh.png");
    const unrelated = path.join(directory, "user-image.png");
    await Promise.all([
      fs.writeFile(stale, "stale"),
      fs.writeFile(staleJpeg, "stale"),
      fs.writeFile(fresh, "fresh"),
      fs.writeFile(unrelated, "user"),
    ]);
    const now = Date.now();
    await Promise.all(
      [stale, staleJpeg].map((file) =>
        fs.utimes(file, new Date(now - 10_000), new Date(now - 10_000)),
      ),
    );

    await expect(cleanupStaleClipboardImages({ directory, now, maxAgeMs: 5_000 })).resolves.toBe(2);
    await expect(fs.access(stale)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fs.access(staleJpeg)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fs.readFile(fresh, "utf8")).resolves.toBe("fresh");
    await expect(fs.readFile(unrelated, "utf8")).resolves.toBe("user");
  });
});
