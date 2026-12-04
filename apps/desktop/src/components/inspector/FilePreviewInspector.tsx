import { useCallback, useEffect, useRef, useState } from "react";
import { FileContextMenu } from "@/components/files/FileContextMenu";
import {
  Code2,
  Download,
  Eye,
  ExternalLink,
  FileSearch,
  History,
  Loader2,
  Pencil,
  X,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import type { FilePreviewInspector as FilePreviewInspectorT, FileRoot } from "@ai4s/shared";
import { previewKindForName, type PreviewKind } from "@/lib/artifacts";
import {
  base64ToBytes,
  openArtifactExternally,
  previewUrl,
  probeLargeFile,
  readArtifact,
  writeWorkspaceFile,
  type LargeFilePointer,
} from "@/lib/artifactFile";
import { isGatewayWeb } from "@/lib/webMode";
import { isTauri, openExternal } from "@/lib/tauri";
import { useRuntimeStore } from "@/lib/runtime";
import { parseTableFile } from "@/lib/csv";
import { formatNumber } from "@/i18n/format";
import { CodeViewer } from "@/components/code-viewer/CodeViewer";
import type { CodeEditorHandle } from "@/components/code-editor/CodeEditor";
import { FileEditor } from "@/components/code-editor/FileEditor";
import { MarkdownToolbar } from "@/components/code-editor/MarkdownToolbar";
import { recordProvenance } from "@/lib/provenance";
import { MarkdownViewer } from "@/components/markdown-viewer/MarkdownViewer";
import { ProvenancePanel } from "./ProvenancePanel";
import { TablePreview } from "./TablePreview";
import { TableChart } from "./TableChart";
import { canChart } from "@/lib/tableChart";
import { DocxView, PptxView, XlsxView } from "./OfficePreview";
import { MoleculeView } from "./MoleculeView";
import { MeshView } from "./MeshView";
import { GenomeView } from "./GenomeView";
import { FitsView } from "./FitsView";
import { DosView } from "./DosView";
import { BandView } from "./BandView";
import { QCodeView } from "./QCodeView";
import { AnomalyMapView } from "./AnomalyMapView";
import { PhaseView } from "./PhaseView";
import { useScrollMemory } from "@/lib/scrollMemory";
import { useWheelChain } from "@/lib/wheelChain";
import { cn } from "@/lib/cn";
import { samePath } from "@/lib/workspacePath";
import { PaneTitlebarInset, PANE_ICON_BUTTON, PANE_ICON_BUTTON_ON } from "./RightPane";

/**
 * Right-pane preview for any workspace file. Strategy (no format conversion):
 * pdf / image / html — served from the local file server (http://127.0.0.1)
 * and rendered by the webview's NATIVE viewers via <iframe>/<img>;
 * csv/tsv — parsed to a table; docx/xlsx/pptx — local JS renderers fed raw
 * bytes; everything else — code/text.
 */
export function FilePreviewInspector({
  data,
  workspaceDirectory,
  onClose,
  controls,
  collapsed = false,
  embedded = false,
  compactHeader = false,
  startEditing = false,
  title,
  onTitlePointerDown,
}: {
  data: FilePreviewInspectorT;
  /** Directory that owns this file. Keeps split-pane previews bound to their
   *  session instead of following whichever session is focused globally. */
  workspaceDirectory?: string;
  onClose?: () => void;
  /** Pane-level header buttons (e.g. maximize), rendered before Close. */
  controls?: React.ReactNode;
  /** Render the header alone. The body is what folds away, never the header —
   *  it carries the control that folds it, so hiding both would leave nothing
   *  to click to get the file back. */
  collapsed?: boolean;
  /** Compact chrome when the same native preview is embedded in a message. */
  embedded?: boolean;
  /** Match the 32px header used by tiled Session panes. */
  compactHeader?: boolean;
  /** Open straight into edit mode. An editor PANE is not a preview with a
   *  pencil hidden in the corner — asking to open a file means editing it. */
  startEditing?: boolean;
  /** Optional presentation title; the underlying filename remains unchanged. */
  title?: string;
  /** Dedicated panes use the title as their drag handle. */
  onTitlePointerDown?: React.PointerEventHandler<HTMLSpanElement>;
}) {
  const { t } = useTranslation(["inspector", "common"]);
  const activeWorkspace = useRuntimeStore((s) => s.workspace);
  // Desktop file commands are intentionally scoped to the active workspace.
  // Focusing another split pane changes that workspace asynchronously; do not
  // issue a read against the old root, and do not reload a background preview
  // from the newly focused pane's root.
  const waitingForWorkspace =
    !isGatewayWeb &&
    data.root !== "base" &&
    workspaceDirectory !== undefined &&
    activeWorkspace !== null &&
    !samePath(workspaceDirectory, activeWorkspace);
  const kind = previewKindForName(data.filename);
  const needsUrl = kind === "pdf" || kind === "image" || kind === "html" || kind === "video";
  const needsText =
    kind === "table" || kind === "text" || kind === "html" || kind === "markdown" ||
    kind === "molecule" || kind === "genome" || kind === "qcode" || kind === "anomaly" ||
    kind === "phase";
  const needsBytes =
    kind === "docx" || kind === "xlsx" || kind === "pptx" || kind === "mesh" ||
    kind === "fits" || kind === "dos" || kind === "bands";

  const [url, setUrl] = useState<string | null>(null);
  const [text, setText] = useState<string | null>(data.content ?? null);
  const [bytes, setBytes] = useState<ArrayBuffer | null>(null);
  // Web client: a direct gateway URL for the file — powers img/iframe previews,
  // the text/bytes fetch, and the open/download action.
  const [dl, setDl] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  // Opening a file to EDIT it lands on the text. Arriving on a rendered
  // preview, with the editor one unexplained toggle away, is not what "open
  // this markdown file" means. HTML is the exception: an HTML file is a page,
  // and opening one means seeing the page; its source is one toggle away.
  const [tab, setTab] = useState<"preview" | "code">(
    kind === "text" || (startEditing && kind !== "html") ? "code" : "preview",
  );
  const [showHistory, setShowHistory] = useState(false);
  // An edit in progress (#33). Null means "not editing" — distinct from an
  // empty draft, which is a file the user has just emptied.
  const [draft, setDraft] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  /** The text this pane last wrote, so a reload can tell OUR write from an
   *  agent's. Borrowed from Orca's `editor-changed-on-disk-mark`. */
  const savedRef = useRef<string | null>(null);
  /** Someone else wrote the file while it was open here. In this app that is
   *  routine — the agent edits the files you are reading — so the editor says
   *  so and refuses to overwrite silently. */
  const [changedOnDisk, setChangedOnDisk] = useState(false);
  /** Bumped by "reload": the load below runs again on it. Clearing the text
   *  and showing the spinner did not by themselves read anything, so the pane
   *  spun forever — and with no text, the disk watch saw a change at once and
   *  offered the reload again, round after round. */
  const [reloads, setReloads] = useState(0);

  // Clear the previous file even when this pane is currently in the background
  // and must wait for its workspace to become active before loading the next
  // one. A focus change alone does not touch these values.
  useEffect(() => {
    setError(null);
    setLoading(true);
    setText(data.content ?? null);
    // A draft belongs to the file it was typed into; carrying it to the next
    // file would offer to save one file's text over another's.
    setDraft(null);
    setUrl(null);
    setBytes(null);
    setDl(null);
  }, [data.path, data.content, data.root, workspaceDirectory]);

  useEffect(() => {
    let cancelled = false;
    if (waitingForWorkspace) {
      // The preview belongs to a session whose workspace isn't the active one
      // (another split pane has focus). Never spin on "loading" while parked:
      // settle into an explicit wait note, and the effect re-runs the moment
      // the owning workspace gains focus (waitingForWorkspace flips).
      setLoading(false);
      setError(null);
      return () => {
        cancelled = true;
      };
    }
    (async () => {
      try {
        // Web client: everything flows from one gateway file URL — image/pdf via
        // <img>/<iframe>, text/bytes fetched from it, and it doubles as the
        // open/download link. (readArtifact/preview_url are Tauri-only.)
        if (isGatewayWeb) {
          const u = await previewUrl(data.path, data.root, workspaceDirectory);
          if (cancelled) return;
          // No ticket means the gateway could not find the file here. Say
          // that: falling through ended at "available in the desktop app",
          // which the desktop could not have done any better.
          if (!u) {
            setError(t("filePreview.notFound"));
            return;
          }
          setDl(u);
          if (needsUrl) setUrl(u);
          if (needsText && data.content === undefined) {
            const r = u ? await fetch(u) : null;
            if (cancelled) return;
            if (r && r.ok) setText(await r.text());
            else if (kind !== "html" && kind !== "markdown") setError(t("filePreview.mobileNoPreview"));
          }
          if (needsBytes) {
            const r = u ? await fetch(u) : null;
            if (cancelled) return;
            if (r && r.ok) setBytes(await r.arrayBuffer());
            else setError(t("filePreview.mobileNoPreview"));
          }
          return;
        }

        if (needsUrl) {
          const u = await previewUrl(data.path, data.root);
          if (cancelled) return;
          setUrl(u);
          // Browser dev has no local server; html can still preview inline content.
          if (!u && kind !== "html") {
            setError(t("filePreview.desktopOnly"));
          }
        }
        // A reload takes what is on disk, whatever the pane was opened with.
        if (needsText && (data.content === undefined || reloads > 0)) {
          const f = await readArtifact(data.path, data.root);
          if (cancelled) return;
          if (f && f.encoding === "utf8") setText(f.data);
          // The file was read but isn't text — say so instead of falling
          // through to the "desktop app" note while inside the desktop app.
          else if (f) setError(t("filePreview.binaryNoPreview"));
          else if (kind !== "html" && kind !== "markdown")
            setError(t("filePreview.desktopOnly"));
        }
        if (needsBytes) {
          const f = await readArtifact(data.path, data.root);
          if (cancelled) return;
          if (f && f.encoding === "base64") setBytes(base64ToBytes(f.data));
          else setError(t("filePreview.desktopOnly"));
        }
      } catch (e) {
        if (!cancelled) setError(e instanceof Error ? e.message : String(e));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
    // `t` intentionally excluded: this effect loads a file, not a UI label; a
    // locale switch mid-load shouldn't re-trigger a network/disk read to refresh
    // an error string.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    data.path,
    data.content,
    data.root,
    kind,
    needsUrl,
    needsText,
    needsBytes,
    waitingForWorkspace,
    workspaceDirectory,
    reloads,
  ]);

  // An editor pane starts editing the moment its text has loaded. Guarded on
  // `draft === null` so a later re-render never discards what the user typed.
  useEffect(() => {
    if (!startEditing || text === null || !isTauri || isGatewayWeb) return;
    setDraft((current) => (current === null ? text : current));
  }, [startEditing, text]);

  // Editing is a desktop, local-file affair: the web client has no path to
  // write back, and a file with no text was never opened as text.
  const canEdit = isTauri && !isGatewayWeb && text !== null && !showHistory;
  const editing = draft !== null;
  const dirty = editing && draft !== text;

  // Autosave is the editor-pane behaviour; a preview keeps its explicit Save.
  const autoSave = startEditing;

  const save = useCallback(async () => {
    if (draft === null || saving) return;
    setSaving(true);
    try {
      await writeWorkspaceFile(data.path, draft, data.root);
      setText(draft);
      savedRef.current = draft;
      if (!autoSave) setDraft(null);
      // The same trail an agent's write leaves. This is the whole reason to
      // edit in here rather than in an external editor: a file's history stays
      // one list, and a hand edit is not a silent gap in it.
      await recordProvenance(
        { path: data.path, tool: MANUAL_EDIT_TOOL, content: draft, log: MANUAL_EDIT_TOOL },
        undefined,
        null,
      );
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  }, [draft, saving, autoSave, data.path, data.root]);

  /** Autosave, as Orca does (`editor-autosave.ts`) rather than making the user
   *  find a Save button. Debounced so a keystroke is not a disk write, and
   *  suspended while the file has changed underneath us. */
  useEffect(() => {
    if (!autoSave || draft === null || draft === text || changedOnDisk || saving) return;
    const timer = setTimeout(() => void save(), AUTOSAVE_DELAY_MS);
    return () => clearTimeout(timer);
  }, [autoSave, draft, text, changedOnDisk, saving, save]);

  /** The agent writes the files you are reading. Watch for it: a save that
   *  blindly wrote the buffer would erase the agent's work with no trace. */
  useEffect(() => {
    // Nothing loaded yet is nothing to compare with: every read would look
    // like a change.
    if (!autoSave || !isTauri || isGatewayWeb || text === null) return;
    const timer = setInterval(() => {
      void readArtifact(data.path, data.root).then((file) => {
        if (!file || file.encoding !== "utf8") return;
        // Ours, or unchanged: nothing to report.
        if (file.data === savedRef.current || file.data === text) return;
        setChangedOnDisk(true);
      });
    }, DISK_WATCH_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [autoSave, data.path, data.root, text]);

  // Open in the OS app on desktop; open/download via the browser in web.
  const openOrDownload = () => {
    if (waitingForWorkspace) return;
    if (isGatewayWeb) {
      if (dl) window.open(dl, "_blank", "noopener");
    } else {
      void openArtifactExternally(data.path, data.root);
    }
  };

  const canToggle = TOGGLE_KINDS.has(kind);

  // Where the user was in this file, restored when they come back to it —
  // history browsing keeps its own offset so the two don't clobber each other.
  const scrollRef = useRef<HTMLDivElement>(null);
  const onScroll = useScrollMemory(
    scrollRef,
    showHistory ? `history:${data.path}` : `file:${data.path}`,
    showHistory || !loading,
  );
  // A code or table preview is a horizontal scroll box; without this a vertical
  // trackpad swipe over one moves nothing at all.
  useWheelChain(scrollRef);

  return (
    <div className={cn("flex h-full flex-col", embedded && "overflow-hidden rounded-card border border-border bg-surface")}>
      <header
        className={cn(
          "flex shrink-0 select-none items-center border-b has-[[data-titlebar-inset]]:h-auto",
          embedded
            ? "h-10 gap-2 border-border px-3"
            : // Tiled pane and right-hand inspector are both 32px: a pane beside
              // a conversation has to line up with that conversation's header.
              // See `PANE_HEADER`.
              cn("h-8 gap-1 px-2.5", compactHeader ? "border-faint" : "border-border"),
        )}
      >
        <PaneTitlebarInset />
        {/* Right-click the path for what the explorer's rows offer: show it in
            the folder, copy its path, open it in its own app. */}
        <TitleMenu path={data.path} root={data.root}>
          <span
            onPointerDown={onTitlePointerDown}
            className={cn(
              "min-w-0 truncate font-medium text-text",
              compactHeader ? "text-[13px]" : "text-sm",
              onTitlePointerDown && "cursor-grab select-none active:cursor-grabbing",
            )}
            title={title ?? (data.path && data.path !== data.filename ? data.path : data.filename)}
          >
            {title ?? data.path ?? data.filename}
          </span>
        </TitleMenu>
        {/* An artifact's kind is worth a badge next to a conversation that
            produced it. On a file the user opened themselves it is noise —
            a note they just wrote does not need labelling "report". */}
        {!startEditing && (
          <span className="shrink-0 whitespace-nowrap rounded bg-surface-2 px-1.5 py-0.5 text-[10px] text-muted">
            {t(`filePreview.artifactKind.${data.artifact}`)}
          </span>
        )}
        {canToggle && (
          <div className="ml-2 flex shrink-0 items-center gap-1 rounded-input bg-surface-2 p-0.5">
            {/* eslint-disable-next-line i18next/no-literal-string -- "preview" is an internal tab id, not display text (the visible label is t("filePreview.tabs.preview")) */}
            <ToggleBtn active={tab === "preview"} onClick={() => setTab("preview")}>
              <Eye size={13} /> {t("filePreview.tabs.preview")}
            </ToggleBtn>
            {/* eslint-disable-next-line i18next/no-literal-string -- "code" is an internal tab id, not display text (the visible label is t("filePreview.tabs.code")) */}
            <ToggleBtn active={tab === "code"} onClick={() => setTab("code")}>
              <Code2 size={13} /> {t("filePreview.tabs.code")}
            </ToggleBtn>
          </div>
        )}
        {/* Title and kind on the left; state and actions pushed right, as in
            every other pane header. */}
        <div className="min-w-0 flex-1" />
        {/* What the file is doing, in one word. Orca keeps this beside the path
            (`editor-content-dirty-state`); without it autosave is invisible and
            the reader cannot tell a saved file from a losing one. */}
        {/* A light, not a word. "Saving…/Saved" sat directly against the
            buttons and read as part of them; a dot says the same thing in the
            corner of the eye, and hovering it spells the state out. */}
        {autoSave && editing && !changedOnDisk && (
          /* eslint-disable-next-line i18next/no-literal-string -- save state ids, not UI copy (the visible text is the dot's own label) */
          <SaveLight state={saving ? "saving" : dirty ? "unsaved" : "saved"} />
        )}
        {changedOnDisk && (
          <button
            onClick={() => {
              // Take what is on disk. The agent's version wins because it is the
              // one every other tool now sees; the user's is one undo away.
              setChangedOnDisk(false);
              setDraft(null);
              setText(null);
              setLoading(true);
              setReloads((n) => n + 1);
            }}
            className="shrink-0 whitespace-nowrap rounded-input bg-warn/15 px-2 py-0.5 text-xs text-warn"
            title={t("filePreview.changedOnDiskTitle")}
          >
            {t("filePreview.changedOnDisk")}
          </button>
        )}
        {canEdit && !editing && (
          <button
            className={PANE_ICON_BUTTON}
            aria-label={t("filePreview.editAria")}
            title={t("filePreview.editTitle")}
            onClick={() => {
              setDraft(text ?? "");
              // Editing is done in the text; a Preview tab would hide it.
              setTab("code");
            }}
          >
            <Pencil size={13} strokeWidth={1.5} />
          </button>
        )}
        {/* Not while autosaving: a Save button beside a light that already says
            "Saved" is two answers to one question, and in a narrow pane it was
            that pair which crushed the row. */}
        {editing && !autoSave && (
          <>
            <button
              className="shrink-0 whitespace-nowrap rounded-input px-1.5 py-0.5 text-xs text-accent hover:bg-surface-2 disabled:opacity-40"
              onClick={() => void save()}
              disabled={!dirty || saving}
            >
              {saving ? t("filePreview.saving") : t("filePreview.save")}
            </button>
            <button
              className="shrink-0 whitespace-nowrap rounded-input px-1.5 py-0.5 text-xs text-muted hover:bg-surface-2"
              onClick={() => setDraft(null)}
            >
              {dirty ? t("filePreview.discard") : t("filePreview.doneEditing")}
            </button>
          </>
        )}
        <button
          className={cn(PANE_ICON_BUTTON, showHistory && PANE_ICON_BUTTON_ON)}
          aria-label={t("filePreview.historyAria")}
          title={t("filePreview.historyTitle")}
          aria-pressed={showHistory}
          onClick={() => setShowHistory((v) => !v)}
        >
          <History size={13} strokeWidth={1.5} />
        </button>
        <button
          className={cn(PANE_ICON_BUTTON, "disabled:cursor-wait")}
          aria-label={isGatewayWeb ? t("filePreview.download") : t("filePreview.openExternally")}
          title={isGatewayWeb ? t("filePreview.download") : t("filePreview.openExternallyTitle")}
          onClick={openOrDownload}
          disabled={waitingForWorkspace}
        >
          {isGatewayWeb ? <Download size={13} strokeWidth={1.5} /> : <ExternalLink size={13} strokeWidth={1.5} />}
        </button>
        {controls}
        {onClose && (
          <button className={PANE_ICON_BUTTON} aria-label={t("shell.closeInspector")} onClick={onClose}>
            <X size={13} strokeWidth={1.5} />
          </button>
        )}
      </header>

      <div
        ref={scrollRef}
        onScroll={onScroll}
        className="min-h-0 flex-1 overflow-auto bg-surface-2"
        hidden={collapsed}
      >
        {showHistory && <ProvenancePanel path={data.path} language={data.language} dir={workspaceDirectory} />}
        {!showHistory && waitingForWorkspace && (
          <div className="flex items-center gap-2 p-4 text-sm text-muted">
            <Loader2 size={15} className="animate-spin" />{" "}
            {t("filePreview.waitingWorkspace", { filename: data.filename })}
          </div>
        )}
        {!showHistory && loading && (
          <div className="flex items-center gap-2 p-4 text-sm text-muted">
            <Loader2 size={15} className="animate-spin" /> {t("filePreview.loading", { filename: data.filename })}
          </div>
        )}
        {!showHistory && !loading && error && (
          <PreviewError
            error={error}
            filename={data.filename}
            path={data.path}
            root={data.root}
            onOpenExternally={openOrDownload}
          />
        )}
        {!showHistory && !loading && !error && (
          <Body
            kind={kind}
            url={url}
            text={text}
            draft={draft}
            onDraftChange={setDraft}
            onSave={() => void save()}
            bytes={bytes}
            showCode={tab === "code"}
            filename={data.filename}
            path={data.path}
            language={data.language}
          />
        )}
      </div>
    </div>
  );
}

/** Kinds whose header offers Preview ↔ Code. */
const TOGGLE_KINDS: ReadonlySet<PreviewKind> = new Set(["html", "markdown", "molecule", "genome"]);

/** How a hand edit signs the provenance trail. A stable id, not UI copy: the
 *  history panel groups by it exactly as it groups an agent's tool name. */
const MANUAL_EDIT_TOOL = "manual-edit";

/** Long enough that typing is not a stream of disk writes, short enough that
 *  the file on disk is never far behind what is on screen. */
const AUTOSAVE_DELAY_MS = 600;

/** A previewed page, sandboxed. The server adds a script that hands a link to
 *  the web here (the sandbox may not open it); it opens in the browser only
 *  while the page has focus, so a page cannot open tabs nobody clicked for. */
function HtmlPage({ title, url }: { title: string; url: string }) {
  const frame = useRef<HTMLIFrameElement>(null);
  useEffect(() => {
    const onMessage = (e: MessageEvent) => {
      const link = (e.data as { osdOpenLink?: unknown } | null)?.osdOpenLink;
      if (typeof link !== "string" || !frame.current || e.source !== frame.current.contentWindow) return;
      if (document.activeElement === frame.current) void openExternal(link);
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, []);
  return (
    <iframe ref={frame} title={title} src={url} sandbox="allow-scripts" className="h-full min-h-[480px] w-full bg-white" />
  );
}

/** How often an open editor checks whether something else rewrote its file.
 *  A poll rather than a watcher: the write can come from the agent's sandbox,
 *  an external editor, or a git checkout, and only the bytes settle it. */
const DISK_WATCH_INTERVAL_MS = 2000;

function Body({
  kind,
  url,
  text: savedText,
  draft,
  onDraftChange,
  onSave,
  bytes,
  showCode,
  filename,
  path,
  language,
}: {
  kind: PreviewKind;
  url: string | null;
  text: string | null;
  /** The edit in progress, or null when this file is only being read. */
  draft: string | null;
  onDraftChange: (value: string) => void;
  onSave: () => void;
  bytes: ArrayBuffer | null;
  showCode: boolean;
  filename: string;
  path: string;
  language?: string;
}) {
  const { t } = useTranslation(["inspector", "common"]);
  // Editing means you see the TEXT, whatever the file usually renders as.
  //
  // One rule rather than a branch per kind: the pencil on a CSV used to do
  // nothing visible, because the table view had no idea an edit had begun and
  // kept drawing the table. Anything the app can open as text can be edited as
  // text, and a rule here cannot be forgotten by the next viewer that is added.
  //
  // Except where the header offers a Preview tab and it is chosen: then the
  // preview shows the edit in progress. The draft stays, so autosave carries on
  // and Code goes back to editing it.
  const previewing = !showCode && TOGGLE_KINDS.has(kind);
  const text = previewing && draft !== null ? draft : savedText;
  if (draft !== null && text !== null && !previewing) {
    return (
      <SourceView
        text={text}
        draft={draft}
        onDraftChange={onDraftChange}
        onSave={onSave}
        language={language}
        filename={filename}
        // Markdown is prose wherever it is edited: wrapped lines, no minimap,
        // and the formatting toolbar above it.
        prose={kind === "markdown"}
      />
    );
  }
  if (kind === "docx" || kind === "xlsx" || kind === "pptx") {
    // Office views scroll internally (the outer pane never does), so they
    // carry their own scroll memory, keyed apart from the outer container's.
    if (!bytes) return <Note text={t("filePreview.desktopOnly")} />;
    if (kind === "docx") return <DocxView bytes={bytes} scrollKey={`office:${path}`} />;
    if (kind === "xlsx") return <XlsxView bytes={bytes} scrollKey={`office:${path}`} />;
    return <PptxView bytes={bytes} scrollKey={`office:${path}`} />;
  }
  if (kind === "mesh") {
    return bytes !== null ? (
      <MeshView filename={filename} bytes={bytes} />
    ) : (
      <Note text={t("filePreview.desktopOnly")} />
    );
  }
  if (kind === "fits") {
    return bytes !== null ? (
      <FitsView filename={filename} bytes={bytes} />
    ) : (
      <Note text={t("filePreview.desktopOnly")} />
    );
  }
  if (kind === "dos") {
    return bytes !== null ? (
      <DosView filename={filename} bytes={bytes} />
    ) : (
      <Note text={t("filePreview.desktopOnly")} />
    );
  }
  if (kind === "bands") {
    return bytes !== null ? (
      <BandView filename={filename} bytes={bytes} />
    ) : (
      <Note text={t("filePreview.desktopOnly")} />
    );
  }
  if (kind === "qcode") {
    return text !== null ? (
      <QCodeView filename={filename} text={text} />
    ) : (
      <Note text={t("filePreview.desktopOnly")} />
    );
  }
  if (kind === "anomaly") {
    return text !== null ? (
      <AnomalyMapView filename={filename} text={text} />
    ) : (
      <Note text={t("filePreview.desktopOnly")} />
    );
  }
  if (kind === "phase") {
    return text !== null ? (
      <PhaseView filename={filename} text={text} />
    ) : (
      <Note text={t("filePreview.desktopOnly")} />
    );
  }
  if (kind === "molecule") {
    if (showCode) {
      return text !== null ? (
        <SourceView
          text={text}
          draft={draft}
          onDraftChange={onDraftChange}
          onSave={onSave}
          language={language}
          filename={filename}
        />
      ) : (
        <Note text={t("filePreview.sourceDesktopOnly")} />
      );
    }
    return text !== null ? (
      <MoleculeView filename={filename} text={text} />
    ) : (
      <Note text={t("filePreview.desktopOnly")} />
    );
  }
  if (kind === "genome") {
    if (showCode) {
      return text !== null ? (
        <SourceView
          text={text}
          draft={draft}
          onDraftChange={onDraftChange}
          onSave={onSave}
          language={language}
          filename={filename}
        />
      ) : (
        <Note text={t("filePreview.sourceDesktopOnly")} />
      );
    }
    return text !== null ? (
      <GenomeView filename={filename} text={text} />
    ) : (
      <Note text={t("filePreview.desktopOnly")} />
    );
  }
  if (kind === "markdown") {
    if (showCode) {
      const source = (
        <SourceView
          text={text ?? ""}
          draft={draft}
          onDraftChange={onDraftChange}
          onSave={onSave}
          language="markdown"
          filename={filename}
          prose
        />
      );
      return text !== null ? (
        source
      ) : (
        <Note text={t("filePreview.sourceDesktopOnly")} />
      );
    }
    // A document reads as a page: white paper, black text, whatever the app
    // theme. The pane itself is the page — edge to edge, full height, no grey
    // margin or shadow framing a card inside it.
    return text !== null ? (
      <div className="min-h-full bg-white">
        <div className="mx-auto w-full max-w-[760px] px-12 py-11 max-sm:px-6 max-sm:py-7">
          <MarkdownViewer variant="document">{text}</MarkdownViewer>
        </div>
      </div>
    ) : (
      <Note text={t("filePreview.desktopOnly")} />
    );
  }
  if (kind === "html" && showCode) {
    return text !== null ? (
      <SourceView
        text={text}
        draft={draft}
        onDraftChange={onDraftChange}
        onSave={onSave}
        language="html"
        filename={filename}
      />
    ) : (
      <Note text={t("filePreview.sourceDesktopOnly")} />
    );
  }
  if (kind === "html") {
    // Served URL preferred (relative assets resolve); srcdoc as browser fallback.
    if (url) return <HtmlPage title={t("filePreview.htmlPreviewTitle")} url={url} />;
    if (text !== null) {
      return (
        <iframe
          title={t("filePreview.htmlPreviewTitle")}
          srcDoc={text}
          sandbox="allow-scripts"
          className="h-full min-h-[480px] w-full bg-white"
        />
      );
    }
    return <Note text={t("filePreview.desktopOnly")} />;
  }
  if (kind === "pdf") {
    // The webview's native PDF viewer (WKWebView / WebView2) renders the served URL.
    return url ? (
      <iframe title={t("filePreview.pdfPreviewTitle")} src={url} className="h-full min-h-[480px] w-full" />
    ) : (
      <Note text={t("filePreview.desktopOnly")} />
    );
  }
  if (kind === "image") {
    return url ? (
      <div className="flex justify-center p-4">
        <img src={url} alt={filename} className="max-w-full rounded-sm bg-white shadow-card" />
      </div>
    ) : (
      <Note text={t("filePreview.desktopOnly")} />
    );
  }
  if (kind === "video") {
    // The local file server answers Range requests, so the native <video>
    // element streams and seeks straight from http://127.0.0.1.
    return url ? (
      <div className="flex justify-center p-4">
        <video
          src={url}
          controls
          className="max-h-[80vh] max-w-full rounded-sm bg-black shadow-card"
        />
      </div>
    ) : (
      <Note text={t("filePreview.desktopOnly")} />
    );
  }
  if (kind === "table") {
    return text !== null ? (
      <TableView table={parseTableFile(filename, text)} />
    ) : (
      <Note text={t("filePreview.desktopOnly")} />
    );
  }
  return text !== null ? (
    <SourceView
      text={text}
      draft={draft}
      onDraftChange={onDraftChange}
      onSave={onSave}
      language={language}
      filename={filename}
    />
  ) : (
    <Note text={t("filePreview.desktopOnly")} />
  );
}

/** A file's source: read-only through highlight.js, or a real editor once the
 *  user has asked to edit it. Two renderers on purpose — a thread full of code
 *  blocks must not each carry an editor (see `CodeEditor`), and here only one
 *  file is ever on screen. */
function SourceView({
  text,
  draft,
  onDraftChange,
  onSave,
  language,
  filename,
  prose = false,
}: {
  text: string;
  draft: string | null;
  onDraftChange: (value: string) => void;
  onSave: () => void;
  language?: string;
  filename: string;
  /** Markdown: a formatting toolbar, a placeholder, and no line numbers —
   *  this is prose, and it is edited the way Orca edits it. */
  prose?: boolean;
}) {
  const { t } = useTranslation(["inspector", "common"]);
  const handle = useRef<CodeEditorHandle | null>(null);
  // Read-only: the pane is the code surface — full height, edge to edge, so a
  // six-line file is not a floating card over grey.
  if (draft === null) {
    return (
      <div className="flex min-h-full flex-col">
        <CodeViewer code={text} language={language} className="flex-1 rounded-none" />
      </div>
    );
  }
  const editor = (
    <FileEditor
      handleRef={handle}
      value={draft}
      onChange={onDraftChange}
      onSave={onSave}
      language={language ?? extensionLanguage(filename)}
      prose={prose}
      ariaLabel={t("filePreview.editorAria", { filename })}
      className={prose ? undefined : "rounded-input border border-border"}
    />
  );
  // Editing fills the pane. Monaco lays itself out against a DEFINITE height:
  // in the padded, auto-height box the read-only view uses, it collapsed to a
  // 30px strip showing nothing but its own scrollbar.
  return (
    <div className="flex h-full min-h-0 flex-col">
      {prose && <MarkdownToolbar editor={() => handle.current} />}
      <div className="min-h-0 flex-1">{editor}</div>
    </div>
  );
}

/** A language name from the filename, for files the caller did not label. */
function extensionLanguage(filename: string): string | undefined {
  return filename.split(".").pop()?.toLowerCase();
}

/** Autosave, as one dot: amber while a write is in flight, warn while there
 *  are changes that have not reached disk, quiet green once they have. */
function SaveLight({ state }: { state: "saving" | "unsaved" | "saved" }) {
  const { t } = useTranslation("inspector");
  const label =
    state === "saving"
      ? t("filePreview.saving")
      : state === "unsaved"
        ? t("filePreview.unsaved")
        : t("filePreview.saved");
  return (
    <span
      role="status"
      aria-label={label}
      title={label}
      className={cn(
        "h-2 w-2 shrink-0 rounded-full",
        state === "saving" && "animate-pulse bg-warn",
        state === "unsaved" && "bg-warn/60",
        state === "saved" && "bg-ok/70",
      )}
    />
  );
}

function Note({ text }: { text: string }) {
  return <div className="p-4 text-sm text-muted">{text}</div>;
}

/** Tabular file preview with a Table ↔ Chart toggle. The Chart tab appears only
 *  when the data has a numeric column to plot (P1-5 native chart surface). */
function TableView({ table }: { table: import("@/lib/csv").ParsedTable }) {
  const { t } = useTranslation(["inspector", "common"]);
  const [view, setView] = useState<"table" | "chart">("table");
  const chartable = canChart(table);
  return (
    <div className="flex h-full flex-col">
      {chartable && (
        <div className="flex items-center gap-1 border-b border-border px-3 py-1.5">
          {/* eslint-disable-next-line i18next/no-literal-string -- "table" is an internal view id, not display text (the visible label is t("filePreview.tableView.table")) */}
          <ToggleBtn active={view === "table"} onClick={() => setView("table")}>
            {t("filePreview.tableView.table")}
          </ToggleBtn>
          {/* eslint-disable-next-line i18next/no-literal-string -- "chart" is an internal view id, not display text (the visible label is t("filePreview.tableView.chart")) */}
          <ToggleBtn active={view === "chart"} onClick={() => setView("chart")}>
            {t("filePreview.tableView.chart")}
          </ToggleBtn>
        </div>
      )}
      <div className="min-h-0 flex-1 overflow-auto">
        {view === "chart" && chartable ? (
          <TableChart table={table} />
        ) : (
          <TablePreview table={table} />
        )}
      </div>
    </div>
  );
}

/** Preview errors. A "too large" file gets a helpful card — the preview is
 *  capped so a huge file can't lock the app. The user can open it in the OS
 *  app, or **inspect it without loading**: the large-file probe returns a
 *  compact memory pointer (schema / shape / sample / key numbers) by streaming
 *  and sampling, so even a 90 GB file is introspected, never loaded. */
export function PreviewError({
  error,
  filename,
  path,
  root,
  onOpenExternally,
}: {
  error: string;
  filename: string;
  path?: string;
  root?: FileRoot;
  onOpenExternally: () => void;
}) {
  const { t } = useTranslation(["inspector", "common"]);
  const tooLarge = /too large/i.test(error);
  const [pointer, setPointer] = useState<LargeFilePointer | null>(null);
  const [probing, setProbing] = useState(false);
  const [probeError, setProbeError] = useState<string | null>(null);

  const inspect = async () => {
    if (!path) return;
    setProbing(true);
    setProbeError(null);
    try {
      setPointer(await probeLargeFile(path, root));
    } catch (e) {
      setProbeError(e instanceof Error ? e.message : String(e));
    } finally {
      setProbing(false);
    }
  };

  if (!tooLarge) return <div className="p-4 text-sm text-muted">{error}</div>;
  return (
    <div className="p-4">
      <div className="text-sm text-muted">
        <div className="mb-1 font-medium text-text">{t("filePreview.tooLarge", { filename })}</div>
        <p className="mb-3">{t("filePreview.tooLargeBody")}</p>
        <div className="flex flex-wrap gap-2">
          {path && (
            <button
              className="inline-flex items-center gap-1.5 rounded-input border border-border bg-surface-2 px-2.5 py-1.5 text-[13px] text-text hover:bg-surface disabled:opacity-60"
              onClick={() => void inspect()}
              disabled={probing}
            >
              {probing ? <Loader2 size={13} className="animate-spin" /> : <FileSearch size={13} />}
              {t("filePreview.inspectWithoutLoading")}
            </button>
          )}
          <button
            className="inline-flex items-center gap-1.5 rounded-input border border-border bg-surface-2 px-2.5 py-1.5 text-[13px] text-text hover:bg-surface"
            onClick={onOpenExternally}
          >
            <ExternalLink size={13} /> {t("filePreview.openExternally")}
          </button>
        </div>
        {probeError && <div className="mt-3 text-[13px] text-error">{probeError}</div>}
        {pointer && <LargeFilePointerPanel p={pointer} />}
      </div>
    </div>
  );
}

/** Render the probe's memory pointer as a compact, readable fact sheet. */
function LargeFilePointerPanel({ p }: { p: LargeFilePointer }) {
  const { t } = useTranslation(["inspector", "common"]);
  if (p.error) return <div className="mt-3 text-[13px] text-error">{p.error}</div>;
  const fmt = (n: number) => formatNumber(n);
  const rows: [string, string][] = [];
  if (p.format) rows.push([t("filePreview.pointer.format"), p.format]);
  if (p.size) rows.push([t("filePreview.pointer.size"), p.size + (p.gzipped ? ` ${t("filePreview.pointer.gzipped")}` : "")]);
  if (p.approx_rows !== undefined) rows.push([t("filePreview.pointer.approxRows"), fmt(p.approx_rows)]);
  if (p.num_rows !== undefined) rows.push([t("filePreview.pointer.rows"), fmt(p.num_rows)]);
  if (p.approx_reads !== undefined) rows.push([t("filePreview.pointer.approxReads"), fmt(p.approx_reads)]);
  if (p.approx_sequences !== undefined) rows.push([t("filePreview.pointer.approxSequences"), fmt(p.approx_sequences)]);
  if (p.approx_variants !== undefined) rows.push([t("filePreview.pointer.approxVariants"), fmt(p.approx_variants)]);
  if (p.n_columns !== undefined) rows.push([t("filePreview.pointer.columns"), fmt(p.n_columns)]);
  if (p.read_length)
    rows.push([
      t("filePreview.pointer.readLength"),
      t("filePreview.pointer.readLengthValue", {
        min: p.read_length.min,
        max: p.read_length.max,
        mean: p.read_length.mean,
      }),
    ]);
  if (p.samples?.length) rows.push([t("filePreview.pointer.samples"), p.samples.join(", ")]);

  return (
    <div className="mt-3 rounded-input bg-surface-2 p-3">
      {p.hint && <div className="mb-2 text-[13px] text-text">{p.hint}</div>}
      {rows.length > 0 && (
        <dl className="grid grid-cols-[max-content_1fr] gap-x-3 gap-y-1 text-[12.5px]">
          {rows.map(([k, v]) => (
            <div key={k} className="contents">
              <dt className="text-muted">{k}</dt>
              <dd className="break-all font-mono text-text">{v}</dd>
            </div>
          ))}
        </dl>
      )}
      {p.columns && p.columns.length > 0 && (
        <div className="mt-2">
          <div className="mb-1 text-[12px] text-muted">{t("filePreview.pointer.schema")}</div>
          <div className="flex flex-wrap gap-1">
            {p.columns.slice(0, 40).map((c) => (
              <span key={c.name} className="rounded bg-surface px-1.5 py-0.5 font-mono text-[11.5px] text-text">
                {c.name} <span className="text-muted">{c.dtype}</span>
              </span>
            ))}
          </div>
        </div>
      )}
      {p.datasets && p.datasets.length > 0 && (
        <div className="mt-2">
          <div className="mb-1 text-[12px] text-muted">{t("filePreview.pointer.datasets")}</div>
          <div className="flex flex-col gap-0.5 font-mono text-[11.5px] text-text">
            {p.datasets.slice(0, 20).map((d) => (
              <span key={d.path}>{d.path} <span className="text-muted">[{d.shape.join("×")}] {d.dtype}</span></span>
            ))}
          </div>
        </div>
      )}
      {p.sample_ids && p.sample_ids.length > 0 && (
        <div className="mt-2">
          <div className="mb-1 text-[12px] text-muted">{t("filePreview.pointer.sampleIds")}</div>
          <div className="font-mono text-[11.5px] text-text">{p.sample_ids.slice(0, 5).join(", ")}</div>
        </div>
      )}
      {p.note && <div className="mt-2 text-[11.5px] italic text-muted">{p.note}</div>}
    </div>
  );
}

function ToggleBtn({
  active,
  onClick,
  children,
}: {
  active: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      onClick={onClick}
      className={cn(
        "flex shrink-0 items-center gap-1 whitespace-nowrap rounded px-2 py-1 text-xs",
        active ? "bg-surface text-text shadow-sm" : "text-muted hover:text-text",
      )}
    >
      {children}
    </button>
  );
}

/** The header title, as the trigger of the file's right-click menu — only when
 *  there is a file on disk to act on (inline content has no path). */
function TitleMenu({ path, root, children }: { path?: string; root?: FileRoot; children: React.ReactElement }) {
  if (!path) return children;
  return (
    <FileContextMenu entry={{ path, isDir: false }} root={root}>
      {children}
    </FileContextMenu>
  );
}
