import { create } from "zustand";
import {
  OpenCodeClient,
  DEFAULT_OPENCODE_URL,
  isApiStatus,
  type AgentInfo,
  type AgentRuntime,
  type CommandInfo,
  type GoalInfo,
  type HistoryMessage,
  type HistoryUpgrade,
  type OpenCodeEvent,
  type PermissionAskedEvent,
  type PermissionReply,
  type ProviderInfo,
  type QuestionAskedEvent,
  type RetryAction,
  type SessionMeta,
  type SkillInfo,
  type TodoItem,
  type ToolCallStatus,
  RequestTimeoutError,
} from "@ai4s/sdk";
import { AcpRuntime, toAcpMcpServers, type AcpConfigOption } from "@ai4s/sdk/acp";
import type {
  ArtifactBlock,
  ReviewerBlock,
  RuntimeStatus,
  ThreadBlock,
  ToolVerb,
  UserMessageBlock,
} from "@ai4s/shared";
import {
  adoptWorkspaceSkills,
  detectTools as probeTools,
  commitWorkspaceSnapshot,
  createProject as createProjectFolder,
  importProject as importProjectFolder,
  setProjectPinned as setProjectPinnedCmd,
  moveSessionToProject as moveSessionToProjectCmd,
  deleteProject as deleteProjectCmd,
  getAgentModels,
  getAgentVariants,
  getApprovalMode,
  installSkillMarkdown,
  isTauri,
  listProjects,
  logDebug,
  markSession,
  newDatedWorkspace,
  runtimePassword,
  setApprovalMode as persistApprovalMode,
  setProxySetting as persistProxySetting,
  setWorkspace,
  startRuntime,
  restartRuntime,
  runtimeFailure,
  takeConfigQuarantineNotice,
  runtimeStartedAt,
  workspacePath,
  workspaceSkillNames,
  type ApprovalMode,
  type ProjectImportMode,
  type ProjectInfo,
  type ProxyMode,
  type ToolStatus,
} from "./tauri";
import { isGatewayWeb, gatewayToken, gatewayOrigin, setSignedInAccount } from "./webMode";
import { configStore } from "./configStore";
import { followEvents } from "./gatewayMux";
import {
  activeAcpAgent,
  loadAcpAgents,
  setWebAcpAgents,
  loadAcpSessions,
  saveAcpAgentOptions,
  loadAcpAgentCommands,
  saveAcpAgentCommands,
  saveAcpSessions,
  loadAcpAgentOptions,
  setActiveAcpAgentId,
  type AcpSessionRecord,
} from "./acpAgents";
import { accountKindOf, accountLabel, seedWebAccountDefaults, splitAgentId, useAccountsStore, withDefaultAccount } from "./agentAccounts";
import { acpGatewayTransport } from "./acpGatewayTransport";
import { acpTransport } from "./acpTransport";
import { hasParkedDraft } from "./composerStash";
import { isWithin, samePath } from "./workspacePath";
import { kernelReset } from "./kernel";
import { forgetScrollMemory, moveScrollMemory } from "./scrollMemory";
import { deriveArtifact, deriveArtifactPresentation } from "./artifacts";
import { DEFAULT_PROJECT, draftLeafOf, projectOf, useLayoutStore, type LayoutGroup } from "./layout";
import { provenanceInputsFromEvent, recordProvenance } from "./provenance";
import { clearResolvedPaths } from "./artifactFile";
import { imageAttachmentParts } from "./promptAttachments";
import { recordRun, runInputFromEvent } from "./runs";
import { splitReview } from "./review";
import { useSshStore } from "./ssh";
import {
  AUTO_REVIEW_KEY,
  AUTO_REVIEW_PROMPT,
  REVIEWER_AGENT,
  autoReviewPrompt,
  isMutatingTool,
  shouldAutoReview,
} from "./autoReview";
import { isGoalInjectedPrompt } from "./goalPrompts";
import { findHistoryDefects, repairTarget } from "./malformedHistory";
import { runSync, syncDir } from "./syncRunner";
import { notifyPermissionRequest, notifyTurnComplete } from "./systemNotification";
import {
  DEFAULT_STALL_GUARD_CONFIG,
  applyStallEvent,
  createStallSessionState,
  markStallTurnIdle,
  markStallTurnRunning,
  resetStallAfterKeepWaiting,
  stallVerdict,
  verdictKey,
  type StallGuardConfig,
  type StallSessionState,
  type StallVerdict,
} from "./stallGuard";
import {
  STREAM_COALESCE_MS,
  coalesceKey,
  upsertCoalesced,
  type CoalescedEntry,
} from "./streamCoalesce";
import { fallbackDefaultModel } from "@/components/settings/modelCatalog";
import { listProvidersWithAvailability, ZEN_PROVIDER_ID } from "./zenModels";
import { toast } from "@/lib/toast";
import i18n from "@/i18n";

/** Web: every event stream of this tab rides its one connection (see
 *  gatewayMux) — a browser allows six per host, shared by all its tabs. */
const eventStream = isGatewayWeb ? followEvents : undefined;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const URL_KEY = "ai4s.opencodeUrl";
const HIDDEN_KEY = "ai4s.hiddenExamples";
// The composer's chosen reasoning-effort variant, kept across restarts (favorites
// / recent models persist too, so the effort should as well). Sibling of the
// model-preferences keys in components/settings/modelPreferences.
const REASONING_KEY = "ai4s.models.variant.v1";
/** Per-session model + reasoning-effort overrides, persisted so a restored split
 *  layout keeps each pane's model/effort (they're keyed by real session id,
 *  which survives across runs). */
const SESSION_MODELS_KEY = "ai4s.session.models.v1";
const SESSION_VARIANTS_KEY = "ai4s.session.variants.v1";
const CLEARED_FROM_KEY = "ai4s.session.clearedFrom.v1";
function loadRecord<V>(key: string): Record<string, V> {
  if (typeof window === "undefined") return {};
  try {
    const v = JSON.parse(window.localStorage.getItem(key) ?? "{}");
    return v && typeof v === "object" ? v : {};
  } catch {
    return {};
  }
}
function saveRecord(key: string, rec: Record<string, unknown>): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(key, JSON.stringify(rec));
  } catch {
    /* storage full/unavailable never blocks a model switch */
  }
}

function initialUrl(): string {
  if (typeof window === "undefined") return DEFAULT_OPENCODE_URL;
  return window.localStorage.getItem(URL_KEY) ?? DEFAULT_OPENCODE_URL;
}
function initialHidden(): string[] {
  if (typeof window === "undefined") return [];
  try {
    return JSON.parse(window.localStorage.getItem(HIDDEN_KEY) ?? "[]");
  } catch {
    return [];
  }
}
function initialReasoningVariant(): string | null {
  if (typeof window === "undefined") return null;
  return window.localStorage.getItem(REASONING_KEY) || null;
}
/** Settings key for the optional turn-completion system notification. Off by
 *  default: a notification on every finished turn would nag, so it is the
 *  user's call. Persisted in localStorage like its sibling AUTO_REVIEW_KEY. */
const TURN_NOTIFY_KEY = "ai4s.turnNotify.v1";

/** Settings key for the stall guard (#121): a safety net that NOTICES a turn
 *  that looks stuck (silent for N minutes, or running the same tool call K
 *  times with identical results) and offers Keep waiting / Stop — nothing is
 *  ever auto-interrupted. Off by default. Persisted as one JSON record so the
 *  master switch, silence minutes (Channel A) and repeat threshold (Channel B,
 *  K) travel together. */
const STALL_GUARD_KEY = "ai4s.stallGuard.v1";

function initialAutoReview(): boolean {
  if (typeof window === "undefined") return false;
  return window.localStorage.getItem(AUTO_REVIEW_KEY) === "1";
}

function initialTurnNotify(): boolean {
  if (typeof window === "undefined") return false;
  return window.localStorage.getItem(TURN_NOTIFY_KEY) === "1";
}

/** The user's stall-guard configuration, or the defaults when unset or
 *  malformed. Bounds are enforced here so a hand-edited value (or a hostile
 *  localStorage write) cannot break the feature: a silence threshold of 0 or
 *  negative would warn instantly, a nonsense huge one would never warn, and a
 *  repeat threshold below the meaning of "repeat" would nag on a single call.
 *  The channel switches default to OFF (A) / ON (B) — see
 *  DEFAULT_STALL_GUARD_CONFIG for why. */
function initialStallGuardConfig(): StallGuardConfig {
  if (typeof window === "undefined") return { ...DEFAULT_STALL_GUARD_CONFIG };
  const raw = window.localStorage.getItem(STALL_GUARD_KEY);
  if (!raw) return { ...DEFAULT_STALL_GUARD_CONFIG };
  try {
    const parsed = JSON.parse(raw) as Partial<StallGuardConfig>;
    return {
      enabled: parsed.enabled === true,
      channelAEnabled: parsed.channelAEnabled === true,
      channelBEnabled: parsed.channelBEnabled !== false,
      silenceMinutes:
        typeof parsed.silenceMinutes === "number" &&
        Number.isFinite(parsed.silenceMinutes) &&
        parsed.silenceMinutes >= 1 &&
        parsed.silenceMinutes <= 1440
          ? Math.round(parsed.silenceMinutes)
          : DEFAULT_STALL_GUARD_CONFIG.silenceMinutes,
      repeatThreshold:
        typeof parsed.repeatThreshold === "number" &&
        Number.isFinite(parsed.repeatThreshold) &&
        parsed.repeatThreshold >= 2 &&
        parsed.repeatThreshold <= 100
          ? Math.round(parsed.repeatThreshold)
          : DEFAULT_STALL_GUARD_CONFIG.repeatThreshold,
    };
  } catch {
    return { ...DEFAULT_STALL_GUARD_CONFIG };
  }
}

function persistStallGuardConfig(config: StallGuardConfig): void {
  if (typeof window === "undefined") return;
  window.localStorage.setItem(STALL_GUARD_KEY, JSON.stringify(config));
}

export interface Thread {
  blocks: ThreadBlock[];
  index: Record<string, number>;
  /** The agent's current task list, shown above the composer. */
  todos?: TodoItem[];
  loaded: boolean;
  /** Set when loading this session's history failed (openSession's catch).
   *  `loaded` alone cannot carry that: a failure must still stop the loading
   *  skeleton (the thread renders an error line instead), but it must NOT
   *  satisfy the "already loaded" gate — before this flag every later open hit
   *  that gate's early return and the session showed "Failed to load messages"
   *  for the rest of the app run (#139). A successful reload replaces the
   *  thread, which drops the flag. */
  historyError?: string;
}

/** Outcome of installSkill: the skill is already installed, or an agent session
 *  is doing it and the caller should open that session to watch. */
export type InstallSkillResult =
  | { kind: "installed"; name: string }
  | { kind: "session"; id: string };

/** What a session's right pane shows: an artifact inspector, the Files
 *  browser, the Runs ledger, or nothing. Mutually exclusive — one pane. */
export interface PaneState {
  artifact: ArtifactBlock | null;
  showFiles: boolean;
  showRuns: boolean;
  /** The subagent panel: what this conversation's subagents are doing (#63). */
  showAgents: boolean;
  /** The trajectory: every step of the conversation as one table. */
  showTrajectory: boolean;
}

/** Where reading an agent's selectors stands (see `fetchAcpAgentOptions`). */
export type AcpOptionsProbe =
  | { status: "loading" }
  | { status: "empty" }
  | { status: "error"; error: string };

interface RuntimeState {
  status: RuntimeStatus;
  /** The runtime is converting OpenCode 1 history; connecting waits for it. */
  historyUpgrade: HistoryUpgrade | null;
  serverUrl: string;
  /** Conversations that run on an ACP agent (#14), by session id. Every other
   *  session runs on the bundled OpenCode runtime. OpenCode lists its own
   *  sessions; this is the app's record of the rest. */
  acpSessions: Record<string, AcpSessionRecord>;
  /** A draft's own choice of agent: an ACP agent id, or null for OpenCode. A
   *  draft with no entry starts on the default agent from Settings.
   *  `undefined` clears the entry so the draft follows the live default. */
  draftRuntimes: Record<string, string | null>;
  setDraftRuntime: (draftKey: string, agentId: string | null | undefined) => void;
  /** The agent a new conversation starts on (Settings), or null for OpenCode. */
  defaultRuntime: string | null;
  setDefaultRuntime: (agentId: string | null) => void;
  /** Each ACP agent's selectors as it last reported them, by agent id. */
  acpAgentOptions: Record<string, AcpConfigOption[]>;
  /** Each ACP agent's slash commands as it last announced them, by agent id. */
  acpAgentCommands: Record<string, CommandInfo[]>;
  /** A draft's choices among them (configId → value), applied to the session
   *  the moment its agent creates it. */
  draftAcpPicks: Record<string, Record<string, string>>;
  setDraftAcpOption: (draftKey: string, configId: string, value: string) => void;
  /** Reading an agent's selectors before its first conversation, by agent id:
   *  absent once they are known (`acpAgentOptions`). */
  acpOptionsProbe: Record<string, AcpOptionsProbe>;
  /** Read an agent's selectors when none are known yet, so a new conversation
   *  can choose its model before the first message. */
  fetchAcpAgentOptions: (agentId: string) => Promise<void>;
  /** List an ACP agent's existing session (one started in a terminal) as a
   *  conversation here, so opening it replays it on that agent. Its folder and
   *  title come from the agent's own list; `directory` is the fallback. */
  adoptAcpSession: (agentId: string, sessionId: string, directory: string) => Promise<void>;
  /** Hand an ACP conversation back to a terminal: its agent stops holding the
   *  session (a running turn is stopped), so only the terminal writes it. It
   *  stays listed here, to come back to. */
  releaseAcpSession: (sessionId: string) => Promise<void>;
  /** The ACP agent's OWN selectors per session — model, reasoning level,
   *  permission mode — as it reported them (`configOptions`). This is what the
   *  composer offers instead of our model picker: ACP v1 changes a model through
   *  `session/set_config_option`, and the choices belong to the agent. */
  acpConfigOptions: Record<string, AcpConfigOption[]>;
  /** Set one of them. The agent answers with its complete list, which replaces
   *  ours — picking a model can change which reasoning levels exist. */
  setAcpConfigOption: (sessionId: string, configId: string, value: string) => Promise<void>;
  sessions: SessionMeta[];
  currentId: string | null;
  threads: Record<string, Thread>;
  skills: SkillInfo[];
  agents: AgentInfo[];
  /** Per-agent model / reasoning effort from OpenCode's config (Settings →
   *  Models → per agent). Consulted when a pane has no explicit pick, so a
   *  configured agent model is what actually runs the turn (#96). */
  agentModels: Record<string, string>;
  agentVariants: Record<string, string>;
  /** Re-read the per-agent config after Settings writes it. */
  refreshAgentModels: () => Promise<void>;
  /** Apply a change that makes the sidecar reload its config (per-agent model or
   *  effort, an installed skill), keeping the Settings surfaces on screen while
   *  it restarts. Without this the catalog is briefly unreachable and the page
   *  collapses to its connect prompt — every tweak looked like a lost runtime. */
  reloadRuntimeConfig: (apply: () => Promise<void>) => Promise<void>;
  /** Slash commands the runtime can run ("/" palette): config commands,
   *  skills and MCP prompts, one merged list from GET /command. */
  commands: CommandInfo[];
  /** Configured default model ("provider/model"), or null when unset. */
  defaultModel: string | null;
  /** Apply a new default model and transparently reconnect (see impl). */
  setDefaultModel: (model: string) => Promise<void>;
  /** Connected providers and their models (from the runtime's model list, fetched
   *  in loadCatalog). Drives the composer's inline model picker; empty until the
   *  first catalog load. Kept here so the picker and Settings share one source. */
  providers: ProviderInfo[];
  /** Selected per-turn reasoning-effort variant name (e.g. "high"), or null for
   *  the model's default. Sent with the next prompt only if the current model
   *  actually exposes it — variant vocabularies differ across models. */
  reasoningVariant: string | null;
  setReasoningVariant: (variant: string | null) => void;
  /** Run the reviewer agent for one read-only turn whenever a turn changed
   *  workspace files (#72). Off by default: it is a second model turn, so the
   *  user opts in. Persisted locally (it is app behaviour, not sidecar config),
   *  which also makes it work in the gateway web client. */
  autoReview: boolean;
  setAutoReview: (enabled: boolean) => void;
  /** Optional native notification when a turn settles (done / failed /
   *  interrupted). Off by default; persisted locally like autoReview. */
  turnNotify: boolean;
  setTurnNotify: (enabled: boolean) => void;
  /** Stall guard (#121): notice a turn that looks stuck and offer
   *  Keep waiting / Stop — never auto-interrupt. Off by default. */
  stallGuard: StallGuardConfig;
  setStallGuard: (patch: Partial<StallGuardConfig>) => void;
  /** Answer a stall warning on `sid`: keep waiting (dismiss + re-arm) or stop
   *  (interrupt the session's turn). */
  stallAction: (sid: string, stallKey: string, action: "keep-waiting" | "stop") => void;
  /** Non-blocking reviewer activity keyed by the foreground parent session. */
  backgroundReviews: Record<string, "queued" | "running">;
  cancelAutoReview: (sessionId: string) => void;
  /** The last failed model switch's error, or null. While set, the Settings
   *  page keeps the model browser on screen (instead of the connect prompt)
   *  so the user can retry. Cleared by any successful reconnect, a successful
   *  switch, a server-URL change, or an explicit disconnect. */
  modelSwitchError: string | null;
  /** The composer's approval switch: "approve" (dangerous commands prompt)
   *  or "full" (everything in-workspace runs). Loaded from OpenCode config. */
  approvalMode: ApprovalMode;
  /** Persist a new approval mode (restarts the sidecar) and reconnect. */
  setApprovalMode: (mode: ApprovalMode) => Promise<void>;
  /** Persist the network-proxy setting (restarts the sidecar) and reconnect. */
  setProxySetting: (mode: ProxyMode, url: string, bypass: string[]) => Promise<void>;
  tools: ToolStatus[];
  hiddenExamples: string[];
  error: string | null;
  /** Pending interactive requests the agent is blocked on, newest last. */
  questions: QuestionAskedEvent[];
  permissions: PermissionAskedEvent[];
  /** Subagent session → the session whose task tool spawned it, learned from
   *  task tool events (live) and the session list (recovery after reload). */
  sessionParents: Record<string, string>;
  /** Right-pane state per session (DRAFT_KEY for a draft) — each session keeps
   *  its own open artifact / Files browser and gets it back when reopened.
   *  In-memory only: an app restart returns every session to a closed pane. */
  panes: Record<string, PaneState>;
  /** Composer agent switch per session (DRAFT_KEY for a draft); absent = build.
   *  In-memory, but reconciled from the message stream and history: OpenCode's
   *  plan_exit "Yes" continues the session as build — the pill must follow. */
  sessionAgents: Record<string, AgentMode>;
  /** Per-session model override (key = sid or DRAFT_KEY); absent = the global
   *  `defaultModel`. Lets each split pane run a different model without a global
   *  config switch (the model is sent per-turn), so switching one pane's model
   *  never changes the others. In-memory. */
  sessionModels: Record<string, string>;
  /** Per-session reasoning-effort override; absent = the global
   *  `reasoningVariant`. */
  sessionVariants: Record<string, string | null>;
  /** `/clear` lineage: session (or draft slot) → the session it was cleared
   *  from. The earlier conversation stays on screen above a divider, read-only
   *  — the model never sees it. Persisted once the key is a real session. */
  clearedFrom: Record<string, string>;
  /** Set a session's model (per-pane); no sidecar config PATCH / reconnect. */
  setSessionModel: (sessionId: string, model: string) => void;
  /** Drop a pane's explicit pick so the turn follows the agent config / default
   *  again — without this a session model could be changed but never undone. */
  clearSessionModel: (sessionId: string) => void;
  /** Set a session's reasoning effort (per-pane). */
  setSessionVariant: (sessionId: string, variant: string | null) => void;
  // The pane/agent setters and turn actions below take an optional `sessionId`
  // so a split pane acts on its OWN session; omitted, they fall back to the
  // focused session (`currentId ?? DRAFT_KEY`) — the single-pane behavior.
  setAgentMode: (mode: AgentMode, sessionId?: string) => void;
  openArtifact: (a: ArtifactBlock, sessionId?: string) => void;
  /** Open this artifact, or close the inspector when it is the one already
   *  showing — what a second click on the same file card means. Separate from
   *  `openArtifact` because not every caller is a toggle: opening a notebook
   *  the agent just created must show it, never hide it. */
  toggleArtifact: (a: ArtifactBlock, sessionId?: string) => void;
  closeArtifact: (sessionId?: string) => void;
  setShowFiles: (show: boolean, sessionId?: string) => void;
  setShowRuns: (show: boolean, sessionId?: string) => void;
  setShowAgents: (show: boolean, sessionId?: string) => void;
  setShowTrajectory: (show: boolean, sessionId?: string) => void;
  answerQuestion: (requestId: string, answers: string[][]) => Promise<void>;
  rejectQuestion: (requestId: string) => Promise<void>;
  replyPermission: (requestId: string, reply: PermissionReply) => Promise<void>;
  setServerUrl: (url: string) => void;
  loadCatalog: () => Promise<void>;
  detectTools: () => Promise<void>;
  /** `rescope`: the connection was healthy and only the folder changes (a
   *  session in another folder was opened), so the lists every folder shares
   *  (sessions, projects) and the running locks are already current. */
  connect: (opts?: { rescope?: boolean }) => Promise<void>;
  /** Resolves true once connected, false when the retry window is exhausted. */
  connectRetry: (tries?: number, opts?: { rescope?: boolean }) => Promise<boolean>;
  /** Tell the user, once, that an unreadable OpenCode config was moved aside
   *  and rebuilt — otherwise settings they had (providers, MCP servers) are
   *  simply gone with no explanation (#118). */
  reportQuarantinedConfig: () => Promise<void>;
  bootstrap: () => Promise<void>;
  disconnect: () => void;
  refreshSessions: () => Promise<void>;
  /** Of `ids`, the sessions the runtime confirms deleted. A lookup that fails
   *  (runtime starting, timeout) counts as still there: dropping a pane on a
   *  guess is what emptied restored Screens on relaunch. */
  findDeletedSessions: (ids: string[]) => Promise<Set<string>>;
  startDraft: () => void;
  /** Blank the draft view WITHOUT unpinning the folder the next session
   *  will be created in — only an explicit New may do that (#69). */
  resetDraftView: () => void;
  /** `/new` (no `from`) and `/clear` (`from` = the session being cleared). */
  startDraftInCurrentWorkspace: (key?: string, from?: string) => void;
  /** Projects: named shared workspaces under `<base>/projects`. Sessions group
   *  under a project by `directory`; multiple sessions share the folder. */
  projects: ProjectInfo[];
  /** The project list has been read at least once (it runs after the session
   *  list), so "no project matches" can be trusted to mean Default. */
  projectsLoaded: boolean;
  refreshProjects: () => Promise<void>;
  /** Create a project folder and move into it with a fresh pinned draft. */
  createProject: (name: string) => Promise<ProjectInfo | null>;
  importProject: (path: string, mode: ProjectImportMode) => Promise<ProjectInfo | null>;
  setProjectPinned: (id: string, pinned: boolean) => Promise<void>;
  deleteProject: (id: string) => Promise<void>;
  /** Fresh draft aimed at `path` (a project folder), so the session it creates
   *  lands there. `key` is the draft slot the composer sends under — a pane's
   *  own `draft:<leafId>` when the caller opened one. Skips the reconnect when
   *  the folder is already active. */
  startDraftInWorkspace: (path: string, key?: string) => Promise<void>;
  /** Active workspace folder (absolute path); null in the browser. */
  workspace: string | null;
  /** Web client only: the folder this BROWSER chose to work in (a project the
   *  user opened here). The host's own active folder is never moved from a
   *  remote client — doing so would drag the person sitting at the desktop into
   *  another workspace mid-sentence — so the choice lives here and scopes this
   *  client's stream, its file views and the sessions it creates (#81). */
  webWorkspace: string | null;
  /** Web client only: the gateway token is read-only (GET-only) — every write
   *  (new session, prompt, approval) would 403, so the UI hides/disables them. */
  webReadOnly: boolean;
  /** Web client: the desktop lets this token open terminals. */
  webTerminal: boolean;
  /** Web client: the desktop lets this client run its ACP agents. */
  webAcp: boolean;
  /** Web client: the account signed in, or null when it used the bare token. */
  webUser: string | null;
  /** Folder a pending draft's session must be created in, keyed by draft slot
   *  (`DRAFT_KEY`, or a pane's `draft:<leafId>`). Set when the user picks one —
   *  "+ new session in project X", or the folder picker. A draft with no entry
   *  gets its own fresh dated folder.
   *
   *  Per draft and holding the PATH, not a global boolean (#69): the active
   *  folder follows whatever session was last opened, so a bare "pinned" flag
   *  neither survived a glance at another session (the send landed in that
   *  session's folder) nor stayed out of the way of an unrelated new screen. */
  draftWorkspaces: Record<string, string>;
  /** Point a draft slot at `path` — or, with null, back at a fresh dated folder.
   *  Pure state: unlike `switchWorkspace` it does NOT move the active folder,
   *  because a new pane must not drag the pane the user is still reading into a
   *  different workspace. The send path does the moving, once, if the draft is
   *  still aimed when its first message goes out. */
  aimDraft: (key: string, path: string | null) => void;
  /** A deliberate workspace move is in flight (event-stream reconnect into the
   *  new folder). The UI must not present it as a disconnection — no status
   *  flip, no Connect button, no help card. Real failures surface after the
   *  retry window is exhausted, once this clears. */
  switching: boolean;
  /** A MODEL switch is in flight. Deliberately separate from `switching`, which
   *  covers any workspace move: the model chip spun on every Screen switch,
   *  because moving folders sets that flag too and the chip read it as "your
   *  model is changing". */
  modelSwitching: boolean;
  /** A sendPrompt is in flight for SOME session (click → POST accepted). Kept as
   *  the OR of `sendingSessions` for single-pane call sites; per-pane composers
   *  read `sendingSessions[sessionId]` instead. */
  sending: boolean;
  /** Sessions with a send in flight (POST not yet settled), keyed by id
   *  (DRAFT_KEY for a draft). Lets split panes send concurrently while still
   *  blocking a double-send to the SAME session. */
  sendingSessions: Record<string, true>;
  /** Sessions with an active turn (send accepted, session.idle not yet seen).
   *  Drives the composer lock and the "Working…" indicator. */
  runningSessions: Record<string, true>;
  /** Messages queued per session while its turn runs, oldest first. When a
   *  turn ends on its own the head is sent as the next turn; a stopped or
   *  failed turn holds the queue until the user sends or removes it. Memory
   *  only — like an unsent draft, it does not survive a restart. */
  queuedPrompts: Record<string, QueuedPrompt[]>;
  enqueuePrompt: (sessionId: string, text: string, attachments?: string[]) => void;
  editQueuedPrompt: (sessionId: string, id: string, text: string) => void;
  removeQueuedPrompt: (sessionId: string, id: string) => void;
  /** Send a queued message now — or, with no `id`, the whole queue as one
   *  message. Mid-turn this steers: OpenCode picks a message sent into a
   *  running session up at the turn's next step. */
  sendQueuedPrompt: (sessionId: string, id?: string) => void;
  /** Current model-step number per running session (from `step.updated`), so the
   *  working indicator can show "step N" — proof the turn is progressing, not
   *  hung. Reset when a turn starts and cleared on idle. */
  stepCounts: Record<string, number>;
  /** Sessions whose current turn is a user-typed "!" shell command. Their bash
   *  output shows inline in the thread — the output IS the result the user
   *  asked for. Agent bash steps stay quiet single-line log entries. */
  shellTurns: Record<string, true>;
  /** Sessions whose model call failed and is being retried server-side — this
   *  is what keeps a broken provider from looking like a silent "Working…".
   *  Cleared by the session's next sign of life (stream events, idle, error).
   *  `action` is present when the runtime recognised an account-state cause
   *  (a spent free allowance, a plan limit): the attempts will run out without
   *  it changing, so the UI must not call that "retrying" and leave it there. */
  retryNotices: Record<string, { attempt: number; message: string; action?: RetryAction }>;
  /** Epoch ms the current sidecar started; 0 until known. Anything stored
   *  before it cannot be in flight now. */
  runtimeStartedAt: number;
  /** Sessions being compacted, by the user or by the runtime on its own, with
   *  how far the summary has got. Set by the compact request or the runtime's
   *  "started"; cleared when the compaction part folds in (`session.compacted`),
   *  the session reports idle or an error, or `reconcileRunning` finds the
   *  finished compaction in the history (its events were missed while the
   *  folder was off screen). */
  compactingSessions: Record<string, CompactProgress>;
  /** Switch to an existing folder, or (with `dated`) create a new dated one.
   *  `key` is the draft slot the switch was made for — the folder becomes that
   *  draft's destination. Defaults to the global slot. */
  switchWorkspace: (
    target: ({ path: string } | { dated: string }) & { key?: string },
  ) => Promise<void>;
  /** The folder draft `key`'s session will be created in, made real first if
   *  the draft has none yet (a fresh dated folder, aimed at this draft) — so a
   *  file the composer adds now and the session the send creates share one
   *  folder. Null in the web client, whose sessions land in the host's folder. */
  ensureDraftWorkspace: (key?: string) => Promise<string | null>;
  openSession: (id: string) => Promise<void>;
  /** Load a session's history into its thread WITHOUT switching the foreground
   *  folder/stream — for background split panes so they show their conversation
   *  on launch instead of a skeleton until focused. No-op once loaded fine; a
   *  failed load (historyError) is retried, so this also backs the error line's
   *  Retry action (#139). */
  loadHistory: (id: string) => Promise<void>;
  /** `draftKey` (a `draft:<leafId>` slot) is the per-pane draft this send may
   *  lazily create a session from — passed by tiled panes so each unbound pane
   *  keeps its own draft/thread and creates its own session on first send. */
  /** `attachments` are workspace file names from the composer's chips; the image
   *  ones are also sent as multimodal parts so a vision model sees them (#88). */
  /** This draft's conversation, created now (before any message) — for
   *  whatever needs its id first, such as a reference copied for an agent. */
  createDraftSession: (draftKey: string) => Promise<string>;
  sendPrompt: (
    text: string,
    sessionId?: string,
    draftKey?: string,
    attachments?: string[],
  ) => Promise<string | null>;
  /** Take a failed message (and the error line right after it) out of thread
   *  `key`, ahead of sending it again. */
  dropFailedMessage: (key: string, block: UserMessageBlock) => void;
  /** Run a "!" shell command directly in the session's workspace folder —
   *  no model turn; the output folds into the thread as a bash tool row. */
  runShell: (command: string, sessionId?: string, draftKey?: string) => Promise<string | null>;
  /** Run a "/" slash command (config command / skill / MCP prompt). */
  runCommand: (name: string, args?: string, sessionId?: string, draftKey?: string) => Promise<string | null>;
  /** Interrupt a session's running turn (Stop button / Esc); the focused
   *  session when `sessionId` is omitted. */
  interrupt: (sessionId?: string) => Promise<void>;
  /** Manually compact a session's context (composer button). Older turns are
   *  summarized by the model into a "Context compacted" seam so subsequent
   *  turns run on a bounded context. No-op on a draft. */
  compactContext: (sessionId?: string) => Promise<void>;
  /** Edit a past user message: revert the session to (and including) that
   *  message — dropping it and everything after, rolling back the files those
   *  turns changed — then resend the corrected text as a new turn. Destructive:
   *  callers must confirm first. `messageID` is the id on the user block. */
  editMessage: (messageID: string, newText: string, sessionId?: string) => Promise<void>;
  /** Revert the session to (and including) a past user message WITHOUT
   *  resending — drops it and everything after and rolls back those turns'
   *  files, leaving the session idle at that point. Returns whether it
   *  succeeded (the caller prefills the composer with the message on success).
   *  Destructive: callers must confirm first. */
  revertMessage: (messageID: string, sessionId?: string) => Promise<boolean>;
  /** Check every session holding a running lock against the server: if its
   *  turn is actually over (idle was missed — SSE reconnect windows, the
   *  directory-scoped event stream), reload the missed history and unlock. */
  reconcileRunning: () => Promise<void>;
  deleteSession: (id: string) => Promise<void>;
  /** Retitle a session. Resolves false when the runtime rejected the rename
   *  (the old title stays); the caller shows nothing else. */
  renameSession: (id: string, title: string) => Promise<boolean>;
  /** File an existing conversation under a project folder (#62): the session
   *  moves, its workspace files stay put. Resolves false on failure. */
  /** Move a conversation into a project — history, files and working folder
   *  (see `move_session_to_project`). Reports the outcome as a toast. */
  moveSessionToProject: (id: string, projectId: string) => Promise<boolean>;
  /** Sessions being moved right now → the project they are going to. The move
   *  takes a few seconds; the sidebar shows the row there at once, marked. */
  movingSessions: Record<string, string>;
  /** Archive a conversation (or restore it). Nothing is deleted — archiving
   *  only takes it out of the sidebar and the default history view. */
  setSessionArchived: (id: string, archived: boolean) => Promise<boolean>;
  hideExample: (id: string) => void;
  /** Install a skill. A pasted SKILL.md is written straight into the profile's
   *  user skills dir (`installed`); anything else (a URL, a description) hands
   *  the job to an agent session (`session`, whose id the caller opens) and is
   *  adopted into that same dir when the session finishes. null on failure. */
  installSkill: (text: string) => Promise<InstallSkillResult | null>;
  /** Ensure a live background event stream for every workspace folder shown in
   *  a split pane (besides the foreground folder), and drop streams for folders
   *  no longer tiled — so sessions across DIFFERENT projects stream live at once.
   *  Desktop only (single-pane on web). */
  syncPaneStreams: (directories: string[]) => void;
}

