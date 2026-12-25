// What a switch of account in Settings → Agents does to the agents running in
// terminals, as Orca does (its claude-account-switch-sessions.ts,
// account-switch-prompt.ts, codex-session-restart.ts, CodexRestartChip.tsx).
//
// A restart is Orca's: the pane's shell and everything in it are ended, and a
// new shell starts in the same pane — with the new account, as a new terminal
// gets it — and resumes the conversation (`claude --resume <id>`,
// `codex resume <id>`; every account shares the history).
//
// What runs where is asked of the terminals themselves, not the layout: the
// layout also remembers terminals that have since gone.
import { create } from "zustand";
import i18n from "@/i18n";
import type { ClaudeRunningSessions } from "./agentAccounts";
import { restartCommand, type TerminalAgentKind, type TerminalProbe } from "./layout";
import { getTerminal, rebuildTerminal } from "./terminalSessions";
import { toast } from "./toast";

export interface AgentPane {
  /** The terminal (its pane's id). */
  id: string;
  sessionId: string;
  /** The account folder it runs as; null for the agent's own sign-in. */
  accountHome: string | null;
  title?: string;
  /** Its permission-mode flags, kept across the restart. */
  args?: string[];
  /** Nothing in it to resume yet: the restart starts the agent anew. */
  fresh?: boolean;
}

/** The agent of `kind` running in each terminal now. */
export async function agentPanes(kind: TerminalAgentKind): Promise<AgentPane[]> {
  const { invoke } = await import("@tauri-apps/api/core");
  const report = await invoke<Record<string, TerminalProbe>>("terminal_probe");
  return Object.entries(report).flatMap(([id, probe]) =>
    probe.agent?.kind === kind
      ? [
          {
            id,
            sessionId: probe.agent.sessionId,
            accountHome: probe.agent.accountHome ?? null,
            title: probe.agent.title,
            args: probe.agent.args,
            fresh: probe.agent.fresh,
          },
        ]
      : [],
  );
}

/** Restart one pane on the account now chosen. */
export async function restartPane(kind: TerminalAgentKind, pane: AgentPane): Promise<void> {
  const command = restartCommand({ kind, sessionId: pane.sessionId, running: true, args: pane.args, fresh: pane.fresh });
  if (!command) throw new Error("no resume command");
  const { invoke } = await import("@tauri-apps/api/core");
  await invoke("terminal_respawn", { id: pane.id, command });
  // On screen: show the new shell.
  if (getTerminal(pane.id)) rebuildTerminal(pane.id);
}

/** One click on a terminal: end its shell, start a new one in the same pane
 *  and folder — with what a new terminal gets now — and resume the agent that
 *  was running there, if any. */
export async function restartHere(
  id: string,
  agent?: { kind: TerminalAgentKind; sessionId: string; args?: string[]; fresh?: boolean },
): Promise<void> {
  const command = agent ? (restartCommand({ ...agent, running: true }) ?? "") : "";
  const { invoke } = await import("@tauri-apps/api/core");
  await invoke("terminal_respawn", { id, command });
  if (getTerminal(id)) rebuildTerminal(id);
}

async function restartAll(kind: TerminalAgentKind, panes: AgentPane[]): Promise<void> {
  const failed = (
    await Promise.all(panes.map((p) => restartPane(kind, p).then(() => null, (e: unknown) => String(e))))
  ).filter((e): e is string => e !== null);
  for (const detail of failed) toast.error(i18n.t("settings:accountSwitch.restartFailed", { detail }));
}

// ---- Claude Code ----

/** Orca's review: the sessions a switch did not move, to restart by choice. */
export interface SwitchReview {
  next: string;
  panes: AgentPane[];
}
export const useSwitchReview = create<{ review: SwitchReview | null }>(() => ({ review: null }));

/** The held-sessions toast of the switch before, replaced by the next. */
let heldToast: number | null = null;

/** After switching Claude Code from `previousHome` to `nextHome` (null: its
 *  own sign-in). The sessions on the account left are restarted, offered, or
 *  kept, as `policy` says; those on yet another account are only listed for
 *  review. `ask` restarts the ones known to be idle: this app cannot tell
 *  whether a session is idle, so, as Orca does when it cannot, none count as
 *  idle and all are offered. */
export async function afterClaudeSwitch(args: {
  previousHome: string | null;
  nextHome: string | null;
  nextLabel: string;
  policy: ClaudeRunningSessions;
}): Promise<void> {
  const { previousHome, nextHome, nextLabel, policy } = args;
  if (previousHome === nextHome) return;
  if (heldToast !== null) toast.dismiss(heldToast);
  heldToast = null;
  useSwitchReview.setState({ review: null });
  if (policy === "keep") return;
  const panes = await agentPanes("claude");
  const onAccount = panes.filter((p) => p.accountHome === previousHome);
  const elsewhere = panes.filter((p) => p.accountHome !== previousHome && p.accountHome !== nextHome);
  if (onAccount.length === 0) return;
  const t = i18n.t.bind(i18n);
  const review =
    elsewhere.length > 0
      ? [{ label: t("settings:accountSwitch.review"), run: () => useSwitchReview.setState({ review: { next: nextLabel, panes: elsewhere } }) }]
      : [];
  const others = elsewhere.length > 0 ? t("settings:accountSwitch.otherNotMoved", { count: elsewhere.length }) : undefined;
  const announceRestart = (count: number) =>
    toast.show({
      tone: "info",
      message: t("settings:accountSwitch.restarting", { count, account: nextLabel }),
      detail: others,
      actions: review,
      persist: review.length > 0,
    });
  if (policy === "restart") {
    void restartAll("claude", onAccount);
    announceRestart(onAccount.length);
    return;
  }
  heldToast = toast.show({
    tone: "info",
    persist: true,
    message: t("settings:accountSwitch.switchedTo", { account: nextLabel }),
    detail: [t("settings:accountSwitch.working", { count: onAccount.length }), others].filter(Boolean).join(" "),
    actions: [
      {
        label:
          onAccount.length === 1
            ? t("settings:accountSwitch.restartNow")
            : t("settings:accountSwitch.restartCount", { count: onAccount.length }),
        run: () => {
          heldToast = null;
          void restartAll("claude", onAccount);
          announceRestart(onAccount.length);
        },
      },
      ...review,
    ],
  });
}

// ---- Codex ----

/** A pane whose Codex still runs as the account switched from, until its
 *  user restarts it or keeps it (Orca's CodexRestartChip). Typing into it is
 *  held until then. */
export interface CodexNotice {
  previous: string;
  next: string;
  pane: AgentPane;
}
export const useCodexNotices = create<Record<string, CodexNotice>>(() => ({}));

/** After switching Codex to `nextHome` (null: its own sign-in): every pane
 *  whose Codex runs as another account gets the notice. */
export async function afterCodexSwitch(args: {
  nextHome: string | null;
  nextLabel: string;
  labelOf: (home: string | null) => string;
}): Promise<void> {
  const stale = (await agentPanes("codex")).filter((p) => p.accountHome !== args.nextHome);
  useCodexNotices.setState(
    Object.fromEntries(stale.map((pane) => [pane.id, { previous: args.labelOf(pane.accountHome), next: args.nextLabel, pane }])),
    true,
  );
}

export function keepCodex(id: string): void {
  useCodexNotices.setState((s) => Object.fromEntries(Object.entries(s).filter(([k]) => k !== id)), true);
}

export async function restartCodex(id: string): Promise<void> {
  const notice = useCodexNotices.getState()[id];
  keepCodex(id);
  if (notice) await restartAll("codex", [notice.pane]);
}
