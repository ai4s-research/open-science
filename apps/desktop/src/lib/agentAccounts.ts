// The accounts Claude Code and Codex can run as (`src-tauri/agent_accounts.rs`).
//
// A conversation runs as one account, chosen when it is created and kept: the
// account is part of the conversation's agent id, `cli-claude-code~acct-3f2a`.
// Everything keyed by agent id (the running process, the options it reported,
// the session record) is then per account without a second key, and a session
// record made on an account resumes on it. No suffix is the agent's own
// default login.
import { create } from "zustand";
import { loadAcpAgents } from "./acpAgents";
import { isTauri } from "./tauri";
import { gatewayGet, gatewayOrigin, gatewayToken, isGatewayWeb } from "./webMode";
import { deleteAccount, postAccountSelect } from "./webSettings";

export type AccountKind = "claude" | "codex";

export interface AgentIdentity {
  email?: string;
  orgId?: string;
  orgName?: string;
  plan?: string;
}

export interface AgentAccount extends AgentIdentity {
  id: string;
  kind: AccountKind;
  addedAtMs: number;
}

export interface AccountsView {
  /** Who the agent's own folder is signed in as; null when no one is. */
  default: AgentIdentity | null;
  accounts: AgentAccount[];
}

const SEP = "~";

/** Which catalog agents have accounts. */
const KIND_OF: Record<string, AccountKind> = {
  "cli-claude-code": "claude",
  "cli-codex": "codex",
};

export function accountKindOf(baseAgentId: string): AccountKind | null {
  return KIND_OF[baseAgentId] ?? null;
}

/** `cli-claude-code~acct-1` → base `cli-claude-code`, account `acct-1`. */
export function splitAgentId(agentId: string): { base: string; account: string | null } {
  const at = agentId.indexOf(SEP);
  return at < 0 ? { base: agentId, account: null } : { base: agentId.slice(0, at), account: agentId.slice(at + 1) };
}

export function withAccount(baseAgentId: string, account: string | null): string {
  return account ? `${baseAgentId}${SEP}${account}` : baseAgentId;
}

/** What the account is called: its email, or what the agent offers instead. */
export function accountLabel(identity: AgentIdentity | null | undefined, fallback: string): string {
  return identity?.email ?? identity?.orgName ?? fallback;
}

async function call<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<T>(command, args);
}

const DEFAULT_ACCOUNT_KEY = "ai4s.acp.defaultAccount.v1";

function readDefaults(): Record<string, string> {
  try {
    const raw: unknown = JSON.parse(window.localStorage.getItem(DEFAULT_ACCOUNT_KEY) ?? "{}");
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
    return Object.fromEntries(Object.entries(raw).filter((e): e is [string, string] => typeof e[1] === "string"));
  } catch {
    return {};
  }
}

function writeDefaults(defaults: Record<string, string>) {
  try {
    window.localStorage.setItem(DEFAULT_ACCOUNT_KEY, JSON.stringify(defaults));
  } catch {
    /* remembered for this run only */
  }
}

interface AccountsStore {
  byKind: Partial<Record<AccountKind, AccountsView>>;
  /** The account a new conversation on each agent runs as, by catalog agent
   *  id; absent is the agent's own login. Chosen in Settings → Agents. */
  defaults: Record<string, string>;
  load: (kind: AccountKind) => Promise<void>;
  remove: (kind: AccountKind, id: string) => Promise<void>;
  /** Resolves to the folder the agent typed in a terminal now runs in (null:
   *  its own sign-in); undefined for an agent without accounts. */
  setDefault: (baseAgentId: string, account: string | null) => Promise<string | null | undefined>;
  /** The folder each agent in a terminal runs as now (null: its own sign-in),
   *  once the app has handed the choice to the terminals. */
  terminalHomes: Partial<Record<AccountKind, string | null>>;
  /** What a Claude Code switch does to the sessions running in terminals. */
  claudeRunningSessions: ClaudeRunningSessions;
  setClaudeRunningSessions: (value: ClaudeRunningSessions) => void;
}

/** After a Claude Code switch, the sessions running in terminals on the
 *  account left (Orca's `claudeAccountSwitchRunningSessions`): idle ones
 *  restarted on the new account and busy ones left with an offer to restart
 *  (`ask`, the default), all restarted (`restart`), or none (`keep`). */