// The internal store depends only on the runtime-agnostic AgentRuntime contract
// (see docs/rfc/agent-runtime.md). The concrete reference (opencodeClient) is
// kept separately so getClient() can hand Settings/setup the full OpenCode
// provider/MCP surface that lives outside the AgentRuntime contract.
let client: AgentRuntime | null = null;
let opencodeClient: OpenCodeClient | null = null;
/** The live ACP runtime and the agent id it was started for, kept ACROSS
 *  reconnects (#14). The app reconnects whenever the workspace moves — every new
 *  session does — and ACP binds the folder per session (`session/new`'s cwd),
 *  not per process: the spec requires the session's cwd to be used "regardless
 *  of where the Agent subprocess was spawned". So a move re-points `setCwd` and
 *  keeps the child, instead of paying an agent cold start (an `npx` boot) and
 *  killing every session that child was holding. */
const acpRuntimes = new Map<string, AcpRuntime>();
/** Agents being started, so two sessions of one agent opened at once share
 *  one child (the Rust supervisor keeps one child per agent id). */
const acpStarts = new Map<string, Promise<AcpRuntime>>();
/** When each agent's session titles were last read (`refreshSessions`). */
const acpTitleSyncAt = new Map<string, number>();
const ACP_TITLE_SYNC_MS = 30_000;
let openSessionSeq = 0;
/** The model the user last DELIBERATELY switched to, and when. A switch does a
 *  masked reconnect, and connect() fires loadCatalog() un-awaited — so the
 *  self-heal there can run just after `switching` clears, read the reconnecting
 *  instance's not-yet-complete provider list, judge the just-picked model
 *  "dangling", and revert it to an old one (a switch then "doesn't take"; #37).
 *  Remember the choice briefly so the self-heal won't fight it during that
 *  window; a model that is GENUINELY gone still heals once the window lapses,
 *  and the send-time "model not found" error covers the gap meanwhile. */
let lastSwitchModel: string | null = null;
let lastSwitchAt = 0;
const SWITCH_HEAL_GRACE_MS = 15_000;
/** React StrictMode mounts effects twice in development. Share the same boot
 *  promise so duplicate AppShell effects cannot start dueling connect loops. */
let bootstrapInFlight: Promise<void> | null = null;
/** The catalog load currently in flight. connect() fires loadCatalog without
 *  awaiting it, so history could render before the command list arrived — and
 *  history needs it: OpenCode stores a slash command's EXPANDED template as the
 *  user message, and collapsing it back to "/name args" needs the templates.
 *  Without them a reopened session showed the raw expansion (the goal plugin's
 *  whole instruction block instead of the one line the user typed). Awaiting
 *  the in-flight load costs no extra request — it is already running. */
let catalogInFlight: Promise<void> | null = null;
/** Registered once: the remote-access gateway tells us when a LAN/CLI client
 *  created or deleted a session so the sidebar re-lists (no OpenCode event for
 *  session create/delete). See docs/rfc/remote-access-gateway.md. */
let gatewayListenerBound = false;
/** Custom-model context-limit cleanup (#52) runs once per app run — every
 *  reconnect re-enters connect(), and the check is a config round-trip. */
let contextLimitsCleaned = false;
/** Unhook the current client's status listener BEFORE closing it — teardown
 *  emits "offline", and a reconnect attempt must not flash that at the user. */
let clientStatusUnsub: (() => void) | null = null;
/** An agent skill install in flight: the session doing it, and the workspace's
 *  skills as they were before it started. When that session goes idle whatever
 *  it added is adopted into the profile's user skills dir (#61). One at a time —
 *  the Skills page starts one install per click. */
let pendingSkillInstall: { sessionId: string | null; known: string[] } | null = null;

/** Does this text look like a SKILL.md the app can install itself (YAML
 *  frontmatter with a name)? The Rust command owns the strict rules — this only
 *  decides whether to skip the agent. */
function looksLikeSkillFile(text: string): boolean {
  const body = text.replace(/^\uFEFF/, "").trimStart();
  if (!body.startsWith("---")) return false;
  const end = body.indexOf("\n---", 3);
  return end > 0 && /^\s*name:\s*\S/m.test(body.slice(3, end));
}

/** The SDK recovers a dropped stream in ~250ms (OpenCode closes /event ~1s
 *  after a config PATCH while rebuilding its instance). Surfacing that blip
 *  repaints every status consumer, so a ready→connecting flip is held this
 *  long and only shown if the stream does not come back. */
const STATUS_BLIP_GRACE_MS = 2000;

/** Failed reconnect attempts before asking for a brand-new sidecar. The Rust
 *  side only grants it to a runtime that is really wedged: one that stopped
 *  answering HTTP and is past its boot window (a cold boot can take ~30 s). */
const RECONNECT_FORCE_RESTART_AFTER = 8;

/** Sidecar exits, within one reconnect attempt, that mean the next spawn is
 *  doomed too. Three: one death can be a crash worth respawning past (that is
 *  what the loop is for), three in a row is the process refusing to run — a
 *  config it will not start on, a missing binary, a denied permission. Without
 *  this the loop spawns ~120 processes that each exit in milliseconds and then
 *  reports nothing but a failed socket (#118). */
const RECONNECT_GIVE_UP_AFTER_EXITS = 3;
let statusBlipTimer: ReturnType<typeof setTimeout> | null = null;
function clearStatusBlip() {
  if (statusBlipTimer !== null) clearTimeout(statusBlipTimer);
  statusBlipTimer = null;
}
/** connectRetry loops in flight. A failed ATTEMPT inside one is not news — it
 *  is one step of a loop that is still trying — and painting it flips the whole
 *  page (status badge, offline help card, error banner) once per attempt, 250ms
 *  apart. Every launch does that: the sidecar is spawned and dialled before it
 *  listens, so the first two or three attempts always fail (and on a fresh
 *  install, blocked on the macOS TCC prompt, the loop can run for minutes).
 *  While this is non-zero the UI is held at "connecting" and only the loop's
 *  verdict is published. */
let connectRetryDepth = 0;
/** What the last connect() attempt failed with, masked or not — connectRetry
 *  reports it if the whole window is exhausted. */
let lastConnectError: string | null = null;
/** Bumped by every connect(). Two connects overlapping (a runtime restart's and
 *  the reconnect loop's) each tore down "the old client" before either had made
 *  a new one, then both made one: two live event streams, every event folded
 *  twice (a compaction showed twice). Only the latest connect may make a client. */
let connectGeneration = 0;
/** The latest connect(), which a superseded one waits for instead of retrying. */
let latestConnect: Promise<void> | null = null;
/** The status the UI is allowed to see right now. */
function visibleStatus(status: RuntimeStatus): RuntimeStatus {
  return connectRetryDepth > 0 && status !== "ready" ? "connecting" : status;
}
/**
 * Drop the current connection. `keep` is the one runtime a reconnect intends to
 * REUSE (the live ACP agent when the selection has not changed): closing it
 * would kill the agent process and every session it holds, only to spawn the
 * same command again a moment later.
 */
function teardownClient(keep?: AgentRuntime | null) {
  clientStatusUnsub?.();
  clientStatusUnsub = null;
  clearStatusBlip();
  if (client && client !== keep) {
    client.close();
  }
  client = null;
  opencodeClient = null;
}

// ---- Cross-folder streaming (split panes) ----
// The foreground `client` streams the ACTIVE folder. Split panes showing
// sessions from OTHER folders each get a background stream here, keyed by
// directory, so they update live concurrently. All streams fold through the one
// `sharedEventHandler` — events carry `sessionId` and the store is sid-keyed, so
// N streams need no per-stream demux. Same sidecar → same baseUrl/password.
const streamClients = new Map<string, OpenCodeClient>();
let streamBaseUrl = "";
let streamPassword: string | undefined;
/** The store's event handler, captured once (set/get are stable) so foreground
 *  and every background stream share one folding path. */
let sharedEventHandler: ((event: OpenCodeEvent) => void) | null = null;
function removeStreamClient(dir: string) {
  cancelStreamRetirement(dir);
  const c = streamClients.get(dir);
  if (c) {
    c.close();
    streamClients.delete(dir);
  }
}
/**
 * Folders whose stream is no longer tiled but is kept alive a little longer.
 *
 * Screen switching used to close every background stream and open the incoming
 * screen's from scratch, so flipping between two screens paid a full SSE
 * handshake each way — against a per-directory OpenCode instance that is
 * initialized lazily, i.e. a cold start on the switch's critical path (#92).
 * Retiring on a delay makes a switch back free, and costs one idle EventSource
 * per recently-seen folder for the length of the grace period.
 */
const streamRetirements = new Map<string, ReturnType<typeof setTimeout>>();
const STREAM_RETIREMENT_MS = 60_000;
function cancelStreamRetirement(dir: string) {
  const timer = streamRetirements.get(dir);
  if (timer !== undefined) {
    clearTimeout(timer);
    streamRetirements.delete(dir);
  }
}
function retireStreamClient(dir: string) {
  if (streamRetirements.has(dir) || !streamClients.has(dir)) return;
  streamRetirements.set(
    dir,
    setTimeout(() => {
      streamRetirements.delete(dir);
      removeStreamClient(dir);
    }, STREAM_RETIREMENT_MS),
  );
}
function teardownStreamClients() {
  for (const dir of [...streamRetirements.keys()]) cancelStreamRetirement(dir);
  for (const c of streamClients.values()) c.close();
  streamClients.clear();
}
/** The connected client whose stream owns `sid` — its folder's background
 *  stream, else the foreground client. Session-scoped calls (send/abort/history)
 *  work through any client, but the directory-scoped interactive replies
 *  (question/permission) must go to the matching per-directory instance. */
/**
 * Is this ask only for folders in the session's project index? The agent works
 * in the project; reaching outside it is an `external_directory` ask, and the
 * ones that land inside a folder the project indexed (a moved-in session's own
 * folder) need no question. Every resource must be inside one — a single path
 * anywhere else and the user is asked, as before. Subagent asks resolve to
 * their root session, whose folder is the project's.
 */
export function withinLinkedFolders(
  event: { action: string; resources: string[]; sessionId: string },
  sessions: Array<{ id: string; directory?: string }>,
  projects: Array<{ path: string; linked?: Array<{ path: string }> }>,
  parents: Record<string, string>,
): boolean {
  if (event.action !== "external_directory" || event.resources.length === 0) return false;
  const root = rootSessionOf(parents, event.sessionId);
  const dir = sessions.find((s) => s.id === root)?.directory;
  const linked = projects.find((p) => samePath(p.path, dir))?.linked ?? [];
  if (linked.length === 0) return false;
  // OpenCode asks with a glob over the target's folder (`<dir>/*`); the folder
  // is what has to be inside.
  return event.resources.every((r) => {
    const folder = r.replace(/[\\/]\*+$/, "");
    return !folder.includes("*") && linked.some((l) => isWithin(folder, l.path));
  });
}

function clientForSession(get: StoreGet, sid: string): AgentRuntime | null {
  // Subagent asks carry the CHILD sid (which may not be listed in `sessions`
  // yet); resolve to the root session to find the owning folder, mirroring how
  // belongsHere surfaces the ask in the parent's pane.
  const root = rootSessionOf(get().sessionParents, sid);
  // A conversation on an ACP agent is answered by that agent alone — never by
  // OpenCode, which has no such session. Not started yet → null; the async
  // `runtimeForSession` starts it.
  const agentId = get().acpSessions[root]?.agentId;
  if (agentId) {
    const rt = acpRuntimes.get(agentId);
    return rt && rt.getStatus() === "ready" ? rt : null;
  }
  const dir = get().sessions.find((x) => x.id === root)?.directory;
  if (dir && dir !== get().workspace) {
    const bg = streamClients.get(dir);
    if (bg) return bg;
  }
  return client;
}

/**
 * The ACP agent a conversation (or a draft) runs on, or null for OpenCode.
 *
 * A draft follows its own pick, else the default from Settings; a session
 * follows its record. The composer and the send path both ask this, so what
 * the composer shows is what the first message runs on.
 */
export function acpAgentFor(
  s: Pick<RuntimeState, "acpSessions" | "draftRuntimes" | "defaultRuntime">,
  key: string,
): string | null {
  if (!isDraftKey(key)) return s.acpSessions[key]?.agentId ?? null;
  if (key in s.draftRuntimes) return s.draftRuntimes[key];
  // The default agent runs as the account chosen for it in Settings → Agents.
  return s.defaultRuntime && withDefaultAccount(s.defaultRuntime);
}

/**
 * The live runtime for this ACP agent, started on first use.
 *
 * The agent runs BESIDE OpenCode, not instead of it: OpenCode keeps serving the
 * workspace, kernels and every other conversation, and the agent's events fold
 * through the same handler (they carry their session id). A child that has
 * exited is replaced; the session it held resumes on the new one
 * (`AcpRuntime.ensureSession`).
 */
async function startAcpRuntime(agentId: string, cwd: string): Promise<AcpRuntime> {
  const live = acpRuntimes.get(agentId);
  if (live && live.getStatus() === "ready") {
    live.setCwd(cwd);
    return live;
  }
  const pending = acpStarts.get(agentId);
  if (pending) return pending;
  // The conversation's account rides in its agent id (`lib/agentAccounts.ts`).
  const { base, account } = splitAgentId(agentId);
  const agent = loadAcpAgents().find((a) => a.id === base);
  if (!agent) {
    throw new Error(
      isGatewayWeb
        ? `The agent this conversation runs on (${base}) is not offered over remote access. On the desktop, check Settings → Remote access → Allow agents and Settings → Agents.`
        : `The agent this conversation runs on is no longer configured (${base}). Add it again in Settings → Agents.`,
    );
  }
  const accountKind = accountKindOf(base);
  const runAs = account && accountKind ? { kind: accountKind, id: account } : undefined;
  const start = (async () => {
    if (live) {
      live.close();
      acpRuntimes.delete(agentId);
    }
    // The same line transport, from the host that has the child: the desktop
    // supervises its own; a web client asks the gateway to run one FOR it.
    const openTransport = () =>
      isGatewayWeb ? acpGatewayTransport(agentId, base, runAs) : acpTransport(agentId, agent.command, agent.args, runAs);
    let transport;
    try {
      transport = await openTransport();
    } catch (err) {
      // The gateway caps children per client. This browser's other agents'
      // runtimes hold most of them: close those (their conversations resume on
      // a fresh child, as after a reload) and ask once more.
      const capped = isGatewayWeb && err instanceof Error && err.message.startsWith("too many running agents");
      if (!capped) throw err;
      for (const [id, other] of [...acpRuntimes]) {
        if (id === agentId) continue;
        acpRuntimes.delete(id);
        other.close();
      }
      transport = await openTransport();
    }
    const rt = new AcpRuntime({
      transport,
      cwd,
      name: agent.name,
      onCommands: (commands) => rememberAgentCommands(agentId, commands),
      // The account's label, for the one message that needs it: an
      // `auth_required` refusal should send the user to the account's
      // "Sign in again", not to a terminal.
      account: runAs
        ? accountLabel(
            useAccountsStore.getState().byKind[runAs.kind]?.accounts.find((a) => a.id === runAs.id),
            runAs.id,
          )
        : undefined,
    });
    try {
      if (sharedEventHandler) rt.onEvent(sharedEventHandler);
      // The app's connectors are per session in ACP, so the agent must know
      // them before its first session is created.
      if (streamBaseUrl) await shareMcpServers(rt, streamBaseUrl, streamPassword ?? null);
      await rt.connect();
    } catch (err) {
      rt.close();
      void logDebug(`acp start FAILED (${agent.command}): ${err instanceof Error ? err.message : String(err)}`);
      throw err;
    }
    acpRuntimes.set(agentId, rt);
    return rt;
  })().finally(() => acpStarts.delete(agentId));
  acpStarts.set(agentId, start);
  return start;
}

/** Stop an agent's process (its command changed, or it was removed). Its
 *  conversations stay listed; the next message starts the agent again. */
export function stopAcpAgent(agentId: string): void {
  // Every account of the agent runs the same command.
  for (const [id, rt] of [...acpRuntimes]) {
    if (splitAgentId(id).base !== agentId && id !== agentId) continue;
    acpRuntimes.delete(id);
    rt.close();
  }
}

/** The runtime that owns `sid`, starting its ACP agent when it is not running. */
async function runtimeForSession(get: StoreGet, sid: string): Promise<AgentRuntime | null> {
  const root = rootSessionOf(get().sessionParents, sid);
  const record = get().acpSessions[root];
  if (!record) return clientForSession(get, sid);
  const cwd = record.directory ?? get().workspace;
  if (!cwd) throw new Error("No workspace folder to run the ACP agent in.");
  return startAcpRuntime(record.agentId, cwd);
}

/** Like `runtimeForSession`, for a call that cannot proceed without one. */
async function requireRuntime(get: StoreGet, sid: string): Promise<AgentRuntime> {
  const rt = await runtimeForSession(get, sid);
  if (!rt) throw new Error("Not connected to the OpenCode runtime.");
  return rt;
}

/** The ACP runtime of a session, when it has one and it is running. */
function acpRuntimeOf(get: StoreGet, sid: string): AcpRuntime | null {
  const agentId = get().acpSessions[sid]?.agentId;
  const rt = agentId ? acpRuntimes.get(agentId) : undefined;
  return rt && rt.getStatus() === "ready" ? rt : null;
}

/** ACP sessions as sidebar rows. Each client lists its own records: a
 *  conversation's agent child has one driver, so the desktop's conversations
 *  are not offered to a browser (nor a browser's to the desktop) — the gateway
 *  relays the browser's own (docs/rfc/remote-access-gateway.md). */
function acpSessionRows(records: Record<string, AcpSessionRecord>): SessionMeta[] {
  return Object.entries(records).map(([id, r]) => ({
    id,
    title: r.title,
    ...(r.directory ? { directory: r.directory } : {}),
    ...(r.updated !== undefined ? { updated: r.updated } : {}),
  }));
}

const emptyThread = (): Thread => ({ blocks: [], index: {}, loaded: false });

/** A thread whose history failed to load: one retryable error line. `historyError`
 *  keeps the next load/Retry from being swallowed by the loaded-gate, so this is
 *  the end of ONE attempt, not of the session. Deliberately NOT mirrored into the
 *  global `error` (no stale banner): a session-level problem with a session-level
 *  way out (#139). */
const historyFailedThread = (msg: string): Thread => ({
  ...emptyThread(),
  loaded: true,
  historyError: msg,
  blocks: [{ kind: "status-line", text: `Failed to load messages: ${msg}`, tone: "error", retry: true }],
});

/** Retire a draft slot's folder — its session was created, or the user asked for
 *  a plain New. Absent means "give the next session a fresh dated folder". */
function forgetDraftFolder(s: RuntimeState, key: string) {
  if (!(key in s.draftWorkspaces)) return {};
  const draftWorkspaces = { ...s.draftWorkspaces };
  delete draftWorkspaces[key];
  return { draftWorkspaces };
}

/** Drop the global draft slot's leftovers: an aborted first message, its pane
 *  and its Build/Plan mode. Deliberately says nothing about the draft's folder —
 *  see `startDraft` vs `resetDraftView` (#69). */
function blankDraft(s: RuntimeState, key: string = DRAFT_KEY) {
  const threads = { ...s.threads };
  delete threads[key];
  const panes = { ...s.panes };
  delete panes[key];
  const sessionAgents = { ...s.sessionAgents };
  delete sessionAgents[key];
  const clearedFrom = { ...s.clearedFrom };
  delete clearedFrom[key];
  return { currentId: null, threads, panes, sessionAgents, clearedFrom };
}

/** Persist the `/clear` lineage of real sessions only — a draft slot's entry is
 *  carried onto the session id at its first send. */
function saveClearedFrom(rec: Record<string, string>): void {
  saveRecord(
    CLEARED_FROM_KEY,
    Object.fromEntries(Object.entries(rec).filter(([k]) => !isDraftKey(k))),
  );
}
/**
 * Hand the app's own MCP connectors to the ACP agent.
 *
 * ACP takes MCP servers per session; OpenCode keeps them in its global config.
 * That config is read through a THROWAWAY OpenCodeClient — the sidecar is
 * running either way (it backs the workspace, kernels and the gateway), and
 * `getClient()` must keep answering null under an ACP agent so Settings does not
 * offer a provider surface that is not driving anything.
 *
 * Best-effort by design: a connector list that cannot be read must not stop the
 * agent from connecting. The session simply gets the tools the agent brings.
 *
 * A connector's own credentials (env, headers) travel with it — they are what
 * makes it work, and the bundled runtime already launches these servers with
 * them. Nothing else does: the agent is a command the user configured, and no
 * provider API key of ours is ever part of this payload.
 */
