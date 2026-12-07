import { useState } from "react";
import { useTranslation } from "react-i18next";
import { restartPane, useSwitchReview } from "@/lib/terminalAccountMove";
import { toast } from "@/lib/toast";

/**
 * Orca's review after a Claude Code switch (its AccountSwitchPromptDialog,
 * review form): the sessions that were not moved — on yet another account —
 * each ticked, to restart on the new account or keep as they are.
 */
export function AccountSwitchReview() {
  const { t } = useTranslation("settings");
  const review = useSwitchReview((s) => s.review);
  const [unticked, setUnticked] = useState<Set<string>>(new Set());
  if (!review) return null;
  const close = () => {
    setUnticked(new Set());
    useSwitchReview.setState({ review: null });
  };
  const picked = review.panes.filter((p) => !unticked.has(p.id));
  const restart = () => {
    close();
    for (const pane of picked) {
      void restartPane("claude", pane).catch((e: unknown) =>
        toast.error(t("accountSwitch.restartFailed", { detail: String(e) })),
      );
    }
  };
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/30" onClick={close} role="presentation">
      <div
        role="dialog"
        aria-label={t("accountSwitch.switchedTo", { account: review.next })}
        className="w-[380px] max-w-[calc(100%-2rem)] rounded-card border border-border bg-surface p-4 shadow-card"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="text-sm font-medium text-text">{t("accountSwitch.switchedTo", { account: review.next })}</div>
        <p className="mt-1.5 text-sm text-muted">
          {t("accountSwitch.reviewBody", { count: review.panes.length, next: review.next })}
        </p>
        <div className="mt-3 flex flex-col gap-1" aria-label={t("accountSwitch.listLabel")}>
          {review.panes.map((pane) => (
            <label key={pane.id} className="flex items-center gap-2 text-[13px] text-text">
              <input
                type="checkbox"
                checked={!unticked.has(pane.id)}
                onChange={(e) =>
                  setUnticked((s) => {
                    const next = new Set(s);
                    if (e.target.checked) next.delete(pane.id);
                    else next.add(pane.id);
                    return next;
                  })
                }
              />
              <span className="truncate">{pane.title ?? t("accountSwitch.session")}</span>
            </label>
          ))}
        </div>
        <div className="mt-4 flex justify-end gap-2">
          <button
            className="rounded-input bg-accent px-3 py-1.5 text-sm font-medium text-white hover:opacity-90 disabled:opacity-50"
            disabled={picked.length === 0}
            onClick={restart}
          >
            {picked.length === 1 ? t("accountSwitch.restartSession") : t("accountSwitch.restartSessions", { count: picked.length })}
          </button>
          <button
            autoFocus
            className="rounded-input border border-border px-3 py-1.5 text-sm text-text hover:bg-surface-2"
            onClick={close}
          >
            {t("accountSwitch.keepAsIs")}
          </button>
        </div>
      </div>
    </div>
  );
}