export type ClaudeRunningSessions = "ask" | "restart" | "keep";
const CLAUDE_RUNNING_KEY = "ai4s.accounts.claudeRunningSessions.v1";

function readClaudeRunningSessions(): ClaudeRunningSessions {
  try {
    const v = window.localStorage.getItem(CLAUDE_RUNNING_KEY);
    return v === "restart" || v === "keep" ? v : "ask";
  } catch {
    return "ask";
  }
}

export const useAccountsStore = create<AccountsStore>((set, get) => ({
  byKind: {},
  defaults: typeof window === "undefined" ? {} : readDefaults(),
  terminalHomes: {},
  claudeRunningSessions: typeof window === "undefined" ? "ask" : readClaudeRunningSessions(),
  setClaudeRunningSessions: (value) => {
    try {
      window.localStorage.setItem(CLAUDE_RUNNING_KEY, value);
    } catch {
      /* kept for this run */
    }
    set({ claudeRunningSessions: value });
  },
  load: async (kind) => {
    if (isGatewayWeb) {
      // The accounts live on the desktop; the gateway lists them (ids and a
      // label, nothing more) for the owner's token only — an account client
      // gets none, so its picker shows no account row. No agents offered
      // means nothing to ask: the route itself answers 403 while agents are
      // off.
      if (loadAcpAgents().length === 0) return;
      const listed = await webAccountsView(kind).catch(() => null);
      if (!listed) return;
      set({ byKind: { ...get().byKind, [kind]: listed.view } });
      adoptWebAccountDefaults({ [kind]: listed.chosen });
      return;
    }
    if (!isTauri) return;
    const view = await call<AccountsView>("agent_accounts", { kind });
    set({ byKind: { ...get().byKind, [kind]: view } });
  },
  remove: async (kind, id) => {
    if (isGatewayWeb) {
      await deleteAccount(kind, id);
      // The host clears its own selection file when it removes the chosen
      // account; only this browser's map is left to clean — locally, so an
      // elevation lapsing between the two calls cannot strand a stale pick,
      // and with the list re-read whatever happens.
      try {
        const defaults = { ...get().defaults };
        for (const [base, account] of Object.entries(defaults)) {
          if (account === id && accountKindOf(base) === kind) delete defaults[base];
        }
        writeDefaults(defaults);
        set({ defaults });
      } finally {
        await get().load(kind);
      }
      return;
    }
    await call("agent_account_remove", { kind, id });
    // A removed account cannot stay the default.
    for (const [base, account] of Object.entries(get().defaults)) {
      if (account === id && accountKindOf(base) === kind) await get().setDefault(base, null);
    }
    await get().load(kind);
  },
  setDefault: async (baseAgentId, account) => {
    const previous = get().defaults;
    const defaults = { ...previous };
    if (account) defaults[baseAgentId] = account;
    else delete defaults[baseAgentId];
    writeDefaults(defaults);
    set({ defaults });
    let home;
    try {
      home = await selectTerminalAccount(baseAgentId, account);
    } catch (err) {
      // The desktop refused the switch (over the gateway: no live elevation,
      // or the account is busy). The local pick must not outlive it, or this
      // client would quietly start conversations on an account the desktop
      // never switched to. Only this key goes back, and only while it still
      // holds this call's value — a later pick or an adopted desktop choice
      // must not be undone by an older failure.
      const current = get().defaults;
      const undone = account ? current[baseAgentId] === account : current[baseAgentId] === undefined;
      if (undone) {
        const reverted = { ...current };
        if (previous[baseAgentId] !== undefined) reverted[baseAgentId] = previous[baseAgentId];
        else delete reverted[baseAgentId];
        writeDefaults(reverted);
        set({ defaults: reverted });
      }
      throw err;
    }
    const kind = accountKindOf(baseAgentId);
    if (kind && home !== undefined) set({ terminalHomes: { ...get().terminalHomes, [kind]: home } });
    return home;
  },
}));