async function shareMcpServers(runtime: AcpRuntime, baseUrl: string, password: string | null) {
  try {
    const config = new OpenCodeClient({
      baseUrl,
      password: password ?? undefined,
      config: configStore(),
      // The sidecar is local; a connector list is not worth stalling a connect.
      requestTimeoutMs: 4000,
    });
    const servers = await config.listMcpServers();
    // A connector the config file holds in another client's shape has no
    // `config` (#188): it reaches neither ACP nor OpenCode, and this line is the
    // only trace the user can find once the settings row is out of sight.
    const unreadable = servers.filter((s) => s.invalid !== undefined).map((s) => s.name);
    if (unreadable.length > 0) void logDebug(`acp mcp skipped unreadable: ${unreadable.join(", ")}`);
    const acp = toAcpMcpServers(
      Object.fromEntries(
        servers.filter((s) => s.config).map((s) => [s.name, s.config!]),
      ),
    );
    runtime.setMcpServers(acp);
    if (acp.length > 0) void logDebug(`acp mcp → ${acp.map((s) => s.name).join(", ")}`);
  } catch (err) {
    void logDebug(`acp mcp skipped: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * Mirror the ACP agent's own session selectors into the store, so the composer
 * can offer them. A local read, not an RPC — and it writes only when they
 * actually changed, since this runs on turn boundaries and a needless write
 * repaints every composer.
 */
function syncAcpConfig(set: StoreSet, get: StoreGet, sessionId: string): void {
  const rt = acpRuntimeOf(get, sessionId);
  if (!rt) return;
  const options = rt.configOptionsFor(sessionId);
  set((s) => {
    const current = s.acpConfigOptions[sessionId] ?? [];
    if (JSON.stringify(current) === JSON.stringify(options)) return {};
    return { acpConfigOptions: { ...s.acpConfigOptions, [sessionId]: options } };
  });
  rememberAgentOptions(set, get, get().acpSessions[sessionId]?.agentId, options);
}

/** Keep an agent's latest slash commands, for "/" in its conversations. */
function rememberAgentCommands(agentId: string, commands: CommandInfo[]): void {
  const known = useRuntimeStore.getState().acpAgentCommands;
  if (JSON.stringify(known[agentId]) === JSON.stringify(commands)) return;
  const acpAgentCommands = { ...known, [agentId]: commands };
  useRuntimeStore.setState({ acpAgentCommands });
  saveAcpAgentCommands(acpAgentCommands);
}

/** Keep an agent's latest selector list, for the next new conversation on it. */
function rememberAgentOptions(
  set: StoreSet,
  get: StoreGet,
  agentId: string | undefined,
  options: AcpConfigOption[],
): void {
  if (!agentId || options.length === 0) return;
  const known = get().acpAgentOptions;
  if (JSON.stringify(known[agentId]) === JSON.stringify(options)) return;
  const acpAgentOptions = { ...known, [agentId]: options };
  set({ acpAgentOptions });
  saveAcpAgentOptions(acpAgentOptions);
}

/** Threads key for the draft conversation — its blocks move to the real
 *  session id once the session exists, so the page never visibly resets. */
export const DRAFT_KEY = "draft";

/** A tiled pane's own draft slot, keyed by its leaf id, so multiple unbound
 *  panes each hold an independent draft (thread/composer/model/agent) and each
 *  create their own session on first send — instead of sharing DRAFT_KEY. */
export const draftKeyFor = (leafId: string): string => `draft:${leafId}`;
const isDraftKey = (key: string): boolean => key === DRAFT_KEY || key.startsWith("draft:");

/**
 * Folder a pane split off `source` should start in: the folder that pane's own
 * next message would land in. A bound pane contributes its session's folder; an
 * unbound one contributes whatever it is itself aimed at, which is null when it
 * would create a dated folder — so "new folder" propagates as faithfully as a
 * real path does. Null means the new pane makes its own dated folder, which is
 * also what an empty Screen (no source pane at all) gets.
 *
 * Deliberately NOT the active workspace: that follows whichever session was
 * last opened, so it can name a folder the source pane has nothing to do with
 * (#69). Only the pane being split from may decide this.
 */
export function inheritedDraftFolder(
  source: { leafId: string; sessionId: string | null } | null,
  state: Pick<RuntimeState, "sessions" | "draftWorkspaces">,
): string | null {
  if (!source) return null;
  if (source.sessionId) {
    return state.sessions.find((s) => s.id === source.sessionId)?.directory ?? null;
  }
  return state.draftWorkspaces[draftKeyFor(source.leafId)] ?? null;
}

/**
 * Hand a freshly split pane the folder of the pane it came from, and remember
 * that origin so the empty pane can offer the other answer (a new dated folder)
 * as one click — see DraftDestination.
 *
 * Every way of making a split pane must go through here. It used to live in the
 * Cmd+D handler alone, so the header's split buttons produced a pane with no
 * origin: no chooser, and a first message that silently made a dated folder
 * away from the project the user was working in.
 */
export function adoptSourceFolder(
  newLeafId: string | null,
  source: { leafId: string; sessionId: string | null } | null,
): void {
  if (!newLeafId) return;
  const runtime = useRuntimeStore.getState();
  const folder = inheritedDraftFolder(source, runtime);
  if (folder) runtime.aimDraft(draftKeyFor(newLeafId), folder);
}

/**
 * Open a new conversation in its own Screen of `projectId` and return its pane
 * — the one way every "new session" entry starts new work.
 *
 * A blank draft Screen of that project is reused instead of stacking another:
 * pressing New twice should not leave two empty "New session" rows behind.
 * Blank means nothing sent, nothing sending, and not aimed anywhere else —
 * `path` is the folder the caller is about to aim it at (none for Default).
 */
export function openDraftScreen(projectId: string, path?: string): string {
  const layout = useLayoutStore.getState();
  const { threads, sendingSessions, draftWorkspaces } = useRuntimeStore.getState();
  // An empty Screen on display is where it goes (`openInNewGroup` fills it):
  // switching to a blank draft elsewhere would strand the empty one as a tab.
  const active = layout.groups.find((g) => g.id === layout.activeGroupId);
  if (active && !active.tree && projectOf(active) === projectId) return layout.openInNewGroup(null, projectId);
  for (const g of layout.groups) {
    const leaf = draftLeafOf(g);
    if (!leaf || projectOf(g) !== projectId) continue;
    const key = draftKeyFor(leaf.id);
    const aim = draftWorkspaces[key];
    if (threads[key]?.blocks.length || sendingSessions[key]) continue;
    if (aim && !(path && samePath(aim, path))) continue;
    layout.setActiveGroup(g.id);
    return leaf.id;
  }
  return layout.openInNewGroup(null, projectId);
}

/**
 * New conversation in `projectId` — a project's, aimed at its folder so the
 * session lands there; Default's, in a fresh dated folder. What a new Screen
 * is: a Screen with nothing in it is never what the user wanted.
 */
export async function startSessionScreen(projectId: string, agentId?: string): Promise<void> {
  const runtime = useRuntimeStore.getState();
  const project = runtime.projects.find((p) => p.id === projectId);
  // An explicit `agentId` is stored with its current default account baked in.
  // Without one the entry is CLEARED so the draft follows the live default
  // agent+account — a reused blank draft may hold a stale pick from an earlier
  // `startSessionScreen`, and clearing it lets `acpAgentFor` fall through to
  // the current default + the account chosen for it in Settings → Agents.
  const aim = (leafId: string) =>
    runtime.setDraftRuntime(draftKeyFor(leafId), agentId ? withDefaultAccount(agentId) : undefined);
  if (!project) {
    aim(openDraftScreen(DEFAULT_PROJECT));
    runtime.startDraft();
    return;
  }
  const leafId = openDraftScreen(project.id, project.path);
  aim(leafId);
  await runtime.startDraftInWorkspace(project.path, draftKeyFor(leafId));
}

/** The composer's agent switch: "build" edits and runs; "plan" is OpenCode's
 *  read-only planning agent (edits denied except its plan .md file). */
export type AgentMode = "build" | "plan";

/** A compaction in progress: when it started (epoch ms), how many characters
 *  of the summary have been written, and whether the runtime started it. */
export interface CompactProgress {
  startedAt: number;
  chars: number;
  auto: boolean;
}

/** The history holds a compaction ended since `startedAt`, done or failed.
 *  Clocks of the app and the runtime are the same machine's, so a small margin
 *  is enough. */
export function compactionFinishedSince(messages: HistoryMessage[], startedAt: number): boolean {
  return messages.some(
    (m) => (m.created ?? 0) >= startedAt - 5_000 && m.parts.some((p) => p.type === "compaction"),
  );
}

/** A message typed while its session's turn was running (Enter while busy).
 *  `attachments` are the composer's chip names, as `sendPrompt` takes them. */
export interface QueuedPrompt {
  id: string;
  text: string;
  attachments?: string[];
}
let queueSeq = 0;
/** One bounded retry for the first POSTs after a sidecar restart — the old
 *  connection occasionally dies mid-handshake ("Load failed"). Never after a
 *  timeout: the server may have accepted the first one, and a resend would
 *  start the same turn twice. */
async function withRetry<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof RequestTimeoutError) throw err;
    await sleep(600);
    return await fn();
  }
}
/** Dedup Sets below hold completed callIds/requestIds that never recur, but a
 *  long, tool-heavy session keeps adding to them forever (issue #34: unbounded
 *  frontend state → multi-GB WebContent). Cap each with FIFO eviction of the
 *  oldest — safe, since an evicted id belongs to a finished call. */
const DEDUP_CAP = 4000;
function remember(set: Set<string>, key: string, cap = DEDUP_CAP) {
  set.add(key);
  while (set.size > cap) {
    const oldest = set.values().next().value;
    if (oldest === undefined) break;
    set.delete(oldest);
  }
}

/** Tool calls already written to provenance — success events can repeat per callId. */
const recordedProvenance = new Set<string>();
/** Bash calls already written to the run store — terminal events can repeat per callId. */
const recordedRuns = new Set<string>();
const notifiedPermissions = new Set<string>();
/** A completed presentation tool can be repeated by SSE reconciliation. Layout
 *  mutations are not idempotent, so handle each call exactly once. */
const handledPresentations = new Set<string>();
/** `ssh_connect` calls already relayed to the sign-in dialog (#73). One tool call
 *  emits several `tool.updated` events — the SDK re-emits per part update, so
 *  "pending" then "running" at least — and starting a sign-in is anything but
 *  idempotent: each repeat raced another ssh master for the same ControlPath. */
const relayedSignIns = new Set<string>();

/** Sessions the user just interrupted: the thread already shows "Interrupted",
 *  so the abort's own trailing events (an "aborted" error and one or more
 *  session.idle events) must not add a second line. Armed before the abort POST
 *  and held across every trailing event; the next turn clears it (`turn → sid`). */
const interruptedSessions = new Set<string>();

/** Sessions whose CURRENT turn ended in a provider/runtime error (an `error`
 *  SSE event), so the completion notification can tell "failed" from "done"
 *  — `session.idle` fires after a failed turn too, with no flag of its own.
 *  Cleared when the next turn starts, like interruptedSessions. */
const erroredSessions = new Set<string>();

/** Sessions whose CURRENT turn has already produced its completion
 *  notification. One settle process calls onTurnIdle more than once — a
 *  session error is followed by its own session.idle, and a user abort streams
 *  several trailing idles — so without this guard a settled turn would notify
 *  once per trailing event. Cleared when the next turn starts, like its two
 *  outcome markers above. */
const notifiedSettledSessions = new Set<string>();

// ---- Stall guard (#121) ----
// A per-session ledger mirroring sseLast's lifecycle (module-level, not in the
// store): it is an event accounting detail, not UI state. The store holds only
// the user's config; the ledger is fed and read by the event handler.

/** Per-session stall ledger. Created on first use, dropped when the session's
 *  turn settles and no new one starts — bounded by the sessions that actually
 *  stream in this process. */
const stallLedger = new Map<string, StallSessionState>();

/** Stall warnings already shown (verdict keys). One reminder per trip: a
 *  verdict must not re-fire on every later event until the ledger moves on.
 *  `remember`-capped like the sibling dedup sets. */
const stallWarnedKeys = new Set<string>();

function stallStateFor(sid: string): StallSessionState {
  let st = stallLedger.get(sid);
  if (!st) {
    st = createStallSessionState();
    stallLedger.set(sid, st);
  }
  return st;
}

/** Drop every standing stall warning line from every thread. Called when the
 *  guard is turned off — a warning that no longer matches the user's settings
 *  is stale and would sit there forever. */
function clearStallWarnings(): void {
  useRuntimeStore.setState((s) => {
    let changed = false;
    const threads: Record<string, Thread> = {};
    for (const [sid, cur] of Object.entries(s.threads)) {
      const filtered = cur.blocks.filter((b) => !(b.kind === "status-line" && b.stall));
      if (filtered.length !== cur.blocks.length) {
        changed = true;
        threads[sid] = { ...cur, blocks: filtered };
      }
    }
    return changed ? { threads: { ...s.threads, ...threads } } : {};
  });
  stallWarnedKeys.clear();
}

/** Render one stall warning: a status line in the session's thread carrying
 *  Keep waiting / Stop actions, plus (desktop only) a system notification.
 *  Called once per trip — the caller has already checked stallWarnedKeys.
 *
 *  The thread line is appended on a MICROTASK, not synchronously: the guard
 *  runs at the top of the event handler (where the ledger is fed), and the
 *  SAME event's fold appends its own block after that. Appending the warning
 *  synchronously would leave it stranded ABOVE the block the triggering event
 *  just folded in. A microtask lands after the handler's synchronous work
 *  (including the fold) but before any later event, so the warning reads as
 *  the newest line in the turn. The dedup key and the notification are
 *  synchronous — the microtask only defers the visual line. */
function raiseStallWarning(sid: string, v: StallVerdict): void {
  const channelText =
    v.channel === "A"
      ? i18n.t("session:stall.silentLine", { minutes: v.silenceMinutes })
      : i18n.t("session:stall.repeatLine", { count: v.count });
  // The armed key is scoped to the session: two sessions looping the same
  // fingerprint are two separate trips and each deserves its own warning.
  const key = `${sid}:${verdictKey(v)}`;
  remember(stallWarnedKeys, key);
  queueMicrotask(() => {
    // The turn may have settled between the verdict and this microtask (an
    // idle/error event arrived right after the trip) — a warning line has no
    // place on a finished turn, and stallTurnSettled has already dropped it.
    if (!stallLedger.get(sid)?.turnRunning) return;
    useRuntimeStore.setState((s) => {
      const cur = s.threads[sid] ?? emptyThread();
      return {
        threads: {
          ...s.threads,
          [sid]: {
            ...cur,
            loaded: true,
            blocks: [
              ...cur.blocks,
              { kind: "status-line", text: channelText, tone: "error", stall: { key } },
            ],
          },
        },
      };
    });
  });
  // Desktop only: the gateway web client has no native notifications.
  if (isTauri) {
    const body = sessionTitleFor(useRuntimeStore.getState, sid);
    void notifyTurnComplete({
      title:
        v.channel === "A"
          ? i18n.t("session:stall.silentTitle")
          : i18n.t("session:stall.repeatTitle"),
      body,
    });
  }
  void logDebug(`stall guard: ${sid} → channel ${v.channel} (${key})`);
}

/** Feed one SSE event into the session's stall ledger, then check whether it
 *  trips a channel. Call sites: the shared event handler (per event) — Channel
 *  A trips on the FIRST event that arrives after N minutes of silence, which
 *  is the honest zero-polling way to notice a stall. */
function feedStallEvent(sid: string, event: OpenCodeEvent, now: number): void {
  const cfg = useRuntimeStore.getState().stallGuard;
  if (!cfg.enabled) return;
  const st = stallStateFor(sid);
  const before = st;
  const after = applyStallEvent(st, event, now);
  stallLedger.set(sid, after);
  // An escape signal (new text/reasoning, a different call, a changed output,
  // a new user instruction, a retry) moved the work on — the repetition being
  // counted is over, so any earlier warning for this session is re-armable: if
  // the SAME loop starts again later, it is a new trip worth one more warning.
  // Detected as a change in what is being counted (fingerprint switched or the
  // counter cleared).
  if (
    before.runFingerprint !== after.runFingerprint ||
    (before.runCount > 0 && after.runCount === 0)
  ) {
    for (const k of [...stallWarnedKeys]) {
      if (k.startsWith(`${sid}:`)) stallWarnedKeys.delete(k);
    }
  }
  const verdict = stallVerdict(after, cfg, now);
  if (verdict) {
    const key = `${sid}:${verdictKey(verdict)}`;
    if (!stallWarnedKeys.has(key)) raiseStallWarning(sid, verdict);
  }
}

/** Mark a session's turn started in the stall ledger (call where the running
 *  lock is armed after a send is accepted). */
function stallTurnStarted(sid: string, now: number): void {
  const st = stallStateFor(sid);
  stallLedger.set(sid, markStallTurnRunning(st, now));
  ensureStallTimer();
}

/** Mark a session's turn settled (call from onTurnIdle and the error path, the
 *  two places the running lock clears). */
function stallTurnSettled(sid: string): void {
  const st = stallLedger.get(sid);
  if (st) {
    stallLedger.set(sid, markStallTurnIdle(st));
  }
  // A settled turn's warning line is stale — the user can now see the outcome
  // (or the next turn starts fresh). Drop any warning that was still up.
  useRuntimeStore.setState((s) => {
    const cur = s.threads[sid];
    if (!cur || !cur.blocks.some((b) => b.kind === "status-line" && b.stall)) return {};
    return {
      threads: {
        ...s.threads,
        [sid]: { ...cur, blocks: cur.blocks.filter((b) => !(b.kind === "status-line" && b.stall)) },
      },
    };
  });
  // Drop the session's ledger once its turn is over: a long-idle session must
  // not hold state forever. It is recreated on the next turn or event.
  stallLedger.delete(sid);
  // No running turn may remain — let the silence timer stop itself.
  maybeStopStallTimer(true);
}

// ---- Channel A's clock (silence is the ABSENCE of events) ----
// Channel A cannot be driven by the event stream alone: a turn that went
// silent and never emits again would never trip an event-driven check (this
// was the v1 gap). It needs the wall clock. This timer is deliberately NOT a
// global poller — it is an on-demand detector that only lives while a turn is
// running AND Channel A is on, and stops itself the moment neither holds:
//
//   • armed from stallTurnStarted (a turn began) and setStallGuard,
//   • self-stops when no session is in runningSessions (checked each tick and
//     on every stallTurnSettled) or the guard/channel is switched off.
//
// A quiet interval is cheap precisely because it is idle most of the time;
// the 30 s cadence bounds how late a silence warning can be (Channel A's
// threshold is minutes, so 30 s is far finer than needed).

const STALL_SILENCE_CHECK_MS = 30_000;
let stallSilenceTimer: ReturnType<typeof setInterval> | null = null;

/** Whether the guard wants Channel A at all. Deliberately does NOT require a
 *  running turn at ARM time: the timer is armed from places that run before
 *  the running lock lands (a send arms the ledger, then sets runningSessions a
 *  line later). The timer self-stops on the first tick that finds no running
 *  turn, so an over-eager arm costs at most one idle 30 s tick. */
function stallSilenceGuardOn(): boolean {
  const g = useRuntimeStore.getState();
  return g.stallGuard.enabled && g.stallGuard.channelAEnabled;
}

/** Stop the timer when it no longer has a reason to run: the guard/channel
 *  turned off, or (when `forRunning` is set) no turn is running. */
function maybeStopStallTimer(forRunning = false): void {
  if (stallSilenceTimer === null) return;
  const g = useRuntimeStore.getState();
  const running = Object.keys(g.runningSessions).length > 0;
  if (!g.stallGuard.enabled || !g.stallGuard.channelAEnabled || (forRunning && !running)) {
    clearInterval(stallSilenceTimer);
    stallSilenceTimer = null;
  }
}

/** Arm the silence timer if the guard wants it and it is not already running. */
function ensureStallTimer(): void {
  if (stallSilenceTimer !== null) return;
  if (!stallSilenceGuardOn()) return;
  stallSilenceTimer = setInterval(() => {
    // The guard may have been switched off, or every turn may have settled,
    // since the last tick — stop rather than spin.
    if (!stallSilenceGuardOn()) {
      maybeStopStallTimer();
      return;
    }
    const cfg = useRuntimeStore.getState().stallGuard;
    const now = Date.now();
    // Channel A only: silence for a RUNNING session. The ledger may be absent
    // (a turn this app did not start, e.g. after a reload) — its lastActivity
    // is then unknown, and stallStateFor would mint a fresh clock, so a
    // session whose turn predates the ledger must not be nagged from nothing.
    const running = Object.keys(useRuntimeStore.getState().runningSessions);
    if (running.length === 0) {
      maybeStopStallTimer(true);
      return;
    }
    for (const sid of running) {
      const st = stallLedger.get(sid);
      if (!st) continue;
      const verdict = stallVerdict(st, cfg, now);
      if (verdict?.channel === "A") {
        const key = `${sid}:${verdictKey(verdict)}`;
        if (!stallWarnedKeys.has(key)) raiseStallWarning(sid, verdict);
      }
    }
  }, STALL_SILENCE_CHECK_MS);
}

/** The UI action behind a stall warning's Keep waiting / Stop buttons. */
function handleStallAction(sid: string, key: string, action: "keep-waiting" | "stop"): void {
  if (action === "stop") {
    void useRuntimeStore.getState().interrupt(sid);
    return;
  }
  // Keep waiting: the user is watching and believes the turn is alive. Remove
  // THIS warning line, and treat the click as activity — restart Channel A's
  // silence clock and Channel B's counter, so the next warning needs a full
  // fresh silence period / repetition run rather than firing on the next tick
  // or next identical call ("remind me later" must not mean "every 30 s").
  const ledgerState = stallLedger.get(sid);
  if (ledgerState) {
    stallLedger.set(sid, resetStallAfterKeepWaiting(ledgerState, Date.now()));
  }
  stallWarnedKeys.delete(key);
  useRuntimeStore.setState((s) => {
    const cur = s.threads[sid];
    if (!cur || !cur.blocks.some((b) => b.kind === "status-line" && b.stall?.key === key)) return {};
    return {
      threads: {
        ...s.threads,
        [sid]: { ...cur, blocks: cur.blocks.filter((b) => !(b.kind === "status-line" && b.stall?.key === key)) },
      },
    };
  });
}

// ---- Auto-review (#72) ----
// Per-token review state stays outside Zustand so a background reviewer never
// repaints the foreground pane. The store only receives queued/running
// transitions and the final structured result.
/** Sessions whose CURRENT turn has written or edited a workspace file. */
const dirtyTurns = new Set<string>();
/** Exact paths observed on mutating tool events, scoped to the parent turn. */
const dirtyTurnPaths = new Map<string, Set<string>>();
/** Sessions waiting for the single review slot, oldest first. */
const reviewQueue: string[] = [];
/** Paths coalesced while a parent waits for the single review slot. */
const queuedReviewPaths = new Map<string, Set<string>>();
interface BackgroundReviewJob {
  parentId: string;
  checkpointMessageId: string;
  checkpointUserMessageId?: string;
  runtime: AgentRuntime;
  paths: string[];
}
/** Hidden fork id → the foreground checkpoint it reviews. */
const backgroundReviewJobs = new Map<string, BackgroundReviewJob>();
/** Reviews explicitly stopped by the user produce no fallback finding. */
const cancelledBackgroundReviews = new Set<string>();
/** Ignore abort/error trailing events after a hidden review has been folded
 *  back and removed; otherwise they recreate an unreachable child thread. */
const retiredBackgroundReviews = new Set<string>();
/** Synthetic result parts must not make a quiet parent look like it started a
 *  new model turn when their SSE update arrives. */
const backgroundReviewResultParts = new Set<string>();
/** Parent session holding the one global review slot. */
let reviewInFlight: string | null = null;

function mergePaths(target: Map<string, Set<string>>, sid: string, paths: Iterable<string>): void {
  const merged = target.get(sid) ?? new Set<string>();
  for (const path of paths) if (path) merged.add(path);
  if (merged.size > 0) target.set(sid, merged);
}

function takePaths(target: Map<string, Set<string>>, sid: string): string[] {
  const paths = [...(target.get(sid) ?? [])];
  target.delete(sid);
  return paths;
}

/** Forget every trace of a session's review state (session deleted, runtime
 *  torn down) so a queued id can't resurrect a review for a gone session. */
function forgetAutoReview(sid: string) {
  dirtyTurns.delete(sid);
  dirtyTurnPaths.delete(sid);
  queuedReviewPaths.delete(sid);
  const at = reviewQueue.indexOf(sid);
  if (at >= 0) reviewQueue.splice(at, 1);
  if (reviewInFlight === sid) reviewInFlight = null;
  for (const [child, job] of backgroundReviewJobs) {
    if (job.parentId !== sid && child !== sid) continue;
    backgroundReviewJobs.delete(child);
    remember(retiredBackgroundReviews, child);
    void job.runtime.abortSession(child).catch(() => {});
  }
}

/** Longest error text written to debug.log. The diagnostic value is in the first
 *  sentence; some providers append an entire response body. */
const LOG_ERROR_MAX = 300;

/**
 * An error message made safe to persist in debug.log. Provider errors are echoed
 * verbatim from an HTTP response, so one could quote back the credential that
 * failed — and debug.log is a plain file users attach to bug reports, where a key
 * must never appear (AGENTS.md). Known key shapes go first, then any long
 * secret-looking run, then a length cap.
 */
export function redactForLog(message: string): string {
  const redacted = message
    .replace(/\b(sk|pk|rk|ghp|gho|ghs|github_pat|xoxb|xoxp|xapp|glpat|hf)[-_][A-Za-z0-9_-]{6,}/g, "$1-***")
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{12,}/gi, "$1 ***")
    .replace(/[A-Za-z0-9_-]{40,}/g, "***");
  return redacted.length > LOG_ERROR_MAX ? `${redacted.slice(0, LOG_ERROR_MAX)}…` : redacted;
}

/** The AI SDK's wording for a conversation it refused to send. One definition,
 *  because two places act on it: the error text explains it, and the thread
 *  follows it with a diagnosis of the stored history (#114). */
const MALFORMED_HISTORY = /do(es)? not match the ModelMessage\[\] schema/i;

/** How to name the provider an account-state failure belongs to. Zen is the
 *  built-in one and its id says nothing to the person who never chose it. */
function providerLabel(provider: string | undefined): string {
  if (!provider) return "the provider";
  return provider === ZEN_PROVIDER_ID ? "OpenCode Zen, the runtime's built-in provider" : provider;
}

/**
 * A runtime error with the one thing the user cannot work out alone appended.
 * Only for failures whose text is accurate but leaves no way forward — the
 * provider's own wording is always kept, never replaced.
 *
 * `action` is what the runtime said about the last failed attempt, when it said
 * anything (see RetryAction). It is the only trustworthy source for WHICH
 * provider ran out: the final error text names none, so matching text alone can
 * only speak for messages that are provably one provider's (#117).
 */
export function explainRuntimeError(message: string, action?: RetryAction): string {
  // Known cause, straight from the runtime — no guessing from wording.
  if (action?.reason === "free_tier_limit") {
    return (
      `${message} — the free allowance of ${providerLabel(action.provider)} is spent for this ` +
      `account; this is not a quota in this app. Pick a model from a provider you have your own ` +
      `key for in Settings → Agents, or add credits.`
    );
  }
  if (action?.reason === "account_rate_limit") {
    return `${message} — until it resets, pick a model from another provider in Settings → Agents.`;
  }
  // A dangling default model (its provider removed or renamed) fails every send
  // the same way — point at where the fix lives.
  if (/model not found/i.test(message)) {
    return `${message} Pick an available model in Settings → Agents.`;
  }
  // OpenAI answers `invalid_prompt` / "Request blocked." when its content filter
  // rejects the PROMPT — and a prompt is the whole conversation, resent on every
  // turn. So "try again" reproduces it exactly (observed: three identical
  // failures in a row), which reads as the app being broken. The way out is to
  // stop resending the offending history, or to ask a provider that will take it.
  if (/^request blocked\.?$/i.test(message.trim())) {
    return (
      `${message} The provider's content filter rejected this conversation, not just your last message — ` +
      `every retry resends the same history, so it will keep failing. Edit or delete the recent messages, ` +
      `start a new session, or switch to another model or provider.`
    );
  }
  // The AI SDK rejects the whole conversation before any request goes out when
  // one stored part is missing a field the message format requires (#114). The
  // damage is on disk, so every retry resends it and fails identically.
  //
  // This deliberately no longer guesses a cause. It used to say "usually a tool
  // call left without its result", which we published and which is wrong: the
  // runtime backfills an interrupted tool call with a synthetic result, and
  // sessions carrying one keep working for hundreds of messages. The repair
  // block appended alongside this line names the actual part, read from the
  // stored history — a guess in the error text only sent people to delete
  // history that was fine.
  if (MALFORMED_HISTORY.test(message)) {
    return (
      `${message} One stored message in this session no longer has the shape the model requires, and ` +
      `every retry resends it — so retrying cannot work.`
    );
  }
  // The same two causes with no action to go by — a reloaded history, or an
  // error that arrived without one. Zen's free-tier message is a constant of the
  // runtime's own (`GO_UPSELL_MESSAGE`), so the whole sentence is proof of which
  // provider it is about; "free usage exceeded" alone would not be, and naming
  // Zen on some other provider's wording would be a confident lie. The reporter
  // of #117 filed this as the app's own quota being used up.
  if (/free usage exceeded, subscribe to go/i.test(message)) {
    return explainRuntimeError(message, { reason: "free_tier_limit", provider: ZEN_PROVIDER_ID });
  }
  if (/usage limit reached/i.test(message)) {
    return explainRuntimeError(message, { reason: "account_rate_limit" });
  }
  // A prepaid provider account at zero. Each provider words it its own way:
  // DeepSeek and Moonshot "Insufficient Balance", OpenAI "insufficient_quota",
  // Anthropic "credit balance is too low", Chinese gateways 余额不足 or 欠费.
  // The history is fine, so sending again after a top-up works.
  if (/insufficient[ _]balance|insufficient_quota|exceeded your current quota|credit balance is too low|余额不足|欠费/i.test(message)) {
    return `${message} ${i18n.t("session:runtimeError.outOfCredit")}`;
  }
  // OpenCode 2 stores a tool result carrying a `file:` URI as is, then its
  // request builder refuses every later turn that replays it (upstream #62870).
  // Our computer tool returned screenshots that way until 0.7.5; sessions
  // stored before then stay dead, and only a new one gets past it.
  if (/local file references must be read with media\.file/i.test(message)) {
    return `${message} ${i18n.t("session:runtimeError.localFileReference")}`;
  }
  // The request never reached the provider: a DNS failure, a dropped TLS
  // connection, a VPN or proxy closing the socket. Distinct from a provider
  // error, and the user is the only one who can act on it.
  if (/^cannot connect to api\b/i.test(message.trim())) {
    return (
      `${message} The request did not reach the provider — check your network, VPN or proxy. ` +
      `The runtime already retried a few times before reporting this.`
    );
  }
  return message;
}

/** Server-side truth for "is this session's turn over": the last message is an
 *  assistant message that has finished streaming (time.completed set). A last
 *  USER message means a turn was accepted but not yet answered — still running. */
export function turnIsOver(messages: HistoryMessage[]): boolean {
  const last = messages[messages.length - 1];
  return !!last && last.role === "assistant" && !!last.completed;
}

/** The turn died with an earlier runtime: its last message was written before
 *  the current runtime started, so nothing alive can still finish it. A runtime
 *  killed mid-answer leaves an assistant message with neither `completed` nor
 *  `error`, which `turnIsOver` reads as running forever. */
export function turnOrphaned(messages: HistoryMessage[], runtimeStartedAt: number): boolean {
  const last = messages[messages.length - 1];
  return !!last && !!runtimeStartedAt && !!last.created && last.created < runtimeStartedAt;
}

/** Server truth that a session is mid-answer RIGHT NOW: its last message is an
 *  assistant message that has not finished streaming. Deliberately narrower
 *  than `!turnIsOver` — that also reads a trailing USER message as running, a
 *  shape a crashed or never-answered turn leaves behind for good, which would
 *  strand a permanent "Working…" on any session that reloads it (#59). */
export function turnStillStreaming(
  messages: HistoryMessage[],
  runtimeStartedAt?: number,
): boolean {
  const last = messages[messages.length - 1];
  if (!last || last.role !== "assistant" || last.completed || last.error) return false;
  // A turn streaming RIGHT NOW and one that was streaming when its runtime died
  // persist identically: assistant role, no `completed`, no `error`. Nothing in
  // the stored shape can separate them, so quitting the app mid-turn left that
  // session reading as "Working…" on every future load, forever — no error to
  // retry, no process to finish it. Liveness has to come from something that
  // dies with the process: a message created BEFORE the current runtime started
  // cannot be one the current runtime is producing.
  if (runtimeStartedAt && last.created && last.created < runtimeStartedAt) return false;
  return true;
}

/** Streamed events that prove a session's turn is still in flight. Any of them
 *  re-locks a session whose local running flag is missing — see the handler.
 *
 *  Every member is ASSISTANT progress. `message.agent` is deliberately absent
 *  even though it arrives mid-turn: the SDK emits it only for USER messages, so
 *  it cannot witness the assistant working — and OpenCode re-emits the turn's
 *  user message once the turn ENDS, about 40 ms after `session.idle`. Treating
 *  that as activity re-locked the session the instant it finished, leaving a
 *  spinner under a completed answer until `reconcileRunning` polled the server
 *  ~15 s later and rebuilt the whole thread to clear it (observed 62 times in one
 *  user's log). A turn started by ANOTHER client is still caught: by the events
 *  below once the assistant does anything, and by `turnStillStreaming` from
 *  server truth whenever the session is opened. */
const ACTIVITY_EVENTS: ReadonlySet<OpenCodeEvent["type"]> = new Set([
  "text.updated",
  "reasoning.updated",
  "step.updated",
  "tool.updated",
  "session.retry",
  "question.asked",
  "permission.asked",
]);

/** Last SSE arrival per session (monotonic sequence, not wall time). Lets a
 *  failed sync POST tell "the connection died but the turn is alive" (events
 *  kept arriving after the POST began) from "the send never took" — WKWebView
 *  kills any fetch at ~60 s, long before a long agent turn finishes. */
let sseSeq = 0;
const sseLast = new Map<string, number>();
/** When each session's async prompt POST returned, so the event handler can log
 *  first-token latency (see the multi-pane slow-first-token investigation). */
const turnPostAt = new Map<string, number>();

/** Coalescing for live bash output: a running tool emits an event per stdout
 *  write (a progress bar redraws dozens of times a second) — fold at most one
 *  partial-output update per interval per call, latest event wins. */
const LIVE_FOLD_MS = 250;
const liveFoldLast = new Map<string, number>();
const liveFoldPending = new Map<
  string,
  { sessionId: string; timer: number; event: Extract<OpenCodeEvent, { type: "tool.updated" }> }
>();

/** Drop a session's queued partial folds — when its turn ends (idle, error,
 *  interrupt) a late timer must not fold a stale "running" event into a
 *  thread the history reload may have rebuilt. */
function clearLiveFolds(sessionId: string) {
  for (const [callId, p] of liveFoldPending) {
    if (p.sessionId !== sessionId) continue;
    window.clearTimeout(p.timer);
    liveFoldPending.delete(callId);
    liveFoldLast.delete(callId);
  }
}

/* #157 stream coalescing: one streamed token used to fold the whole thread
 * per event; with a long history the per-fold cost outruns the token interval
 * on slow machines and the backlog wedges the main thread (scroll freezes).
 * text/reasoning updates carry full snapshots, so per part only the latest
 * matters — fold the first of a burst immediately (leading edge keeps the
 * first-token paint instant), buffer the rest, and flush one batch per
 * STREAM_COALESCE_MS per session. Any other event for the session flushes
 * first, so block order and terminal events (idle/error) are unchanged. */
const streamCoalesce = new Map<string, { timer: number | null; queue: CoalescedEntry[] }>();
const streamCoalesceLast = new Map<string, number>();

/** Fold every buffered delta for a session, in first-arrival order. */
function flushStreamCoalesce(sessionId: string) {
  const entry = streamCoalesce.get(sessionId);
  if (!entry) return;
  if (entry.timer !== null) window.clearTimeout(entry.timer);
  streamCoalesce.delete(sessionId);
  if (entry.queue.length === 0) return;
  streamCoalesceLast.set(sessionId, Date.now());
  for (const { event } of entry.queue) {
    useRuntimeStore.setState((s) => {
      const cur = s.threads[sessionId] ?? emptyThread();
      const folded = foldEvent(
        { blocks: cur.blocks, index: cur.index },
        event,
        { shellTurn: !!s.shellTurns[sessionId] },
      );
      // Buffered events are only ever text/reasoning deltas — never
      // session.idle — so the running-lock branch of applyFold cannot apply.
      return { threads: { ...s.threads, [sessionId]: { ...cur, ...folded, loaded: true } } };
    });
  }
}

/** Turn-end cleanup: no late timer may fold into a reloaded thread. */
function clearStreamCoalesce(sessionId: string) {
  const entry = streamCoalesce.get(sessionId);
  if (entry && entry.timer !== null) window.clearTimeout(entry.timer);
  streamCoalesce.delete(sessionId);
  streamCoalesceLast.delete(sessionId);
}

/** Test-only: drop every coalescing window — the maps are module-level, and a
 *  window left by one test ("folded just now") would swallow the leading edge
 *  of the next test's first token. */
export function __resetStreamCoalesceForTests() {
  for (const entry of streamCoalesce.values())
    if (entry.timer !== null) window.clearTimeout(entry.timer);
  streamCoalesce.clear();
  streamCoalesceLast.clear();
}

/** Resolve a (possibly nested) subagent session to its top-level session —
 *  a subagent's question/permission belongs to the conversation the user sees. */
/** Turn exactly one right-pane view on (and every other one off) for a pane.
 *  Turning a view off leaves the rest as they were. An open artifact is closed
 *  whenever a view opens — the pane shows one thing at a time. */
function showOnly(
  s: { panes: Record<string, PaneState>; currentId: string | null },
  sessionId: string | undefined,
  view: "showFiles" | "showRuns" | "showAgents" | "showTrajectory",
  show: boolean,
): { panes: Record<string, PaneState> } {
  const key = sessionId ?? s.currentId ?? DRAFT_KEY;
  const p = s.panes[key];
  const base: PaneState = {
    artifact: show ? null : (p?.artifact ?? null),
    showFiles: false,
    showRuns: false,
    showAgents: false,
    showTrajectory: false,
  };
  const next: PaneState = show
    ? { ...base, [view]: true }
    : {
        ...base,
        showFiles: p?.showFiles ?? false,
        showRuns: p?.showRuns ?? false,
        showAgents: p?.showAgents ?? false,
        showTrajectory: p?.showTrajectory ?? false,
        [view]: false,
      };
  return { panes: { ...s.panes, [key]: next } };
}

export function rootSessionOf(parents: Record<string, string>, sessionId: string): string {
  let cur = sessionId;
  for (let hop = 0; parents[cur] && hop < 10; hop++) cur = parents[cur];
  return cur;
}

/** Does an interactive ask belong to the subtree an interrupt just stopped?
 *  Aborting a session takes its subagent sessions down with it — OpenCode's
 *  cancel walks the subtree — so their asks die with the parent's. */
function stoppedAsk(parents: Record<string, string>, stopped: string, askSession: string): boolean {
  return askSession === stopped || rootSessionOf(parents, askSession) === stopped;
}

type StoreSet = {
  (partial: Partial<RuntimeState>): void;
  (fn: (s: RuntimeState) => Partial<RuntimeState>): void;
};
type StoreGet = () => RuntimeState;

/** A draft's conversation, created on demand: by its first send, or by
 *  anything that needs its id before then (copying a reference to it). One
 *  creation per draft — a send and a copy at the same moment get the same
 *  session. `title` names an ACP session until the agent names it. */
const draftCreations = new Map<string, Promise<string>>();
function createFromDraft(set: StoreSet, get: StoreGet, draftSrc: string, title: string): Promise<string> {
  const pending = draftCreations.get(draftSrc);
  if (pending) return pending;
  const created = createFromDraftOnce(set, get, draftSrc, title).finally(() => draftCreations.delete(draftSrc));
  draftCreations.set(draftSrc, created);
  return created;
}

async function createFromDraftOnce(set: StoreSet, get: StoreGet, draftSrc: string, title: string): Promise<string> {
  if (!client) throw new Error("Not connected to the OpenCode runtime.");
  let id: string;
  // In THIS draft's own folder (#3). A draft the user aimed at a project
  // carries that folder; one that does not gets its own fresh dated folder
  // (~/Documents/OpenScience/sessions/<date-time>) so its files never pile
  // up in the bare base folder.
  const chosen = isTauri ? get().draftWorkspaces[draftSrc] : undefined;
  if (isTauri) {
    set({ switching: true });
    // The folder this session is MEANT to be created in. Both calls below
    // return the canonical path they settled on, which is what the check
    // after the reconnect compares against.
    let intended = chosen ?? null;
    try {
      if (!chosen) {
        intended = await newDatedWorkspace(datedWorkspaceName());
        await kernelReset().catch(() => {});
      } else if (chosen !== get().workspace) {
        // The active folder wandered off — opening any session follows it
        // into that session's folder. Go back to the one this draft was
        // aimed at, or the session lands wherever the user last looked (#69).
        intended = await setWorkspace(chosen);
        await kernelReset().catch(() => {});
      }
      // Always rebuild the scoped client: /new and /clear keep the folder,
      // but the old session route may have just torn down directory-scoped
      // SSE, and a first send must not hang on a stale workspace instance.
      await get().connectRetry();
    } finally {
      set({ switching: false });
    }
    if (get().status !== "ready" || !client) {
      throw new Error("Runtime did not reconnect before creating the session.");
    }
    // `createSession` files the conversation in whatever folder the RUNTIME
    // is scoped to, and that was decided by the reconnect above — not by the
    // folder this draft asked for. When the two disagree the session is
    // recorded in one folder while its notebooks, figures and data are
    // written in another, and nothing downstream can tell: the conversation
    // reports "file not found" for files it produced itself, in a folder
    // that still holds them. A session found in exactly that state is what
    // this check exists for — the disagreement was silent, and the only
    // moment it can still be caught is before the session exists. Refuse
    // rather than create a conversation that is already wrong.
    if (intended && !samePath(intended, get().workspace)) {
      throw new Error(
        `The runtime is working in ${get().workspace ?? "no folder"}, not ${intended}, ` +
          `so this conversation would be filed apart from the files it creates. Try again.`,
      );
    }
  }
  // The draft's agent creates the session: OpenCode, or the ACP agent the
  // composer was set to. The folder above is the same either way — it is
  // where this conversation's files live.
  const agentId = acpAgentFor(get(), draftSrc);
  if (agentId) {
    const cwd = get().workspace;
    if (!cwd) throw new Error("No workspace folder to run the ACP agent in.");
    const rt = await startAcpRuntime(agentId, cwd);
    const created = await rt.createSession();
    id = created;
    set((s) => ({
      acpSessions: {
        ...s.acpSessions,
        [created]: { agentId, title: title.slice(0, 80) || "New session", directory: cwd, updated: Date.now() },
      },
    }));
    saveAcpSessions(get().acpSessions);
    // What the draft chose before the session existed, applied before its
    // first turn. A choice the agent no longer offers is skipped, not fatal.
    const picks = get().draftAcpPicks[draftSrc] ?? {};
    for (const [configId, value] of Object.entries(picks)) {
      const option = rt.configOptionsFor(created).find((o) => o.id === configId);
      if (!option?.options?.some((v) => v.value === value) || option.currentValue === value) continue;
      await rt.setConfigOption(created, configId, value).catch((err) =>
        logDebug(`acp option ${configId} not applied: ${err instanceof Error ? err.message : String(err)}`),
      );
    }
    set((s) => {
      const draftAcpPicks = { ...s.draftAcpPicks };
      delete draftAcpPicks[draftSrc];
      return { draftAcpPicks };
    });
  } else {
    id = await withRetry(() => client!.createSession());
  }
  // The pick belonged to the draft; the session now carries its own.
  set((s) => {
    if (!(draftSrc in s.draftRuntimes)) return {};
    const draftRuntimes = { ...s.draftRuntimes };
    delete draftRuntimes[draftSrc];
    return { draftRuntimes };
  });
  set((s) => {
    // Graft this pane's draft conversation (and its pane state) from its own
    // slot (`draftSrc`) onto the real session id.
    const threads = { ...s.threads, [id]: s.threads[draftSrc] ?? emptyThread() };
    delete threads[draftSrc];
    const panes = { ...s.panes };
    if (panes[draftSrc]) {
      panes[id] = panes[draftSrc];
      delete panes[draftSrc];
    }
    const sessionAgents = { ...s.sessionAgents };
    if (sessionAgents[draftSrc]) {
      sessionAgents[id] = sessionAgents[draftSrc];
      delete sessionAgents[draftSrc];
    }
    // The destination has done its job: the session now carries its own
    // folder. Leaving the entry would silently aim this pane's NEXT draft
    // at the same project long after the user moved on.
    const { draftWorkspaces = s.draftWorkspaces } = forgetDraftFolder(s, draftSrc);
    // Move the in-flight send lock too, so a pane keyed on the new id (the
    // draft pane follows currentId onto the real session) still reads itself
    // as sending across the graft — no flicker to an unlocked composer.
    const sendingSessions = { ...s.sendingSessions };
    if (sendingSessions[draftSrc]) {
      sendingSessions[id] = sendingSessions[draftSrc];
      delete sendingSessions[draftSrc];
    }
    // Carry the draft's per-pane model/effort override onto the real session.
    const sessionModels = { ...s.sessionModels };
    if (sessionModels[draftSrc]) {
      sessionModels[id] = sessionModels[draftSrc];
      delete sessionModels[draftSrc];
    }
    const sessionVariants = { ...s.sessionVariants };
    if (sessionVariants[draftSrc] !== undefined) {
      sessionVariants[id] = sessionVariants[draftSrc];
      delete sessionVariants[draftSrc];
    }
    // A /clear draft's earlier conversation stays above the new session.
    const clearedFrom = { ...s.clearedFrom };
    if (clearedFrom[draftSrc]) {
      clearedFrom[id] = clearedFrom[draftSrc];
      delete clearedFrom[draftSrc];
    }
    return {
      clearedFrom,
      currentId: id,
      threads,
      panes,
      sessionAgents,
      sendingSessions,
      sessionModels,
      sessionVariants,
      draftWorkspaces,
    };
  });
  // A fresh ACP session reports the agent's own selectors — surface them.
  syncAcpConfig(set, get, id);
  // The draft's model/effort override moved onto the real id — repersist so
  // a relaunch restores this pane's model, not the global default.
  saveRecord(SESSION_MODELS_KEY, get().sessionModels);
  saveRecord(SESSION_VARIANTS_KEY, get().sessionVariants);
  saveClearedFrom(get().clearedFrom);
  moveScrollMemory(`chat:${draftSrc}`, `chat:${id}`);
  void get().refreshSessions();
  return id;
}

