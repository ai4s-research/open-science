// Moving the Claude Code already running in terminals to the account chosen in
// Settings, as Orca does: a `claude` started after the switch runs as the new
// account by itself (shell-integration), but one already running keeps the
// login it started with until it is restarted. Restarting stops it (the
// terminal's shell stays, at its prompt) and resumes the same conversation on
// the new account: every account shares the conversation history.
import { leaves, resumeCommand, useLayoutStore, type TerminalAgent } from "./layout";

export interface RunningClaude {
  leafId: string;
  agent: TerminalAgent;
}

/** Claude Code running in a terminal as an account other than `home` (null:
 *  its own sign-in). */
export function claudeOffAccount(home: string | null): RunningClaude[] {
  const out: RunningClaude[] = [];
  for (const group of useLayoutStore.getState().groups) {
    for (const leaf of group.tree ? leaves(group.tree) : []) {
      const agent = leaf.content?.kind === "terminal" ? leaf.content.agent : undefined;
      if (agent?.kind === "claude" && agent.running && (agent.accountHome ?? null) !== home) {
        out.push({ leafId: leaf.id, agent });
      }
    }
  }
  return out;
}

/** Restart each on the account whose folder is `home`. Resolves to the ones
 *  that could not be, with why. */
export async function moveClaudeToAccount(
  running: RunningClaude[],
  home: string | null,
): Promise<{ leafId: string; error: string }[]> {
  const { invoke } = await import("@tauri-apps/api/core");
  const results = await Promise.all(
    running.map(async ({ leafId, agent }) => {
      const command = resumeCommand({ ...agent, accountHome: home ?? undefined });
      if (!command) return { leafId, error: "no resume command" };
      try {
        await invoke("terminal_stop_agent", { id: leafId, sessionId: agent.sessionId });
        await invoke("terminal_write", { id: leafId, data: `${command}\r` });
        return null;
      } catch (e) {
        return { leafId, error: String(e) };
      }
    }),
  );
  return results.filter((r): r is { leafId: string; error: string } => r !== null);
}