/**
 * A conversation this web client starts without an account pick runs as the
 * desktop would run it: the account chosen in Settings, which the desktop
 * keeps and the gateway serves as `defaults` (owner only). Adopted at connect
 * — BEFORE the first pick composes a draft id — and on every account list
 * read. The desktop's choice WINS over one stored here: a pick made in this
 * browser reaches the desktop through the gateway's select, so when the two
 * disagree it is the desktop that moved on (its own Settings, or another
 * browser), and a radio showing a choice the desktop no longer holds would
 * lie. Only the kinds the payload names are touched; an empty choice clears.
 */
export function adoptWebAccountDefaults(byKind: Partial<Record<string, unknown>> | undefined): void {
  if (!isGatewayWeb || !byKind) return;
  const { defaults } = useAccountsStore.getState();
  const adopted = { ...defaults };
  let changed = false;
  for (const a of loadAcpAgents()) {
    const kind = accountKindOf(a.id);
    if (!kind || !(kind in byKind)) continue;
    const chosen = byKind[kind];
    const want = typeof chosen === "string" && chosen ? chosen : undefined;
    if (adopted[a.id] !== want) {
      if (want) adopted[a.id] = want;
      else delete adopted[a.id];
      changed = true;
    }
  }
  if (changed) {
    writeDefaults(adopted);
    useAccountsStore.setState({ defaults: adopted });
  }
}

/** What the gateway lists for the owner's token (`GET /v1/acp/agents`),
 *  shaped into the store's view. The label stands in for the identity: emails
 *  and org ids stay on the desktop. */
async function webAccountsView(kind: AccountKind): Promise<{ view: AccountsView; chosen: string | null } | null> {
  const payload = await gatewayGet<{
    accounts?: Partial<Record<AccountKind, Array<{ id?: unknown; label?: unknown }>>>;
    defaults?: Partial<Record<AccountKind, unknown>>;
  }>("/v1/acp/agents");
  const listed = payload?.accounts?.[kind];
  if (!listed) return null;
  const chosen = payload?.defaults?.[kind];
  return {
    view: {
      default: null,
      accounts: listed
        .filter((a): a is { id: string; label?: unknown } => typeof a.id === "string" && !!a.id)
        .map((a) => ({
          id: a.id,
          kind,
          addedAtMs: 0,
          ...(typeof a.label === "string" && a.label ? { orgName: a.label } : {}),
        })),
    },
    chosen: typeof chosen === "string" && chosen ? chosen : null,
  };
}

/** The agent in a terminal runs as the chosen account too, as in Orca: a new
 *  shell starts as it, and the shell's `claude` reads the choice at each start
 *  (terminal_env.rs). Conversations started here keep the account they
 *  started on. */
async function selectTerminalAccount(baseAgentId: string, account: string | null): Promise<string | null | undefined> {
  const kind = accountKindOf(baseAgentId);
  if (!kind) return undefined;
  if (isGatewayWeb) {
    // The same choice, through the gateway (owner + elevation): the desktop
    // and its terminals follow it, exactly as if made in desktop Settings.
    await postAccountSelect(kind, account);
    return undefined;
  }
  if (!isTauri) return undefined;
  return call<string | null>("agent_account_select", { kind, id: account });
}

/** Hand the terminals the choice kept from the last run, once at start: the
 *  app that kept it may not have had terminals follow it yet. A choice whose
 *  account is gone falls back to the agent's own sign-in. */
export async function syncTerminalAccounts(): Promise<void> {
  // Desktop only. On the web the desktop IS the keeper of the choice (its
  // gateway serves it; `load` adopts it) — pushing this browser's stored map
  // back at it on every page load would overwrite the desktop's selection
  // with nulls for every kind this browser never picked.
  if (isGatewayWeb || !isTauri) return;
  const { defaults, setDefault } = useAccountsStore.getState();
  for (const base of Object.keys(KIND_OF)) {
    const account = defaults[base] ?? null;
    // Who each account is, for naming the chosen one wherever it shows.
    void useAccountsStore.getState().load(KIND_OF[base]).catch(() => {});
    const kind = KIND_OF[base];
    await selectTerminalAccount(base, account).then(
      (home) => {
        if (home !== undefined)
          useAccountsStore.setState((s) => ({ terminalHomes: { ...s.terminalHomes, [kind]: home } }));
      },
      () => (account ? setDefault(base, null) : undefined),
    );
  }
}