/** `threads` with session `sid`'s task list dropped. The list belongs to its
 *  turn (as in DeepSeek Harness): a finished turn keeps its checklist on show,
 *  and the next turn starts without one. */
function withoutTodos(threads: Record<string, Thread>, sid: string): Record<string, Thread> {
  const cur = threads[sid];
  if (!cur?.todos) return threads;
  return { ...threads, [sid]: { ...cur, todos: undefined } };
}

/**
 * The one send lifecycle (new → input → send → response), shared by plain
 * prompts, "!" shell commands and "/" slash commands:
 *   1. `echo` lands in the thread IMMEDIATELY — on a draft under DRAFT_KEY,
 *      grafted onto the real session id later, so the page never resets.
 *   2. `sending` is true from click until the POST is accepted (locks the
 *      composer); the session sits in `runningSessions` while the turn runs.
 *   3. Failures land as a red status line inside the conversation.
 * `syncTurn` marks endpoints whose POST resolves only when the turn is OVER
 * (shell/command, unlike a prompt) — their running lock is set BEFORE the
 * POST and cleared when it settles, because session.idle arrives before the
 * POST resolves and a lock set afterwards would never clear.
 * `shell` additionally marks the turn in `shellTurns` for its duration, so
 * the event fold shows the bash output inline.
 */
async function performTurn(
  set: StoreSet,
  get: StoreGet,
  echo: string,
  post: (sid: string) => Promise<void>,
  syncTurn: boolean,
  shell = false,
  // Explicit target session. When omitted, the turn targets the focused session
  // (`currentId`) and may lazily CREATE it from the draft; when a real id is
  // given (a split pane sending to its own session), creation is skipped.
  target?: string,
  // The per-pane draft slot (`draft:<leafId>`) this send owns. When set, the
  // echo/lock/thread live under it and — if no target — the lazily-created
  // session is grafted FROM it, so each unbound tiled pane is fully independent
  // (its own draft, its own new session on first send) rather than sharing the
  // one global DRAFT_KEY. Legacy single-pane sends omit it → fall back to
  // currentId/DRAFT_KEY exactly as before.
  draftKey?: string,
  // A prompt's resend data. When the send fails, the echo is marked with it so
  // the message can be retried or edited. Absent for shell/command turns,
  // which are never resent automatically (a resend would run them twice).
  resend?: { attachments?: string[] },
): Promise<string | null> {
  if (!client) {
    set({ error: "Not connected to the OpenCode runtime." });
    return null;
  }
  // Where the draft's state is grafted from on lazy-create (this pane's own slot,
  // or the legacy global slot for a single-pane send).
  const draftSrc = draftKey ?? DRAFT_KEY;
  const echoKey = target ?? draftKey ?? get().currentId ?? DRAFT_KEY;
  if (get().sendingSessions[echoKey]) return null; // one send at a time per session
  // The lock is held under `echoKey`, but a draft's first send grafts DRAFT_KEY
  // onto the real id mid-turn — track the current key so the lock moves with it
  // (and the finally clears the right one).
  let lockKey = echoKey;
  // Goal mode's resume nudge is a turn the app sends on the session's behalf —
  // echoing it would put words in the user's mouth, and reloaded history hides
  // it too (historyToThread), so the live thread must agree.
  const showEcho = !isGoalInjectedPrompt(echo);
  // Kept by reference: a failed send finds its own echo by identity.
  const echoBlock: UserMessageBlock = { kind: "user", text: echo };
  set((s) => {
    const cur = s.threads[echoKey] ?? emptyThread();
    return {
      sending: true,
      sendingSessions: { ...s.sendingSessions, [echoKey]: true },
      threads: {
        ...s.threads,
        [echoKey]: {
          ...cur,
          loaded: true,
          blocks: showEcho ? [...cur.blocks, echoBlock] : cur.blocks,
        },
      },
    };
  });
  try {
    // A draft-pane send (draftKey set) always creates its OWN session — never
    // borrow currentId, which may point at a different focused pane and would
    // race the focus effect. Only a legacy (no-draftKey) send reuses currentId.
    let id = target ?? (draftKey ? null : get().currentId);
    if (!id) {
      id = await createFromDraft(set, get, draftSrc, echo);
      lockKey = id;
    }
    const sid = id;
    interruptedSessions.delete(sid); // a fresh turn folds its events normally
    erroredSessions.delete(sid); // …and its outcome label starts clean
    notifiedSettledSessions.delete(sid); // …and its notification may fire again
    // …and any stall warning THIS session was carrying is stale (a fresh turn).
    // Scoped to the session: a concurrent session's loop is still its own trip.
    for (const k of [...stallWarnedKeys]) {
      if (k.startsWith(`${sid}:`)) stallWarnedKeys.delete(k);
    }
    void logDebug(`turn → ${sid}`);
    // Stall guard: a fresh turn starts a fresh ledger (Channel A's silence
    // clock, Channel B's counter). Base the clock here — a turn that produces
    // nothing from the moment it was sent is the case Channel A exists for.
    stallTurnStarted(sid, Date.now());
    // A fresh turn restarts step counting (the SDK resets its own counter on idle).
    if (get().stepCounts[sid])
      set((s) => {
        const stepCounts = { ...s.stepCounts };
        delete stepCounts[sid];
        return { stepCounts };
      });
    if (syncTurn) {
      set((s) => ({
        runningSessions: { ...s.runningSessions, [sid]: true },
        ...(shell ? { shellTurns: { ...s.shellTurns, [sid]: true as const } } : {}),
        threads: withoutTodos(s.threads, sid),
      }));
      const mark = sseSeq;
      try {
        await post(sid);
      } catch (err) {
        // The POST rejected — but shell/command POSTs are held open for the
        // WHOLE turn, and WKWebView kills any fetch at ~60 s. If SSE kept
        // streaming this session since the POST began, the turn is alive
        // server-side: keep the running lock (session.idle or a session error
        // will clear it) and don't report a failure that didn't happen.
        if ((sseLast.get(sid) ?? 0) > mark) {
          void logDebug(`turn POST dropped mid-turn, still running → ${sid}`);
          return sid;
        }
        // A genuinely failed POST produces no events — drop both flags here.
        // (On success the session.idle event clears the shell flag, never the
        // POST settling: SSE frames and the POST response race on separate
        // connections, and the bash-output event may land after the POST
        // resolves.)
        set((s) => {
          const runningSessions = { ...s.runningSessions };
          const shellTurns = { ...s.shellTurns };
          delete runningSessions[sid];
          delete shellTurns[sid];
          return { runningSessions, shellTurns };
        });
        throw err;
      }
      set((s) => {
        const runningSessions = { ...s.runningSessions };
        delete runningSessions[sid];
        return { runningSessions };
      });
    } else {
      // Timing probe (concurrent multi-pane first-token investigation): how long
      // the server takes to ACCEPT the async prompt, and — via turnPostAt, read
      // in the event handler — how long until the first streamed token. A slow
      // POST points at a cold/locked directory instance; a fast POST but slow
      // first token points at model/provider or server turn processing.
      const t0 = performance.now();
      void logDebug(`send POST → ${sid} (streams=${streamClients.size})`);
      await post(sid);
      void logDebug(`send POST ok ${sid} ${Math.round(performance.now() - t0)}ms`);
      turnPostAt.set(sid, performance.now());
      set((s) => ({
        runningSessions: { ...s.runningSessions, [sid]: true },
        // A message steered into a running turn joins that turn and its list.
        threads: s.runningSessions[sid] ? s.threads : withoutTodos(s.threads, sid),
      }));
    }
    void logDebug("turn OK");
    return sid;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    void logDebug(`turn FAILED: ${msg}`);
    // The failure belongs next to the message that caused it. This must be the
    // slot the turn actually lives in NOW, which is `lockKey`: it starts as the
    // echo key and is re-pointed to the real session id when a draft's first
    // send grafts the draft slot onto its new session (see above). Re-deriving
    // `target ?? draftKey ?? currentId` here re-reads the STALE draft key after
    // that graft deleted `threads[draftKey]` — so in a split layout, a first
    // send that fails (bad model, provider error) wrote its "Send failed:" line
    // into a slot no pane displays, and the user got nothing but a cleared
    // composer. The lock cleanup in `finally` already tracks the current key for
    // exactly this reason; the error must follow the same pointer.
    const key = lockKey;
    set((s) => {
      const cur = s.threads[key] ?? emptyThread();
      // The echo still unconfirmed (no server id was folded onto it) never
      // reached the server: mark it so it offers Retry and Edit.
      const blocks = resend
        ? cur.blocks.map((b) => (b === echoBlock ? { ...echoBlock, failed: resend } : b))
        : cur.blocks;
      return {
        error: msg,
        threads: {
          ...s.threads,
          [key]: {
            ...cur,
            loaded: true,
            blocks: [...blocks, { kind: "status-line", text: `Send failed: ${msg}`, tone: "error" }],
          },
        },
      };
    });
    // The return value keeps its original meaning: null when the session was
    // never created (the caller treats that as "nothing to switch to").
    return target ?? get().currentId;
  } finally {
    // Clear the lock under its CURRENT key (`lockKey` follows the draft→session
    // graft, so this never leaks a stale DRAFT_KEY lock).
    set((s) => {
      const sendingSessions = { ...s.sendingSessions };
      delete sendingSessions[lockKey];
      return { sendingSessions, sending: Object.keys(sendingSessions).length > 0 };
    });
  }
}

/** Take `sid` and its coalesced changed-file scope out of the review queue. */
function dequeueReview(sid: string): string[] | null {
  const at = reviewQueue.indexOf(sid);
  if (at < 0) return null;
  reviewQueue.splice(at, 1);
  return takePaths(queuedReviewPaths, sid);
}

function reviewFence(review: ReviewerBlock): string {
  return `\`\`\`review\n${JSON.stringify({ findings: review.findings, note: review.note })}\n\`\`\``;
}

function backgroundReviewPartId(reviewSid: string): string {
  const time = (BigInt(Date.now()) * 0x1000n).toString(16).padStart(12, "0").slice(-12);
  const suffix = reviewSid.replace(/[^A-Za-z0-9]/g, "").slice(-14).padStart(14, "0");
  return `prt_${time}${suffix}`;
}

/** Move one hidden review's structured result onto its parent checkpoint. The
 *  synthetic part persists with the parent but starts no model turn, so it is
 *  visible after reload and becomes context for the parent's next turn. */
function finishAutoReview(
  set: StoreSet,
  get: StoreGet,
  reviewSid: string,
  completed: boolean,
): boolean {
  const job = backgroundReviewJobs.get(reviewSid);
  if (!job) return false;
  backgroundReviewJobs.delete(reviewSid);
  remember(retiredBackgroundReviews, reviewSid);
  if (reviewInFlight === job.parentId) reviewInFlight = null;

  const cancelled = cancelledBackgroundReviews.delete(reviewSid);
  const blocks = get().threads[reviewSid]?.blocks ?? [];
  const emitted = [...blocks].reverse().find((block): block is ReviewerBlock => block.kind === "reviewer");
  const result = cancelled
    ? null
    : emitted ?? {
        kind: "reviewer" as const,
        findings: [],
        note: completed
          ? "Background review finished without a structured result."
          : "Background review could not complete; no findings were recorded.",
      };
  const partId = backgroundReviewPartId(reviewSid);
  if (result) remember(backgroundReviewResultParts, `${job.parentId}:${partId}`);

  set((s) => {
    const backgroundReviews = { ...s.backgroundReviews };
    delete backgroundReviews[job.parentId];
    const sessionParents = { ...s.sessionParents };
    delete sessionParents[reviewSid];
    const threads = { ...s.threads };
    delete threads[reviewSid];
    const runningSessions = { ...s.runningSessions };
    const stepCounts = { ...s.stepCounts };
    const retryNotices = { ...s.retryNotices };
    const shellTurns = { ...s.shellTurns };
    delete runningSessions[reviewSid];
    delete stepCounts[reviewSid];
    delete retryNotices[reviewSid];
    delete shellTurns[reviewSid];
    if (result) {
      const parent = threads[job.parentId] ?? emptyThread();
      const blocks = [...parent.blocks];
      let insertAt = blocks.length;
      if (job.checkpointUserMessageId) {
        const checkpointUserAt = blocks.findIndex(
          (block) =>
            block.kind === "user" && block.messageID === job.checkpointUserMessageId,
        );
        if (checkpointUserAt >= 0) {
          const nextUserAt = blocks.findIndex(
            (block, index) => index > checkpointUserAt && block.kind === "user",
          );
          if (nextUserAt >= 0) insertAt = nextUserAt;
        }
      }
      blocks.splice(insertAt, 0, result);
      const index = Object.fromEntries(
        Object.entries(parent.index).map(([key, value]) => [
          key,
          value >= insertAt ? value + 1 : value,
        ]),
      );
      index[`review:${partId}`] = insertAt;
      threads[job.parentId] = {
        ...parent,
        blocks,
        index,
        loaded: true,
      };
    }
    return {
      backgroundReviews,
      sessionParents,
      threads,
      runningSessions,
      stepCounts,
      retryNotices,
      shellTurns,
      questions: s.questions.filter((question) => question.sessionId !== reviewSid),
      permissions: s.permissions.filter((permission) => permission.sessionId !== reviewSid),
      sessions: s.sessions.filter((session) => session.id !== reviewSid),
    };
  });

  if (result) {
    void job.runtime
      .appendTextPart(job.parentId, job.checkpointMessageId, reviewFence(result), partId)
      .catch((err) =>
        logDebug(
          `auto-review result not persisted: ${err instanceof Error ? err.message : String(err)}`,
        ),
      );
  }
  drainReviewQueue(set, get);
  return true;
}

/** Release a review that was cancelled while its hidden fork was still being
 * prepared. A later queued review may start only if auto-review is still on. */
function releaseAutoReviewReservation(set: StoreSet, get: StoreGet, sid: string): void {
  if (reviewInFlight === sid) reviewInFlight = null;
  set((s) => {
    const backgroundReviews = { ...s.backgroundReviews };
    delete backgroundReviews[sid];
    return { backgroundReviews };
  });
  drainReviewQueue(set, get);
}

/** Run the reviewer in a hidden fork of the completed parent checkpoint. The
 *  parent remains idle and usable while this independent session streams. */
async function startAutoReview(
  set: StoreSet,
  get: StoreGet,
  sid: string,
  paths: string[],
): Promise<void> {
  const runtime = clientForSession(get, sid);
  if (!runtime) {
    drainReviewQueue(set, get);
    return;
  }
  reviewInFlight = sid;
  set((s) => ({
    backgroundReviews: { ...s.backgroundReviews, [sid]: "running" },
  }));
  let reviewSid: string | null = null;
  try {
    const messages = await runtime.getMessages(sid);
    let checkpointAt = -1;
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i]?.role === "assistant" && messages[i]?.id) {
        checkpointAt = i;
        break;
      }
    }
    const checkpoint = checkpointAt >= 0 ? messages[checkpointAt]?.id : undefined;
    if (!checkpoint) throw new Error("The completed checkpoint has no assistant message id");
    // Fork's boundary is exclusive. A newer user message may already exist if
    // the foreground continued immediately; stop before it so the completed
    // assistant checkpoint is included and the newer turn is not.
    const boundary = messages.slice(checkpointAt + 1).find((message) => !!message.id)?.id;
    let checkpointUserMessageId: string | undefined;
    for (let i = checkpointAt - 1; i >= 0; i--) {
      if (messages[i]?.role === "user" && messages[i]?.id) {
        checkpointUserMessageId = messages[i]!.id;
        break;
      }
    }
    if (!get().autoReview || reviewInFlight !== sid) {
      releaseAutoReviewReservation(set, get, sid);
      return;
    }

    // Forking gives the reviewer the completed plan, prompts and response while
    // keeping its reasoning/tools out of the foreground transcript.
    reviewSid = await runtime.forkSession(sid, boundary);
    if (!get().autoReview || reviewInFlight !== sid) {
      void runtime.abortSession(reviewSid).catch(() => {});
      releaseAutoReviewReservation(set, get, sid);
      return;
    }
    backgroundReviewJobs.set(reviewSid, {
      parentId: sid,
      checkpointMessageId: checkpoint,
      checkpointUserMessageId,
      runtime,
      paths,
    });
    const parent = get().sessions.find((session) => session.id === sid);
    set((s) => ({
      sessionParents: { ...s.sessionParents, [reviewSid!]: sid },
      sessions: s.sessions.some((session) => session.id === reviewSid)
        ? s.sessions
        : [
            ...s.sessions,
            {
              id: reviewSid!,
              title: "Background review",
              parentId: sid,
              directory: parent?.directory,
              created: Date.now(),
              updated: Date.now(),
            },
          ],
    }));
    void runtime.renameSession(reviewSid, "Background review").catch(() => {});
    await runtime.setSessionArchived(reviewSid, true).catch((err) =>
      logDebug(
        `auto-review child not archived: ${err instanceof Error ? err.message : String(err)}`,
      ),
    );
    // No model or effort is passed on purpose: the reviewer's own model and
    // reasoning effort come from its per-agent config (#71), and an explicit
    // per-turn model would override exactly that setting.
    await runtime.sendPrompt(reviewSid, autoReviewPrompt(paths), REVIEWER_AGENT);
    void logDebug(`auto-review ${reviewSid} → ${sid}`);
  } catch (err) {
    void logDebug(`auto-review failed: ${err instanceof Error ? err.message : String(err)}`);
    if (reviewSid && finishAutoReview(set, get, reviewSid, false)) return;
    if (reviewInFlight === sid) reviewInFlight = null;
    set((s) => {
      const backgroundReviews = { ...s.backgroundReviews };
      delete backgroundReviews[sid];
      return { backgroundReviews };
    });
    drainReviewQueue(set, get);
  }
}

/** Start the next waiting review, if the single slot is free. */
function drainReviewQueue(set: StoreSet, get: StoreGet): void {
  if (!get().autoReview) {
    const queued = reviewQueue.splice(0);
    queuedReviewPaths.clear();
    if (queued.length > 0) {
      set((s) => {
        const backgroundReviews = { ...s.backgroundReviews };
        for (const sid of queued) delete backgroundReviews[sid];
        return { backgroundReviews };
      });
    }
    return;
  }
  if (reviewInFlight) return;
  const next = reviewQueue.shift();
  if (next) void startAutoReview(set, get, next, takePaths(queuedReviewPaths, next));
}

/**
 * Auto-review bookkeeping for one `session.idle`. `reviewable` is false when the
 * turn ended in a user interrupt: there is nothing to review, but the slot still
 * has to be released if the interrupted turn WAS the review.
 */
/** Fire the optional turn-completion notification (Settings → turn notify).
 *  Called from onTurnIdle BEFORE its early returns, so it also fires for
 *  users whose turn goes down the auto-review path. Distinguishes the three
 *  outcomes via the markers the event handler keeps: interruptedSessions
 *  (user Stop) and erroredSessions (a real provider/runtime error).
 *
 *  Desktop only — the notification plugin falls back to the browser
 *  Notification API in a plain browser, so the isTauri gate keeps the
 *  desktop-only contract in code, not just behind the hidden Settings row
 *  (the gateway web client and `pnpm dev` have no native notifications).
 *
 *  At most ONE notification per settled turn: a session error is followed by
 *  its own session.idle, and a user abort streams several trailing idles, so
 *  onTurnIdle — and this — runs once per trailing event. The
 *  notifiedSettledSessions guard is checked and armed here, so whichever
 *  trailing event lands first wins and the rest stay silent.
 *
 *  Deliberately silent for: background reviews (a second hidden turn the user
 *  did not send — notifying on those would be noise), and subagent turns
 *  (their settlement is part of the parent turn the user is watching). */
function notifyTurnSettled(get: StoreGet, sid: string): void {
  if (!isTauri) return;
  if (!get().turnNotify) return;
  if (get().backgroundReviews[sid] === "running" || get().backgroundReviews[sid] === "queued") return;
  if (get().sessionParents[sid]) return;
  if (notifiedSettledSessions.has(sid)) return;
  const title = interruptedSessions.has(sid)
    ? i18n.t("pages:notify.interruptedTitle")
    : erroredSessions.has(sid)
      ? i18n.t("pages:notify.failedTitle")
      : i18n.t("pages:notify.completeTitle");
  remember(notifiedSettledSessions, sid);
  void notifyTurnComplete({ title, body: sessionTitleFor(get, sid) });
}

/** The session's own title for a notification body, falling back to its id. */
function sessionTitleFor(get: StoreGet, sid: string): string {
  return get().sessions.find((s) => s.id === sid)?.title || sid;
}

function onTurnIdle(set: StoreSet, get: StoreGet, sid: string, reviewable: boolean): void {
  // Before any of the early returns below. A turn settling is exactly when the
  // mirror is worth refreshing, and both of those returns are ordinary paths —
  // with auto-review on, the normal turn takes one of them, so scheduling at
  // the end of this function meant sync never ran for those users at all.
  scheduleConversationSync(get);
  notifyTurnSettled(get, sid);
  // The turn is over — the stall guard's silence clock and repetition counter
  // have nothing left to watch, and a standing warning is stale.
  stallTurnSettled(sid);
  if (finishAutoReview(set, get, sid, reviewable)) return;
  // This turn's own changes are settled either way, so clear them. A review the
  // session was already OWED is different: the files that earned it are on disk
  // whether or not this turn touched anything, so its queue entry is consumed
  // only on an idle that can actually act on it — otherwise an interrupted or
  // errored turn silently cancels a review earned by an earlier one.
  const dirty = dirtyTurns.delete(sid);
  const paths = takePaths(dirtyTurnPaths, sid);
  // Both are consumed, never one or the other: `dirty || dequeueReview(sid)`
  // short-circuits, so a session that was dirty AND already owed a review kept
  // its queue entry — and the moment that review ended early (interrupted, or
  // dead server-side) the drain turned the leftover into a second paid review of
  // the same state.
  const owed = reviewable ? dequeueReview(sid) : null;
  const changedFiles = reviewable && (dirty || owed !== null);
  const scope = [...new Set([...paths, ...(owed ?? [])])];
  const s = get();
  if (
    reviewable &&
    // The reviewer is an OpenCode agent working in a fork; an ACP agent's
    // conversation has neither.
    !s.acpSessions[sid] &&
    shouldAutoReview({
      enabled: s.autoReview,
      changedFiles,
      wasReview: false,
      isSubagent: !!s.sessionParents[sid],
      hasReviewer: s.agents.some((a) => a.name === REVIEWER_AGENT),
    })
  ) {
    // The queue is the SET of sessions owed a review, so an id already waiting
    // must not be added twice: each duplicate survives the drain that started
    // its review and becomes a second, redundant paid review of the same state.
    if (reviewInFlight) {
      if (!reviewQueue.includes(sid)) reviewQueue.push(sid);
      mergePaths(queuedReviewPaths, sid, scope);
      set((state) => ({
        backgroundReviews: state.backgroundReviews[sid]
          ? state.backgroundReviews
          : { ...state.backgroundReviews, [sid]: "queued" },
      }));
    } else void startAutoReview(set, get, sid, scope);
    return;
  }
}

/** Mirror conversations out once a turn has settled (#124). Debounced and
 *  fire-and-forget: sync is a background convenience, so it must never delay a
 *  turn, and a failure belongs in the Settings card rather than over the
 *  conversation the user is reading. A no-op until a folder is chosen. */
let syncTimer: ReturnType<typeof setTimeout> | null = null;
function scheduleConversationSync(get: StoreGet): void {
  if (!syncDir()) return;
  if (syncTimer) clearTimeout(syncTimer);
  // A burst of turns (subagents settling one after another) is one pass, not
  // one per session: each pass spawns a process per changed conversation.
  syncTimer = setTimeout(() => {
    syncTimer = null;
    void runSync(get().sessions.map((s) => ({ id: s.id, updated: s.updated }))).catch(() => {});
  }, 4_000);
}

/** Shared core of the two destructive "go back to a past message" actions
 *  (edit-and-resend, and plain revert): stop any running turn, revert the
 *  session to `messageID` — OpenCode drops it and every later message and rolls
 *  back the files those turns changed — then mirror that truncation in the
 *  local thread. Returns whether the revert succeeded. OpenCode rejects a
 *  revert on a busy session, so the abort's trailing session.idle is given a
 *  few short retries to land first. */
async function revertToMessage(
  set: StoreSet,
  get: StoreGet,
  messageID: string,
  sessionId?: string,
): Promise<boolean> {
  const sid = sessionId ?? get().currentId;
  if (!sid) return false;
  const c = clientForSession(get, sid);
  if (!c) return false;
  if (get().runningSessions[sid]) await get().interrupt(sid);
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      await c.revert(sid, messageID);
      break;
    } catch (e) {
      if (attempt === 4) {
        set({ error: e instanceof Error ? e.message : "Failed to revert the message." });
        return false;
      }
      await sleep(200);
    }
  }
  set((s) => {
    const cur = s.threads[sid];
    if (!cur) return {};
    const idx = cur.blocks.findIndex((b) => b.kind === "user" && b.messageID === messageID);
    if (idx < 0) return {};
    return { threads: { ...s.threads, [sid]: { ...cur, blocks: cur.blocks.slice(0, idx) } } };
  });
  return true;
}

/** The repair offer for a history the model refused (#114): the earliest part
 *  that would fail validation, and the message to roll back to. A scan that
 *  recognizes nothing still produces a block — saying "we could not identify
 *  which message" is the honest answer, and silence would read as the app
 *  having nothing to say. */
function historyRepairBlock(messages: HistoryMessage[]): ThreadBlock {
  const [defect] = findHistoryDefects(messages);
  const target = defect ? repairTarget(messages, defect) : undefined;
  return {
    kind: "history-repair",
    ...(defect ? { reason: defect.reason } : {}),
    ...(defect?.tool ? { tool: defect.tool } : {}),
    ...(target
      ? { target: { messageID: target.messageID, text: target.text }, drops: target.drops }
      : {}),
  };
}

/** A live turn was rejected because the stored history is no longer a valid
 *  message list. Read that history back and append the repair offer under the
 *  error line already on screen — the diagnosis needs a round trip, and the
 *  failure must be reported the instant it happens rather than when a fetch
 *  finishes. (A reopened session takes the `historyToThread` path instead,
 *  which already holds the messages.) */
async function diagnoseMalformedHistory(set: StoreSet, get: StoreGet, sid: string): Promise<void> {
  const c = clientForSession(get, sid);
  if (!c) return;
  let messages: HistoryMessage[];
  try {
    messages = await c.getMessages(sid);
  } catch {
    // The runtime is unreachable; the error line already said what failed, and
    // a second failure notice here would only add noise.
    return;
  }
  const block = historyRepairBlock(messages);
  set((s) => {
    const cur = s.threads[sid];
    if (!cur) return {};
    // The turn may have been repaired, reverted or superseded while the history
    // was in flight; only offer a repair on a thread that still ends in the
    // failure this was called for.
    const last = cur.blocks[cur.blocks.length - 1];
    if (last?.kind !== "status-line" || last.tone !== "error") return {};
    // Retrying fails identically, so a second failure must not stack a second
    // card: drop any earlier offer and keep this one, beside the newest error.
    const blocks = cur.blocks.filter((b) => b.kind !== "history-repair");
    return { threads: { ...s.threads, [sid]: { ...cur, blocks: [...blocks, block] } } };
  });
}

/** The live OpenCode client (Settings talks to the runtime's config API directly). */
export function getClient(): OpenCodeClient | null {
  return opencodeClient;
}

/** A session's goal (/goal), as the session header shows it. */
export interface GoalState {
  objective: string;
  status: GoalInfo["status"];
  /** Continuations sent since the goal was set or last resumed. */
  rounds: number;
  /** Why it last changed: the reviewer's verdict, or what paused it. */
  reason?: string;
}

/** The OpenCode client that answers for this session, if it is OpenCode's. */
function goalClient(sessionId: string): OpenCodeClient | null {
  const c = clientForSession(useRuntimeStore.getState, sessionId);
  return c instanceof OpenCodeClient ? c : null;
}

function toGoalState(goal: GoalInfo | null): GoalState | null {
  return goal
    ? { objective: goal.objective, status: goal.status, rounds: goal.rounds, ...(goal.reason ? { reason: goal.reason } : {}) }
    : null;
}

/** The session's goal, or null when it has none (or its runtime has no goal
 *  mode). A status read: it costs no model turn. */
export async function goalState(sessionId: string): Promise<GoalState | null> {
  try {
    return toGoalState((await goalClient(sessionId)?.getGoal(sessionId)) ?? null);
  } catch {
    return null;
  }
}

/** Pause, resume or clear the session's goal. Resume sends the goal's own
 *  continuation turn — the app adds none. */
export async function goalUpdate(sessionId: string, action: "pause" | "resume" | "clear"): Promise<GoalState | null> {
  const c = goalClient(sessionId);
  if (!c) return null;
  return toGoalState(await c.updateGoal(sessionId, action));
}

/** The reasoning variant to send with a turn: the user's pick, but only when the
 *  current default model actually exposes it. Variant vocabularies differ per
 *  model (OpenAI has "minimal", Anthropic has "max", many models have none), so
 *  switching to a model without the chosen level cleanly sends nothing and lets
 *  OpenCode apply that model's default effort. */
function variantExposed(
  providers: RuntimeState["providers"],
  model: string | null,
  variant: string | null | undefined,
): string | undefined {
  if (!variant || !model) return undefined;
  const i = model.indexOf("/");
  if (i <= 0) return undefined;
  const m = providers
    .find((p) => p.id === model.slice(0, i))
    ?.models.find((mm) => mm.id === model.slice(i + 1));
  return m?.variants?.includes(variant) ? variant : undefined;
}
/** OpenCode's primary agent when the composer is not in plan mode. */
export const PRIMARY_AGENT = "build";

/**
 * Which agent will actually run this pane's next turn, or null when the catalog
 * has no such agent (an older or custom sidecar). Null means nothing may be
 * inferred from a per-agent setting, so the caller keeps sending the model.
 */
export function agentForTurn(
  state: Pick<RuntimeState, "sessionAgents" | "agents">,
  key: string,
): string | null {
  const name = state.sessionAgents[key] === "plan" ? "plan" : PRIMARY_AGENT;
  return state.agents.some((a) => a.name === name) ? name : null;
}

/** The model + reasoning effort for a session's turn: its own per-pane override
 *  if set, else a configured agent model (#96), else the global default. */
function modelForSession(state: RuntimeState, key: string): { model: string | null; variant: string | undefined } {
  // An agent carrying its own configured model OWNS the turn: sending an
  // explicit per-turn model would override exactly that setting, which is why
  // the `build` row used to do nothing and Plan mode ignored its own model
  // (#96). Only a model picked in THIS conversation outranks it — the same rule
  // the background reviewer already relied on by passing no model at all.
  if (!state.sessionModels[key]) {
    const agent = agentForTurn(state, key);
    if (agent && state.agentModels[agent]) return { model: null, variant: undefined };
  }
  const model = state.sessionModels[key] ?? state.defaultModel;
  const variant = variantExposed(
    state.providers,
    model,
    state.sessionVariants[key] !== undefined ? state.sessionVariants[key] : state.reasoningVariant,
  );
  return { model, variant };
}

/** Which model string is in force for a pane, resolving a configured agent's
 *  own model rather than collapsing it to null.
 *
 *  Deliberately NOT `modelForSession` — that returns `model: null` when a
 *  configured agent owns the model, which is the right thing to SEND and the
 *  wrong thing to ask questions ABOUT the model with. Callers here are naming
 *  the model to the user or looking its window up, never sending it.
 *
 *  `key` is null on a pane with no session yet, where the global default is the
 *  honest answer: that is what its first turn will use. */
function modelInForce(state: RuntimeState, key: string | null): string | null {
  if (!key) return state.defaultModel;
  const agent = agentForTurn(state, key);
  return (
    state.sessionModels[key] ?? (agent ? state.agentModels[agent] : undefined) ?? state.defaultModel
  );
}

/** Context window of the model a session's next turn will actually use, or 0
 *  when nothing knows it. 0 means unknown (see `ProviderModelInfo.contextLimit`);
 *  callers show tokens without a percentage rather than inventing a limit. */
export function contextLimitFor(state: RuntimeState, key: string): number {
  const model = modelInForce(state, key);
  if (!model) return 0;
  const i = model.indexOf("/");
  if (i <= 0) return 0;
  const [providerId, modelId] = [model.slice(0, i), model.slice(i + 1)];
  const found = state.providers
    .find((p) => p.id === providerId)
    ?.models.find((m) => m.id === modelId);
  return found?.contextLimit ?? 0;
}

