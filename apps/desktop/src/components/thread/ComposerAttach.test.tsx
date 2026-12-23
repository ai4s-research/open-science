import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { Composer } from "./Composer";
import {
  addBinaryToWorkspace,
  addFilesToWorkspace,
  addPathsToWorkspace,
  discardWorkspaceFile,
} from "@/lib/tauri";
import { DRAFT_KEY, useRuntimeStore } from "@/lib/runtime";

// Desktop-only attach behaviors, with the Tauri bridge mocked out.
vi.mock("@/lib/tauri", () => ({
  isTauri: true,
  // The picker COPIED this one in, so the composer owns it; a drop of a file
  // that was already in the workspace is referenced in place and is not ours.
  addFilesToWorkspace: vi.fn(async () => [{ name: "data.csv", copied: true }]),
  addTextToWorkspace: vi.fn(async () => "pasted.txt"),
  addBinaryToWorkspace: vi.fn(async (filename: string) => filename),
  addPathsToWorkspace: vi.fn(async () => [{ name: "dropped.csv", copied: false }]),
  discardWorkspaceFile: vi.fn(async () => {}),
  logDebug: vi.fn(async () => {}),
}));

// The preview card reads the file; nothing here is about what it shows.
vi.mock("@/lib/artifactFile", () => ({
  previewUrl: vi.fn(async () => null),
  readArtifact: vi.fn(async () => null),
  absoluteArtifactPath: vi.fn(async () => null),
}));

// The composer subscribes to the webview's native drag-drop event on mount.
// Without a Tauri runtime `getCurrentWebview()` throws — stub it so the effect
// subscribes cleanly instead of leaving an unhandled rejection.
// The handlers are kept so a test can fire a drop at every mounted composer.
const dropHandlers = vi.hoisted(() => [] as ((e: { payload: unknown }) => void)[]);
vi.mock("@tauri-apps/api/webview", () => ({
  getCurrentWebview: () => ({
    onDragDropEvent: vi.fn(async (h: (e: { payload: unknown }) => void) => {
      dropHandlers.push(h);
      return () => {};
    }),
  }),
}));

