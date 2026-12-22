import { useCallback, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Loader2 } from "lucide-react";
import { Row, Section, Switch } from "@/components/settings/Section";
import { buttonCls, chipCls, inputCls } from "@/components/settings/inputCls";
import { toast } from "@/lib/toast";
import { useRuntimeStore } from "@/lib/runtime";
import { SETTINGS, type SettingDef, type SettingValue } from "@/lib/settingsRegistry";
import { elevationLive, needsElevation, readSettings, useElevationStore, writeSetting } from "@/lib/webSettings";
import type { SettingsSection } from "@/components/settings/sections";

/** A settings section in the gateway web client, rendered from the registry —
 *  the same list `osd settings` reads — with values from the desktop window
 *  and writes through owner-elevated requests. The desktop keeps its richer
 *  cards; this one exists so the owner is not VNCing in for a mirror URL. */
export function WebRegistrySection({
  section,
  keys,
  note,
}: {
  section: SettingsSection;
  /** Only these keys, when the section offers more than the web should. */
  keys?: readonly string[];
  /** Why the rest is missing, shown under the rows. */
  note?: string;
}) {
  const { t } = useTranslation(["settings", "common"]);
  const relay = useRuntimeStore((s) => s.webSettingsRelay);
  useElevationStore((s) => s.until);
  const unlocked = elevationLive();
  const [values, setValues] = useState<Map<string, unknown> | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  /** Typed-but-unsaved number/text values, per key. */
  const [drafts, setDrafts] = useState<Record<string, string>>({});

  const defs = useMemo(
    () => SETTINGS.filter((d) => d.section === section && (!keys || keys.includes(d.key))),
    [section, keys],
  );

  const load = useCallback(() => {
    setError(null);
    readSettings()
      .then(setValues)
      .catch((e: unknown) => setError(String(e instanceof Error ? e.message : e)));
  }, []);
  useEffect(() => {
    if (relay) load();
  }, [relay, load]);

  // A headless `osd server` has no window to answer: show nothing rather than
  // a surface whose every read fails.
  if (!relay || defs.length === 0) return null;

  const change = async (def: SettingDef, to: SettingValue) => {
    if (def.sensitive && def.hint && !window.confirm(t(def.hint))) return;
    setBusyKey(def.key);
    try {
      await writeSetting(def.key, to);
      setValues((m) => new Map(m ?? []).set(def.key, to));
      setDrafts((d) => {
        const next = { ...d };
        delete next[def.key];
        return next;
      });
    } catch (e) {
      toast.error(needsElevation(e) ? t("web.needsUnlock") : String(e instanceof Error ? e.message : e));
    } finally {
      setBusyKey(null);
    }
  };

  const control = (def: SettingDef) => {
    const value = values?.get(def.key);
    const busy = busyKey !== null;
    if (def.kind === "bool") {
      return (
        <Switch
          checked={value === true}
          disabled={busy || !unlocked || values === null}
          onChange={(v) => void change(def, v)}
          label={t(def.label)}
        />
      );
    }
    if (def.kind === "enum") {
      return (
        <select
          value={typeof value === "string" ? value : ""}
          disabled={busy || !unlocked || values === null}
          onChange={(e) => void change(def, e.target.value)}
          aria-label={t(def.label)}
          className={chipCls("max-w-[13rem] pr-1 disabled:opacity-50")}
        >
          {(def.options ?? []).map((o) => (
            <option key={o} value={o}>
              {def.display ? def.display(o) : def.optionLabel ? t(def.optionLabel(o)) : o}
            </option>
          ))}
        </select>
      );
    }
    const current = typeof value === "string" || typeof value === "number" ? String(value) : "";
    const draft = drafts[def.key] ?? current;
    const dirty = draft !== current;
    return (
      <div className="flex shrink-0 items-center gap-1.5">
        <input
          type={def.kind === "number" ? "number" : "text"}
          value={draft}
          min={def.min}
          max={def.max}
          disabled={busy || !unlocked || values === null}
          onChange={(e) => setDrafts((d) => ({ ...d, [def.key]: e.target.value }))}
          aria-label={t(def.label)}
          className={inputCls("h-8 w-48")}
        />
        {dirty && (
          <button
            type="button"
            className={buttonCls()}
            disabled={busy}
            onClick={() => void change(def, def.kind === "number" ? Number(draft) : draft)}
          >
            {t("common:actions.save")}
          </button>
        )}
      </div>
    );
  };

  return (
    <Section title={t(`nav.${section}`)} hint={t("web.registryHint")} flush>
      {error ? (
        <div className="px-4 py-3 text-[13px] text-muted">
          {error}
          <button type="button" className="ml-2 text-accent hover:underline" onClick={load}>
            {t("common:actions.retry", "Retry")}
          </button>
        </div>
      ) : (
        <div className="divide-y divide-faint">
          {defs.map((def) => (
            <Row
              key={def.key}
              title={
                <span className="flex items-center gap-1.5">
                  {t(def.label)}
                  {busyKey === def.key && <Loader2 size={12} className="animate-spin text-muted" />}
                </span>
              }
              hint={def.hint ? t(def.hint) : undefined}
              control={control(def)}
            />
          ))}
          {note && <p className="px-4 py-3 text-xs leading-relaxed text-muted">{note}</p>}
        </div>
      )}
    </Section>
  );
}
