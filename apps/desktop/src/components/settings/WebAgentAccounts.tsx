import { useEffect, useState, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { Plus, RotateCw, X } from "lucide-react";
import { cn } from "@/lib/cn";
import { Section } from "./Section";
import { SignIn } from "./AgentAccounts";
import { loadAcpAgents, subscribeWebAcpAgents } from "@/lib/acpAgents";
import { accountKindOf, accountLabel, useAccountsStore, type AccountKind } from "@/lib/agentAccounts";
import { signedInAccount } from "@/lib/webMode";
import { elevationLive, needsElevation, useElevationStore } from "@/lib/webSettings";
import { toast } from "@/lib/toast";

/**
 * Settings › Agents, in the gateway web client: the desktop's agent accounts,
 * with the same sign-in, selection, and removal the desktop Settings offers.
 * The sign-in command runs on the desktop and is relayed
 * (`lib/agentAccounts.ts::startWebLogin`); the link it prints opens in THIS
 * browser — exactly where the user is — so an expired login is fixed without
 * going to the desktop. Credentials never leave it.
 *
 * Selection and removal change the desktop itself (its terminals follow the
 * chosen account; removal deletes a credential), so beyond the owner's token
 * they need the owner passphrase, like every settings write — the rows sit
 * disabled until the unlock bar above is used. Signing in again does not: it
 * only ever ADDS a fresh login, and the owner token already gates it.
 *
 * Only the owner's token gets the account list and these routes, so for a
 * named web account the section does not render at all — its calls could
 * only be refused.
 */
export function WebAgentAccounts() {
  const { t } = useTranslation("settings");
  const byKind = useAccountsStore((s) => s.byKind);
  const defaults = useAccountsStore((s) => s.defaults);
  const load = useAccountsStore((s) => s.load);
  const remove = useAccountsStore((s) => s.remove);
  const setDefault = useAccountsStore((s) => s.setDefault);
  /** The sign-in open right now: for which kind, and — signing an existing
   *  account in again — which one. */
  const [signin, setSignin] = useState<{ kind: AccountKind; again?: { id: string; label: string } } | null>(null);
  /** A choose or remove in flight: the rows wait for it — overlapping picks
   *  would leave the optimistic value and its revert racing each other. */
  const [busy, setBusy] = useState(false);

  // Changing the choice or removing an account needs a live elevation; the
  // subscription re-renders this panel when one is won (`OwnerUnlock`).
  useElevationStore((s) => s.until);
  const unlocked = elevationLive();

  // Sign-ins are the desktop owner's: a named web account gets no panel.
  const owner = !signedInAccount();

  // The kinds the desktop published an agent for, with the agent's name and
  // id — the id keys the chosen account (`defaults`), as on the desktop.
  // Subscribed, not just read: the list arrives from the gateway AFTER this
  // panel's first render, and a one-time read would leave it empty for good.
  const published = useSyncExternalStore(subscribeWebAcpAgents, loadAcpAgents);
  const kinds = published.flatMap((a) => {
    const kind = accountKindOf(a.id);
    return kind ? [{ kind, agentName: a.name, baseId: a.id }] : [];
  });

  useEffect(() => {
    if (!owner) return;
    for (const a of published) {
      const kind = accountKindOf(a.id);
      if (kind) void load(kind).catch(() => {});
    }
  }, [load, owner, published]);

  if (!owner || kinds.length === 0) return null;

  const refused = (err: unknown) => toast.error(needsElevation(err) ? t("web.needsUnlock") : String(err));
  const choose = (baseId: string, id: string | null) => {
    setBusy(true);
    setDefault(baseId, id)
      .catch(refused)
      .finally(() => setBusy(false));
  };
  const removeOne = (kind: AccountKind, id: string, label: string) => {
    if (!window.confirm(t("accounts.removeConfirm", { account: label }))) return;
    setBusy(true);
    remove(kind, id)
      .catch(refused)
      .finally(() => setBusy(false));
  };

  return (
    <Section title={t("accounts.webTitle")} hint={t("accounts.webHint")}>
      <div className="space-y-4">
        {kinds.map(({ kind, agentName, baseId }) => {
          const accounts = byKind[kind]?.accounts ?? [];
          const chosen = defaults[baseId] ?? null;
          // The agent's own sign-in first, then the accounts added here — the
          // desktop's rows, minus the identity, which stays on the desktop.
          const rows = [
            { id: null as string | null, label: t("accounts.ownLogin") },
            ...accounts.map((a) => ({ id: a.id as string | null, label: accountLabel(a, a.id) })),
          ];
          return (
            <div key={kind}>
              <div className="text-[13px] font-medium text-text">{agentName}</div>
              {accounts.length === 0 ? (
                <p className="mt-1 text-xs text-muted">{t("accounts.webNone")}</p>
              ) : (
                <ul
                  role="radiogroup"
                  aria-label={t("accounts.title", { agent: agentName })}
                  className="mt-1.5 divide-y divide-[var(--border-faint)] rounded-input border border-border"
                >
                  {rows.map((row) => {
                    const selected = chosen === row.id;
                    return (
                      <li key={row.id ?? "own"} className="flex items-center gap-2 px-3 py-2">
                        <button
                          type="button"
                          role="radio"
                          aria-checked={selected}
                          disabled={!unlocked || busy}
                          onClick={() => choose(baseId, row.id)}
                          className="flex min-w-0 flex-1 items-center gap-2.5 text-left disabled:cursor-default"
                        >
                          <span
                            className={cn(
                              "h-3 w-3 shrink-0 rounded-full border transition-colors",
                              selected ? "border-[4px] border-accent" : "border-border",
                              !unlocked && "opacity-50",
                            )}
                          />
                          <span className={cn("min-w-0 truncate text-[13px]", selected ? "text-text" : "text-text/80")}>
                            {row.label}
                          </span>
                        </button>
                        {row.id && (
                          <>
                            <button
                              className="flex h-7 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-input border border-border px-2.5 text-xs text-text hover:bg-surface-2"
                              onClick={() => setSignin({ kind, again: { id: row.id!, label: row.label } })}
                            >
                              <RotateCw size={12} />
                              {t("accounts.signInAgain")}
                            </button>
                            <button
                              className="flex h-7 w-7 shrink-0 items-center justify-center rounded-input text-muted hover:text-error disabled:opacity-40"
                              aria-label={t("accounts.remove")}
                              title={t("accounts.remove")}
                              disabled={!unlocked || busy}
                              onClick={() => removeOne(kind, row.id!, row.label)}
                            >
                              <X size={13} />
                            </button>
                          </>
                        )}
                      </li>
                    );
                  })}
                </ul>
              )}
              {signin?.kind === kind ? (
                <SignIn
                  kind={kind}
                  agentName={agentName}
                  again={signin.again}
                  onClose={(added) => {
                    const wasAgain = !!signin.again;
                    setSignin(null);
                    void load(kind).catch(() => {});
                    if (added) toast.success(t(wasAgain ? "accounts.signedInAgain" : "accounts.added", { account: added }));
                  }}
                />
              ) : (
                <button
                  className="mt-1.5 flex h-7 items-center gap-1.5 text-xs text-accent hover:underline"
                  onClick={() => setSignin({ kind })}
                >
                  <Plus size={12} />
                  {t("accounts.add")}
                </button>
              )}
            </div>
          );
        })}
      </div>
    </Section>
  );
}