export const useRuntimeStore = create<RuntimeState>((set, get) => ({
  // The shell dials the runtime the moment it mounts, so on a real launch
  // "connecting" is already true at the first frame — starting at "offline"
  // flashed the "no runtime, run opencode serve" card for as long as the
  // sidecar took to spawn, every time the app was opened. Plain browser dev
  // (no Tauri, no gateway) has nothing to dial and keeps that card.
  status: isTauri || isGatewayWeb ? "connecting" : "offline",
  historyUpgrade: null,
  serverUrl: initialUrl(),
  acpSessions: loadAcpSessions(),
  draftRuntimes: {},
  setDraftRuntime: (draftKey, agentId) =>
    set((s) => {
      // Picks belong to the agent they were made for.
      const draftAcpPicks = { ...s.draftAcpPicks };
      delete draftAcpPicks[draftKey];
      // `undefined` clears the entry so the draft follows the live default
      // agent and its current account (Settings → Agents).
      if (agentId === undefined) {
        const draftRuntimes = { ...s.draftRuntimes };
        delete draftRuntimes[draftKey];
        return { draftRuntimes, draftAcpPicks };
      }
      return { draftRuntimes: { ...s.draftRuntimes, [draftKey]: agentId }, draftAcpPicks };
    }),
  acpAgentOptions: loadAcpAgentOptions(),
  acpAgentCommands: loadAcpAgentCommands(),
  acpOptionsProbe: {},
  fetchAcpAgentOptions: async (agentId) => {
    const s = get();
    if ((s.acpAgentOptions[agentId]?.length ?? 0) > 0 || s.acpOptionsProbe[agentId]?.status === "loading") return;
    const cwd = s.workspace;
    if (!cwd) return;
    const mark = (probe: AcpOptionsProbe | null) =>
      set((st) => {
        const acpOptionsProbe = { ...st.acpOptionsProbe };
        if (probe) acpOptionsProbe[agentId] = probe;
        else delete acpOptionsProbe[agentId];
        return { acpOptionsProbe };
      });
    mark({ status: "loading" });
    try {
      const rt = await startAcpRuntime(agentId, cwd);
      const options = await rt.probeConfigOptions(cwd);
      rememberAgentOptions(set, get, agentId, options);
      mark(options.length > 0 ? null : { status: "empty" });
    } catch (err) {
      mark({ status: "error", error: err instanceof Error ? err.message : String(err) });
    }
  },
  draftAcpPicks: {},
  setDraftAcpOption: (draftKey, configId, value) =>
    set((s) => ({
      draftAcpPicks: {
        ...s.draftAcpPicks,
        [draftKey]: { ...s.draftAcpPicks[draftKey], [configId]: value },
      },
    })),
  // A saved default naming an agent no longer configured is OpenCode.
  defaultRuntime: activeAcpAgent()?.id ?? null,
  setDefaultRuntime: (agentId) => {
    setActiveAcpAgentId(agentId);
    set({ defaultRuntime: agentId });
  },
  adoptAcpSession: async (agentId, sessionId, directory) => {
    // The folder matters beyond grouping: Claude Code files a session under the
    // folder it ran in, and resuming it from any other folder finds nothing.
    // The shell may have moved since the agent started, so ask the agent.
    const rt = await startAcpRuntime(agentId, directory);
    const listed = (await rt.listSessions().catch(() => [])).find((m) => m.id === sessionId);
    const record: AcpSessionRecord = {
      agentId,
      title: listed?.title || get().acpSessions[sessionId]?.title || "Session",
      directory: listed?.directory || directory,
      updated: listed?.updated ?? Date.now(),
    };
    const row: SessionMeta = { id: sessionId, title: record.title, directory: record.directory, updated: record.updated };
    set((s) => ({
      acpSessions: { ...s.acpSessions, [sessionId]: record },
      sessions: [...s.sessions.filter((m) => m.id !== sessionId), row],
    }));
    saveAcpSessions(get().acpSessions);
  },
  releaseAcpSession: async (sessionId) => {
    const rt = acpRuntimeOf(get, sessionId);
    if (rt) await rt.closeSession(sessionId);
    set((s) => {
      const runningSessions = { ...s.runningSessions };
      delete runningSessions[sessionId];
      const threads = { ...s.threads };
      // Reloaded on return: the terminal will have added to it.
      delete threads[sessionId];
      return { runningSessions, threads };
    });
  },
  acpConfigOptions: {},
  setAcpConfigOption: async (sessionId, configId, value) => {
    const rt = acpRuntimeOf(get, sessionId);
    if (!rt) return;
    try {
      const options = await rt.setConfigOption(sessionId, configId, value);
      set((s) => ({ acpConfigOptions: { ...s.acpConfigOptions, [sessionId]: options } }));
      rememberAgentOptions(set, get, get().acpSessions[sessionId]?.agentId, options);
    } catch (err) {
      set({ error: err instanceof Error ? err.message : String(err) });
    }
  },
  sessions: [],
  currentId: null,
  threads: {},
  skills: [],
  agents: [],
  agentModels: {},
  agentVariants: {},
  commands: [],
  defaultModel: null,
  providers: [],
  reasoningVariant: initialReasoningVariant(),
  setReasoningVariant: (variant) => {
    if (typeof window !== "undefined") {
      if (variant) window.localStorage.setItem(REASONING_KEY, variant);
      else window.localStorage.removeItem(REASONING_KEY);
    }
    set({ reasoningVariant: variant });
  },
  autoReview: initialAutoReview(),
  setAutoReview: (enabled) => {
    if (typeof window !== "undefined") {
      if (enabled) window.localStorage.setItem(AUTO_REVIEW_KEY, "1");
      else window.localStorage.removeItem(AUTO_REVIEW_KEY);
    }
    set({ autoReview: enabled });
    if (!enabled) {
      // "Off" is immediate: discard work that has not started and abort the
      // one hidden reviewer that may currently hold the global slot.
      const pending = new Set([...reviewQueue, ...Object.keys(get().backgroundReviews)]);
      for (const sid of pending) get().cancelAutoReview(sid);
      drainReviewQueue(set, get);
    }
  },
  backgroundReviews: {},
  turnNotify: initialTurnNotify(),
  setTurnNotify: (enabled) => {
    if (typeof window !== "undefined") {
      if (enabled) window.localStorage.setItem(TURN_NOTIFY_KEY, "1");
      else window.localStorage.removeItem(TURN_NOTIFY_KEY);
    }
    set({ turnNotify: enabled });
  },
  stallGuard: initialStallGuardConfig(),
  setStallGuard: (patch) => {
    // Clamp here as well as in the UI: a hostile or buggy caller must not be
    // able to store a threshold that breaks the feature (0 → warn instantly,
    // negative → nonsense, huge → never warn).
    const merged = { ...get().stallGuard, ...patch };
    const next: StallGuardConfig = {
      ...merged,
      silenceMinutes:
        typeof merged.silenceMinutes === "number" &&
        Number.isFinite(merged.silenceMinutes)
          ? Math.max(1, Math.min(1440, Math.round(merged.silenceMinutes)))
          : get().stallGuard.silenceMinutes,
      repeatThreshold:
        typeof merged.repeatThreshold === "number" &&
        Number.isFinite(merged.repeatThreshold)
          ? Math.max(2, Math.min(100, Math.round(merged.repeatThreshold)))
          : get().stallGuard.repeatThreshold,
    };
    persistStallGuardConfig(next);
    set({ stallGuard: next });
    // Turning the guard off (or changing its thresholds) retires any standing
    // warnings: a line that no longer matches the user's settings is stale.
    if (!next.enabled) clearStallWarnings();
    // Channel A's silence clock follows the config: armed when a turn is
    // running and silence-watching is on, stopped when either ends.
    if (next.enabled && next.channelAEnabled) ensureStallTimer();
    else maybeStopStallTimer();
  },
  stallAction: (sid, key, action) => handleStallAction(sid, key, action),
  cancelAutoReview: (sessionId) => {
    const queuedAt = reviewQueue.indexOf(sessionId);
    if (queuedAt >= 0) reviewQueue.splice(queuedAt, 1);
    queuedReviewPaths.delete(sessionId);
    const active = [...backgroundReviewJobs.entries()].find(
      ([, job]) => job.parentId === sessionId,
    );
    if (active) {
      const [reviewSid, job] = active;
      cancelledBackgroundReviews.add(reviewSid);
      void job.runtime.abortSession(reviewSid).then(
        () => finishAutoReview(set, get, reviewSid, false),
        () => finishAutoReview(set, get, reviewSid, false),
      );
    } else if (reviewInFlight === sessionId) {
      // The fork is still being created. Clearing the reservation makes
      // startAutoReview abort it as soon as the id arrives.
      reviewInFlight = null;
      drainReviewQueue(set, get);
    }
    set((s) => {
      const backgroundReviews = { ...s.backgroundReviews };
      delete backgroundReviews[sessionId];
      return { backgroundReviews };
    });
  },
  modelSwitchError: null,
  modelSwitching: false,
  approvalMode: "approve",
  tools: [],
  hiddenExamples: initialHidden(),
  error: null,
  questions: [],
  permissions: [],
  sessionParents: {},
  panes: {},
  sessionAgents: {},
  sessionModels: loadRecord<string>(SESSION_MODELS_KEY),
  sessionVariants: loadRecord<string | null>(SESSION_VARIANTS_KEY),
  clearedFrom: loadRecord<string>(CLEARED_FROM_KEY),
  setSessionModel: (sessionId, model) =>
    set((s) => {
      const sessionModels = { ...s.sessionModels, [sessionId]: model };
      saveRecord(SESSION_MODELS_KEY, sessionModels);
      return { sessionModels };
    }),
  clearSessionModel: (sessionId) =>
    set((s) => {
      if (!(sessionId in s.sessionModels)) return {};
      const sessionModels = { ...s.sessionModels };
      delete sessionModels[sessionId];
      saveRecord(SESSION_MODELS_KEY, sessionModels);
      // The effort was picked FOR that model, so it goes with it.
      const sessionVariants = { ...s.sessionVariants };
      delete sessionVariants[sessionId];
      saveRecord(SESSION_VARIANTS_KEY, sessionVariants);
      return { sessionModels, sessionVariants };
    }),
  setSessionVariant: (sessionId, variant) =>
    set((s) => {
      const sessionVariants = { ...s.sessionVariants, [sessionId]: variant };
      saveRecord(SESSION_VARIANTS_KEY, sessionVariants);
      return { sessionVariants };
    }),
  setAgentMode: (mode, sessionId) =>
    set((s) => ({ sessionAgents: { ...s.sessionAgents, [sessionId ?? s.currentId ?? DRAFT_KEY]: mode } })),
  projects: [],
  projectsLoaded: false,
  workspace: null,
  webWorkspace: null,
  webReadOnly: false,
  webTerminal: false,
  webAcp: false,
  webUser: null,
  draftWorkspaces: {},
  movingSessions: {},
  switching: false,
  sending: false,
  sendingSessions: {},
  runningSessions: {},
  queuedPrompts: {},
  enqueuePrompt: (sessionId, text, attachments) =>
    set((s) => ({
      queuedPrompts: {
        ...s.queuedPrompts,
        [sessionId]: [
          ...(s.queuedPrompts[sessionId] ?? []),
          // A counter, not crypto.randomUUID: that is missing on a plain-http
          // page, and the web client is opened over http from phones.
          { id: `q${++queueSeq}`, text, ...(attachments ? { attachments } : {}) },
        ],
      },
    })),
  editQueuedPrompt: (sessionId, id, text) =>
    set((s) => ({
      queuedPrompts: {
        ...s.queuedPrompts,
        [sessionId]: (s.queuedPrompts[sessionId] ?? []).map((q) => (q.id === id ? { ...q, text } : q)),
      },
    })),
  removeQueuedPrompt: (sessionId, id) =>
    set((s) => ({
      queuedPrompts: {
        ...s.queuedPrompts,
        [sessionId]: (s.queuedPrompts[sessionId] ?? []).filter((q) => q.id !== id),
      },
    })),
  sendQueuedPrompt: (sessionId, id) => {
    // A send already in flight for this session would make sendPrompt drop
    // this one silently (one send at a time per session) — so it stays queued.
    if (get().sendingSessions[sessionId]) return;
    const queue = get().queuedPrompts[sessionId] ?? [];
    // Already sent (the turn-end drain and a click can race) — never twice.
    const items = id === undefined ? queue : queue.filter((q) => q.id === id);
    if (items.length === 0) return;
    const sent = new Set(items.map((q) => q.id));
    set((s) => ({
      queuedPrompts: {
        ...s.queuedPrompts,
        [sessionId]: (s.queuedPrompts[sessionId] ?? []).filter((q) => !sent.has(q.id)),
      },
    }));
    const attachments = items.flatMap((q) => q.attachments ?? []);
    void get().sendPrompt(
      items.map((q) => q.text).join("\n\n"),
      sessionId,
      undefined,
      attachments.length > 0 ? attachments : undefined,
    );
  },
  stepCounts: {},
  shellTurns: {},
  retryNotices: {},
  compactingSessions: {},
  runtimeStartedAt: 0,

  // These write the CURRENT session's pane (DRAFT_KEY on a draft), keeping the
  // artifact inspector, the Files browser, and the Runs pane mutually exclusive
  // — one pane at a time.
  openArtifact: (artifact, sessionId) =>
    set((s) => ({
      panes: {
        ...s.panes,
        [sessionId ?? s.currentId ?? DRAFT_KEY]: {
          artifact,
          showFiles: false,
          showRuns: false,
          showAgents: false,
          showTrajectory: false,
        },
      },
    })),
  toggleArtifact: (artifact, sessionId) => {
    const s = get();
    const key = sessionId ?? s.currentId ?? DRAFT_KEY;
    // Same file already in the inspector ⇒ the click is asking to put it away.
    // Keyed on `path`, which is the file's identity here: `filename` repeats
    // across directories, and the block object itself is rebuilt on every
    // thread re-render so it can never be compared by reference.
    if (s.panes[key]?.artifact?.path === artifact.path) {
      s.closeArtifact(sessionId);
      return;
    }
    s.openArtifact(artifact, sessionId);
  },
  closeArtifact: (sessionId) =>
    set((s) => {
      const key = sessionId ?? s.currentId ?? DRAFT_KEY;
      const p = s.panes[key];
      return {
        panes: {
          ...s.panes,
          [key]: {
            artifact: null,
            showFiles: p?.showFiles ?? false,
            showRuns: p?.showRuns ?? false,
            showAgents: p?.showAgents ?? false,
            showTrajectory: p?.showTrajectory ?? false,
          },
        },
      };
    }),
  // The right pane holds ONE thing: opening any view closes the others.
  setShowFiles: (show, sessionId) => set((s) => showOnly(s, sessionId, "showFiles", show)),
  setShowRuns: (show, sessionId) => set((s) => showOnly(s, sessionId, "showRuns", show)),
  setShowAgents: (show, sessionId) => set((s) => showOnly(s, sessionId, "showAgents", show)),
  setShowTrajectory: (show, sessionId) => set((s) => showOnly(s, sessionId, "showTrajectory", show)),

  answerQuestion: async (requestId, answers) => {
    const q = get().questions.find((x) => x.requestId === requestId);
    if (!q) return;
    // Route to the client whose folder owns the asking session (a split pane in
    // another project has its own directory-scoped instance).
    const c = clientForSession(get, q.sessionId);
    if (!c) return;
    set((s) => ({ questions: s.questions.filter((x) => x.requestId !== requestId) }));
    try {
      await c.answerQuestion(requestId, answers);
    } catch (err) {
      set({ error: err instanceof Error ? err.message : String(err) });
    }
  },
  rejectQuestion: async (requestId) => {
    const q = get().questions.find((x) => x.requestId === requestId);
    if (!q) return;
    const c = clientForSession(get, q.sessionId);
    if (!c) return;
    set((s) => ({ questions: s.questions.filter((x) => x.requestId !== requestId) }));
    try {
      await c.rejectQuestion(requestId);
    } catch (err) {
      set({ error: err instanceof Error ? err.message : String(err) });
    }
  },
  replyPermission: async (requestId, reply) => {
    const p = get().permissions.find((x) => x.requestId === requestId);
    if (!p) return;
    const c = clientForSession(get, p.sessionId);
    if (!c) return;
    // Identical pending asks (same session, action and resources — e.g. three
    // parallel reads into one folder) are ONE question to the user: answer
    // them all with one click instead of re-asking for each tool call.
    const sig = (x: PermissionAskedEvent) =>
      `${x.sessionId}|${x.action}|${x.resources.join("|")}`;
    const batch = get().permissions.filter((x) => sig(x) === sig(p));
    set((s) => ({ permissions: s.permissions.filter((x) => sig(x) !== sig(p)) }));
    const results = await Promise.allSettled(
      batch.map((x) => c.replyPermission(x.requestId, reply)),
    );
    // A 404 means that request is already resolved — the turn moved on, or a
    // duplicate in this batch was answered by the same click. The user's answer
    // landed; reporting it as a failure just alarms them about nothing. Only a
    // real failure, and only if it is not merely a stale sibling, surfaces.
    const failed = results.find(
      (r) => r.status === "rejected" && !isApiStatus(r.reason, 404),
    ) as PromiseRejectedResult | undefined;
    if (failed) {
      const err = failed.reason;
      set({ error: err instanceof Error ? err.message : String(err) });
    }
  },

  setServerUrl: (serverUrl) => {
    if (typeof window !== "undefined") window.localStorage.setItem(URL_KEY, serverUrl);
    set({ serverUrl, modelSwitchError: null });
  },

  reloadRuntimeConfig: async (apply) => {
    set({ switching: true });
    try {
      await apply();
      await get().connectRetry();
      await get().loadCatalog();
    } finally {
      set({ switching: false });
    }
  },

  refreshAgentModels: async () => {
    // Desktop-only config (the helpers answer {} in the browser). Never worth
    // failing a connect over: an unreadable config just means "no overrides",
    // and the send then keeps passing an explicit model, which is the old
    // behavior rather than a broken one.
    try {
      const [agentModels, agentVariants] = await Promise.all([
        getAgentModels(),
        getAgentVariants(),
      ]);
      set({ agentModels, agentVariants });
    } catch {
      /* leave whatever we already had */
    }
  },

  loadCatalog: async () => {
    if (!client) return;
    const run = (async () => {
    void get().refreshAgentModels();
    try {
      const [firstSkills, agents, defaultModel, commands, providers] = await Promise.all([
        client.listSkills(),
        client.listAgents(),
        client.getDefaultModel().catch(() => null),
        client.listCommands().catch(() => []),
        // listProviders is OpenCodeClient-only (not on the AgentRuntime port);
        // opencodeClient is the same instance as `client`, set together.
        opencodeClient
          ? listProvidersWithAvailability(opencodeClient).catch(() => [])
          : Promise.resolve([]),
      ]);
      // A model switch in flight owns `defaultModel`: this read may predate
      // the switch's config write, and applying it would visibly revert the
      // just-selected model.
      set(
        get().switching
          ? { agents, commands, providers }
          : { agents, defaultModel, commands, providers },
      );
      // Self-heal a dangling default model. It can go stale out-of-band — its
      // provider removed, its id renamed, or the config edited outside the app
      // — and then every send fails with "model not found". Settings only
      // re-points it after a provider action, which never runs while the user
      // is just chatting, so heal it here (loadCatalog runs on every connect).
      // Skip while switching (a switch owns the model); an empty providers list
      // (transient read failure) yields no fallback, so it stays untouched. Also
      // skip a model the user just deliberately switched to (within the grace
      // window): right after a switch the reconnecting instance's provider list
      // can be incomplete, and reverting on that transient reads the user's own
      // switch as "dangling" and points it back at an old model (#37).
      const justSwitched =
        defaultModel === lastSwitchModel && Date.now() - lastSwitchAt < SWITCH_HEAL_GRACE_MS;
      if (!get().switching && !justSwitched && defaultModel) {
        const next = fallbackDefaultModel(providers, defaultModel);
        if (next) {
          try {
            await get().setDefaultModel(next);
            toast.success(
              i18n.t("settings:toast.defaultModelReset", { old: defaultModel, model: next }),
            );
          } catch {
            // Leave it stale — the send-time error still guides to Settings.
          }
        }
      }
      let skills = firstSkills;
      // The first workspace-scoped /api/skill call triggers OpenCode's lazy
      // instance init and can answer before the scan finishes — poll briefly.
      for (let i = 0; skills.length === 0 && i < 4; i++) {
        await sleep(400);
        skills = await client.listSkills();
      }
      set({ skills });
    } catch {
      /* ignore transient failures */
    }
    })();
    catalogInFlight = run;
    try {
      await run;
    } finally {
      if (catalogInFlight === run) catalogInFlight = null;
    }
  },

  detectTools: async () => {
    try {
      set({ tools: await probeTools() });
    } catch {
      /* ignore */
    }
  },

  setApprovalMode: async (mode) => {
    // A deliberate restart, like switchWorkspace: `switching` keeps the UI
    // rendering as connected — no status flip, no page flash.
    set({ switching: true });
    try {
      await persistApprovalMode(mode); // writes the config; restarts the sidecar
      set({ approvalMode: mode });
      await get().connectRetry();
    } finally {
      set({ switching: false });
    }
  },

  setProxySetting: async (mode, url, bypass) => {
    // Same masked restart as setApprovalMode: the proxy env applies at spawn.
    set({ switching: true });
    try {
      await persistProxySetting(mode, url, bypass); // persists; restarts the sidecar
      await get().connectRetry();
    } finally {
      set({ switching: false });
    }
  },

  setDefaultModel: async (model) => {
    if (!client) throw new Error("Not connected to the OpenCode runtime.");
    // #37 diagnostics: record what we ask for so a repro (e.g. switching after a
    // plan's quota runs out) shows the exact target model.
    void logDebug(`[provider] setDefaultModel → ${model}`);
    // Mark this as a deliberate switch so the reconnect's self-heal (loadCatalog)
    // won't revert it against a still-warming provider list (#37).
    lastSwitchModel = model;
    lastSwitchAt = Date.now();
    set({ modelSwitching: true });
    // Applying the model PATCHes OpenCode's global config, which closes the
    // event stream server-side. EventSource's own reconnect does not reliably
    // recover from that — it strands the app in "connecting"/disconnected until
    // a manual Connect. So do a deliberate masked reconnect (a fresh stream,
    // exactly what the manual Connect did): `switching` keeps the UI connected,
    // so switching models never flips the status or blocks the composer.
    set({ switching: true });
    try {
      await client.setDefaultModel(model);
      set({ defaultModel: model });
      if (!(await get().connectRetry())) {
        throw new Error(
          get().error ?? "Runtime did not reconnect after setting the default model.",
        );
      }
      set({ modelSwitchError: null });
      // #37 diagnostics: confirm the switch actually persisted and which providers
      // the runtime now recognizes — pinpoints "switch doesn't take" / "provider
      // not recognized" vs. a stale config-vs-auth mismatch. Best-effort, never
      // fails the switch.
      try {
        const oc = opencodeClient;
        if (oc) {
          const [applied, provs] = await Promise.all([oc.getDefaultModel(), oc.listProviders()]);
          void logDebug(
            `[provider] applied=${applied ?? "null"} providers=[${provs.map((p) => p.id).join(",")}]`,
          );
        }
      } catch (e) {
        void logDebug(`[provider] post-switch probe failed: ${e instanceof Error ? e.message : String(e)}`);
      }
    } catch (err) {
      void logDebug(`[provider] setDefaultModel FAILED (${model}): ${err instanceof Error ? err.message : String(err)}`);
      set({ modelSwitchError: err instanceof Error ? err.message : String(err) });
      throw err;
    } finally {
      set({ switching: false, modelSwitching: false });
    }
  },

  connect: async (opts) => {
    const generation = ++connectGeneration;
    const attempt = async (): Promise<void> => {
      // This attempt failed. Inside a retry loop that is a step, not an outcome:
      // the message is kept for connectRetry to report if the window runs out,
      // and the UI stays on "connecting" instead of blinking the offline card.
      const failed = (msg: string) => {
        lastConnectError = msg;
        if (connectRetryDepth > 0) set({ status: "connecting" });
        else set({ error: msg, status: "error" });
      };
      // Quiet teardown of any previous connection: within a (re)connect the
      // status must never pass through "offline" — on first boot the retry loop
      // runs for minutes (macOS TCC) and each flip repaints the whole page.
      // ACP agents are not part of this connection: they run beside it, keep
      // their sessions across folder moves, and outlive every reconnect.
      teardownClient();
      let directory: string | null;
      let password: string | null;
      let baseUrl = get().serverUrl;
      // Artifact path resolutions are relative to the workspace folder, so a
      // connect that lands somewhere else must not reuse them (#92).
      const previousWorkspace = get().workspace;
      if (isGatewayWeb) {
        // Web client: same-origin gateway; the pasted token is the OpenCodeClient
        // password, and the workspace directory comes from /v1/whoami.
        baseUrl = gatewayOrigin();
        password = gatewayToken();
        directory = null;
        let readOnly = false;
        let terminal = false;
        let acp = false;
        let user: string | null = null;
        try {
          const r = await fetch(`${baseUrl}/v1/whoami`, {
            headers: password ? { Authorization: `Bearer ${password}` } : {},
          });
          if (r.ok) {
            const who = (await r.json()) as {
              directory?: string;
              mode?: string;
              terminal?: boolean;
              acp?: boolean;
              user?: string | null;
            };
            // The folder this browser opened, if any; otherwise the host's.
            directory = get().webWorkspace ?? who.directory ?? null;
            // A read-only token 403s every write — surface that in the UI
            // instead of letting "New session" / the composer fail opaquely.
            readOnly = who.mode === "read-only";
            terminal = who.terminal === true;
            acp = who.acp === true;
            user = who.user ?? null;
          }
        } catch {
          /* whoami is best-effort; the client still connects */
        }
        set({ serverUrl: baseUrl, workspace: directory, webReadOnly: readOnly, webTerminal: terminal, webAcp: acp, webUser: user });
        setSignedInAccount(user);
        // The agents this client may pick, as the desktop published them. Read
        // live at connect — a cached list would offer agents the desktop no
        // longer has — and cleared when the switch is off.
        if (acp) {
          try {
            const list = await fetch(`${baseUrl}/v1/acp/agents`, {
              headers: password ? { Authorization: `Bearer ${password}` } : {},
            });
            const payload = list.ok
              ? ((await list.json()) as {
                  agents?: Array<{ id?: unknown; name?: unknown }>;
                  defaults?: Partial<Record<string, unknown>>;
                })
              : {};
            setWebAcpAgents(payload.agents ?? []);
            // Before the first pick composes a draft id: a conversation
            // started here without an account pick runs as the desktop would.
            seedWebAccountDefaults(payload.defaults);
          } catch {
            setWebAcpAgents([]);
          }
        } else {
          setWebAcpAgents([]);
        }
        // An account's Screens live on the desktop, the same at every address;
        // the token shares the desktop window's own, live.
        void import("./layoutSync").then(({ adoptAccountLayout, mirrorDesktopLayout }) =>
          user ? adoptAccountLayout() : mirrorDesktopLayout(),
        );
      } else {
        // Scope skill discovery to the sidecar's workspace (null in browser dev).
        directory = await workspacePath();
        set({ workspace: directory, approvalMode: await getApprovalMode() });
        if (!samePath(previousWorkspace, directory)) clearResolvedPaths();
        // The bundled sidecar requires per-run Basic auth; browser dev (no Tauri)
        // gets null and connects to a user-run passwordless server.
        password = await runtimePassword();
      }
      // A newer connect started while this one was reading its settings: it owns
      // the connection now.
      if (generation !== connectGeneration) {
        void logDebug("connect superseded by a newer one");
        return latestConnect ?? undefined;
      }
      const c = new OpenCodeClient({
        baseUrl,
        directory: directory ?? undefined,
        password: password ?? undefined,
        eventStream,
        config: configStore(),
        onHistoryUpgrade: (historyUpgrade) => set({ historyUpgrade }),
      });
      opencodeClient = c;
      client = c;
      // Background streams reuse the same sidecar; the foreground now streams
      // this folder, so drop any background stream that was covering it (avoid a
      // double fold of the same events).
      streamBaseUrl = baseUrl;
      streamPassword = password ?? undefined;
      if (directory) removeStreamClient(directory);
      clientStatusUnsub = c.onStatus((status) => {
        const shown = visibleStatus(status);
        // Log what the runtime said AND what the UI was given, so a report of
        // "it flickered" can be read straight off the log.
        void logDebug(`status → ${status}${shown === status ? "" : ` (held as ${shown})`}`);
        if (status === "connecting" && get().status === "ready") {
          // Hold the flip for STATUS_BLIP_GRACE_MS: if the SDK's own reconnect
          // lands first ("ready" clears the timer), the UI never sees the blip.
          if (statusBlipTimer === null)
            statusBlipTimer = setTimeout(() => {
              statusBlipTimer = null;
              set({ status: "connecting" });
            }, STATUS_BLIP_GRACE_MS);
          return;
        }
        clearStatusBlip();
        set({ status: shown });
      });
      if (!sharedEventHandler)
        sharedEventHandler = (event) => {
        // text.updated fires per streamed token, and a running bash tool fires
        // per stdout write (tqdm redraws dozens of times a second) — logging
        // each one would flood debug.log with an IPC call per event.
        if (
          event.type !== "text.updated" &&
          event.type !== "reasoning.updated" &&
          event.type !== "session.compaction.progress" &&
          !(event.type === "tool.updated" && event.status === "running")
        )
          void logDebug(
            `event ← ${event.type}${"sessionId" in event ? " " + event.sessionId : ""}` +
              // An error's TEXT is the whole diagnostic value; logging only "error"
              // meant a real report ("Request blocked." on every retry) could not be
              // explained without reading the runtime's SQLite by hand. Redacted and
              // capped: a provider echoing a credential back must not land on disk.
              (event.type === "error" ? `: ${redactForLog(event.message)}` : ""),
          );
        if (
          "sessionId" in event &&
          event.sessionId &&
          retiredBackgroundReviews.has(event.sessionId)
        )
          return;
        const backgroundReviewParent =
          "sessionId" in event && event.sessionId
            ? backgroundReviewJobs.get(event.sessionId)?.parentId
            : undefined;
        const isBackgroundReviewResult =
          event.type === "text.updated" &&
          backgroundReviewResultParts.has(`${event.sessionId}:${event.partId}`);
        if ("sessionId" in event && event.sessionId) {
          const sid = event.sessionId;
          sseLast.set(sid, ++sseSeq);
          while (sseLast.size > 500) {
            const oldest = sseLast.keys().next().value;
            if (oldest === undefined) break;
            sseLast.delete(oldest);
          }
          // Stall guard: feed the event into the session's ledger and check for a
          // verdict. Excluded for a background review's own turn — its repetition
          // is part of the parent turn the user is watching, and it is a hidden
          // turn the user never sent. Subagent sessions are NOT excluded: a
          // subagent stuck in a loop is exactly what the user wants to be told
          // about (unlike a settlement notification, which would be noise). The
          // interrupted flag is honoured: after the user hits Stop the abort's
          // own trailing events must not raise a "stuck?" warning over a turn the
          // user already chose to end.
          if (
            !backgroundReviewParent &&
            !retiredBackgroundReviews.has(sid) &&
            !interruptedSessions.has(sid)
          ) {
            feedStallEvent(sid, event, Date.now());
          }
          // First streamed token after a send → log latency (multi-pane probe).
          const posted = turnPostAt.get(event.sessionId);
          if (posted !== undefined && (event.type === "text.updated" || event.type === "reasoning.updated")) {
            turnPostAt.delete(event.sessionId);
            void logDebug(`first token ← ${event.sessionId} ${Math.round(performance.now() - posted)}ms`);
          }
          // A streamed sign of life re-locks the session even when THIS app never
          // started its turn — after a reload the locks are gone (in-memory only)
          // while the server keeps working. Without this the Stop affordance never
          // comes back and a live turn can no longer be interrupted (#59). A
          // session the user just interrupted is exempt: the abort's own trailing
          // events must not resurrect its lock.
          // A stale re-lock (an SSE replay of a finished turn) is self-healing —
          // reconcileRunning checks the server and unlocks within one poll.
          const active = event.sessionId;
          if (
            ACTIVITY_EVENTS.has(event.type) &&
            !backgroundReviewParent &&
            !isBackgroundReviewResult &&
            !interruptedSessions.has(active) &&
            !get().runningSessions[active]
          ) {
            set((s) => ({ runningSessions: { ...s.runningSessions, [active]: true } }));
          }
        }
        // #157: coalesce streamed text/reasoning deltas. Everything above (stall
        // guard, first-token latency, re-lock) still sees the raw stream; only
        // the fold below is rate-capped. Leading edge folds immediately; a burst
        // inside the window buffers (latest per part wins) and flushes trailing.
        const eventSid = "sessionId" in event ? event.sessionId : undefined;
        if (eventSid) {
          const key = coalesceKey(event);
          if (!key) {
            // Any other event supersedes the pending deltas: fold them first so
            // block order and causal order match the raw stream exactly.
            flushStreamCoalesce(eventSid);
          } else {
            const now = Date.now();
            const last = streamCoalesceLast.get(eventSid) ?? 0;
            const pending = streamCoalesce.get(eventSid);
            if (!pending && now - last >= STREAM_COALESCE_MS) {
              streamCoalesceLast.set(eventSid, now);
              // Leading edge: fall through to the normal path and fold now.
            } else {
              const entry = pending ?? { timer: null, queue: [] };
              upsertCoalesced(entry.queue, key, event as CoalescedEntry["event"]);
              if (entry.timer === null)
                entry.timer = window.setTimeout(
                  () => flushStreamCoalesce(eventSid),
                  Math.max(1, STREAM_COALESCE_MS - (now - last)),
                );
              streamCoalesce.set(eventSid, entry);
              // A retried attempt's first token still lifts the retry banner on
              // time — the buffered path would otherwise skip the clear below.
              if (get().retryNotices[eventSid]) {
                set((s) => {
                  const retryNotices = { ...s.retryNotices };
                  delete retryNotices[eventSid];
                  return { retryNotices };
                });
              }
              return;
            }
          }
        }
        if (event.type === "error") {
          // A session-scoped error belongs IN the conversation (a red status
          // line where the user is looking), and it ends that session's turn so
          // the composer unlocks. Errors without a session keep the banner.
          const sid = event.sessionId;
          // After a user interrupt the abort's own "aborted" error is expected —
          // the thread already says "Interrupted"; don't add a second red line.
          if (sid) clearLiveFolds(sid);
          if (sid) clearStreamCoalesce(sid);
          // A failed compaction ends here: unlock the composer, whatever follows.
          if (sid && get().compactingSessions[sid])
            set((s) => {
              const compactingSessions = { ...s.compactingSessions };
              delete compactingSessions[sid];
              return { compactingSessions };
            });
          if (sid && backgroundReviewParent) {
            finishAutoReview(set, get, sid, false);
            set((s) => {
              const runningSessions = { ...s.runningSessions };
              const retryNotices = { ...s.retryNotices };
              delete runningSessions[sid];
              delete retryNotices[sid];
              return { runningSessions, retryNotices };
            });
            return;
          }
          if (sid && interruptedSessions.has(sid)) return;
          // A real failure (not an interrupt's own "aborted"): remember it so the
          // completion notification can say "failed" instead of "done".
          // `remember`, not a bare add: this is only cleared when that same
          // session starts another turn, so a session that errors and is never
          // returned to would sit in the set for the life of the process. Every
          // other marker here is capped for the same reason.
          if (sid) remember(erroredSessions, sid);
          // The retry notice this session is carrying (about to be cleared below)
          // is the only place the CAUSE was ever named: the final error text says
          // what failed, the action said why the account could not make the call.
          // Any streamed output between the last attempt and the failure would
          // have cleared the notice first; the two causes that set an action are
          // both refused before a token is produced, so that window stays shut.
          const message = explainRuntimeError(
            event.message,
            sid ? get().retryNotices[sid]?.action : undefined,
          );
          if (sid) {
            // This path ends the turn instead of session.idle (and returns before
            // the fold), so it owes the same auto-review bookkeeping: a turn that
            // died is not reviewed — the work is half-finished — but a REVIEW that
            // died must hand its slot back, or no session is ever reviewed again.
            onTurnIdle(set, get, sid, false);
            set((s) => {
              const cur = s.threads[sid] ?? emptyThread();
              const runningSessions = { ...s.runningSessions };
              delete runningSessions[sid];
              const retryNotices = { ...s.retryNotices };
              delete retryNotices[sid];
              return {
                runningSessions,
                retryNotices,
                threads: {
                  ...s.threads,
                  [sid]: {
                    ...cur,
                    loaded: true,
                    blocks: [...cur.blocks, { kind: "status-line", text: message, tone: "error" }],
                  },
                },
              };
            });
            // This one failure the user cannot act on without help: the bad
            // message is indistinguishable by eye, and every retry resends it.
            if (MALFORMED_HISTORY.test(event.message)) {
              void diagnoseMalformedHistory(set, get, sid);
            }
          } else {
            set({ error: message });
          }
          return;
        }
        // Interactive requests live outside the thread blocks (transient UI).
        switch (event.type) {
          case "question.asked":
            set((s) => ({
              questions: [...s.questions.filter((q) => q.requestId !== event.requestId), event],
            }));
            return;
          case "question.resolved":
            set((s) => ({ questions: s.questions.filter((q) => q.requestId !== event.requestId) }));
            return;
          case "permission.asked":
            // A folder the session's project has indexed is part of its work —
            // the user already said so by moving the session in. Answered here,
            // once per ask, never saved as a standing rule; anything else, or a
            // reply that fails, still reaches the user.
            if (withinLinkedFolders(event, get().sessions, get().projects, get().sessionParents)) {
              const c = clientForSession(get, event.sessionId);
              if (c) {
                void c.replyPermission(event.requestId, "once").catch(() =>
                  set((s) => ({
                    permissions: [...s.permissions.filter((p) => p.requestId !== event.requestId), event],
                  })),
                );
                return;
              }
            }
            if (!notifiedPermissions.has(event.requestId)) {
              remember(notifiedPermissions, event.requestId);
              void notifyPermissionRequest({ action: event.action, resources: event.resources });
            }
            set((s) => {
              const permissions = [
                ...s.permissions.filter((p) => p.requestId !== event.requestId),
                event,
              ];
              // Mark the tool the agent is blocked on — the newest running/pending
              // step in this session — as waiting-approval, right in the transcript
              // (not just the separate permission card). The permission event has
              // no callID to match on, but the blocked tool is always the latest
              // active one. The next tool.updated restores its real status.
              const sid = event.sessionId;
              const cur = sid ? s.threads[sid] : undefined;
              if (!cur) return { permissions };
              const blocks = [...cur.blocks];
              for (let i = blocks.length - 1; i >= 0; i--) {
                const b = blocks[i];
                if (b.kind === "tool-call" && (b.status === "running" || b.status === "pending")) {
                  blocks[i] = { ...b, status: "waiting-approval" };
                  return { permissions, threads: { ...s.threads, [sid]: { ...cur, blocks } } };
                }
              }
              return { permissions };
            });
            return;
          case "permission.resolved":
            set((s) => {
              const permissions = s.permissions.filter((p) => p.requestId !== event.requestId);
              const sid = event.sessionId;
              const cur = sid ? s.threads[sid] : undefined;
              if (!cur) return { permissions };
              let changed = false;
              const blocks = cur.blocks.map((b) => {
                if (b.kind === "tool-call" && b.status === "waiting-approval") {
                  changed = true;
                  return { ...b, status: "running" as const };
                }
                return b;
              });
              return changed
                ? { permissions, threads: { ...s.threads, [sid]: { ...cur, blocks } } }
                : { permissions };
            });
            return;
          case "step.updated":
            set((s) => ({ stepCounts: { ...s.stepCounts, [event.sessionId]: event.step } }));
            return;
          case "session.retry":
            set((s) => ({
              retryNotices: {
                ...s.retryNotices,
                [event.sessionId]: {
                  attempt: event.attempt,
                  message: event.message,
                  ...(event.action ? { action: event.action } : {}),
                },
              },
            }));
            return;
          case "user.message": {
            const text = event.text.trim();
            // The app's own injected turns are not the user's words (see historyToThread).
            if (!text || text === AUTO_REVIEW_PROMPT || isGoalInjectedPrompt(text)) return;
            set((s) => {
              const cur = s.threads[event.sessionId];
              if (!cur) return {};
              const blocks = foldUserMessage(cur.blocks, event.messageID, text, {
                sendingHere: !!s.sendingSessions[event.sessionId],
                asTypedCommand: commandEchoReader(s.commands),
              });
              return blocks ? { threads: { ...s.threads, [event.sessionId]: { ...cur, blocks } } } : {};
            });
            return;
          }
          case "message.agent": {
            // A user message names its agent. This is how the pill follows
            // OpenCode's own plan_exit "Yes" (it injects a build user message)
            // — and it self-confirms our own sends. Any OTHER agent (the auto-review
            // turn's `reviewer`, or a custom primary) is left alone: the pill only
            // speaks for the two modes it can actually show, and must not claim
            // "Build" because a turn the user did not send ran on something else.
            if (event.agent === "plan" || event.agent === "build") {
              const mode: AgentMode = event.agent;
              if (get().sessionAgents[event.sessionId] !== mode)
                set((s) => ({
                  sessionAgents: { ...s.sessionAgents, [event.sessionId]: mode },
                }));
            }
            return;
          }
        }
        const sid = event.sessionId;
        if (!sid) return;
        // Any other sign of life from the session supersedes its retry notice:
        // an attempt is streaming again (text/tool events) or the turn is over.
        if (get().retryNotices[sid]) {
          set((s) => {
            const retryNotices = { ...s.retryNotices };
            delete retryNotices[sid];
            return { retryNotices };
          });
        }
        if (event.type === "session.idle") clearLiveFolds(sid);
        if (event.type === "session.idle") clearStreamCoalesce(sid);
        // A compaction started (the runtime's own included) or wrote more of its
        // summary: the composer shows how long it has run and how far it got.
        if (event.type === "session.compacting") {
          set((s) => ({
            compactingSessions: {
              ...s.compactingSessions,
              [sid]: { startedAt: s.compactingSessions[sid]?.startedAt ?? Date.now(), chars: 0, auto: event.auto },
            },
          }));
          return;
        }
        if (event.type === "session.compaction.progress") {
          const p = get().compactingSessions[sid];
          if (p)
            set((s) => ({
              compactingSessions: { ...s.compactingSessions, [sid]: { ...p, chars: p.chars + event.chars } },
            }));
          return;
        }
        // A compaction finished: the "Context compacted" seam just folded in, so
        // subsequent turns already run on the bounded context. Clear the
        // composer's progress and confirm one the user asked for. Idle also
        // clears (an error does, above): a compaction that ends without a
        // visible part must not leave the composer locked.
        const compacting = get().compactingSessions[sid];
        if (compacting && (event.type === "session.compacted" || event.type === "session.idle")) {
          set((s) => {
            const compactingSessions = { ...s.compactingSessions };
            delete compactingSessions[sid];
            return { compactingSessions };
          });
        }
        // Idle after a user interrupt: the thread already ends with "Interrupted"
        // — keep the locks clear and skip the fold. An abort can emit MORE than
        // one idle, so the guard must survive every trailing idle (`.has`, not
        // `.delete`); it is cleared when the next turn starts (see `turn → sid`).
        if (event.type === "session.idle" && interruptedSessions.has(sid)) {
          set((s) => {
            const runningSessions = { ...s.runningSessions };
            const shellTurns = { ...s.shellTurns };
            delete runningSessions[sid];
            delete shellTurns[sid];
            return { runningSessions, shellTurns };
          });
          // A turn the user stopped is not reviewed — half-finished work is not
          // what a review is for — but a stopped REVIEW still has to hand back
          // its slot.
          onTurnIdle(set, get, sid, false);
          void get().refreshSessions();
          return;
        }
        // Only a file the agent actually wrote earns a review; a read-only turn
        // (questions, searches, plain analysis) has nothing to audit.
        if (
          event.type === "tool.updated" &&
          !backgroundReviewParent &&
          isMutatingTool(event.tool, event.status)
        ) {
          // Credited to the session at the top of the subagent chain, not to the one
          // that ran the tool. A subagent's own session is never reviewed (see the
          // `isSubagent` gate) because its parent's turn is what gets reviewed — so
          // attributing the write to the child meant a turn that delegated ALL of
          // its file work was reviewed by nobody.
          const root = rootSessionOf(get().sessionParents, sid);
          dirtyTurns.add(root);
          const directPath = str(event.input?.filePath) || str(event.input?.path);
          mergePaths(
            dirtyTurnPaths,
            root,
            directPath
              ? [directPath, ...provenanceInputsFromEvent(event).map((input) => input.path)]
              : provenanceInputsFromEvent(event).map((input) => input.path),
          );
        }
        // The agent reached a compute host that authenticates interactively and
        // asked us to sign in (#73). The dialog opens here, in the conversation the
        // user is already watching, and the tool waits for the shared connection —
        // so the run continues instead of dying on "Permission denied".
        if (
          event.type === "tool.updated" &&
          event.tool === "ssh_connect" &&
          (event.status === "running" || event.status === "pending")
        ) {
          const host = str(event.input?.host);
          if (host && !relayedSignIns.has(event.callId)) {
            remember(relayedSignIns, event.callId);
            void useSshStore.getState().connect(host);
          }
        }
        // A task tool names the subagent session it spawned — remember the
        // parent link so the child's permission/question asks surface in THIS
        // conversation, and refresh the list so the child's title is known.
        if (
          event.type === "tool.updated" &&
          event.childSessionId &&
          get().sessionParents[event.childSessionId] !== sid
        ) {
          const child = event.childSessionId;
          set((s) => ({ sessionParents: { ...s.sessionParents, [child]: sid } }));
          void get().refreshSessions();
        }
        const applyFold = (ev: typeof event) =>
          set((s) => {
            const cur = s.threads[sid] ?? emptyThread();
            const folded = foldEvent(
              { blocks: cur.blocks, index: cur.index },
              ev,
              { shellTurn: !!s.shellTurns[sid] },
            );
            const threads = { ...s.threads, [sid]: { ...cur, ...folded, loaded: true } };
            // The turn is over — unlock the composer and drop the "Working…" row.
            // The shell flag clears HERE (not when the POST settles): within the
            // SSE stream the bash-output event always precedes session.idle.
            //
            // ONLY session.idle may touch these three maps. Cloning them on every
            // folded event handed a NEW identity to every whole-map subscriber on
            // every streamed token — repainting every pane and the sidebar for a
            // BACKGROUND session's stream, which is exactly what #34's per-field
            // selectors exist to prevent. With concurrent subagents that fan-out
            // multiplied per live child and starved the main thread (#50).
            if (ev.type !== "session.idle") return { threads };
            const runningSessions = { ...s.runningSessions };
            const shellTurns = { ...s.shellTurns };
            const stepCounts = { ...s.stepCounts };
            delete runningSessions[sid];
            delete shellTurns[sid];
            delete stepCounts[sid];
            return { runningSessions, shellTurns, stepCounts, threads };
          });
        // A running bash tool streams its stdout tail on every write — dozens
        // of events per second under a progress bar. Fold at most one partial
        // update per LIVE_FOLD_MS per call (latest wins); everything else
        // (status changes, completion) folds immediately and supersedes.
        if (event.type === "tool.updated" && !backgroundReviewParent) {
          if (event.status === "running" && event.partialOutput !== undefined) {
            const now = Date.now();
            const last = liveFoldLast.get(event.callId) ?? 0;
            if (now - last < LIVE_FOLD_MS) {
              const pending = liveFoldPending.get(event.callId);
              if (pending) pending.event = event;
              else {
                const callId = event.callId;
                const timer = window.setTimeout(() => {
                  const p = liveFoldPending.get(callId);
                  liveFoldPending.delete(callId);
                  if (!p) return;
                  liveFoldLast.set(callId, Date.now());
                  applyFold(p.event);
                }, LIVE_FOLD_MS - (now - last));
                liveFoldPending.set(event.callId, { sessionId: sid, timer, event });
              }
              return;
            }
            liveFoldLast.set(event.callId, now);
          } else {
            const pending = liveFoldPending.get(event.callId);
            if (pending) {
              window.clearTimeout(pending.timer);
              liveFoldPending.delete(event.callId);
            }
            liveFoldLast.delete(event.callId);
          }
        }
        applyFold(event);
        // After the fold, which is what clears this session's running lock — the
        // review claims it again for its own turn.
        if (event.type === "session.idle") onTurnIdle(set, get, sid, true);
        const presentationEventKey =
          event.type === "tool.updated" ? `${sid}:${event.callId}` : null;
        if (
          event.type === "tool.updated" &&
          presentationEventKey &&
          !handledPresentations.has(presentationEventKey)
        ) {
          const presentation = deriveArtifactPresentation(event);
          if (presentation?.display === "panel") {
            remember(handledPresentations, presentationEventKey);
            if (presentation.target === "new-session") {
              void (async () => {
                const sourceDirectory =
                  get().sessions.find((session) => session.id === sid)?.directory ?? get().workspace;
                let presentationClient: AgentRuntime | null = client;
                let temporaryClient: OpenCodeClient | null = null;
                try {
                  if (sourceDirectory && sourceDirectory !== get().workspace) {
                    presentationClient = streamClients.get(sourceDirectory) ?? null;
                    if (!presentationClient && streamBaseUrl) {
                      temporaryClient = new OpenCodeClient({
                        baseUrl: streamBaseUrl,
                        directory: sourceDirectory,
                        password: streamPassword,
                        eventStream,
                      });
                      await temporaryClient.connect();
                      presentationClient = temporaryClient;
                    }
                  }
                  if (!presentationClient) throw new Error("The source workspace is not connected.");
                  const title =
                    presentation.artifact.presentation?.title ?? presentation.artifact.filename;
                  const dedicatedSessionId = await presentationClient.createSession(title);
                  await get().refreshSessions();
                  set((state) => ({
                    sessions: state.sessions.some((session) => session.id === dedicatedSessionId)
                      ? state.sessions
                      : [
                          {
                            id: dedicatedSessionId,
                            title,
                            ...(sourceDirectory ? { directory: sourceDirectory } : {}),
                            created: Date.now(),
                            updated: Date.now(),
                          },
                          ...state.sessions,
                        ],
                    threads: {
                      ...state.threads,
                      [dedicatedSessionId]: {
                        ...(state.threads[dedicatedSessionId] ?? emptyThread()),
                        loaded: true,
                      },
                    },
                  }));
                  useLayoutStore
                    .getState()
                    .presentArtifact(
                      dedicatedSessionId,
                      presentation.artifact,
                      presentation.placement,
                      "new-screen",
                    );
                } finally {
                  temporaryClient?.close();
                }
              })().catch((error) =>
                set({ error: error instanceof Error ? error.message : String(error) }),
              );
            } else {
              useLayoutStore
                .getState()
                .presentArtifact(
                  sid,
                  presentation.artifact,
                  presentation.placement,
                  presentation.target,
                );
            }
          }
        }
        // A completed live write becomes a provenance version. One apply_patch call
        // can touch many files, so dedupe per (call, path) rather than per call.
        if (event.type === "tool.updated") {
          for (const input of provenanceInputsFromEvent(event)) {
            const key = `${event.callId}:${input.path}`;
            if (recordedProvenance.has(key)) continue;
            remember(recordedProvenance, key);
            void recordProvenance(input, sid, get().defaultModel, event.callId);
          }
        }
        // A completed experiment execution (bash running code) becomes a run —
        // its reproducibility recipe (once per call).
        if (
          event.type === "tool.updated" &&
          !backgroundReviewParent &&
          !recordedRuns.has(event.callId)
        ) {
          const run = runInputFromEvent(event);
          if (run) {
            remember(recordedRuns, event.callId);
            void recordRun(run, sid, get().defaultModel);
          }
        }
        if (event.type === "session.idle" && !backgroundReviewParent) {
          syncAcpConfig(set, get, sid);
          void get().refreshSessions();
          // Name the session in the snapshot: a project folder is shared by many
          // sessions, and its git history must say which one made each change.
          const sessionName = get().sessions.find((s) => s.id === sid)?.title || sid;
          void commitWorkspaceSnapshot(`Snapshot session changes (${sessionName})`)
            .then((committed) => {
              if (committed) void logDebug(`git snapshot ✓ ${sid}`);
            })
            .catch((err) =>
              logDebug(`git snapshot skipped for ${sid}: ${err instanceof Error ? err.message : String(err)}`),
            );
        }
        // The agent finished a skill install: it wrote the skill into THIS
        // session's workspace, which the next dated session folder would leave
        // behind — copy it into the profile's user skills dir, where OpenCode
        // finds it from every workspace (#61).
        if (event.type === "session.idle" && pendingSkillInstall?.sessionId === sid) {
          const pending = pendingSkillInstall;
          // Disarmed while the copy runs, so a second idle cannot adopt twice.
          pendingSkillInstall = null;
          void get()
            .reloadRuntimeConfig(async () => {
              const adopted = await adoptWorkspaceSkills(pending.known);
              if (!adopted.length) {
                // The turn may have stopped to ask a question or wait for an
                // approval — stay armed for the turn that finishes the install
                // (unless another install has started meanwhile).
                pendingSkillInstall ??= pending;
                return;
              }
              toast.success(
                i18n.t("pages:skills.install.installed", { name: adopted.join(", ") }),
              );
            })
            .catch((err) => {
              // This used to go only to the debug log, so a skill that never made
              // it out of the session folder simply vanished when the next one was
              // created and the user had nothing to go on (#103).
              const detail = err instanceof Error ? err.message : String(err);
              void logDebug(`skill adoption failed: ${detail}`);
              toast.error(i18n.t("pages:skills.install.adoptFailed", { detail }));
            });
        }
        };
      c.onEvent(sharedEventHandler);
      try {
        void logDebug(`connect → ${get().serverUrl}`);
        await c.connect();
        void logDebug("connect OK");
        // Take the status from the runtime rather than waiting for a transition:
        // a REUSED ACP agent is already "ready", so its idempotent connect emits
        // nothing and the store would sit on the "connecting" this attempt set.
        lastConnectError = null;
        set({ error: null, status: c.getStatus() });
        // A rescope reads nothing every folder shares: re-reading the session
        // list held the opened conversation's history behind it on every
        // Screen switch between folders.
        if (!opts?.rescope) {
          await get().refreshSessions();
          void get().refreshProjects();
        }
        // Catalog (skills/agents/commands) fills in behind the page — a session
        // switch must not wait on it to show the conversation.
        void get().loadCatalog();
        // Every reconnect is a window where session.idle can have been missed
        // (the event stream is directory-scoped and torn down on purpose) —
        // check any session still holding a running lock against the server.
        // A rescope's caller (openSession) checks right after.
        if (!opts?.rescope) void get().reconcileRunning();
        // Older versions wrote a blind 128k context limit for custom-endpoint
        // models with an unknown window; on models whose real window is larger
        // that guess made OpenCode manufacture a context-overflow and abort (#52).
        // Reset those once per run. Desktop only: a gateway web client may hold a
        // read-only token, and the host app does this anyway.
        // (OpenCode config; an ACP agent has no such config to clean.)
        const oc = opencodeClient;
        if (!isGatewayWeb && !contextLimitsCleaned && oc) {
          contextLimitsCleaned = true;
          // Best-effort: deferred into a promise chain so no failure — even a
          // synchronous throw — can flip an otherwise successful connect.
          void Promise.resolve()
            .then(() => oc.clearDefaultCustomModelContextLimits())
            .catch((err) =>
              logDebug(`context-limit cleanup skipped: ${err instanceof Error ? err.message : String(err)}`),
            );
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        void logDebug(`connect FAILED: ${msg}`);
        failed(msg);
      }
    };
    const run = attempt();
    latestConnect = run;
    return run;
  },

  // First boot can be slow far beyond the process spawn: on a fresh install
  // macOS TCC ("access Documents") blocks the sidecar until the user answers,
  // so the window must cover minutes, not seconds — giving up early strands
  // the user on an error screen that a single manual Connect would fix.
  // Failed attempts are masked (status AND error) for the WHOLE window, not
  // just between attempts: a workspace switch reconnects the event stream on
  // purpose, and flashing "could not open the event stream" at the user
  // mid-switch reads as breakage — while on every launch the first attempts
  // fail against a sidecar that is spawned but not yet listening, which used to
  // strobe the page connecting→error→connecting four times a second. The last
  // error is surfaced only if the whole retry window is exhausted.
  connectRetry: async (tries = 120, opts) => {
    // Same hold the SDK's own reconnect gets: a deliberate reconnect that
    // succeeds immediately must not repaint every status consumer on the way
    // through. Switching Screens goes openSession → setWorkspace →
    // connectRetry, and this line used to flip the indicator to "connecting"
    // and back within a frame or two — a visible stutter on a path where
    // nothing was actually wrong. If the reconnect lands inside the grace,
    // "ready" clears the timer and the flip is never shown.
    if (get().status === "ready") {
      if (statusBlipTimer === null)
        statusBlipTimer = setTimeout(() => {
          statusBlipTimer = null;
          set({ status: "connecting" });
        }, STATUS_BLIP_GRACE_MS);
    } else {
      set({ status: "connecting" });
    }
    // A retry window starting means "trying again", so an error left over from
    // the last one stops being the truth — on screen or as this loop's verdict.
    if (get().error) set({ error: null });
    lastConnectError = null;
    let lastError: string | null = null;
    // Sidecar exits already counted before this loop began. Everything below
    // compares against it, so a crash from an hour ago cannot make this attempt
    // give up early.
    const exitsBefore = (await runtimeFailure())?.exits ?? 0;
    // Hold every attempt's failure back for as long as the loop runs. Only the
    // verdicts below — published with a direct set() — reach the UI.
    connectRetryDepth++;
    try {
      for (let i = 0; i < tries; i++) {
        await get().connect(opts);
        if (get().status === "ready") {
          set({ modelSwitchError: null });
          void get().reportQuarantinedConfig();
          return true;
        }
        // Masked failures report through `lastConnectError`; anything that puts
        // an error in the store directly still counts (the store's `error` was
        // cleared above, so it can only be this loop's).
        lastError = lastConnectError ?? get().error ?? lastError;
        // A runtime that EXITS is not a runtime that is slow to listen, and only
        // the Rust side can tell them apart. Three deaths in one attempt means
        // the next hundred spawns die too — a config the runtime refuses to
        // start on does exactly that (#118) — so stop, and say what it said
        // instead of "could not open the event stream".
        const failure = await runtimeFailure();
        if (failure && failure.exits - exitsBefore >= RECONNECT_GIVE_UP_AFTER_EXITS) {
          set({ status: "error", error: failure.message });
          void logDebug(`connect: giving up after ${failure.exits - exitsBefore} runtime exits`);
          void get().reportQuarantinedConfig();
          return false;
        }
        // The sidecar can die under us (it has crashed on its own — an Effect
        // ServeError, exit 1). Retrying the socket alone then never recovers,
        // because there is nothing listening and nothing puts it back: this
        // loop used to hammer a dead port every second until the user restarted
        // the whole app. startRuntime is the repair — it returns the existing
        // URL when the runtime is alive, and respawns it when it is not, so the
        // call is cheap on the common path and the fix on the broken one.
        if (isTauri && !isGatewayWeb) {
          try {
            // A wedged runtime — alive, so nothing terminates and nothing clears
            // the lifecycle, but no longer serving — is invisible to startRuntime,
            // which hands back the same dead URL forever. Give plain retrying a
            // fair chance first (a restart during normal boot would be pure
            // thrash), then force a fresh process exactly once.
            const url =
              i === RECONNECT_FORCE_RESTART_AFTER
                ? await restartRuntime()
                : await startRuntime();
            if (url && url !== get().serverUrl) set({ serverUrl: url });
            if (i === RECONNECT_FORCE_RESTART_AFTER) {
              set({ runtimeStartedAt: await runtimeStartedAt() });
            }
          } catch (err) {
            lastError = err instanceof Error ? err.message : String(err);
          }
        }
        // Quick retries first — the server is usually up within a second (a
        // reconnect finds it already listening); back off to 1 s for the long
        // tail (first boot blocked on macOS TCC can take minutes).
        await sleep(i < 8 ? 250 : 1000);
      }
      set({ status: "error", error: lastError });
      return false;
    } finally {
      connectRetryDepth--;
    }
  },

  reportQuarantinedConfig: async () => {
    const aside = await takeConfigQuarantineNotice().catch(() => null);
    if (!aside) return;
    void logDebug(`config: unreadable config was moved to ${aside} and rebuilt`);
    toast.error(i18n.t("settings:toast.configRebuilt", { path: aside }));
  },

  bootstrap: () => {
    if (bootstrapInFlight) return bootstrapInFlight;
    const run = (async () => {
      void get().detectTools();
      // Web client (served by the gateway): the sidecar already runs on the host
      // — just connect to the gateway (same origin), no Tauri runtime to start.
      if (isGatewayWeb) {
        set({ serverUrl: gatewayOrigin() });
        await get().connectRetry();
        return;
      }
      if (!isTauri) return;
      void logDebug("bootstrap: starting bundled runtime");
      try {
        const url = await startRuntime();
        void logDebug(`bootstrap: runtime at ${url}`);
        if (url) set({ serverUrl: url });
        // Needed before any session is loaded: it is what separates a live turn
        // from one a dead runtime left half-written.
        set({ runtimeStartedAt: await runtimeStartedAt() });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        void logDebug(`bootstrap FAILED: ${msg}`);
        // The status has to move off the launch "connecting": nothing is being
        // dialled any more, and leaving it there would keep telling the user
        // the runtime is on its way while the reason it is not sits underneath.
        set({ error: msg, status: "error" });
        return;
      }
      await get().connectRetry();
      // A remote client (LAN web / CLI) that creates or deletes a session emits
      // no OpenCode session event, so the gateway pings us to re-list — its
      // sessions then show up in the sidebar exactly like locally-made ones.
      if (!gatewayListenerBound) {
        gatewayListenerBound = true;
        try {
          const { listen } = await import("@tauri-apps/api/event");
          await listen("gateway:sessions-changed", () => void get().refreshSessions());
        } catch {
          /* event API unavailable — nothing to sync */
        }
      }
    })();
    bootstrapInFlight = run;
    const clear = () => {
      if (bootstrapInFlight === run) bootstrapInFlight = null;
    };
    void run.then(clear, clear);
    return run;
  },

  disconnect: () => {
    // Closing the event stream does not stop server-side turns. Explicitly
    // abort hidden reviewers first so reconnecting cannot leave paid work
    // running with no UI or completion handler attached.
    for (const [reviewSid, job] of backgroundReviewJobs) {
      remember(retiredBackgroundReviews, reviewSid);
      void job.runtime.abortSession(reviewSid).catch(() => {});
    }
    teardownClient();
    teardownStreamClients();
    // Nothing can be reviewed without a runtime; a stale queue would fire into
    // the next connection.
    dirtyTurns.clear();
    dirtyTurnPaths.clear();
    reviewQueue.length = 0;
    queuedReviewPaths.clear();
    backgroundReviewJobs.clear();
    cancelledBackgroundReviews.clear();
    retiredBackgroundReviews.clear();
    backgroundReviewResultParts.clear();
    reviewInFlight = null;
    set({ status: "offline", modelSwitchError: null, backgroundReviews: {} });
  },

  refreshSessions: async () => {
    if (!client) return;
    try {
      const listed = await client.listSessions();
      set((s) => {
        // The list also names each subagent session's parent — the recovery
        // path for parent links after a reload (no live task event to learn from).
        const sessionParents = { ...s.sessionParents };
        for (const m of listed) if (m.parentId) sessionParents[m.id] = m.parentId;
        // A browser only lists its ACP conversations while the desktop offers
        // agents at all: rows that can only error when opened help nobody.
        const acpRows = !isGatewayWeb || s.webAcp ? acpSessionRows(s.acpSessions) : [];
        return { sessions: [...listed, ...acpRows], sessionParents };
      });
    } catch {
      /* ignore transient list failures */
    }
    // A running agent knows its sessions' current titles. Only the sessions this
    // app records are taken: the agent also lists every conversation it ever
    // had (Claude Code: every terminal session on the machine), which is also
    // why this is asked at most every ACP_TITLE_SYNC_MS, not after every turn.
    for (const [agentId, rt] of acpRuntimes) {
      if (rt.getStatus() !== "ready") continue;
      const last = acpTitleSyncAt.get(agentId) ?? 0;
      if (Date.now() - last < ACP_TITLE_SYNC_MS) continue;
      acpTitleSyncAt.set(agentId, Date.now());
      let metas: SessionMeta[];
      try {
        metas = await rt.listSessions();
      } catch {
        continue;
      }
      const prev = get().acpSessions;
      let changed = false;
      const next = { ...prev };
      for (const m of metas) {
        const r = prev[m.id];
        if (!r) continue;
        const title = m.title && m.title !== "Session" && m.title !== "New session" ? m.title : r.title;
        const updated = m.updated ?? r.updated;
        if (title === r.title && updated === r.updated) continue;
        next[m.id] = { ...r, title, ...(updated !== undefined ? { updated } : {}) };
        changed = true;
      }
      if (!changed) continue;
      saveAcpSessions(next);
      set((s) => ({
        acpSessions: next,
        sessions: s.sessions.map((m) =>
          next[m.id] ? { ...m, title: next[m.id].title, updated: next[m.id].updated ?? m.updated } : m,
        ),
      }));
    }
  },

  findDeletedSessions: async (ids) => {
    const gone = new Set<string>();
    const c = client;
    if (!c) return gone;
    await Promise.all(
      ids.map(async (id) => {
        // An ACP conversation exists while the app records it; asking the agent
        // would mean starting it just to keep a pane open.
        if (get().acpSessions[id]) return;
        try {
          if (!(await c.sessionExists(id))) gone.add(id);
        } catch {
          /* unknown → keep */
        }
      }),
    );
    if (gone.size > 0) void logDebug(`panes closed, sessions deleted: ${[...gone].join(" ")}`);
    return gone;
  },

  // "New" opens a blank draft — no session is created until the first message (#3).
  // A fresh draft also drops any pinned folder: back to the dated-folder default.
  aimDraft: (key, path) =>
    set((s) => {
      if (path) return { draftWorkspaces: { ...s.draftWorkspaces, [key]: path } };
      if (!(key in s.draftWorkspaces)) return {};
      const draftWorkspaces = { ...s.draftWorkspaces };
      delete draftWorkspaces[key];
      return { draftWorkspaces };
    }),

  startDraft: () => set((s) => ({ ...blankDraft(s), ...forgetDraftFolder(s, DRAFT_KEY) })),

  // Re-blank the draft VIEW without touching where the next session will live.
  // The folder is chosen at send time from the draft's own entry, but the user picks
  // it much earlier ("+ new session in project X"). Anything between the two
  // that merely resets the view — the focus effect when a pane loses its
  // session — must not reroute the session to a dated folder (#69); only an
  // explicit New may unpin.
  resetDraftView: () => set((s) => blankDraft(s)),

  // Local /new and /clear: start a fresh context in the active folder. The
  // first next message creates a new OpenCode session in that same folder; no
  // session, database row, or file is deleted here. `key` is the draft slot to
  // reset — the pane's own `draft:<leafId>` for a tiled pane, the global
  // DRAFT_KEY for the single-pane fallback. /new is a blank page; /clear keeps
  // the conversation it cleared on screen above a divider (`clearedFrom`). A
  // /clear on a draft that has no session yet keeps whatever it already showed.
  startDraftInCurrentWorkspace: (key = DRAFT_KEY, from) =>
    set((s) => {
      const threads = { ...s.threads, [key]: { ...emptyThread(), loaded: true } };
      const panes = { ...s.panes };
      delete panes[key];
      const sessionAgents = { ...s.sessionAgents };
      delete sessionAgents[key];
      const clearedFrom = { ...s.clearedFrom };
      if (from) clearedFrom[key] = from;
      else delete clearedFrom[key];
      // The slot may remember a scroll offset from an earlier draft (every pane
      // starts as one); that would open the kept conversation at its top.
      forgetScrollMemory(`chat:${key}`);
      // /new and /clear deliberately stay put: aim this draft at the folder
      // it is already in, so the next session lands there and not in a dated one.
      const draftWorkspaces = s.workspace
        ? { ...s.draftWorkspaces, [key]: s.workspace }
        : s.draftWorkspaces;
      return { currentId: null, draftWorkspaces, threads, panes, sessionAgents, clearedFrom };
    }),

  refreshProjects: async () => {
    if (!isTauri && !isGatewayWeb) return;
    try {
      set({ projects: await listProjects(), projectsLoaded: true });
    } catch {
      /* ignore transient scan failures */
    }
  },

  createProject: async (name) => {
    try {
      const project = await createProjectFolder(name);
      void get().refreshProjects();
      await get().switchWorkspace({ path: project.path });
      return project;
    } catch (err) {
      set({ error: err instanceof Error ? err.message : String(err) });
      return null;
    }
  },

  importProject: async (path, mode) => {
    try {
      const project = await importProjectFolder(path, mode);
      void get().refreshProjects();
      await get().switchWorkspace({ path: project.path });
      return project;
    } catch (err) {
      set({ error: err instanceof Error ? err.message : String(err) });
      return null;
    }
  },

  setProjectPinned: async (id, pinned) => {
    // Optimistic: flip locally so the sidebar reacts immediately, then persist.
    set((s) => ({ projects: s.projects.map((p) => (p.id === id ? { ...p, pinned } : p)) }));
    try {
      await setProjectPinnedCmd(id, pinned);
    } catch (err) {
      set({ error: err instanceof Error ? err.message : String(err) });
    }
    void get().refreshProjects();
  },

  deleteProject: async (id) => {
    try {
      await deleteProjectCmd(id);
      useLayoutStore.getState().releaseProject(id);
    } catch (err) {
      set({ error: err instanceof Error ? err.message : String(err) });
    }
    void get().refreshProjects();
  },

  startDraftInWorkspace: async (path, key = DRAFT_KEY) => {
    // Aim the draft slot the composer will actually send under. "+ new session
    // in project X" opens its own pane, so that is `draft:<leafId>`, not the
    // global slot — aiming the wrong one sent the session to a dated folder.
    const aim = (s: RuntimeState) => ({
      draftWorkspaces: { ...s.draftWorkspaces, [key]: path },
    });
    if (samePath(get().workspace, path)) {
      // Already inside the project — a clean draft, no reconnect.
      set((s) => ({ ...blankDraft(s, key), ...aim(s) }));
      return;
    }
    await get().switchWorkspace({ path, key });
  },

  ensureDraftWorkspace: async (key = DRAFT_KEY) => {
    if (!isTauri) return null;
    // THIS draft's slot. Each tiled pane drafts under its own `draft:<leafId>`,
    // and the send creates the session in that slot's folder; asking the global
    // slot instead found it unaimed, made a dated folder and wrote a paste into
    // it, while the send went to the folder the pane was aimed at.
    const aimed = get().draftWorkspaces[key];
    if (aimed) return aimed;
    await get().switchWorkspace({ dated: datedWorkspaceName(), key });
    const made = get().draftWorkspaces[key];
    if (!made) throw new Error(get().error ?? "Could not create a folder for this conversation.");
    return made;
  },

  switchWorkspace: async (target) => {
    set({ switching: true });
    try {
      // Either way the draft ends up aimed at a real folder: the one the user
      // picked, or the dated one just materialized (so a file pasted into the
      // draft and the eventual session share it, rather than the send creating
      // a second dated folder and orphaning the file).
      // Both commands answer with the canonical path the runtime resolved —
      // which is exactly what the session's own `directory` will report, so aim
      // the draft at that, not at the raw string the caller passed.
      // In the browser there is no `set_workspace` to call and there must not
      // be: the host keeps its own active folder. Opening a project here just
      // re-scopes THIS client — the session it creates carries the folder, so
      // the work still lands in the project (#81). A dated folder has no
      // gateway equivalent, so the web client stays on the host's folder and
      // the session lands there.
      const landed = isGatewayWeb
        ? "dated" in target
          ? get().workspace
          : target.path
        : "dated" in target
          ? await newDatedWorkspace(target.dated)
          : await setWorkspace(target.path);
      // Reset the local kernel so it respawns in the new folder, then reconnect
      // the event stream scoped to it (connect() re-reads the active folder —
      // the sidecar itself keeps running). The switch aims the draft at that
      // folder, so the next new session lands exactly there.
      // The local kernel is a desktop feature; there is none to re-root here.
      if (!isGatewayWeb) await kernelReset().catch(() => {});
      if (isGatewayWeb && landed) set({ webWorkspace: landed, workspace: landed });
      set((s) => {
        // Back to a draft in the new folder — the draft pane must not carry
        // files from the previous folder. Session panes keep their memory.
        const panes = { ...s.panes };
        delete panes[DRAFT_KEY];
        const sessionAgents = { ...s.sessionAgents };
        delete sessionAgents[DRAFT_KEY];
        const key = target.key ?? DRAFT_KEY;
        const draftWorkspaces = { ...s.draftWorkspaces };
        // No folder resolved (a web client asked for a dated one, which only
        // the host can make): leave the draft unaimed so the session is created
        // wherever the server is, rather than aimed at nothing.
        if (landed) draftWorkspaces[key] = landed;
        else delete draftWorkspaces[key];
        return { currentId: null, panes, draftWorkspaces, sessionAgents };
      });
      await get().connectRetry();
      await Promise.all([get().refreshSessions(), get().loadCatalog()]);
    } catch (err) {
      set({ error: err instanceof Error ? err.message : String(err) });
    } finally {
      set({ switching: false });
    }
  },

  openSession: async (id) => {
    const seq = ++openSessionSeq;
    set({ currentId: id });
    if (!client) return;
    // Follow the session into its own workspace folder: record it as active and
    // reconnect the event stream scoped to it, so the agent, kernel and Files
    // all operate where the session's files live. Sessions with no recorded
    // folder, or that already match the active folder, skip this.
    const dir = get().sessions.find((s) => s.id === id)?.directory;
    if (dir && dir !== get().workspace) {
      set({ switching: true });
      try {
        // The browser follows the session by re-scoping ITSELF (the host's own
        // active folder is not ours to move). This is not cosmetic: OpenCode
        // serves each folder from its own instance, so a stream still scoped to
        // the previous folder delivers NOTHING for this session — the turn runs
        // and the page shows nothing happening.
        if (isGatewayWeb) set({ webWorkspace: dir, workspace: dir });
        else {
          // A failure here used to be swallowed, and everything below then ran
          // against the folder we had FAILED to leave: the reconnect scoped the
          // stream to it, the kernel stayed in it, `markSession` stamped this
          // session's id into it, and every file this conversation names
          // resolved there — so its own notebooks and figures came back "file
          // not found" while the app looked like it had followed the session.
          // The folder is the premise of everything after it; if we could not
          // move, say so and do none of it.
          try {
            await setWorkspace(dir);
          } catch (err) {
            // Only the still-current open may speak, like every step below it:
            // the user may have opened another session while this one was in
            // flight, and a folder THAT session does not care about must not
            // put an error over it.
            if (seq !== openSessionSeq) return;
            const detail = err instanceof Error ? err.message : String(err);
            set({
              error: `Could not open ${dir}, the folder this conversation works in (${detail}). Its files will not open until that folder is reachable.`,
            });
            return;
          }
        }
        // A newer openSession has superseded this one — stop before starting a
        // second, dueling connectRetry. Two reconnect loops tear down each
        // other's in-flight EventSource, leaking half-open sockets until the
        // webview's per-host connection pool is exhausted and every later
        // session hangs on load. The winner (latest seq) does the reconnect.
        if (seq !== openSessionSeq) return;
        // The kernel follows on its own: waiting for it held the conversation
        // up to ~120ms on a Screen switch, and nothing below needs it.
        void kernelReset().catch(() => {});
        // Only a healthy connection is rescoped; one coming back from a failure
        // reads everything again.
        const rescope = get().status === "ready";
        const reconnected = await get().connectRetry(undefined, { rescope });
        if (seq !== openSessionSeq) return;
        // A reconnect window that ran out of patience means the runtime is not
        // there. Nothing below — pending-request recovery, the history fetch —
        // can work against a dead sidecar, so stop and leave the session
        // unloaded: the next successful connect re-runs this open. (Fetching
        // anyway used to plant a failed "history load" error line that the
        // loaded-gate then cached for the whole run; #139.)
        if (!reconnected) return;
      } finally {
        // Only the still-current open clears `switching`; a superseded one must
        // not flip it off while the winner is mid-reconnect.
        if (seq === openSessionSeq) set({ switching: false });
      }
    }
    // Stamp the (now-active) workspace with this session's id so skill-recorded
    // remote runs attach to the session, not just the global Runs view.
    if (dir) void markSession(id).catch(() => {});
    if (!client) return;
    // Recover any request the agent is blocked on (asked before connect/reload).
    void (async () => {
      try {
        const rt = await runtimeForSession(get, id);
        if (!rt) return;
        const [qs, ps] = await Promise.all([rt.listQuestions(id), rt.listPermissions(id)]);
        // Both lists are workspace-scoped (they include subagent sessions'
        // asks) — replace by requestId so live SSE copies don't duplicate.
        set((s) => {
          const qIds = new Set(qs.map((q) => q.requestId));
          const pIds = new Set(ps.map((p) => p.requestId));
          return {
            questions: [...s.questions.filter((q) => !qIds.has(q.requestId)), ...qs],
            permissions: [...s.permissions.filter((p) => !pIds.has(p.requestId)), ...ps],
          };
        });
      } catch {
        /* pending-request recovery is best-effort */
      }
    })();
    // A session reopened while "Working…" may have finished behind our back.
    void get().reconcileRunning();
    // A FAILED load must not count as "already loaded": the session would show
    // its error line for the rest of the run, because every later open hit this
    // early return and never refetched (#139). Only a load that succeeded (or
    // one still pending) closes the door — `historyError` reopens it.
    if (get().threads[id]?.loaded && !get().threads[id]?.historyError) return;
    // Never fetch history from a runtime that is not serving yet. A restored
    // session can reach this point while the sidecar is still booting — the
    // event stream to the shared instance is up while the session's own folder
    // instance is still initializing — and a fetch inside that window fails at
    // the network level (WebKit surfaces it as "Load failed"). Wait for ready:
    // join an in-flight retry window (launch, a folder or model switch) rather
    // than starting a dueling loop that tears down its event stream; if the
    // window runs out, stay out — the offline screen is showing and the next
    // successful connect re-runs this open.
    if (get().status !== "ready") {
      let ready: boolean;
      if (connectRetryDepth > 0) {
        while (connectRetryDepth > 0) {
          await sleep(100);
          const st = get().status;
          if (st === "ready" || st === "error") break;
        }
        ready = get().status === "ready";
      } else {
        ready = await get().connectRetry();
      }
      if (!ready || seq !== openSessionSeq || get().currentId !== id) return;
    }
    try {
      // An ACP conversation replays on its own agent, started here if needed.
      const messages = await requireRuntime(get, id).then((rt) => rt.getMessages(id));
      // The command templates are what turn a stored expansion back into the
      // "/name args" the user typed. connect() starts the catalog without
      // awaiting it, so on a cold open this can still be in flight — join it
      // rather than render the raw expansion. No extra request: it is the same
      // load already running.
      if (catalogInFlight && get().commands.length === 0) await catalogInFlight;
      if (seq !== openSessionSeq || get().currentId !== id) return;
      // A replayed ACP session reports its selectors during the load — show the
      // model it is actually on, not the one the last session used.
      syncAcpConfig(set, get, id);
      set((s) => ({
        threads: {
          ...s.threads,
          [id]: { ...historyToThread(messages, s.commands), loaded: true },
        },
        // Seed the agent pill from history: a session that was planning when
        // the app closed (or whose plan_exit flip fell into an SSE gap) must
        // reopen in the mode the server is actually in.
        sessionAgents: { ...s.sessionAgents, [id]: lastAgentMode(messages) },
        // …and seed the running lock the same way. The locks are in-memory, so
        // a session still mid-answer would otherwise reopen with no "Working…"
        // and no way to stop it — a silent long tool call streams no event to
        // re-lock it either (#59).
        ...(turnStillStreaming(messages, get().runtimeStartedAt)
          ? { runningSessions: { ...s.runningSessions, [id]: true as const } }
          : {}),
      }));
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (seq !== openSessionSeq || get().currentId !== id) return;
      void logDebug(`history FAILED ${id}: ${msg}`);
      set((s) => ({ threads: { ...s.threads, [id]: historyFailedThread(msg) } }));
    }
  },

  loadHistory: async (id) => {
    if (!client) return;
    const cur = get().threads[id];
    // Loaded-and-fine threads are done; everything else — never tried, or tried
    // and failed (historyError) — is fetched. The failure case is what makes a
    // background pane self-heal on the next pass, and what powers the error
    // line's Retry action (#139).
    if (cur?.loaded && !cur?.historyError) return;
    const started = Date.now();
    try {
      // getMessages is session-scoped (server routes by the session's folder),
      // so any connected client works — no folder switch, unlike openSession.
      // An ACP conversation's history is its agent's.
      const messages = await requireRuntime(get, id).then((rt) => rt.getMessages(id));
      // Same reason as openSession: without the command templates a stored
      // slash-command expansion renders raw.
      if (catalogInFlight && get().commands.length === 0) await catalogInFlight;
      void logDebug(`history ← ${id} ${messages.length} messages ${Date.now() - started}ms`);
      // Only skip when a REAL load landed meanwhile. A live fold sets `loaded`
      // but cannot clear a prior `historyError`, so it must not swallow our
      // reload — the fold's partial content would leave the stale error line
      // and marker in place.
      const latest = get().threads[id];
      if (latest?.loaded && !latest?.historyError) return;
      set((s) => ({
        threads: { ...s.threads, [id]: { ...historyToThread(messages, s.commands), loaded: true } },
        sessionAgents: { ...s.sessionAgents, [id]: lastAgentMode(messages) },
        // Same server-truth seeding as openSession — a background pane must not
        // adopt a still-running session as idle (#59).
        ...(turnStillStreaming(messages, get().runtimeStartedAt)
          ? { runningSessions: { ...s.runningSessions, [id]: true as const } }
          : {}),
      }));
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      void logDebug(`history FAILED ${id} after ${Date.now() - started}ms: ${msg}`);
      // A never-loaded pane said nothing: it kept its skeleton until some
      // unrelated reconnect happened to load it again, minutes later. It gets
      // the same retryable error line as a focused one. A live fold that
      // landed meanwhile is kept; a later load (another pass, focus, Retry)
      // replaces the error line.
      if (!get().threads[id]?.loaded) {
        set((s) => ({ threads: { ...s.threads, [id]: historyFailedThread(msg) } }));
      }
    }
  },

  // The send lifecycle (new → input → send → response) is shared by plain
  // prompts, "!" shell commands and "/" slash commands — see performTurn.
  createDraftSession: (draftKey) => createFromDraft(set, get, draftKey, ""),
  sendPrompt: (text, sessionId, draftKey, attachments) => {
    // Capture the agent BEFORE performTurn: on a draft, currentId is still null
    // here (the session is created inside), so this reads the pane's draft slot
    // correctly. Name the mode the pill shows, in BOTH modes: OpenCode 2 keeps
    // the agent on the SESSION, so a session left in plan stays read-only until
    // something binds it back — sending no agent in build mode left every later
    // turn in plan while the pill claimed Build (#177). `agentForTurn` answers
    // null when the catalog has no such agent (an older or custom sidecar), and
    // then nothing is pinned: a stale mode must not fail every send with
    // "Agent not found", and the runtime's own default runs the turn.
    const s = get();
    const key = sessionId ?? draftKey ?? s.currentId ?? DRAFT_KEY;
    const agent = agentForTurn(s, key) ?? undefined;
    // This pane's own model + effort (falling back to the global default),
    // captured now so a draft's later graft still sends the pane's choice.
    const { model, variant } = modelForSession(s, key);
    return performTurn(
      set,
      get,
      text,
      // Attachment bytes are read INSIDE the send, not before performTurn: the
      // echo and the spinner must appear on click, not after a multi-MB read.
      (sid) =>
        withRetry(async () => {
          // Attachments are read from the session's own folder — where the
          // composer wrote them — never from whichever folder is active.
          const g = get();
          const dir = g.sessions.find((x) => x.id === sid)?.directory ?? g.workspace ?? undefined;
          const { parts, dropped } = await imageAttachmentParts(attachments ?? [], dir);
          // A picture that could not be read is NOT sent, and the prompt still
          // names the file — so without this the model answers about a figure
          // it never saw, and nothing anywhere says so.
          if (dropped.length > 0) {
            toast.error(
              i18n.t("session:composer.error.imageNotSent", { names: dropped.join(", ") }),
            );
          }
          await (await requireRuntime(get, sid)).sendPrompt(sid, text, agent, model, variant, parts);
        }),
      // An ACP turn is a SYNC turn: `session/prompt` is one JSON-RPC request that
      // answers when the turn is over, where OpenCode's prompt answers as
      // soon as it is accepted. Without this the running lock would be taken
      // AFTER the turn's own `session.idle` had already cleared it, leaving a
      // spinner turning under a finished answer until the next reconcile.
      acpAgentFor(s, key) !== null,
      false,
      sessionId,
      draftKey,
      { attachments },
    );
  },

  dropFailedMessage: (key, block) =>
    set((s) => {
      const cur = s.threads[key];
      const at = cur ? cur.blocks.indexOf(block) : -1;
      if (!cur || at < 0) return {};
      const next = cur.blocks[at + 1];
      const count = next?.kind === "status-line" && next.tone === "error" ? 2 : 1;
      const blocks = cur.blocks.filter((_, i) => i < at || i >= at + count);
      // The index maps part ids to block positions: drop the removed ones and
      // shift everything after them.
      const index = Object.fromEntries(
        Object.entries(cur.index)
          .filter(([, v]) => v < at || v >= at + count)
          .map(([k, v]) => [k, v >= at + count ? v - count : v]),
      );
      return { threads: { ...s.threads, [key]: { ...cur, blocks, index } } };
    }),

  // No retry for shell/command: re-POSTing would run the command twice.
  runShell: (command, sessionId, draftKey) => {
    const agent = get().agents.find((a) => a.mode === "primary")?.name ?? "build";
    return performTurn(
      set,
      get,
      `! ${command}`,
      async (sid) => (await requireRuntime(get, sid)).runShell(sid, command, agent),
      true,
      true,
      sessionId,
      draftKey,
    );
  },

  runCommand: async (name, args, sessionId, draftKey) => {
    // An ACP agent with a command of the same name (Claude Code's /clear) gets
    // it; the app's own /new and /clear are for everything else.
    const acpAgent = acpAgentFor(get(), sessionId ?? draftKey ?? get().currentId ?? DRAFT_KEY);
    const agentOwns = !!acpAgent && (get().acpAgentCommands[acpAgent] ?? []).some((c) => c.name === name);
    if ((name === "new" || name === "clear") && !agentOwns) {
      const s = get();
      // The session being cleared: this pane's own, or (single pane) the focused
      // one. A draft has none — then /clear keeps the conversation it showed.
      const from = sessionId ?? (draftKey ? undefined : (s.currentId ?? undefined));
      const key = draftKey ?? DRAFT_KEY;
      s.startDraftInCurrentWorkspace(
        key,
        name === "clear" ? (from ?? s.clearedFrom[key]) : undefined,
      );
      return null;
    }
    return performTurn(
      set,
      get,
      args ? `/${name} ${args}` : `/${name}`,
      async (sid) => (await requireRuntime(get, sid)).runCommand(sid, name, args),
      true,
      false,
      sessionId,
      draftKey,
    );
  },

  compactContext: async (sessionId) => {
    const sid = sessionId ?? get().currentId;
    const c = sid ? clientForSession(get, sid) : null;
    if (!sid || !c) return;
    // Compacting while a turn streams would race the model loop (the endpoint
    // refuses a busy session too). The composer disables the button while the
    // session is working, so this guard is for programmatic callers.
    if (get().runningSessions[sid]) {
      toast.error(i18n.t("runtime.compact.busy"));
      return;
    }
    // Summarize with the session's OWN provider/model. Never a global
    // context-limit override: that config is shared, so squeezing this
    // conversation would squeeze every other session on the same model.
    const meta = get().sessions.find((s) => s.id === sid);
    set((s) => ({
      compactingSessions: { ...s.compactingSessions, [sid]: { startedAt: Date.now(), chars: 0, auto: false } },
    }));
    try {
      await c.compactSession(sid, meta?.model?.providerID, meta?.model?.id);
    } catch (err) {
      set((s) => {
        const compactingSessions = { ...s.compactingSessions };
        delete compactingSessions[sid];
        return {
          compactingSessions,
          error: err instanceof Error ? err.message : String(err),
        };
      });
      toast.error(i18n.t("runtime.compact.error"));
    }
  },

  interrupt: async (sessionId) => {
    const sid = sessionId ?? get().currentId;
    // Deliberately NOT gated on the local running lock: that lock is this app's
    // guess, and a turn the app has lost track of — after a reload, or after an
    // earlier Stop cleared the lock without the turn actually dying — is exactly
    // the one the user is trying to stop (#59). Aborting an idle session is a
    // no-op server-side: the handler cancels whatever it finds (nothing) and
    // answers true, so there is nothing to protect against here.
    // An ACP agent that is not running has no turn to stop (null here).
    const rt = sid ? clientForSession(get, sid) : null;
    if (!sid || !rt) return;
    // Arm the guard BEFORE the abort POST: the server answers an abort with its
    // own SSE burst (an "aborted" error and one or more session.idle events)
    // that streams back WHILE this POST is still awaited. If we armed it after
    // the await, those events would race in ahead and litter the thread with
    // "Aborted" / "done" lines before "Interrupted".
    remember(interruptedSessions, sid);
    // Descendant subagent sessions stream their own events; the abort takes the
    // whole subtree down server-side, so their trailing events need the same
    // guard — otherwise they re-lock the pane the user just stopped.
    const descendants = Object.keys(get().sessionParents).filter(
      (id) => rootSessionOf(get().sessionParents, id) === sid,
    );
    for (const id of descendants) remember(interruptedSessions, id);
    try {
      await rt.abortSession(sid);
    } catch (err) {
      // The abort did NOT land. Saying "Interrupted" here would be a lie that
      // also hides the Stop button (the lock is what renders it), leaving a
      // live turn with no way to stop it. Keep the lock, un-arm the guard so
      // the session's events fold normally again, and surface the failure.
      interruptedSessions.delete(sid);
      for (const id of descendants) interruptedSessions.delete(id);
      set({ error: err instanceof Error ? err.message : String(err) });
      return;
    }
    set((s) => {
      const runningSessions = { ...s.runningSessions };
      const shellTurns = { ...s.shellTurns };
      for (const id of [sid, ...descendants]) {
        delete runningSessions[id];
        delete shellTurns[id];
      }
      const cur = s.threads[sid] ?? emptyThread();
      // A step that was mid-flight when the turn was stopped never finished, so
      // it must stop looking active — its spinner otherwise turns forever on a
      // turn that is over. Reloading the session already renders exactly this
      // ("pending", see historyToThread), so the live path just has to agree.
      // Subagent threads settle too: the abort took that whole subtree down.
      const settled: Record<string, Thread> = {};
      for (const id of [sid, ...descendants]) {
        const t = id === sid ? cur : s.threads[id];
        if (!t) continue;
        settled[id] = {
          ...t,
          blocks: t.blocks.map((b) =>
            b.kind === "tool-call" && (b.status === "running" || b.status === "waiting-approval")
              ? { ...b, status: "pending" as const }
              : b,
          ),
        };
      }
      return {
        runningSessions,
        shellTurns,
        // Drop the asks the stopped turn was blocked on. The server deletes its
        // pending permission/question on interrupt but publishes NO resolved
        // event for it (Permission.ask only clears its own map in `ensuring`),
        // so nothing else would ever retire the card — it would sit there
        // forever, still clickable, answering into a request that no longer
        // exists (#59). Subagent asks go too: the abort took that subtree down.
        questions: s.questions.filter((q) => !stoppedAsk(s.sessionParents, sid, q.sessionId)),
        permissions: s.permissions.filter((p) => !stoppedAsk(s.sessionParents, sid, p.sessionId)),
        threads: {
          ...s.threads,
          ...settled,
          [sid]: {
            ...(settled[sid] ?? cur),
            loaded: true,
            blocks: [
              ...(settled[sid] ?? cur).blocks,
              { kind: "status-line", text: "Interrupted", tone: "error" },
            ],
          },
        },
      };
    });
  },

  editMessage: async (messageID, newText, sessionId) => {
    if (await revertToMessage(set, get, messageID, sessionId))
      await get().sendPrompt(newText, sessionId);
  },

  revertMessage: async (messageID, sessionId) => revertToMessage(set, get, messageID, sessionId),

  reconcileRunning: async () => {
    if (!client) return;
    // A compaction whose end was missed: its folder's stream was closed while
    // the user looked at another screen (2026-11-17: a two-minute compaction
    // left the composer locked for good). The history shows it finished.
    for (const [sid, progress] of Object.entries(get().compactingSessions)) {
      const c = clientForSession(get, sid);
      if (!c || get().runningSessions[sid]) continue;
      try {
        const messages = await c.getMessages(sid);
        if (!compactionFinishedSince(messages, progress.startedAt)) continue;
        if (get().compactingSessions[sid]?.startedAt !== progress.startedAt) continue;
        void logDebug(`reconcile: missed compaction end for ${sid} — unlocking`);
        set((s) => {
          const compactingSessions = { ...s.compactingSessions };
          delete compactingSessions[sid];
          return {
            compactingSessions,
            threads: { ...s.threads, [sid]: { ...historyToThread(messages, s.commands), loaded: true } },
          };
        });
      } catch {
        /* best-effort — the next reconnect or poll tries again */
      }
    }
    const running = Object.keys(get().runningSessions);
    if (running.length === 0) return;
    for (const sid of running) {
      const c = clientForSession(get, sid);
      if (!c) continue;
      try {
        const messages = await c.getMessages(sid);
        // Still ours to answer for? The lock may have cleared while we fetched.
        const over = turnIsOver(messages) || turnOrphaned(messages, get().runtimeStartedAt);
        if (!over || !get().runningSessions[sid]) continue;
        void logDebug(`reconcile: missed idle for ${sid} — unlocking`);
        set((s) => {
          const runningSessions = { ...s.runningSessions };
          const shellTurns = { ...s.shellTurns };
          // An automatic compaction runs inside the turn and is over with it.
          const compactingSessions = { ...s.compactingSessions };
          delete runningSessions[sid];
          delete shellTurns[sid];
          delete compactingSessions[sid];
          return {
            runningSessions,
            shellTurns,
            compactingSessions,
            // The idle was missed, so the tail of the turn was too — replace
            // the thread with the full history rather than leave it stale.
            threads: {
              ...s.threads,
              [sid]: { ...historyToThread(messages, s.commands), loaded: true },
            },
            // Same for the agent pill (a plan_exit flip may have been missed).
            sessionAgents: { ...s.sessionAgents, [sid]: lastAgentMode(messages) },
          };
        });
      } catch {
        /* best-effort — the next reconnect or poll tries again */
      }
    }
  },

  deleteSession: async (id) => {
    if (get().acpSessions[id]) {
      // Forgotten here, kept on the agent: the conversation may be one the user
      // started in a terminal, and its history there is not ours to erase.
      const acpSessions = { ...get().acpSessions };
      delete acpSessions[id];
      set({ acpSessions });
      saveAcpSessions(acpSessions);
    } else if (client) {
      try {
        await client.deleteSession(id);
      } catch (err) {
        set({ error: err instanceof Error ? err.message : String(err) });
      }
    }
    // A queued review for a session that no longer exists would send into a
    // deleted conversation, and one in flight holds the slot forever.
    forgetAutoReview(id);
    drainReviewQueue(set, get);
    set((s) => {
      const threads = { ...s.threads };
      delete threads[id];
      const runningSessions = { ...s.runningSessions };
      delete runningSessions[id];
      const panes = { ...s.panes };
      delete panes[id];
      const sessionAgents = { ...s.sessionAgents };
      delete sessionAgents[id];
      const backgroundReviews = { ...s.backgroundReviews };
      delete backgroundReviews[id];
      return {
        sessions: s.sessions.filter((x) => x.id !== id),
        threads,
        runningSessions,
        panes,
        sessionAgents,
        backgroundReviews,
        currentId: s.currentId === id ? null : s.currentId,
      };
    });
  },

  renameSession: async (id, title) => {
    const trimmed = title.trim();
    const current = get().sessions.find((s) => s.id === id);
    if (!client || !trimmed || !current || trimmed === current.title) return false;
    const record = get().acpSessions[id];
    if (record) {
      // ACP has no rename; the title is the app's own.
      const acpSessions = { ...get().acpSessions, [id]: { ...record, title: trimmed } };
      set({ acpSessions });
      saveAcpSessions(acpSessions);
    } else {
      try {
        await client.renameSession(id, trimmed);
      } catch (err) {
        set({ error: err instanceof Error ? err.message : String(err) });
        return false;
      }
    }
    // Rename locally rather than re-listing: the sidebar row must change under
    // the pointer, and a full refresh would also reorder the list.
    set((s) => ({
      sessions: s.sessions.map((x) => (x.id === id ? { ...x, title: trimmed } : x)),
    }));
    return true;
  },

  moveSessionToProject: async (id, projectId) => {
    const project = get().projects.find((p) => p.id === projectId);
    if (!project) return false;
    // A turn in flight keeps writing into the folder it started in; moving the
    // conversation under it would split its work across two folders.
    if (get().runningSessions[id]) {
      toast.error(i18n.t("nav:history.moveBusy"));
      return false;
    }
    if (get().movingSessions[id]) return false;
    const settle = () =>
      set((s) => {
        const movingSessions = { ...s.movingSessions };
        delete movingSessions[id];
        return { movingSessions };
      });
    set((s) => ({ movingSessions: { ...s.movingSessions, [id]: projectId } }));
    try {
      const moved = await moveSessionToProjectCmd(id, projectId);
      set((s) => ({
        sessions: s.sessions.map((x) => (x.id === id ? { ...x, directory: moved.directory } : x)),
      }));
      settle();
      const link = moved.link?.split(/[\\/]/).pop();
      toast.success(
        link
          ? i18n.t("nav:history.movedLinked", { project: project.name, link })
          : i18n.t("nav:history.moved", { project: project.name }),
      );
      // The project's index changed with the move; the project list carries it.
      if (moved.link) void get().refreshProjects();
    } catch (err) {
      settle();
      toast.error(i18n.t("nav:history.moveFailed", { detail: err instanceof Error ? err.message : String(err) }));
      return false;
    }
    void get().refreshSessions();
    return true;
  },

  setSessionArchived: async (id, archived) => {
    const c = clientForSession(get, id);
    if (!c) return false;
    try {
      await c.setSessionArchived(id, archived);
    } catch (err) {
      set({ error: err instanceof Error ? err.message : String(err) });
      return false;
    }
    // The sidebar's window holds only ACTIVE conversations, so an archived one
    // leaves it at once; a restored one comes back with the next refresh.
    set((s) => ({ sessions: s.sessions.filter((x) => x.id !== id) }));
    if (!archived) void get().refreshSessions();
    return true;
  },

  hideExample: (id) => {
    const next = Array.from(new Set([...get().hiddenExamples, id]));
    if (typeof window !== "undefined") window.localStorage.setItem(HIDDEN_KEY, JSON.stringify(next));
    set({ hiddenExamples: next });
  },

  // Install a skill (#1). Installed skills land in the app profile's user
  // skills dir, which OpenCode scans for every workspace — writing them into
  // the session's own .opencode/skills/ loses them with that dated folder (#61).
  installSkill: async (text) => {
    // A pasted SKILL.md needs no model: the app writes it itself. This also
    // works before any provider is configured.
    if (isTauri && looksLikeSkillFile(text)) {
      try {
        const name = await installSkillMarkdown(text);
        // The sidecar restarted to rediscover it — pick the new list up.
        await get().connectRetry();
        await get().loadCatalog();
        toast.success(i18n.t("pages:skills.install.installed", { name }));
        return { kind: "installed", name };
      } catch (err) {
        set({ error: err instanceof Error ? err.message : String(err) });
        return null;
      }
    }
    if (!client) {
      set({ error: "Connect the runtime first to install skills." });
      return null;
    }
    try {
      // Installing a skill is not part of whatever project happens to be open:
      // give it its own plain dated folder (what any new session gets) so the
      // session does not end up filed under that project. Nobody pinned this
      // folder, so the user's next new session goes back to the default.
      if (isTauri) {
        await get().switchWorkspace({ dated: datedWorkspaceName() });
        set((s) => forgetDraftFolder(s, DRAFT_KEY));
        if (get().status !== "ready" || !client) {
          throw new Error("Runtime did not reconnect after creating the install folder.");
        }
      }
      // Snapshot: whatever the agent adds on top of this is what gets adopted.
      // Only the desktop can adopt (the profile lives on the host) — over the
      // web the skill stays workspace-scoped, which is all a web client can do.
      if (isTauri) {
        pendingSkillInstall = {
          sessionId: null,
          known: await workspaceSkillNames().catch(() => []),
        };
      }
      const title = i18n.t("pages:skills.install.sectionTitle");
      const id = await client.createSession(title);
      if (pendingSkillInstall) pendingSkillInstall.sessionId = id;
      await get().refreshSessions();
      // Its OWN Screen with its own pane. Binding the install onto whatever pane
      // happened to be focused took over a conversation the user was in the
      // middle of — an install is a new piece of work, not a hijack.
      // Filed under Default, like the session itself: an install belongs to
      // no project.
      useLayoutStore.getState().openInNewGroup(id, DEFAULT_PROJECT);
      // The turn goes through the normal send path (echo, running lock, error
      // line, stream folding) — hand-rolling the POST left the pane with no
      // message, no spinner and no way to tell a failure from a slow model.
      // Both texts are localized: the thread shows one short ask around what the
      // user typed, the model gets the full install instructions.
      const echo = i18n.t("pages:skills.install.echo", { input: text });
      const prompt = i18n.t("pages:skills.install.agentPrompt", { input: text });
      const model = modelForSession(get(), id).model;
      // Deliberately not awaited: the caller opens the new pane immediately and
      // watches the turn there (performTurn reports failures into the thread).
      void performTurn(
        set,
        get,
        echo,
        (sid) => withRetry(() => client!.sendPrompt(sid, prompt, undefined, model)),
        // A skill install always runs on OpenCode, which streams its turn.
        false,
        false,
        id,
      );
      return { kind: "session", id };
    } catch (err) {
      pendingSkillInstall = null;
      set({ error: err instanceof Error ? err.message : String(err) });
      return null;
    }
  },

  syncPaneStreams: (directories) => {
    // The foreground `client` already streams the active folder. Open one
    // background stream per OTHER folder shown, and close streams for folders
    // no longer tiled. On the web these go through the gateway's /event, which
    // takes the folder the same way the sidecar does.
    if (!opencodeClient) return;
    const foreground = get().workspace;
    const wanted = new Set(directories.filter((d): d is string => !!d && d !== foreground));
    for (const dir of [...streamClients.keys()]) {
      // The FOREGROUND folder's stream still closes at once — the foreground
      // client covers it, and two live streams would fold every event twice.
      // Anything else only leaves the tiled set, which a screen switch does to
      // a whole screen's worth of folders at a time; give those a grace period.
      if (!wanted.has(dir)) {
        if (dir === foreground) removeStreamClient(dir);
        else retireStreamClient(dir);
      }
    }
    for (const dir of wanted) {
      // Back before its retirement fired: keep the stream, cancel the timer.
      cancelStreamRetirement(dir);
      if (streamClients.has(dir)) continue;
      const c = new OpenCodeClient({
        baseUrl: streamBaseUrl,
        directory: dir,
        password: streamPassword,
        eventStream,
      });
      if (sharedEventHandler) c.onEvent(sharedEventHandler);
      streamClients.set(dir, c);
      // Best-effort: a background stream that can't open just leaves that pane
      // non-live until it's focused (foreground reconnect covers it).
      void c.connect().catch(() => {});
    }
  },
}));

// A turn that ends on its own sends the next queued message, one per turn. A
// stopped or failed one does not: the user stopped for a reason, and a queue
// fired into a failing provider would only fail again. Those queues stay put
// for the user to send or remove.
useRuntimeStore.subscribe((s, prev) => {
  if (s.runningSessions === prev.runningSessions) return;
  for (const sid of Object.keys(prev.runningSessions)) {
    if (s.runningSessions[sid] || interruptedSessions.has(sid) || erroredSessions.has(sid)) continue;
    const head = s.queuedPrompts[sid]?.[0];
    // Outside the listener: sending sets state, and this one is mid-dispatch.
    if (head) queueMicrotask(() => useRuntimeStore.getState().sendQueuedPrompt(sid, head.id));
  }
});

/**
 * Is this Screen a new conversation nobody has touched — nothing sent or
 * sending, nothing typed or attached in its composer? Such a Screen is a
 * leftover the moment the user goes elsewhere (see `discardUntouchedDraft`).
 *
 * `active`: whether it is the Screen on display. A focused draft whose first
 * send just created its session shows that session (`currentId`, see
 * SessionView) before the pane is re-bound — it is not untouched, whatever its
 * empty draft slot says.
 */
export function isUntouchedDraft(group: LayoutGroup, active: boolean): boolean {
  const leaf = draftLeafOf(group);
  if (!leaf) return false;
  const key = draftKeyFor(leaf.id);
  const { threads, sendingSessions, currentId } = useRuntimeStore.getState();
  if (active && group.focusedLeafId === leaf.id && currentId) return false;
  return !threads[key]?.blocks.length && !sendingSessions[key] && !hasParkedDraft(key);
}

/** Leaving a new conversation nobody touched discards it: its Screen closes
 *  (or, as its project's only Screen, becomes the project's home), and its
 *  "New session" row goes with it. Anything typed, attached or sent keeps it. */
useLayoutStore.subscribe((s, prev) => {
  if (s.activeGroupId === prev.activeGroupId) return;
  const left = prev.groups.find((g) => g.id === prev.activeGroupId);
  if (left && s.groups.some((g) => g.id === left.id) && isUntouchedDraft(left, true)) {
    useLayoutStore.getState().closeGroup(left.id);
  }
});

/** At launch, untouched new conversations saved with the layout are dropped —
 *  an unsent draft only ever lived in memory, so none of them hold anything.
 *  The Screen on display stays: it is where the user is. */
export function pruneUntouchedDrafts(): void {
  const { groups, activeGroupId, closeGroup } = useLayoutStore.getState();
  for (const g of groups) {
    if (g.id !== activeGroupId && isUntouchedDraft(g, false)) closeGroup(g.id);
  }
}
pruneUntouchedDrafts();

/** Dated folder name like `2026-07-04-1615` for a fresh per-session workspace. */
export function datedWorkspaceName(now = new Date()): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}-${p(now.getHours())}${p(now.getMinutes())}`;
}

export interface FoldState {
  blocks: ThreadBlock[];
  index: Record<string, number>;
  /** Set only when the event replaced the task list; absent keeps the last. */
  todos?: TodoItem[];
}

/** A todo tool's `todos` input as the app's task list; null when it is not one. */
export function todosFromInput(input: unknown): TodoItem[] | null {
  const raw = (input as { todos?: unknown } | undefined)?.todos;
  if (!Array.isArray(raw)) return null;
  const statuses = ["pending", "in_progress", "completed", "cancelled"];
  return raw.flatMap((t): TodoItem[] =>
    t && typeof t.content === "string" && statuses.includes(t.status)
      ? [{ content: t.content, status: t.status }]
      : [],
  );
}

/** Pure reducer: fold one normalized OpenCode event into a thread's blocks. */
/**
 * Tidy a tool-call title for the conversation: show workspace files by their
 * relative path (`demo/analyze.py`), not the full `/Users/.../OpenScience/...`
 * absolute path, so the thread reads like a researcher's log, not a shell trace.
 * The workspace path never contains spaces (by design), so a space-free run
 * ending in `OpenScience/` matches it whether or not it has a leading slash
 * (OpenCode's write-tool titles drop it).
 */
export function tidyToolTitle(title: string): string {
  return title.replace(/[^\s]*OpenScience\//g, "").trim() || title;
}

/**
 * De-noise a bash command for the one-line title: collapse whitespace and
 * strip leading `cd <dir> &&` / `cd <dir>;` hops (repeatedly), so the step
 * reads `python train.py --mode teacher`, not `cd output/very/long/path && …`.
 * The full command stays available in the expanded detail.
 */
export function humanizeCommand(command: string): string {
  let c = command.replace(/\s+/g, " ").trim();
  for (;;) {
    const m = /^cd\s+(?:"[^"]*"|'[^']*'|[^\s;&|]+)\s*(?:&&|;)\s*/.exec(c);
    if (!m) break;
    c = c.slice(m[0].length);
  }
  return c || command.trim();
}

/**
 * Progress bars (tqdm, pip, curl) redraw lines with `\r` — keep only what
 * each line last drew so live output shows one updating line, not hundreds.
 */
export function foldCarriageReturns(text: string): string {
  return text
    .split("\n")
    .map((line) => line.slice(line.lastIndexOf("\r") + 1))
    .join("\n");
}

/** Live-tail cap: enough for a handful of lines, tiny in the store. */
const LIVE_TAIL_MAX = 4_000;
/** Expanded-detail cap: plenty to read inline, never megabytes in the store. */
const DETAIL_MAX = 64_000;
const capTail = (t: string, max: number) => (t.length > max ? "…" + t.slice(-max) : t);
const capHead = (t: string, max: number) => (t.length > max ? t.slice(0, max) + "\n…" : t);

const str = (v: unknown) => (typeof v === "string" ? v : "");
const EDIT_TOOLS = new Set(["edit", "str_replace_editor", "apply_patch"]);

/**
 * Verb + subject for a tool step ("Ran" + `python train.py …`, "Created" +
 * `demo/analyze.py`) — recognizable at a glance, Codex-style. Tools without
 * a natural verb keep the old title fallback chain (server title → command →
 * file path → tool name).
 */
export function toolPresentation(
  tool: string,
  title: string | undefined,
  input?: Record<string, unknown>,
): { verb?: ToolVerb; title: string } {
  const command = str(input?.command);
  const filePath = str(input?.filePath) || str(input?.path);
  const fallback = tidyToolTitle(title?.trim() || command || filePath || tool || "tool");
  const file = filePath ? tidyToolTitle(filePath) : "";
  switch (tool) {
    case "bash":
      return { verb: "Ran", title: command ? humanizeCommand(tidyToolTitle(command)) : fallback };
    case "write":
    case "create":
      return { verb: "Created", title: file || fallback };
    case "edit":
    case "str_replace_editor":
    case "apply_patch":
      return { verb: "Edited", title: file || fallback };
    case "read":
      return { verb: "Read", title: file || fallback };
    case "grep":
    case "glob":
      return { verb: "Searched", title: str(input?.pattern) || fallback };
    case "list":
      return { verb: "Listed", title: file || fallback };
    case "webfetch":
      return { verb: "Fetched", title: str(input?.url) || fallback };
    default:
      return { title: fallback };
  }
}

export function foldEvent(
  state: FoldState,
  event: OpenCodeEvent,
  opts?: { shellTurn?: boolean },
): FoldState {
  const blocks = [...state.blocks];
  const index = { ...state.index };
  switch (event.type) {
    case "text.updated": {
      // A ```review fence in the agent's text becomes a structured reviewer card.
      const { clean, review } = splitReview(event.text);
      const key = `text:${event.partId}`;
      const id = event.messageID ? { messageID: event.messageID } : {};
      if (key in index) {
        // Keep whatever `message.usage` already stamped on this block — the
        // turn's tokens arrive on their own event, interleaved with the text.
        const prev = blocks[index[key]];
        const kept = prev.kind === "agent" ? prev : undefined;
        blocks[index[key]] = {
          ...kept,
          kind: "agent",
          markdown: clean,
          ...id,
        };
      } else if (clean) {
        blocks.push({ kind: "agent", markdown: clean, ...id });
        index[key] = blocks.length - 1;
      }
      if (review) {
        const rkey = `review:${event.partId}`;
        if (rkey in index) blocks[index[rkey]] = review;
        else {
          blocks.push(review);
          index[rkey] = blocks.length - 1;
        }
      }
      return { blocks, index };
    }
    case "tool.updated": {
      // The interactive `question`/`permission` tools render as their own
      // answerable card (InteractionPrompt), not as a blank thread row. `todo*`
      // tools only report an opaque "N todos" count with no useful content —
      // pure noise in the conversation, so drop them. A todo tool's input is
      // the task list itself, which the composer shows instead.
      if (/todo/i.test(event.tool)) {
        const todos = todosFromInput(event.input);
        return todos ? { blocks, index, todos } : { blocks, index };
      }
      if (/question|permission|^ask$/i.test(event.tool)) return { blocks, index };
      const key = `tool:${event.callId}`;
      const command = str(event.input?.command);
      const filePath = str(event.input?.filePath) || str(event.input?.path);
      const content = str(event.input?.content);
      // Some updates omit fields earlier ones carried (a task tool names its
      // subagent session once; time.start only rides the first events) —
      // carry them over from the previous version of the block.
      const prev = key in index ? blocks[index[key]] : undefined;
      const prevTool = prev?.kind === "tool-call" ? prev : undefined;
      const childSessionId = event.childSessionId ?? prevTool?.childSessionId;
      const startedAt = event.startedAt ?? prevTool?.startedAt;
      const endedAt = event.endedAt ?? prevTool?.endedAt;
      // Edit tools report a proper unified diff in metadata on completion;
      // until (or without) that, synthesize a minimal old→new view.
      const diff =
        event.diff ??
        prevTool?.diff ??
        (EDIT_TOOLS.has(event.tool) && (str(event.input?.oldString) || str(event.input?.newString))
          ? [
              ...str(event.input?.oldString).split("\n").map((l) => `- ${l}`),
              ...str(event.input?.newString).split("\n").map((l) => `+ ${l}`),
            ].join("\n")
          : undefined);
      const { verb, title } = toolPresentation(event.tool, event.title, event.input);
      const block: ThreadBlock = {
        kind: "tool-call",
        title,
        status: event.status,
        tool: event.tool,
        ...(verb ? { verb } : {}),
        ...(command ? { command } : {}),
        ...(filePath ? { filePath: tidyToolTitle(filePath) } : {}),
        ...(content ? { content: capHead(content, DETAIL_MAX) } : {}),
        ...(diff ? { diff: capHead(diff, DETAIL_MAX) } : {}),
        // Live stdout tail while running — the "is it alive?" signal.
        ...(event.status === "running" && event.partialOutput
          ? { partialOutput: capTail(foldCarriageReturns(event.partialOutput), LIVE_TAIL_MAX) }
          : {}),
        ...(event.output?.trim()
          ? { output: capTail(foldCarriageReturns(event.output), DETAIL_MAX).replace(/\s+$/, "") }
          : {}),
        ...(startedAt ? { startedAt } : {}),
        ...(endedAt ? { endedAt } : {}),
        ...(childSessionId ? { childSessionId } : {}),
        // A user-typed "!" command ran for its output — its detail opens by
        // default. Agent bash steps stay quiet one-liners until expanded.
        ...(opts?.shellTurn && event.tool === "bash" && event.output?.trim()
          ? { outputSummary: event.output.replace(/\s+$/, "") }
          : {}),
      };
      if (key in index) blocks[index[key]] = block;
      else {
        blocks.push(block);
        index[key] = blocks.length - 1;
      }
      // Surface a file the agent wrote as a traceable artifact (deduped by path).
      const artifact = deriveArtifact(event);
      if (artifact) {
        const akey = `artifact:${artifact.path}`;
        if (akey in index) blocks[index[akey]] = artifact;
        else {
          blocks.push(artifact);
          index[akey] = blocks.length - 1;
        }
      }
      const presentation = deriveArtifactPresentation(event);
      if (presentation?.display === "inline") {
        const pkey = `presentation:${event.callId}`;
        if (pkey in index) blocks[index[pkey]] = presentation.artifact;
        else {
          blocks.push(presentation.artifact);
          index[pkey] = blocks.length - 1;
        }
      }
      return { blocks, index };
    }
    case "reasoning.updated": {
      const key = `reasoning:${event.partId}`;
      const block: ThreadBlock = { kind: "reasoning", text: event.text };
      if (key in index) blocks[index[key]] = block;
      else {
        blocks.push(block);
        index[key] = blocks.length - 1;
      }
      return { blocks, index };
    }
    case "todos.updated":
      return { blocks, index, todos: event.todos };
    case "session.compacted": {
      // One marker per compaction, appended where it happened so the reader
      // can see which stretch of the conversation was summarized away. Nothing
      // since the last marker means this is the same compaction delivered again.
      if (blocks[blocks.length - 1]?.kind === "compaction") return { blocks, index };
      blocks.push({
        kind: "compaction",
        auto: event.auto,
        ...(event.overflow ? { overflow: true } : {}),
        at: Date.now(),
        ...(event.summary ? { summary: event.summary } : {}),
        ...(event.tokens ? { tokens: event.tokens } : {}),
      });
      return { blocks, index };
    }
    case "message.usage": {
      // Stamp the turn's tokens onto every text block that message produced —
      // one turn can emit several (a tool call splits the answer in two), and
      // each of them belongs to the same accounting. Republished throughout
      // the turn, so this overwrites rather than accumulates.
      let touched = false;
      for (let i = blocks.length - 1; i >= 0; i--) {
        const b = blocks[i];
        if (b.kind !== "agent" || b.messageID !== event.messageID) continue;
        blocks[i] = {
          ...b,
          usage: event.usage,
          ...(event.created ? { created: event.created } : {}),
          ...(event.completed ? { completed: event.completed } : {}),
        };
        touched = true;
      }
      // Usage can land before the text it belongs to (a turn that called tools
      // first reports tokens with no answer yet). Nothing to stamp; the next
      // republish after the text arrives carries the same numbers.
      return touched ? { blocks, index } : state;
    }
    case "context.usage": {
      // ACP's accounting is SESSION-scoped, not per message: how much the whole
      // conversation holds and how large the window is. It lands on the newest
      // answer, which is where a reader asks "how full is it right now" — the
      // same row OpenCode's per-message numbers appear in.
      for (let i = blocks.length - 1; i >= 0; i--) {
        const b = blocks[i];
        if (b.kind !== "agent") continue;
        if (b.contextUsage?.used === event.used && b.contextUsage.size === event.size) return state;
        blocks[i] = { ...b, contextUsage: { used: event.used, size: event.size } };
        return { blocks, index };
      }
      // Nothing to stamp yet: a turn that reports usage before writing an
      // answer. The agent reports again as the turn goes on.
      return state;
    }
    case "session.idle": {
      const last = blocks[blocks.length - 1];
      // A turn that already ended in a red line must not then be told it is
      // "done": the server emits session.idle after a failed turn too, so the
      // error and a cheerful "done" appeared one under the other and a request
      // that never ran read as a completed one (#114). Covers "Interrupted"
      // from the Stop path for the same reason.
      if (last?.kind === "status-line" && (last.tone === "done" || last.tone === "error")) {
        return { blocks, index };
      }
      // A compaction run on its own (idle, or /compact) ends in session.idle
      // too. Its marker already says it finished; a "done" under it repeated
      // the previous turn's.
      if (last?.kind === "compaction") return { blocks, index };
      blocks.push({ kind: "status-line", text: "done", tone: "done" });
      return { blocks, index };
    }
    default:
      return state;
  }
}

