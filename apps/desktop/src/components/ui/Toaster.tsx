import { CheckCircle2, Info, X, XCircle } from "lucide-react";
import { useTranslation } from "react-i18next";
import { useToastStore, type Toast } from "@/lib/toast";
import { cn } from "@/lib/cn";

/** Bottom-center stack of notifications (download saved/failed, …). A plain
 *  one closes on a click; one with buttons closes on a button or its ×. */
export function Toaster() {
  const { toasts, dismiss } = useToastStore();
  if (toasts.length === 0) return null;
  return (
    <div className="pointer-events-none fixed inset-x-0 bottom-6 z-50 flex flex-col items-center gap-2">
      {toasts.map((t) =>
        t.actions?.length || t.detail ? (
          <ActionToast key={t.id} toast={t} onDismiss={() => dismiss(t.id)} />
        ) : (
          <button key={t.id} onClick={() => dismiss(t.id)} className={frame(t.tone)}>
            <Icon tone={t.tone} />
            <span className="truncate">{t.message}</span>
          </button>
        ),
      )}
    </div>
  );
}

function ActionToast({ toast, onDismiss }: { toast: Toast; onDismiss: () => void }) {
  const { t } = useTranslation("common");
  return (
    <div role="status" className={cn(frame(toast.tone), "items-start")}>
      <Icon tone={toast.tone} />
      <div className="min-w-0 flex-1">
        <div>{toast.message}</div>
        {toast.detail && <div className="mt-0.5 text-xs text-muted">{toast.detail}</div>}
        {toast.actions?.length ? (
          <div className="mt-1.5 flex gap-3">
            {toast.actions.map((a) => (
              <button
                key={a.label}
                className="text-xs text-accent hover:underline"
                onClick={() => {
                  onDismiss();
                  a.run();
                }}
              >
                {a.label}
              </button>
            ))}
          </div>
        ) : null}
      </div>
      <button className="shrink-0 text-muted hover:text-text" aria-label={t("actions.close")} onClick={onDismiss}>
        <X size={13} />
      </button>
    </div>
  );
}

const frame = (tone: Toast["tone"]) =>
  cn(
    "pointer-events-auto flex max-w-[70vw] items-center gap-2 rounded-card border px-3.5 py-2 text-sm shadow-card",
    tone === "success" && "border-ok/30 bg-surface text-text",
    tone === "error" && "border-error/30 bg-surface text-error",
    tone === "info" && "border-border bg-surface text-text",
  );

function Icon({ tone }: { tone: Toast["tone"] }) {
  if (tone === "success") return <CheckCircle2 size={15} className="mt-0.5 shrink-0 text-ok" />;
  if (tone === "error") return <XCircle size={15} className="mt-0.5 shrink-0 text-error" />;
  return <Info size={15} className="mt-0.5 shrink-0 text-muted" />;
}
