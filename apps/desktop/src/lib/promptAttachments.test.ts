import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ArtifactFile } from "./artifactFile";
import { imageAttachmentParts } from "./promptAttachments";
import * as artifactFile from "./artifactFile";

const file = (over: Partial<ArtifactFile>): ArtifactFile => ({
  path: "x",
  mime: "image/png",
  encoding: "base64",
  data: "AAAA",
  size: 4,
  ...over,
});

describe("imageAttachmentParts", () => {
  beforeEach(() => vi.restoreAllMocks());

  it("sends an image as a data-URL part (a file:// url loses the whole turn)", async () => {
    vi.spyOn(artifactFile, "readArtifact").mockResolvedValue(
      file({ mime: "image/png", data: "UE5H" }),
    );
    expect(await imageAttachmentParts(["figure.png"])).toEqual({
      parts: [{ filename: "figure.png", mime: "image/png", url: "data:image/png;base64,UE5H" }],
      dropped: [],
    });
  });

  it("reads each image from the session's folder, not the active one", async () => {
    const read = vi.spyOn(artifactFile, "readArtifact").mockResolvedValue(file({}));
    await imageAttachmentParts(["image.png"], "/ws/proj");
    expect(read).toHaveBeenCalledWith("/ws/proj/image.png", "disk");
  });

  it("reads nothing when there are no attachments", async () => {
    const read = vi.spyOn(artifactFile, "readArtifact");
    expect(await imageAttachmentParts([])).toEqual({ parts: [], dropped: [] });
    expect(read).not.toHaveBeenCalled();
  });

  it("leaves non-images to the agent's own file tools", async () => {
    vi.spyOn(artifactFile, "readArtifact").mockResolvedValue(
      file({ mime: "text/csv", encoding: "utf8", data: "a,b" }),
    );
    // Not sending a CSV is the design, so it is not reported as dropped.
    expect(await imageAttachmentParts(["data.csv"])).toEqual({ parts: [], dropped: [] });
  });

  it("skips an image too large to inline rather than stalling the turn", async () => {
    vi.spyOn(artifactFile, "readArtifact").mockResolvedValue(
      file({ mime: "image/png", size: 64 * 1024 * 1024 }),
    );
    expect(await imageAttachmentParts(["huge.png"])).toEqual({
      parts: [],
      dropped: ["huge.png"],
    });
  });

  it("drops an unreadable attachment without failing the others", async () => {
    vi.spyOn(artifactFile, "readArtifact").mockImplementation(async (path) => {
      if (path === "gone.png") throw new Error("ENOENT");
      return file({ mime: "image/jpeg", data: "SkZH" });
    });
    expect(await imageAttachmentParts(["gone.png", "kept.jpg"])).toEqual({
      parts: [{ filename: "kept.jpg", mime: "image/jpeg", url: "data:image/jpeg;base64,SkZH" }],
      // The one that failed is NAMED, so the send can say the picture did not
      // go — the prompt text still mentions the file either way.
      dropped: ["gone.png"],
    });
  });

  it("attaches nothing outside the desktop app (readArtifact returns null)", async () => {
    vi.spyOn(artifactFile, "readArtifact").mockResolvedValue(null);
    expect(await imageAttachmentParts(["figure.png"])).toEqual({
      parts: [],
      dropped: ["figure.png"],
    });
  });
});
