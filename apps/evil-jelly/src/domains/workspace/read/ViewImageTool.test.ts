import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { toolContent } from "@rejelly/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getWorkspaceRoot, setWorkspaceRoot } from "../../../shared/fs-policy/workspace-context";
import { ViewImageTool } from "./ViewImageTool";

const PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGNgAAAAAgABSK+kcQAAAABJRU5ErkJggg==";
const PNG_BYTES = Buffer.from(PNG_BASE64, "base64");

describe("view_image local raster validation", () => {
  let previousRoot: string;
  let workspace: string;

  beforeEach(async () => {
    previousRoot = getWorkspaceRoot();
    workspace = await fs.mkdtemp(path.join(os.tmpdir(), "evil-jelly-view-image-"));
    setWorkspaceRoot(workspace);
  });

  afterEach(async () => {
    setWorkspaceRoot(previousRoot);
    await fs.rm(workspace, { recursive: true, force: true });
  });

  it("returns a valid PNG as image content", async () => {
    await fs.writeFile(path.join(workspace, "shot.png"), PNG_BYTES);

    await expect(ViewImageTool.handler({ image: "shot.png" })).resolves.toEqual(
      toolContent([{ type: "image", image: { url: `data:image/png;base64,${PNG_BASE64}` } }]),
    );
  });

  it.each([
    {
      image: "shot.png",
      bytes: Buffer.from("\uFEFF\uFFFDPNG\r\n\u001A\ncorrupted screenshot bytes", "utf16le"),
      mime: "image/png",
    },
    { image: "truncated.png", bytes: PNG_BYTES.subarray(0, 20), mime: "image/png" },
    { image: "mislabeled.jpg", bytes: PNG_BYTES, mime: "image/jpeg" },
  ])("returns a text error instead of image content for $image", async ({ image, bytes, mime }) => {
    await fs.writeFile(path.join(workspace, image), bytes);

    await expect(ViewImageTool.handler({ image })).resolves.toEqual(
      expect.stringContaining(`Image ${image} is not a valid ${mime} file`),
    );
  });
});
