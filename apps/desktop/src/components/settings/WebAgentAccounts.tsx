import { useEffect, useState, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { Plus, RotateCw, UserRound } from "lucide-react";
import { Section } from "./Section";
import { SignIn } from "./AgentAccounts";
import { loadAcpAgents, subscribeWebAcpAgents } from "@/lib/acpAgents";
import { accountKindOf, accountLabel, useAccountsStore, type AccountKind } from "@/lib/agentAccounts";
import { signedInAccount } from "@/lib/webMode";
import { toast } from "@/lib/toast";

/**
 * Settings › Agents, in the gateway web client: the desktop's agent accounts,
 * with the same sign-in the desktop Settings offers. The sign-in command runs
 * on the desktop and is relayed (`lib/agentAccounts.ts::startWebLogin`); the
 * link it prints opens in THIS browser — exactly where the user is — so an
 * expired login is fixed without going to the desktop. Credentials never
 * leave it.
 *
 * Only the owner's token gets the account list and the sign-in routes, so
 * for a named web account the section does not render at all — its calls
 * could only be refused.
 */
export function WebAgentAccounts() {
  const { t } = useTranslation("settings");
  const byKind = useAccountsStore((s) => s.byKind);
  const load = useAccountsStore((s) => s.load);
  /** The sign-in open right now: for which kind, and — signing an existing
   *  account in again — which one. */
  const [signin, setSignin] = useState<{ kind: AccountKind; again?: { id: string; label: string } } | null>(null);

  // Sign-ins are the desktop owner's: a named web account gets no panel.
  const owner = !signedInAccount();

  // The kinds the desktop published an agent for, with the agent's name.
  // Subscribed, not just read: the list arrives from the gateway AFTER this
  // panel's first render, and a one-time read would leave it empty for good.
  const published = useSyncExternalStore(subscribeWebAcpAgents, loadAcpAgents);
  const kinds = published.flatMap((a) => {
    const kind = accountKindOf(a.id);
    return kind ? [{ kind, agentName: a.name }] : [];
  });

  useEffect(() => {
    if (!owner) return;
    for (const a of published) {
      const kind = accountKindOf(a.id);
      if (kind) void load(kind).catch(() => {});
    }
  }, [load, owner, published]);

  if (!owner || kinds.length === 0) return null;

  return (
    <Section title={t("accounts.webTitle")} hint={t("accounts.webHint")}>
      <div className="space-y-4">
        {kinds.map(({ kind, agentName }) => {
          const accounts = byKind[kind]?.accounts ?? [];
          return (
            <div key={kind}>
              <div className="text-[13px] font-medium text-text">{agentName}</div>
              {accounts.length === 0 ? (
                <p className="mt-1 text-xs text-muted">{t("accounts.webNone")}</p>
              ) : (
                <ul className="mt-1.5 divide-y divide-[var(--border-faint)] rounded-input border border-border">
                  {accounts.map((a) => {
                    const label = accountLabel(a, a.id);
                    return (
                      <li key={a.id} className="flex items-center gap-2 px-3 py-2">
                        <UserRound size={14} className="shrink-0 text-muted" />
                        <span className="min-w-0 flex-1 truncate text-[13px] text-text">{label}</span>
                        <button
                          className="flex h-7 items-center gap-1.5 rounded-input border border-border px-2.5 text-xs text-text hover:bg-surface-2"
                          onClick={() => setSignin({ kind, again: { id: a.id, label } })}
                        >
                          <RotateCw size={12} />
                          {t("accounts.signInAgain")}
                        </button>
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