describe("Composer attachments (desktop)", () => {
  // The bridge mocks are module-level; only the call records reset per test.
  // The draft is aimed at a folder, which is where its attachments go.
  beforeEach(() => {
    vi.clearAllMocks();
    useRuntimeStore.setState({ currentId: null, draftWorkspaces: { [DRAFT_KEY]: "/ws/draft" } });
  });

  it("adds picked files as removable chips and sends them as a file note", async () => {
    const onSend = vi.fn();
    render(<Composer onSend={onSend} />);

    fireEvent.click(screen.getByLabelText("Add files"));
    await waitFor(() => expect(screen.getByText("data.csv")).toBeTruthy());

    // Chip is outside the textarea — typing text is independent of the file.
    const input = screen.getByLabelText("Ask anything");
    fireEvent.change(input, { target: { value: "analyze this" } });
    fireEvent.keyDown(input, { key: "Enter" });

    // The note names the workspace copy; the chip list rides along so the send
    // can also attach the images as real multimodal parts (#88).
    expect(onSend).toHaveBeenCalledWith(
      "analyze this\n\nFiles added to the workspace: data.csv",
      ["data.csv"],
    );
    // Chips are cleared after sending.
    expect(screen.queryByText("data.csv")).toBeNull();
  });

  it("removes a chip via its X button without touching the text", async () => {
    render(<Composer onSend={vi.fn()} />);
    fireEvent.click(screen.getByLabelText("Add files"));
    await waitFor(() => expect(screen.getByText("data.csv")).toBeTruthy());

    fireEvent.click(screen.getByLabelText("Remove data.csv"));
    expect(screen.queryByText("data.csv")).toBeNull();
  });

  it("turns an oversized paste into a workspace file chip, keeping the box clean", async () => {
    render(<Composer onSend={vi.fn()} />);
    const input = screen.getByLabelText("Ask anything") as HTMLTextAreaElement;

    fireEvent.paste(input, {
      clipboardData: { getData: () => "x".repeat(3000) },
    });
    await waitFor(() => expect(screen.getByText("pasted.txt")).toBeTruthy());
    expect(input.value).toBe("");

    // A short paste stays a normal paste (no new chip).
    fireEvent.paste(input, { clipboardData: { getData: () => "short text" } });
    expect(screen.getAllByText("pasted.txt")).toHaveLength(1);
  });

  it("turns a pasted image (screenshot) into an image file chip", async () => {
    render(<Composer onSend={vi.fn()} />);
    const input = screen.getByLabelText("Ask anything") as HTMLTextAreaElement;

    // A clipboard image item, as macOS/Windows/Linux webviews expose it.
    fireEvent.paste(input, {
      clipboardData: {
        getData: () => "",
        items: [
          {
            kind: "file",
            type: "image/png",
            getAsFile: () => new Blob([new Uint8Array([137, 80, 78, 71])], { type: "image/png" }),
          },
        ],
      },
    });
    await waitFor(() => expect(screen.getByText("pasted.png")).toBeTruthy());
    expect(input.value).toBe(""); // the image never lands as text
  });

  it("attaches a file copied in a file manager instead of typing its text", async () => {
    render(<Composer onSend={vi.fn()} />);
    const input = screen.getByLabelText("Ask anything") as HTMLTextAreaElement;

    // Copying a .md in Finder puts a FILE on the clipboard (plus a text/plain
    // fallback). Only the bitmap branch existed, so the fallback used to land
    // in the box as a string.
    fireEvent.paste(input, {
      clipboardData: {
        getData: () => "/Users/me/notes.md",
        items: [
          {
            kind: "file",
            type: "text/markdown",
            getAsFile: () => new File(["# Notes"], "notes.md", { type: "text/markdown" }),
          },
        ],
      },
    });

    await waitFor(() => expect(screen.getByText("notes.md")).toBeTruthy());
    expect(input.value).toBe("");
  });

  it("deletes a file it copied in when the chip goes, and never one it only referenced", async () => {
    render(<Composer onSend={vi.fn()} />);

    fireEvent.click(screen.getByLabelText("Add files"));
    await waitFor(() => expect(screen.getByText("data.csv")).toBeTruthy());
    fireEvent.click(screen.getByLabelText("Remove data.csv"));
    expect(discardWorkspaceFile).toHaveBeenCalledWith("data.csv", "/ws/draft");
  });

  it("stops owning a file once it has been sent", async () => {
    // Send `data.csv`, then attach a file of the same name that was ALREADY in
    // the workspace. Ownership that outlived the send would delete it.
    render(<Composer onSend={vi.fn()} />);
    fireEvent.click(screen.getByLabelText("Add files"));
    await waitFor(() => expect(screen.getByText("data.csv")).toBeTruthy());
    const input = screen.getByLabelText("Ask anything");
    fireEvent.change(input, { target: { value: "go" } });
    fireEvent.keyDown(input, { key: "Enter" });

    vi.mocked(addFilesToWorkspace).mockResolvedValueOnce([{ name: "data.csv", copied: false }]);
    fireEvent.click(screen.getByLabelText("Add files"));
    await waitFor(() => expect(screen.getByText("data.csv")).toBeTruthy());
    fireEvent.click(screen.getByLabelText("Remove data.csv"));

    expect(discardWorkspaceFile).not.toHaveBeenCalled();
  });

  it("leaves a file that was already in the workspace exactly where it is", async () => {
    // Attaching a workspace file references it in place (`copied: false`).
    // Deleting one of those on an X click would destroy the user's own data —
    // the reason the backend reports what it copied instead of the frontend
    // guessing from a bare name.
    vi.mocked(addFilesToWorkspace).mockResolvedValueOnce([{ name: "existing.csv", copied: false }]);
    render(<Composer onSend={vi.fn()} />);

    fireEvent.click(screen.getByLabelText("Add files"));
    await waitFor(() => expect(screen.getByText("existing.csv")).toBeTruthy());
    fireEvent.click(screen.getByLabelText("Remove existing.csv"));

    expect(screen.queryByText("existing.csv")).toBeNull(); // chip still goes
    expect(discardWorkspaceFile).not.toHaveBeenCalled();
  });

  const pasteImage = (input: HTMLElement) =>
    fireEvent.paste(input, {
      clipboardData: {
        getData: () => "",
        items: [
          {
            kind: "file",
            type: "image/png",
            getAsFile: () => new File([new Uint8Array([137, 80, 78, 71])], "image.png", { type: "image/png" }),
          },
        ],
      },
    });

  it("writes a paste into this pane's own folder, not the window's", async () => {
    // A tiled pane aimed at a project while the global draft is elsewhere: the
    // paste must land where this pane's session will be created.
    useRuntimeStore.setState({
      draftWorkspaces: { [DRAFT_KEY]: "/ws/other", "draft:p1": "/ws/proj" },
    });
    render(<Composer onSend={vi.fn()} draftKey="draft:p1" />);
    pasteImage(screen.getByLabelText("Ask anything"));
    await waitFor(() => expect(screen.getByText("image.png")).toBeTruthy());
    expect(addBinaryToWorkspace).toHaveBeenCalledWith("image.png", expect.any(String), "/ws/proj");
  });

  it("puts a bound session's attachments in that session's folder", async () => {
    render(<Composer onSend={vi.fn()} draftKey="draft:p2" currentSessionId="ses_1" sessionDir="/ws/ses1" />);
    fireEvent.click(screen.getByLabelText("Add files"));
    await waitFor(() => expect(screen.getByText("data.csv")).toBeTruthy());
    expect(addFilesToWorkspace).toHaveBeenCalledWith("/ws/ses1");
  });

  it("attaches a file dropped on the window only in the focused pane", async () => {
    // Every pane's composer hears the same native drop. A background pane that
    // took it too would attach the file to its own conversation, and a
    // background draft would materialize a folder and move the window into it.
    // Mounted one at a time: two concurrent dynamic imports of the mocked
    // module can resolve one of them to the real one.
    dropHandlers.length = 0;
    render(<Composer onSend={vi.fn()} draftKey="draft:p4" focused={false} />);
    await waitFor(() => expect(dropHandlers).toHaveLength(1));
    render(<Composer onSend={vi.fn()} draftKey="draft:p5" currentSessionId="ses_5" sessionDir="/ws/ses5" />);
    await waitFor(() => expect(dropHandlers).toHaveLength(2));
    for (const h of dropHandlers) h({ payload: { type: "drop", paths: ["/elsewhere/dropped.csv"] } });
    await waitFor(() => expect(screen.getByText("dropped.csv")).toBeTruthy());
    expect(addPathsToWorkspace).toHaveBeenCalledTimes(1);
    expect(addPathsToWorkspace).toHaveBeenCalledWith(["/elsewhere/dropped.csv"], "/ws/ses5");
    expect(screen.getAllByText("dropped.csv")).toHaveLength(1);
  });

  it("will not send a file added while the draft was aimed at another folder", async () => {
    // The send reads `image.png` from the folder the message goes to. Added
    // under /ws/a, it is not in /ws/b, and a same-named file there would go
    // to the model in place of the paste.
    useRuntimeStore.setState({ draftWorkspaces: { "draft:p3": "/ws/a" } });
    const onSend = vi.fn();
    render(<Composer onSend={onSend} draftKey="draft:p3" />);
    const input = screen.getByLabelText("Ask anything") as HTMLTextAreaElement;
    pasteImage(input);
    await waitFor(() => expect(screen.getByText("image.png")).toBeTruthy());

    useRuntimeStore.setState({ draftWorkspaces: { "draft:p3": "/ws/b" } });
    fireEvent.change(input, { target: { value: "what is this" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onSend).not.toHaveBeenCalled();
    expect(input.value).toBe("what is this"); // kept, to send once fixed
    expect(screen.getByLabelText("Remove image.png")).toBeTruthy(); // the chip stays
  });
});