/**
 * One-line live activity of a subagent, derived from its folded thread:
 * the latest tool step's title, "Writing…" while it streams text, and
 * "Working…" before anything is known (e.g. right after an app reload).
 */
export function subagentActivity(blocks?: ThreadBlock[]): string {
  for (let i = (blocks?.length ?? 0) - 1; i >= 0; i--) {
    const b = blocks![i];
    if (b.kind === "tool-call") return b.title;
    if (b.kind === "agent") return "Writing…";
  }
  return "Working…";
}

function mapToolStatus(status?: string): ToolCallStatus {
  switch (status) {
    case "running":
      return "running";
    case "completed":
      return "success";
    case "error":
      return "failed";
    default:
      return "pending";
  }
}

/** Convert loaded message history into thread blocks. */
/** The agent mode a session's history says it is in: the last user message's
 *  agent (upstream stamps every user message; unknown agents read as build). */
export function lastAgentMode(messages: HistoryMessage[]): AgentMode {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    // Only the two modes the pill can show count. A turn on any other agent —
    // the auto-review's `reviewer`, a custom primary — says nothing about which
    // mode the user left the composer in, so it is skipped rather than read as
    // Build (which would silently drop a session out of Plan mode on reload).
    if (m.role === "user" && (m.agent === "plan" || m.agent === "build")) return m.agent;
  }
  return "build";
}

