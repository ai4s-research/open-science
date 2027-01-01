// The agents a conversation can run on, as the composer offers them: the
// bundled OpenCode runtime, the catalog agents installed on this machine, and
// the user's own ACP commands. A catalog agent that is not installed is not
// offered (Settings → Agents lists it under "Available to install"); a saved
// entry for it does not bring it back.
import { loadAcpAgents } from "./acpAgents";
import { catalogAgent, ensureCliAgent, runsCatalogCommand, useInstalledAgents } from "./cliAgents";
import { withDefaultAccount } from "./agentAccounts";
import { isGatewayWeb } from "./webMode";

export interface AgentChoice {
  /** ACP agent id, or null for OpenCode. */
  id: string | null;
  name: string;
}

export const OPENCODE_NAME = "OpenCode";

export function useAgentChoices(current: string | null): {
  choices: AgentChoice[];
  /** Resolve a pick: an installed catalog agent gets its configured entry first. */
  pick: (id: string | null) => string | null;
} {
  const installed = useInstalledAgents() ?? [];
  // An entry made from an old one-click preset runs a catalog command under
  // another id: it is that catalog agent, not a custom one. The web client
  // offers the desktop's published list as it stands: catalog detection and
  // that filtering already happened where the commands live.
  const configured = loadAcpAgents();
  const custom = isGatewayWeb ? configured : configured.filter((a) => !catalogAgent(a.id) && !runsCatalogCommand(a));
  const choices: AgentChoice[] = [
    { id: null, name: OPENCODE_NAME },
    ...installed.map((a) => ({ id: a.id, name: a.name })),
    ...custom.map((a) => ({ id: a.id, name: a.name })),
  ];
  // A conversation on an agent since uninstalled or removed still names it.
  if (current && !choices.some((c) => c.id === current)) {
    const name = configured.find((a) => a.id === current)?.name ?? catalogAgent(current)?.name;
    choices.push({ id: current, name: name ?? current });
  }

  // A picked agent starts on the account chosen for it in Settings → Agents.
  const pick = (id: string | null) => {
    const cli = id ? installed.find((d) => d.id === id) : undefined;
    if (cli) ensureCliAgent(cli);
    return id && withDefaultAccount(id);
  };
  return { choices, pick };
}