/** The agent id a new conversation on `baseAgentId` starts with: its default
 *  account attached. */
export function withDefaultAccount(baseAgentId: string): string {
  return withAccount(baseAgentId, useAccountsStore.getState().defaults[baseAgentId] ?? null);
}

/** One sign-in in progress: what the command printed, and how it ended. */
export interface LoginHandlers {
  onLine: (line: string) => void;
  onDone: (result: LoginResult) => void;
}

/** How a sign-in ended. `error` is a code the UI words (`settings:accounts.error.*`);
 *  `detail` is what the agent itself last said, or the email of a duplicate
 *  or of the wrong account. */
export interface LoginResult {
  account?: AgentAccount;
  error?: "duplicate-default" | "duplicate" | "not-signed-in" | "wrong-account" | "failed";
  detail?: string;
}

/** One sign-in, started: where to type the code, and how to walk away. */
export interface LoginSession {
  loginId: string;
  input: (text: string) => Promise<void>;
  cancel: () => Promise<void>;
}

/** Start `claude auth login` / `codex login`: in a new account's folder, or —
 *  with `again` — in an existing account's, whose expired login needs signing
 *  in again. In the gateway web client the same sign-in runs on the desktop
 *  and is relayed here; the link still opens in THIS browser, and the
 *  credentials it ends in never leave the desktop. */
export async function startLogin(kind: AccountKind, handlers: LoginHandlers, again?: string): Promise<LoginSession> {
  if (isGatewayWeb) return startWebLogin(kind, handlers, again);
  const { listen } = await import("@tauri-apps/api/event");
  let loginId: string | null = null;
  // Events can arrive before the id comes back; hold them until it does.
  const early: Array<() => void> = [];
  const route = (id: string, run: () => void) => {
    if (loginId === null) early.push(() => id === loginId && run());
    else if (id === loginId) run();
  };
  const unlistenLine = await listen<{ loginId: string; line: string }>("agent-login:line", ({ payload }) =>
    route(payload.loginId, () => handlers.onLine(payload.line)),
  );
  const unlistenDone = await listen<LoginResult & { loginId: string }>("agent-login:done", ({ payload }) =>
    route(payload.loginId, () => {
      unlistenLine();
      unlistenDone();
      handlers.onDone({ account: payload.account, error: payload.error, detail: payload.detail });
    }),
  );
  try {
    loginId = again
      ? await call<string>("agent_account_relogin", { kind, id: again })
      : await call<string>("agent_account_login", { kind });
  } catch (err) {
    unlistenLine();
    unlistenDone();
    throw err;
  }
  early.splice(0).forEach((run) => run());
  const id = loginId;
  return {
    loginId: id,
    input: (text) => call("agent_account_login_input", { loginId: id, text }),
    cancel: async () => {
      unlistenLine();
      unlistenDone();
      await call("agent_account_login_cancel", { loginId: id });
    },
  };
}

/** `startLogin` over the gateway: `POST /v1/acp/login` starts the sign-in on
 *  the desktop, its lines arrive over this tab's mux (`{"kind":"login"}`), and
 *  the outcome rides the stream's `exit` frame — a JSON object the host
 *  builds, never the command's own output. */