/**
 * A user message the runtime reports, folded into a thread.
 *
 * Usually it is our own send, already shown as an id-less echo: the echo gets
 * the server's id (the handle for editing it later), matched by its words — or,
 * when this window has a send in flight and the words differ (a command's
 * echo, say), the newest id-less echo is ours. Otherwise the message came from
 * somewhere else — another agent, another tab, the CLI, a web account — and is
 * added, as a reload would show it. Null when there is nothing to change.
 *
 * Tagging used to happen on `message.agent`, by position: the newest id-less
 * block got the id. A message from elsewhere then stamped its id onto an old
 * `!` shell echo and was never shown.
 */
export function foldUserMessage(
  blocks: ThreadBlock[],
  messageID: string,
  text: string,
  opts: { sendingHere: boolean; asTypedCommand: (text: string) => string | undefined },
): ThreadBlock[] | null {
  const shown = opts.asTypedCommand(text) ?? text;
  // Already shown. A message of several text parts arrives a part at a time,
  // each event carrying the text so far: let it grow. Anything else (our own
  // echo of a command, say) keeps the words it has.
  const known = blocks.findIndex((b) => b.kind === "user" && b.messageID === messageID);
  if (known >= 0) {
    const b = blocks[known] as Extract<ThreadBlock, { kind: "user" }>;
    if (b.text === shown || !shown.startsWith(b.text)) return null;
    const next = [...blocks];
    next[known] = { ...b, text: shown };
    return next;
  }
  const squash = (t: string) => t.split(/\s+/).filter(Boolean).join(" ");
  // A failed echo never reached the server, so no server message is its copy.
  const untagged = (b: ThreadBlock) =>
    b.kind === "user" && !b.messageID && !b.failed && !b.text.startsWith("! ");
  let at = -1;
  for (let i = blocks.length - 1; i >= 0; i--) {
    const b = blocks[i];
    if (untagged(b) && b.kind === "user" && squash(b.text) === squash(shown)) {
      at = i;
      break;
    }
  }
  if (at < 0 && opts.sendingHere) {
    for (let i = blocks.length - 1; i >= 0 && at < 0; i--) if (untagged(blocks[i])) at = i;
  }
  const next = [...blocks];
  if (at >= 0) {
    next[at] = { ...(blocks[at] as Extract<ThreadBlock, { kind: "user" }>), messageID };
    return next;
  }
  next.push({ kind: "user", text: shown, messageID });
  return next;
}

