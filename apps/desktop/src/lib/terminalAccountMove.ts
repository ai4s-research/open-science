// Moving the agent already running in terminals to the account chosen in
// Settings, as Orca does. Whatever starts after the switch runs as the new
// account by itself (terminal_env.rs), but one already running keeps the login
// it started with until it is restarted. Restarting stops it (the terminal's
// shell stays, at its prompt, with its folder and what was exported there) and
// resumes the same conversation on the new account: every account shares the
// conversation history.
//
// What runs where is asked of the terminals themselves, not the layout: the
// layout also remembers terminals that have since gone.
import type { AccountKind } from "./agentAccounts";
import { resumeCommand, type TerminalProbe } from "./layout";

export interface RunningAgent {
  /** The terminal (its pane's id). */
  id: string;
  sessionId: string;
}

/** The agent of `kind` running in a terminal as an account other than `home`
 *  (null: its own sign-in). */
export async function agentsOffAccount(kind: AccountKind, home: string | null): Promise<RunningAgent[]> {
  const { invoke } = await import("@tauri-apps/api/core");
  const report = await invoke<Record<string, TerminalProbe>>("terminal_probe");
  return Object.entries(report)
    .filter(([, probe]) => probe.agent?.kind === kind && (probe.agent.accountHome ?? null) !== home)
    .map(([id, probe]) => ({ id, sessionId: probe.agent!.sessionId }));
}

/** Restart each as the account whose folder is `home`. Resolves to the ones
 *  that could not be, with why. */
export async function moveToAccount(
  kind: AccountKind,
  running: RunningAgent[],
  home: string | null,
): Promise<{ id: string; error: string }[]> {
  const { invoke } = await import("@tauri-apps/api/core");
  const results = await Promise.all(
    running.map(async ({ id, sessionId }) => {
      const command = resumeCommand({ kind, sessionId, running: true, accountHome: home ?? undefined });
      if (!command) return { id, error: "no resume command" };
      try {
        await invoke("terminal_restart_agent", { id, sessionId, command });
        return null;
      } catch (e) {
        return { id, error: String(e) };
      }
    }),
  );
  return results.filter((r): r is { id: string; error: string } => r !== null);
}
