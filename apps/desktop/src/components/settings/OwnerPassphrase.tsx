import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { buttonCls, inputCls } from "@/components/settings/inputCls";
import { toast } from "@/lib/toast";
import { clearOwnerPass, ownerPassIsSet, setOwnerPass } from "@/lib/tauri";

const MIN_PASSPHRASE = 8;

/** Settings › Remote access › Owner passphrase: typed in a browser, it lets
 *  the owner change settings from there without this window's dialog. The
 *  gateway token alone must not — every local process holds it. */
export function OwnerPassphrase({ lan = false }: { lan?: boolean }) {
  const { t } = useTranslation("settings");
  const [isSet, setIsSet] = useState(false);
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    void ownerPassIsSet().then(setIsSet);
  }, []);

  const save = async () => {
    setBusy(true);
    try {
      await setOwnerPass(value);
      toast.success(t("remote.ownerPassSaved"));
      setIsSet(true);
      setEditing(false);
      setValue("");
    } catch (e) {
      toast.error(String(e instanceof Error ? e.message : e));
    } finally {
      setBusy(false);
    }
  };

  const clear = async () => {
    if (!window.confirm(t("remote.ownerPassClearConfirm"))) return;
    setBusy(true);
    try {
      await clearOwnerPass();
      toast.success(t("remote.ownerPassCleared"));
      setIsSet(false);
    } catch (e) {
      toast.error(String(e instanceof Error ? e.message : e));
    } finally {
      setBusy(false);
    }
  };

  if (editing) {
    return (
      <form
        className="mt-2.5 flex flex-wrap items-center gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (!busy && value.length >= MIN_PASSPHRASE) void save();
        }}
      >
        {lan && <p className="w-full text-xs leading-relaxed text-error">{t("remote.ownerPassLanWarn")}</p>}
        <input
          type="password"
          autoFocus
          autoComplete="new-password"
          value={value}
          onChange={(e) => setValue(e.target.value)}
          placeholder={t("remote.accountPasswordHint", { count: MIN_PASSPHRASE })}
          aria-label={t("remote.ownerPass")}
          className={inputCls("h-8 w-56")}
        />
        <button type="submit" className={buttonCls()} disabled={busy || value.length < MIN_PASSPHRASE}>
          {t("remote.accountSave")}
        </button>
        <button
          type="button"
          className="shrink-0 rounded-input px-2 py-1 text-[13px] text-muted hover:bg-surface-2"
          onClick={() => {
            setEditing(false);
            setValue("");
          }}
        >
          {t("common:actions.cancel", "Cancel")}
        </button>
      </form>
    );
  }

  return (
    <div className="mt-2.5 flex flex-wrap items-center gap-2">
      <span className="text-[13px] text-muted">
        {isSet ? t("remote.ownerPassSet") : t("remote.ownerPassNone")}
      </span>
      <button type="button" className={buttonCls()} disabled={busy} onClick={() => setEditing(true)}>
        {isSet ? t("remote.ownerPassChange") : t("remote.ownerPassSetAction")}
      </button>
      {isSet && (
        <button
          type="button"
          className="shrink-0 rounded-input px-2 py-1 text-[13px] text-error hover:bg-error/10"
          disabled={busy}
          onClick={() => void clear()}
        >
          {t("remote.ownerPassClear")}
        </button>
      )}
    </div>
  );
}