async function startWebLogin(kind: AccountKind, handlers: LoginHandlers, again?: string): Promise<LoginSession> {
  const token = gatewayToken();
  const auth: Record<string, string> = token ? { Authorization: `Bearer ${token}` } : {};
  const post = (path: string, body: unknown) =>
    fetch(`${gatewayOrigin()}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...auth },
      body: JSON.stringify(body),
    });
  const res = await post("/v1/acp/login", again ? { kind, account: again } : { kind });
  if (!res.ok) {
    const detail = await res
      .json()
      .then((j: { error?: string }) => j.error)
      .catch(() => null);
    throw new Error(detail ?? `HTTP ${res.status}`);
  }
  const id = ((await res.json()) as { id: string }).id;

  let over = false;
  const done = (result: LoginResult) => {
    if (over) return;
    over = true;
    stopFollow();
    handlers.onDone(result);
  };
  const { follow } = await import("./gatewayMux");
  const stopFollow = follow(
    { kind: "login", id },
    {
      onOpen: () => {},
      onData: (line) => {
        if (!over) handlers.onLine(line);
      },
      onEnd: (why, detail) => {
        if (why === "exit" && detail) {
          try {
            const outcome = JSON.parse(detail) as LoginResult & { account?: AgentAccount | null };
            done({ account: outcome.account ?? undefined, error: outcome.error ?? undefined, detail: outcome.detail ?? undefined });
            return;
          } catch {
            /* an unreadable outcome falls through to the generic failure */
          }
        }
        if (why === "drop" && !over) {
          // This tab's stream died (phones background it readily). The
          // sign-in on the desktop would otherwise wait out its ten-minute
          // timeout holding a slot — and its feed, attached once, cannot be
          // picked up again — so end it; "Start again" mints a fresh one.
          void fetch(`${gatewayOrigin()}/v1/acp/login/${encodeURIComponent(id)}`, { method: "DELETE", headers: auth }).catch(
            () => {},
          );
        }
        done({
          error: "failed",
          detail:
            why === "drop"
              ? "the connection to the desktop dropped"
              : "the sign-in was ended on the desktop, or agents were turned off",
        });
      },
    },
  );
  return {
    loginId: id,
    input: async (text) => {
      const sent = await post(`/v1/acp/login/${encodeURIComponent(id)}/input`, { text });
      if (!sent.ok) {
        const why = await sent
          .json()
          .then((j: { error?: string }) => j.error)
          .catch(() => null);
        throw new Error(why ?? `HTTP ${sent.status}`);
      }
    },
    cancel: async () => {
      if (over) return;
      over = true;
      stopFollow();
      await fetch(`${gatewayOrigin()}/v1/acp/login/${encodeURIComponent(id)}`, { method: "DELETE", headers: auth }).catch(
        () => {},
      );
    },
  };
}

/** A sign-in command's line without its terminal dressing: Codex colors its
 *  links and codes, Claude wraps its link in an OSC 8 hyperlink — and either
 *  escape glued to a URL breaks it. */
export function plainLine(line: string): string {
  return (
    line
      // OSC sequences (e.g. \x1b]8;;url\x1b\\ hyperlinks), target and all.
      // eslint-disable-next-line no-control-regex
      .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, "")
      // CSI sequences: colors and the rest.
      // eslint-disable-next-line no-control-regex
      .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "")
      .trim()
  );
}

/** The first web link in a line the sign-in printed. */
export function linkIn(line: string): string | null {
  return plainLine(line).match(/https:\/\/\S+/)?.[0] ?? null;
}

/** The folder an account runs in, for a terminal that resumes its session. */
export function accountHome(kind: AccountKind, id: string): Promise<string> {
  return call<string>("agent_account_home", { kind, id });
}

/** Variables that pick a login on their own; an account's terminal clears them
 *  (the Rust side does the same for a conversation, `AgentKind::auth_vars`). */
const AUTH_VARS: Record<AccountKind, string[]> = {
  claude: ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN", "AWS_BEARER_TOKEN_BEDROCK"],
  codex: ["OPENAI_API_KEY", "CODEX_API_KEY"],
};
const HOME_VAR: Record<AccountKind, string> = { claude: "CLAUDE_CONFIG_DIR", codex: "CODEX_HOME" };

/**
 * A command typed into a terminal that runs `command` as the account whose
 * folder is `home`. Typed rather than set on the shell, so the user sees which
 * account it is; POSIX `env` on macOS and Linux, cmd.exe's `set` on Windows
 * (the terminal's shell there is COMSPEC). Null for a folder path the shell
 * could not take quoted.
 */
export function asAccountCommand(kind: AccountKind, home: string, command: string, windows: boolean): string | null {
  if (windows) {
    if (home.includes('"')) return null;
    const clear = AUTH_VARS[kind].map((v) => `set "${v}="`).join(" && ");
    return `${clear} && set "${HOME_VAR[kind]}=${home}" && ${command}`;
  }
  if (home.includes("'")) return null;
  const clear = AUTH_VARS[kind].map((v) => `-u ${v}`).join(" ");
  return `env ${clear} ${HOME_VAR[kind]}='${home}' ${command}`;
}
