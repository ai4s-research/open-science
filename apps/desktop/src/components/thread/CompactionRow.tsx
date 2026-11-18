import { useState } from "react";
import { useTranslation } from "react-i18next";
import { ChevronDown, ChevronRight, Layers } from "lucide-react";
import type { CompactionBlock } from "@ai4s/shared";
import type { CompactProgress } from "@/lib/runtime";
import { cn } from "@/lib/cn";
import { MarkdownViewer } from "@/components/markdown-viewer/MarkdownViewer";
import { Elapsed } from "./ToolGroup";
import { formatTokens } from "./MessageMeta";

/**
 * "Context compacted · ~520k tokens summarized": the place in the thread where
 * the older turns were summarized, so turns above it are no longer ones the
 * model sees (#62). One quiet line, as in DeepSeek Harness: the icon turns into
 * a chevron on hover, and opening it shows the summary the model carries on
 * from, with when it happened.
 */
export function CompactionRow({ block }: { block: CompactionBlock }) {
  const { t, i18n } = useTranslation("session");
  const [open, setOpen] = useState(false);
  const detail = block.tokens
    ? t("compaction.summarized", { tokens: formatTokens(block.tokens) })
    : t("compaction.expand");
  return (
    <div className="my-3">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className="group flex h-6 w-full min-w-0 items-center rounded text-xs text-muted outline-none hover:text-text focus-visible:text-text"
      >
        <span className="relative mr-1.5 grid h-4 w-4 shrink-0 place-items-center" aria-hidden>
          <Layers size={13} className={cn("col-start-1 row-start-1", open ? "opacity-0" : "group-hover:opacity-0")} />
          {open ? (
            <ChevronDown size={13} className="col-start-1 row-start-1" />
          ) : (
            <ChevronRight size={13} className="col-start-1 row-start-1 opacity-0 group-hover:opacity-100" />
          )}
        </span>
        <span className="shrink-0">{t("compaction.label")}</span>
        <span className="mx-2 h-0.5 w-0.5 shrink-0 rounded-full bg-current opacity-60" aria-hidden />
        <span className="min-w-0 truncate">{detail}</span>
      </button>
      {open && (
        <div className="pl-[22px] pt-1 text-xs leading-relaxed text-muted">
          {block.summary ? (
            <MarkdownViewer className="text-xs text-muted">{block.summary}</MarkdownViewer>
          ) : (
            <p>{t(block.auto ? "compaction.autoBody" : "compaction.manualBody")}</p>
          )}
          {block.overflow && <p className="mt-1">{t("compaction.overflowBody")}</p>}
          <p className="mt-2 tabular-nums opacity-80">
            {block.at != null && <>{t("compaction.at", { time: new Date(block.at).toLocaleString(i18n.language) })} · </>}
            {t("compaction.originalKept")}
          </p>
        </div>
      )}
    </div>
  );
}

/**
 * The compaction running now, at the foot of the thread where "Working…" would
 * be: the label carries the motion (a light travelling through it), with the
 * time it has run and, once the summary starts arriving, how much is written.
 */
export function CompactingRow({ progress }: { progress: CompactProgress }) {
  const { t } = useTranslation("session");
  const chars =
    progress.chars === 0
      ? null
      : progress.chars < 1000
        ? String(progress.chars)
        : `${(progress.chars / 1000).toFixed(1)}k`;
  return (
    <div role="status" className="flex h-6 min-w-0 items-center text-xs text-muted">
      <span className="mr-1.5 grid h-4 w-4 shrink-0 place-items-center" aria-hidden>
        <Layers size={13} />
      </span>
      <span className="shrink-0">{t("compaction.title")}</span>
      <span className="mx-2 h-0.5 w-0.5 shrink-0 rounded-full bg-current opacity-60" aria-hidden />
      <span className="shimmer-text shrink-0">{t("compaction.running")}</span>
      <span className="ml-2">
        <Elapsed start={progress.startedAt} />
      </span>
      {chars && <span className="ml-2 truncate">{t("compaction.written", { chars })}</span>}
    </div>
  );
}