/** OpenCode stores a slash command's EXPANDED template as the user message —
 *  this recovers the "/name args" the user actually typed, or undefined when
 *  the text is no command's expansion. Templates either embed a $ARGUMENTS
 *  placeholder anywhere (match prefix + suffix around it, e.g. the goal
 *  plugin's <goal_command_arguments> block) or carry no placeholder (typed args
 *  are appended after the template, no marker). Longest template first, so one
 *  template being a prefix of another's expansion can't mis-attribute. */
export function commandEchoReader(commands?: CommandInfo[]): (text: string) => string | undefined {
  const templates = (commands ?? [])
    .filter((c) => c.template?.trim())
    .map((c) => ({ name: c.name, template: c.template!.trim() }))
    .sort((a, b) => b.template.length - a.template.length);
  return (text: string): string | undefined => {
    for (const t of templates) {
      const at = t.template.indexOf("$ARGUMENTS");
      if (at < 0) {
        if (!text.startsWith(t.template)) continue;
        const args = text.slice(t.template.length).trim();
        return args ? `/${t.name} ${args}` : `/${t.name}`;
      }
      const prefix = t.template.slice(0, at);
      const suffix = t.template.slice(at + "$ARGUMENTS".length).trimEnd();
      if (!text.startsWith(prefix)) continue;
      const rest = text.trimEnd();
      if (suffix && !rest.endsWith(suffix)) continue;
      const args = rest.slice(prefix.length, suffix ? rest.length - suffix.length : undefined).trim();
      return args ? `/${t.name} ${args}` : `/${t.name}`;
    }
    return undefined;
  };
}

export function historyToThread(messages: HistoryMessage[], commands?: CommandInfo[]): FoldState {
  const blocks: ThreadBlock[] = [];
  let todos: TodoItem[] | undefined;
  const asTypedCommand = commandEchoReader(commands);
  // A step frozen mid-run (the runtime restarted or the turn was killed before
  // it finished) must not spin forever in history — render it quietly and say
  // once, at the end of THAT turn, that it was interrupted. Per turn, not per
  // session: one stuck step must not mark every later, finished turn.
  let interrupted = false;
  const closeTurn = () => {
    if (!interrupted) return;
    blocks.push({
      kind: "status-line",
      text: "Interrupted — this turn did not finish. Send a new message to continue.",
      tone: "error",
    });
    interrupted = false;
  };
  // A user-typed "!" command is recorded as a synthetic user text plus a bash
  // tool part on the next assistant message. Render it like the live path:
  // the "! cmd" echo and the output inline — never the synthetic marker text.
  let shellTurn = false;
  // Once the history is malformed EVERY later turn fails the same way, so a
  // session reopens with a run of identical errors — the reporter of #114 had
  // three. One repair offer, on the last of them: the fix is the same for all,
  // and a stack of identical cards reads as a stack of separate problems.
  const lastMalformed = messages.reduce(
    (at, m, index) => (m.error && MALFORMED_HISTORY.test(m.error) ? index : at),
    -1,
  );
  for (const [messageIndex, m] of messages.entries()) {
    // A user-role message (a new prompt, or OpenCode's compaction carrier)
    // starts a new turn, so the previous one is over.
    if (m.role === "user") closeTurn();
    // Compaction is checked before the role split, because OpenCode stores the
    // marker on a message with role "user" (SessionCompaction.create opens one
    // solely to hang the part off). Reading it only on assistant messages made
    // every reopened conversation lose the seam — turns disappear from the
    // model's view with nothing on screen to say why.
    const compaction = m.parts.find((p) => p.type === "compaction");
    if (compaction) {
      // One that failed or was interrupted compacted nothing: no marker.
      if (compaction.failed) continue;
      const c = compaction as unknown as { auto?: boolean; overflow?: boolean; summary?: string; tokens?: number };
      blocks.push({
        kind: "compaction",
        auto: c.auto !== false,
        ...(c.overflow ? { overflow: true } : {}),
        // The part carries no clock of its own, so its message dates it.
        ...(m.created ? { at: m.created } : {}),
        ...(c.summary ? { summary: c.summary } : {}),
        ...(c.tokens ? { tokens: c.tokens } : {}),
      });
      // That message exists only to carry the marker — it has no text to show.
      continue;
    }
    if (m.role === "user") {
      // The task list belongs to its turn: a later prompt starts with none.
      todos = undefined;
      shellTurn = m.parts.some((p) => p.type === "text" && p.synthetic);
      if (shellTurn) continue;
      const text = m.parts
        .filter((p) => p.type === "text")
        .map((p) => p.text ?? "")
        .join("")
        .trim();
      // The app's own auto-review turn (#72): the user never wrote it, so it is
      // not shown as their message — on reload as well as live. The reviewer's
      // answer and its findings card stay. Goal mode's auto-continue turns are
      // hidden the same way: the plugin writes them straight into the session,
      // and the pill (not a wall of policy text) is where a goal reports itself.
      if (text === AUTO_REVIEW_PROMPT || isGoalInjectedPrompt(text)) continue;
      const command = asTypedCommand(text);
      // Tag with the message id so the row can be edited (revert + resend).
      // A "/command" echo keeps the id too — editing re-runs the command.
      const id = m.id ? { messageID: m.id } : {};
      if (command) blocks.push({ kind: "user", text: command, ...id });
      else if (text) blocks.push({ kind: "user", text, ...id });
    } else {
      // Same accounting the live stream stamps on, recovered from the stored
      // message so a reopened conversation shows the identical meta line.
      const meta = {
        ...(m.id ? { messageID: m.id } : {}),
        ...(m.created ? { created: m.created } : {}),
        ...(m.completed ? { completed: m.completed } : {}),
        ...(m.usage ? { usage: m.usage } : {}),
      };
      for (const p of m.parts) {
        if (p.type === "text" && p.text?.trim()) {
          const { clean, review } = splitReview(p.text);
          if (clean) blocks.push({ kind: "agent", markdown: clean, ...meta });
          if (review) blocks.push(review);
        }
        else if (p.type === "reasoning" && p.text?.trim()) {
          blocks.push({ kind: "reasoning", text: p.text });
        }
        else if (p.type === "tool") {
          // Interactive tools are surfaced by InteractionPrompt, not the thread;
          // `todo*` tools are opaque "N todos" noise — skip both, keeping the
          // last todo list for the composer.
          if (/todo/i.test(p.tool ?? "")) {
            todos = todosFromInput(p.state?.input) ?? todos;
            continue;
          }
          if (/question|permission|^ask$/i.test(p.tool ?? "")) continue;
          const status = mapToolStatus(p.state?.status);
          const frozen = status === "running" || status === "pending";
          if (frozen) interrupted = true;
          const command = str(p.state?.input?.command);
          const filePath = str(p.state?.input?.filePath) || str(p.state?.input?.path);
          const content = str(p.state?.input?.content);
          const diff =
            str(p.state?.metadata?.diff) ||
            (EDIT_TOOLS.has(p.tool ?? "") &&
            (str(p.state?.input?.oldString) || str(p.state?.input?.newString))
              ? [
                  ...str(p.state?.input?.oldString).split("\n").map((l) => `- ${l}`),
                  ...str(p.state?.input?.newString).split("\n").map((l) => `+ ${l}`),
                ].join("\n")
              : "");
          const userShell = shellTurn && p.tool === "bash";
          if (userShell) blocks.push({ kind: "user", text: `! ${command}` });
          const { verb, title } = toolPresentation(p.tool ?? "", p.state?.title, p.state?.input);
          blocks.push({
            kind: "tool-call",
            title,
            status: frozen ? "pending" : status,
            tool: p.tool,
            ...(verb ? { verb } : {}),
            ...(command ? { command } : {}),
            ...(filePath ? { filePath: tidyToolTitle(filePath) } : {}),
            ...(content ? { content: capHead(content, DETAIL_MAX) } : {}),
            ...(diff ? { diff: capHead(diff, DETAIL_MAX) } : {}),
            ...(p.state?.output?.trim()
              ? { output: capTail(foldCarriageReturns(p.state.output), DETAIL_MAX).replace(/\s+$/, "") }
              : {}),
            ...(typeof p.state?.time?.start === "number" ? { startedAt: p.state.time.start } : {}),
            ...(typeof p.state?.time?.end === "number" ? { endedAt: p.state.time.end } : {}),
            // The subagent session this task spawned. The live fold keeps it
            // from the event; rebuilding history dropped it, so every subagent
            // in a reloaded conversation became unopenable.
            ...(p.state?.metadata?.sessionId
              ? { childSessionId: p.state.metadata.sessionId }
              : {}),
            ...(userShell && p.state?.output?.trim()
              ? { outputSummary: p.state.output.replace(/\s+$/, "") }
              : {}),
          });
          const artifact = deriveArtifact({
            type: "tool.updated",
            sessionId: "",
            callId: "",
            tool: p.tool ?? "",
            status,
            input: p.state?.input,
            output: p.state?.output,
          });
          if (artifact) blocks.push(artifact);
          const presentation = deriveArtifactPresentation({
            type: "tool.updated",
            sessionId: "",
            callId: "",
            tool: p.tool ?? "",
            status,
            input: p.state?.input,
            output: p.state?.output,
          });
          if (presentation?.display === "inline") blocks.push(presentation.artifact);
        }
      }
      // A turn that ended in a provider/runtime error must say so on reload —
      // its live session.error is gone (SSE reconnect, app restart) and an
      // empty reply followed by "done" explains nothing. User-interrupted
      // turns are not errors; the trailing "Interrupted" line covers those.
      if (m.error && !/abort/i.test(m.error)) {
        // Same explanation the live line got: a restart is exactly when the user
        // no longer has the context to work out what to do about it.
        blocks.push({ kind: "status-line", text: explainRuntimeError(m.error), tone: "error" });
        // …and the same repair offer. The damage is on disk, so reopening the
        // session shows the failure again; without this the way out would exist
        // only in the tab that happened to be open when it first happened. The
        // scan runs off `messages`, already in hand — no fetch, unlike the live
        // path (#114).
        if (messageIndex === lastMalformed) blocks.push(historyRepairBlock(messages));
      }
      shellTurn = false;
    }
  }
  closeTurn();
  return { blocks, index: {}, ...(todos ? { todos } : {}) };
}
