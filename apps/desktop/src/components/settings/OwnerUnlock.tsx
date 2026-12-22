import { useState } from "react";
import { useTranslation } from "react-i18next";
import { LockKeyhole } from "lucide-react";
import { buttonCls, inputCls } from "@/components/settings/inputCls";
import { useRuntimeStore } from "@/lib/runtime";
import { elevate, elevationLive, useElevationStore } from "@/lib/webSettings";

/** The unlock bar above an owner-editable settings section in the web client.
 *  Settings read fine with the token; CHANGING one needs the owner passphrase
 *  (see webSettings.ts). Gone while an elevation is live; a pointer to the
 *  desktop while no passphrase exists to type. */
export function OwnerUnlock() {
  const { t } = useTranslation("settings");
  const ownerPass = useRuntimeStore((s) => s.webOwnerPass);
  useElevationStore((s) => s.until);
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (elevationLive()) return null;

  if (!ownerPass) {
    return (
      <p className="mt-6 rounded-card border border-border bg-surface px-4 py-3 text-[13px] leading-relaxed text-muted">
        {t("web.ownerPassMissing")}
      </p>
    );
  }

  const unlock = async () => {
    setBusy(true);
    setError(null);
    try {
      await elevate(value);
      setValue("");
    } catch (e) {
      setError(String(e instanceof Error ? e.message : e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form
      className="mt-6 rounded-card border border-border bg-surface px-4 py-3"
      onSubmit={(e) => {
        e.preventDefault();
        if (!busy && value) void unlock();
      }}
    >
      <div className="flex flex-wrap items-center gap-2">
        <LockKeyhole size={14} className="shrink-0 text-muted" />
        <span className="min-w-0 flex-1 text-[13px] text-muted">{t("web.unlockHint")}</span>
        <input
          type="password"
          autoComplete="current-password"
          value={value}
          onChange={(e) => setValue(e.target.value)}
          placeholder={t("remote.ownerPass")}
          aria-label={t("remote.ownerPass")}
          className={inputCls("h-8 w-48")}
        />
        <button type="submit" className={buttonCls()} disabled={busy || !value}>
          {t("web.unlock")}
        </button>
      </div>
      {error && <p className="mt-2 text-xs text-error">{error}</p>}
    </form>
  );
}
