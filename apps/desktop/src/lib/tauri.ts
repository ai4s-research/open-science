// Thin bridge to the Tauri Rust side. In a plain browser these are no-ops so the
// app still runs in `pnpm dev`; in the packaged desktop app they invoke Rust commands.

import { isGatewayWeb, gatewayGet, gatewayPost, signedInAccount } from "./webMode";
import { putAgentModel, putMemory, readSettings, writeSetting } from "./webSettings";
import type { Specialist } from "./specialists";

export const isTauri =
  typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

export interface OpenCodeCredentials {
  provider: string;
  apiKey: string;
  model: string;
  baseUrl?: string;
}

export type ConfigureResult =
  | { ok: true; path: string }
  | { ok: false; reason: "not-desktop" }
  | { ok: false; reason: "error"; message: string };

/** Start the bundled OpenCode sidecar (desktop only). Returns its base URL.
 *  Reuses a runtime it believes is running — see restartRuntime for when that
 *  belief is wrong. */
export async function startRuntime(): Promise<string | null> {
  if (!isTauri) return null;
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<string>("start_runtime");
}

/** Epoch ms the current sidecar started, 0 when none is running. Used to tell
 *  a turn that is streaming now from one left half-written by a runtime that
 *  has since died — see `turnStillStreaming`. */
export async function runtimeStartedAt(): Promise<number> {
  if (!isTauri) return 0;
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<number>("runtime_started_at");
}

/** Kill whatever sidecar is there and spawn a fresh one on a new port. For the
 *  case startRuntime cannot fix: the process is alive but has stopped serving,
 *  so nothing terminates, nothing clears the lifecycle, and reconnecting dials
 *  a port that will never answer. Returns the new base URL. */
export async function restartRuntime(): Promise<string | null> {
  if (!isTauri) return null;
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<string>("restart_runtime");
}

/** A sidecar that exited, with its own last words. `exits` counts every one
 *  since the app started: a runtime that is slow to listen has none, one that
 *  refuses to start has a new one per attempt (#118). */
export async function runtimeFailure(): Promise<{ exits: number; message: string } | null> {
  if (!isTauri) return null;
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<{ exits: number; message: string } | null>("runtime_failure");
}

/** The config that was moved aside because neither side could read it, once.
 *  Reading it clears it — the user is told when it happens, not every launch. */
export async function takeConfigQuarantineNotice(): Promise<string | null> {
  if (!isTauri) return null;
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<string | null>("take_config_quarantine_notice");
}

/**
 * Per-run password the sidecar requires on every request (desktop only —
 * browser dev talks to a user-run, passwordless `opencode serve`). Held in
 * memory on both sides; never persisted.
 */
export async function runtimePassword(): Promise<string | null> {
  if (!isTauri) return null;
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<string>("runtime_password");
}

export interface ProbedModel {
  id: string;
  /** Context window in tokens, when the endpoint reports one. */
  context?: number | null;
}

export interface ProbeResult {
  /** The base URL that served the list — the entered one with `/v1`
   *  appended when only that worked (relay gateways like RunAPI). */
  baseUrl: string;
  models: ProbedModel[];
}

/**
 * Ask a custom endpoint which models it serves, with context windows where
 * the server reports them (desktop only — the probe runs in Rust because
 * local model servers rarely send CORS headers). `kind` is "openai" or
 * "anthropic", matching the form's compatibility select.
 */
export async function probeEndpointModels(
  baseUrl: string,
  apiKey: string | undefined,
  kind: "openai" | "anthropic",
): Promise<ProbeResult> {
  if (!isTauri) return { baseUrl, models: [] };
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<ProbeResult>("probe_endpoint_models", { baseUrl, apiKey, kind });
}

/**
 * Model ids OpenCode Zen actually serves right now (desktop only — opencode.ai
 * sends no CORS headers, so the request runs in Rust). Throws when the list
 * cannot be fetched; callers must fail open rather than hide every model.
 */
export async function zenServedModelIds(): Promise<string[]> {
  if (!isTauri) return [];
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<string[]>("zen_models");
}

/**
 * Pick local files via the native dialog and copy them into the agent
 * workspace (desktop only). Returns the workspace file names; [] on cancel.
 */
/** One attached file, and whether attaching it COPIED the file into the
 *  workspace. Only a copy may be deleted when its chip is removed — a file that
 *  was already in the workspace was referenced in place, and deleting it would
 *  destroy the user's own data. See `attach_paths` in `osd-core`. */
export interface AttachedFile {
  name: string;
  copied: boolean;
}

/* Each attach command takes `dir`, the folder of the conversation the file is
 * for; without one it lands in the active workspace. */

export async function addFilesToWorkspace(dir?: string): Promise<AttachedFile[]> {
  if (!isTauri) return [];
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<AttachedFile[]>("add_files_to_workspace", { dir });
}

/**
 * Write text into the workspace as a file (desktop only), deduplicating the
 * name on collision. Returns the actual file name written.
 */
export async function addTextToWorkspace(
  filename: string,
  content: string,
  dir?: string,
): Promise<string> {
  if (!isTauri) throw new Error("not running in the desktop app");
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<string>("add_text_to_workspace", { filename, content, dir });
}

/** Write binary content (base64) into the workspace as `filename` (deduplicated).
 *  Used for pasted images. Returns the actual name written. */
export async function addBinaryToWorkspace(
  filename: string,
  base64: string,
  dir?: string,
): Promise<string> {
  if (!isTauri) throw new Error("not running in the desktop app");
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<string>("add_binary_to_workspace", { filename, base64, dir });
}

/** Copy explicit local file paths into the workspace (deduplicated). Used by
 *  drag-and-drop. Returns the names written. */
export async function addPathsToWorkspace(paths: string[], dir?: string): Promise<AttachedFile[]> {
  if (!isTauri) return [];
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<AttachedFile[]>("add_paths_to_workspace", { paths, dir });
}

/** Delete a file the composer copied in, when its chip is removed before the
 *  message is sent. Root-level names only — the backend refuses anything else,
 *  because only a copy lands there. */
export async function discardWorkspaceFile(name: string, dir?: string): Promise<void> {
  if (!isTauri) return;
  const { invoke } = await import("@tauri-apps/api/core");
  await invoke("discard_workspace_file", { name, dir });
}

/**
 * Explicitly import the user's OpenCode CLI login into the app's runtime
 * (desktop only). Returns false when there is no login to import; the
 * runtime applies the credentials at once.
 */
export async function importOpenCodeLogin(): Promise<boolean> {
  if (!isTauri) return false;
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<boolean>("import_opencode_login");
}

/** How agent actions get approved — the composer's Codex-style switch.
 *  "approve": dangerous shell commands (delete / install / remote / privilege)
 *  and web fetches prompt first, as does any path outside the workspace except
 *  the OS temp dirs. "full": nothing prompts, paths outside the workspace
 *  included. */
export type ApprovalMode = "approve" | "full";

/** The approval mode OpenCode's config currently holds ("approve" until changed). */
export async function getApprovalMode(): Promise<ApprovalMode> {
  if (!isTauri) return "approve";
  const { invoke } = await import("@tauri-apps/api/core");
  const mode = await invoke<string>("get_approval_mode");
  return mode === "full" ? "full" : "approve";
}

/** Switch the approval mode; the sidecar restarts — the caller must reconnect. */
export async function setApprovalMode(mode: ApprovalMode): Promise<void> {
  if (!isTauri) return;
  const { invoke } = await import("@tauri-apps/api/core");
  await invoke("set_approval_mode", { mode });
}

/** Write one exported conversation into a folder the user picked. Returns the
 *  file that was actually written — the name is derived from the title and
 *  de-duplicated, so nothing is silently overwritten. */
export async function writeExportFile(
  directory: string,
  name: string,
  contents: string,
): Promise<string> {
  if (!isTauri) throw new Error("Exporting needs the desktop app");
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<string>("write_export_file", { directory, name, contents });
}

/** The two memory layers. "global" is one Markdown file the runtime loads into
 *  every conversation; "project" is that folder's own AGENTS.md, loaded only
 *  for sessions working inside it. Session-only context is the conversation
 *  itself — it needs no file. */
export type MemoryScope = "global" | "project";

/** A memory layer's text; "" when it was never written. */
export async function readMemory(
  scope: MemoryScope,
  directory?: string | null,
): Promise<string> {
  if (isGatewayWeb) {
    const dir = directory ? `&dir=${encodeURIComponent(directory)}` : "";
    const r = await gatewayGet<{ text?: string }>(`/v1/memory?scope=${scope}${dir}`);
    return r?.text ?? "";
  }
  if (!isTauri) return "";
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<string>("read_memory", { scope, directory: directory ?? null });
}

/** Replace a memory layer. Saving an empty document clears it. */
export async function writeMemory(
  scope: MemoryScope,
  directory: string | null,
  text: string,
): Promise<void> {
  if (isGatewayWeb) return putMemory(scope, directory, text);
  if (!isTauri) return;
  const { invoke } = await import("@tauri-apps/api/core");
  await invoke("write_memory", { scope, directory, text });
}

/** Add a block to a memory layer, keeping what is already there. */
export async function appendMemory(
  scope: MemoryScope,
  directory: string | null,
  text: string,
): Promise<void> {
  if (!isTauri) return;
  const { invoke } = await import("@tauri-apps/api/core");
  await invoke("append_memory", { scope, directory, text });
}

/** Whether memory is applied to conversations at all. */
export async function getMemoryEnabled(): Promise<boolean> {
  if (isGatewayWeb) return (await readSettings().catch(() => new Map())).get("memory.enabled") === true;
  if (!isTauri) return false;
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<boolean>("get_memory_enabled");
}

/** Apply / stop applying memory; the sidecar restarts, so the caller reconnects. */
export async function setMemoryEnabled(enabled: boolean): Promise<void> {
  if (isGatewayWeb) return writeSetting("memory.enabled", enabled);
  if (!isTauri) return;
  const { invoke } = await import("@tauri-apps/api/core");
  await invoke("set_memory_enabled", { enabled });
}

/** Per-agent model overrides, `{ agent: "provider/model" }`. Agents that are
 *  absent follow the default model. */
export async function getAgentModels(): Promise<Record<string, string>> {
  if (isGatewayWeb) return (await gatewayGet<{ models?: Record<string, string> }>("/v1/agent-models"))?.models ?? {};
  if (!isTauri) return {};
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<Record<string, string>>("get_agent_models");
}

/** Pin one agent to a model, or pass "" to clear the override. OpenCode 2
 *  applies the config edit itself, without a sidecar restart. */
export async function setAgentModel(agent: string, model: string): Promise<void> {
  if (isGatewayWeb) return putAgentModel(agent, { model });
  if (!isTauri) return;
  const { invoke } = await import("@tauri-apps/api/core");
  await invoke("set_agent_model", { agent, model });
}

/** Per-agent reasoning-effort overrides, `{ agent: "high" }`. Agents that are
 *  absent run their model's default effort (#71). */
export async function getAgentVariants(): Promise<Record<string, string>> {
  if (isGatewayWeb) return (await gatewayGet<{ variants?: Record<string, string> }>("/v1/agent-models"))?.variants ?? {};
  if (!isTauri) return {};
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<Record<string, string>>("get_agent_variants");
}

/** Pin one agent to a reasoning-effort variant, or pass "" to clear it. */
export async function setAgentVariant(agent: string, variant: string): Promise<void> {
  if (isGatewayWeb) return putAgentModel(agent, { variant });
  if (!isTauri) return;
  const { invoke } = await import("@tauri-apps/api/core");
  await invoke("set_agent_variant", { agent, variant });
}

/** Network proxy for the sidecar: follow the OS, a fixed URL, or direct. */
export type ProxyMode = "system" | "custom" | "none";
export interface ProxySetting {
  mode: ProxyMode;
  /** The custom URL (empty unless mode is "custom"). */
  url: string;
  /** The proxy the sidecar would use right now; null ⇒ direct. */
  effective: string | null;
  /** Hosts (domain suffixes) that always connect directly — by default the
   *  mainland-China model providers, which are slow behind an overseas proxy. */
  bypass: string[];
  /** The running sidecar was started with a different proxy than `effective`
   *  (the system proxy changed since); re-applying the setting restarts it. */
  restartNeeded: boolean;
}

/** The persisted proxy setting (desktop only; null in browser). */
export async function getProxySetting(): Promise<ProxySetting | null> {
  if (!isTauri) return null;
  const { invoke } = await import("@tauri-apps/api/core");
  return await invoke<ProxySetting>("get_proxy_setting");
}

/** Persist the proxy setting; the sidecar restarts — the caller must reconnect. */
export async function setProxySetting(mode: ProxyMode, url: string, bypass: string[]): Promise<void> {
  if (!isTauri) return;
  const { invoke } = await import("@tauri-apps/api/core");
  await invoke("set_proxy_setting", { mode, url, bypass });
}

/** Remote Access gateway — one authenticated API for CLI / LAN web / tunnel.
 *  See docs/rfc/remote-access-gateway.md. */
export type GatewayMode = "full" | "read-only";
export interface GatewayStatus {
  enabled: boolean;
  /** false = loopback only (127.0.0.1); true = bound to the LAN (0.0.0.0). */
  lan: boolean;
  mode: GatewayMode;
  running: boolean;
  port: number | null;
  /** User-configured port; null means use the default (4098). */
  configuredPort: number | null;
  loopbackUrl: string | null;
  /** The LAN URL (with the detected local IP) when `lan` is on and reachable. */
  lanUrl: string | null;
  /** The bearer token clients authenticate with (blank until first enabled). */
  token: string;
  /** Web clients may open a shell here (full-access tokens only). */
  terminal: boolean;
  /** Web clients may run the configured ACP agents here (full access only). */
  acp: boolean;
  /** Web-started agent children running now, each with the published agent id
   *  it runs and the principal that started it — so the desktop can show and
   *  stop a child whose browser is gone. */
  remoteAgents: Array<{ id: string; agent: string; actor: string }>;
}

/** Current gateway status (desktop only; null in browser). */
export async function getGatewayStatus(): Promise<GatewayStatus | null> {
  if (!isTauri) return null;
  const { invoke } = await import("@tauri-apps/api/core");
  return await invoke<GatewayStatus>("gateway_status");
}

/** Absolute path of the bundled ACP agent script an external editor spawns
 *  (#14, server direction), or null when it is not present. */
export async function acpServerScript(): Promise<string | null> {
  if (!isTauri) return null;
  const { invoke } = await import("@tauri-apps/api/core");
  return await invoke<string | null>("acp_server_script");
}

/** How `osd` became reachable from a terminal — see `cli_shim.rs`. */
export type CliPathRoute = "already-on-path" | "shell-profile" | "user-environment" | "unreachable";

/** Where the bundled `osd` command is, and what was touched to make a terminal
 *  find it. The app arranges this on launch; the UI only reports it. */
export interface CliShimStatus {
  /** The bundled `osd` beside the app binary, or null in a build without it. */
  binary: string | null;
  /** The wrapper's path, whether or not it is there yet. */
  shim: string;
  installed: boolean;
  /** A file that is not ours already has that name. */
  occupied: boolean;
  route: CliPathRoute;
  /** The profile file that was extended, when that is how PATH was arranged. */
  profile: string | null;
  /** Shown only when nothing automatic worked: the line to add by hand. */
  pathHint: string | null;
}

/** Current state of the `osd` command (desktop only; null in browser). */
export async function getCliShimStatus(): Promise<CliShimStatus | null> {
  if (!isTauri) return null;
  const { invoke } = await import("@tauri-apps/api/core");
  return await invoke<CliShimStatus>("cli_shim_status");
}

/** A browser the user installed themselves that the agent can reach from the
 *  shell — as opposed to the one this app bundles and owns. */
export type UserBrowser = {
  appPath: string;
  /** The command the agent would run; null when the app is there but its CLI is not. */
  command: string | null;
};

export async function detectUserBrowser(): Promise<UserBrowser | null> {
  if (!isTauri) return null;
  const { invoke } = await import("@tauri-apps/api/core");
  return await invoke<UserBrowser | null>("detect_user_browser");
}

/** What computer use can do on this machine, and — on macOS — whether the two
 *  permissions its helper needs have been granted. */
export type ComputerUseStatus = {
  available: boolean;
  platform: string;
  helperAppPath: string | null;
  accessibility: "granted" | "not-granted" | "unsupported";
  screenshots: "granted" | "not-granted" | "unsupported";
  reason: string | null;
};

export async function getComputerUseStatus(): Promise<ComputerUseStatus | null> {
  if (!isTauri) return null;
  const { invoke } = await import("@tauri-apps/api/core");
  return await invoke<ComputerUseStatus>("computer_use_status");
}

/** Open the helper's own setup window. The permission is granted to the helper,
 *  by the user, in System Settings — nothing here can grant it for them. */
export async function openComputerUsePermissions(permission?: "accessibility" | "screenshots") {
  if (!isTauri) return;
  const { invoke } = await import("@tauri-apps/api/core");
  await invoke("open_computer_use_permissions", { permission: permission ?? null });
}

/** Redo the install — for an app that moved, or a launch that failed. */
export async function installCliShim(): Promise<CliShimStatus | null> {
  if (!isTauri) return null;
  const { invoke } = await import("@tauri-apps/api/core");
  return await invoke<CliShimStatus>("install_cli_shim");
}

/** Enable/disable + set binding and access mode; (re)binds the server. */
export async function setGatewayConfig(
  enabled: boolean,
  lan: boolean,
  mode: GatewayMode,
  port: number | null,
  terminal: boolean,
  acp: boolean,
): Promise<GatewayStatus | null> {
  if (!isTauri) return null;
  const { invoke } = await import("@tauri-apps/api/core");
  return await invoke<GatewayStatus>("set_gateway_config", { enabled, lan, mode, port, terminal, acp });
}

/** Stop one web-started agent child (Settings › Remote access). */
export async function stopRemoteAgent(id: string): Promise<void> {
  if (!isTauri) return;
  const { invoke } = await import("@tauri-apps/api/core");
  await invoke("gateway_stop_agent", { id });
}

/** Rotate the bearer token (old clients must re-enter the new one). */
export async function regenerateGatewayToken(): Promise<GatewayStatus | null> {
  if (!isTauri) return null;
  const { invoke } = await import("@tauri-apps/api/core");
  return await invoke<GatewayStatus>("regenerate_gateway_token");
}

/** Web accounts: names a browser can sign in with (Settings › Remote access). */
/** One thing done through the gateway (see osd-core `audit.rs`). */
export interface AuditEntry {
  time: string;
  actor: string;
  ip?: string;
  via?: string;
  action: string;
  target?: string;
  detail?: string;
  status: number;
}

export interface AuditFilter {
  actor?: string;
  target?: string;
  action?: string;
  since?: string;
  until?: string;
  limit?: number;
}

/** The gateway's audit log, newest first: the desktop reads it from disk, a
 *  browser signed in with the token asks the gateway. An account may not. */
export async function queryAudit(filter: AuditFilter): Promise<AuditEntry[]> {
  if (isTauri) {
    const { invoke } = await import("@tauri-apps/api/core");
    return await invoke<AuditEntry[]>("audit_query", { filter });
  }
  if (!isGatewayWeb || signedInAccount()) return [];
  const q = new URLSearchParams(Object.entries(filter).filter(([, v]) => v !== undefined).map(([k, v]) => [k, String(v)]));
  return (await gatewayGet<AuditEntry[]>(`/v1/audit?${q}`)) ?? [];
}

export async function listWebAccounts(): Promise<string[]> {
  if (!isTauri) return [];
  const { invoke } = await import("@tauri-apps/api/core");
  return await invoke<string[]>("web_accounts_list");
}

/** The owner passphrase: typed in a browser, it elevates the token so settings
 *  changes apply without this window's dialog. Setting or clearing it revokes
 *  every live elevation. */
export async function setOwnerPass(passphrase: string): Promise<void> {
  if (!isTauri) return;
  const { invoke } = await import("@tauri-apps/api/core");
  await invoke("owner_pass_set", { passphrase });
}

export async function clearOwnerPass(): Promise<void> {
  if (!isTauri) return;
  const { invoke } = await import("@tauri-apps/api/core");
  await invoke("owner_pass_clear");
}

export async function ownerPassIsSet(): Promise<boolean> {
  if (!isTauri) return false;
  const { invoke } = await import("@tauri-apps/api/core");
  return await invoke<boolean>("owner_pass_is_set");
}

/** Create an account, or give it a new password — which signs it out everywhere. */
export async function setWebAccount(name: string, password: string): Promise<void> {
  if (!isTauri) return;
  const { invoke } = await import("@tauri-apps/api/core");
  await invoke("web_account_set", { name, password });
}

export async function deleteWebAccount(name: string): Promise<void> {
  if (!isTauri) return;
  const { invoke } = await import("@tauri-apps/api/core");
  await invoke("web_account_delete", { name });
}

/** Hand the window's Screens to the gateway, for a web client to copy. */
export async function publishDesktopLayout(layout: string): Promise<void> {
  if (!isTauri) return;
  const { invoke } = await import("@tauri-apps/api/core");
  await invoke("publish_desktop_layout", { layout });
}

/** Hand the configured ACP agents to the gateway, which resolves a web
 *  client's agent picks against them on this host (`acp_agents.rs`). */
export async function publishAcpAgents(agents: unknown): Promise<void> {
  if (!isTauri) return;
  const { invoke } = await import("@tauri-apps/api/core");
  await invoke("publish_acp_agents", { agents: JSON.stringify(agents) });
}

/** uv download mirrors used only when provisioning Python tools (empty ⇒ default). */
export interface MirrorSetting {
  /** PyPI index URL (UV_DEFAULT_INDEX). */
  pypi: string;
  /** Python-download mirror (UV_PYTHON_INSTALL_MIRROR). */
  python: string;
}

/** The persisted uv mirrors (desktop only; null in browser). */
export async function getMirrorSetting(): Promise<MirrorSetting | null> {
  if (!isTauri) return null;
  const { invoke } = await import("@tauri-apps/api/core");
  return await invoke<MirrorSetting>("get_mirror_setting");
}

/** Persist the uv mirrors; blank fields clear. No sidecar restart. */
export async function setMirrorSetting(pypi: string, python: string): Promise<void> {
  if (!isTauri) return;
  const { invoke } = await import("@tauri-apps/api/core");
  await invoke("set_mirror_setting", { pypi, python });
}


/** Remove a provider/mcp entry from the global OpenCode config. The runtime
 *  applies the edit itself. */
export async function removeConfigEntry(section: "provider" | "mcp", key: string): Promise<void> {
  if (!isTauri) throw new Error("not running in the desktop app");
  const { invoke } = await import("@tauri-apps/api/core");
  await invoke("remove_config_entry", { section, key });
}

export interface JupyterStatus {
  installed: boolean;
  running: boolean;
  url: string | null;
  token: string | null;
  mcp_command: string | null;
}

/** State of the app-managed Jupyter environment (desktop only). */
export async function jupyterStatus(): Promise<JupyterStatus | null> {
  if (!isTauri) return null;
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<JupyterStatus>("jupyter_status");
}

/** Provision the isolated Jupyter env via bundled uv (first run: minutes, ~hundreds of MB). */
export async function setupJupyter(): Promise<void> {
  if (!isTauri) throw new Error("not running in the desktop app");
  const { invoke } = await import("@tauri-apps/api/core");
  await invoke("setup_jupyter");
}

/** Start the managed headless jupyter-lab (idempotent). */
export async function startJupyter(): Promise<JupyterStatus> {
  if (!isTauri) throw new Error("not running in the desktop app");
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<JupyterStatus>("start_jupyter");
}

/** Open the app-managed JupyterLab in the system browser, starting the server
 *  if needed. Returns false when Jupyter has not been set up yet (the caller
 *  should point the user at Settings). Same env the agent drives, same files.
 *
 *  `notebook` is a path RELATIVE TO THE LAB ROOT (the active workspace) — pass
 *  it to open that file directly (`/lab/tree/<path>`); omit to land on the lab
 *  home. Only pass a path you know is under the workspace root. */
export async function openJupyterLab(notebook?: string): Promise<boolean> {
  if (!isTauri) return false;
  const st = await jupyterStatus();
  if (!st?.installed) return false;
  const s = await startJupyter(); // idempotent; yields the fixed url + token
  if (!s.url || !s.token) return false;
  const rel = notebook?.trim().replace(/^\/+/, "");
  // Encode each segment but keep the "/" separators so nested paths resolve.
  const tree = rel ? "/tree/" + rel.split("/").map(encodeURIComponent).join("/") : "";
  await openExternal(`${s.url}/lab${tree}?token=${encodeURIComponent(s.token)}`);
  return true;
}

/** The interpreter local Python kernels resolve to, and where it came from. */
export interface PythonInterpreter {
  /** The manual override, if one is set (even when it no longer runs). */
  configured: string | null;
  /** What cells would actually run on right now. */
  resolved: string | null;
  source: "manual" | "system" | "jupyter-env" | null;
  error: string | null;
}

export async function pythonInterpreter(): Promise<PythonInterpreter | null> {
  if (!isTauri) return null;
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<PythonInterpreter>("python_interpreter");
}

/** Set (empty clears) the manual Python interpreter override. Validated on save. */
export async function setPythonPath(path: string): Promise<void> {
  if (!isTauri) throw new Error("not running in the desktop app");
  const { invoke } = await import("@tauri-apps/api/core");
  await invoke("set_python_path", { path });
}

/** One live output line from a provisioning run (jupyter / science MCP env, or
 *  an agent-browser Chrome download). */
export interface SetupProgress {
  task: "jupyter" | "science" | "browser";
  line: string;
}

/** Subscribe to setup progress lines; returns the unlisten function. */
export async function watchSetupProgress(
  cb: (p: SetupProgress) => void,
): Promise<() => void> {
  if (!isTauri) return () => {};
  const { listen } = await import("@tauri-apps/api/event");
  return listen<SetupProgress>("setup-progress", (e) => cb(e.payload));
}

/** Managed interpreter path for the shared science-MCP env, or null if not yet
 *  provisioned (desktop only). */
export async function scienceMcpPython(): Promise<string | null> {
  if (!isTauri) return null;
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<string | null>("science_mcp_python");
}

/** Provision one open-source MCP pip package into the shared isolated env and
 *  return the managed Python path to launch it with (desktop only). */
export async function setupScienceMcp(pkg: string): Promise<string> {
  if (!isTauri) throw new Error("not running in the desktop app");
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<string>("setup_science_mcp", { package: pkg });
}

// ---- Browser control (bundled agent-browser sidecar) ----

/** A Chrome profile agent-browser can reuse. `directory` is passed as
 *  AGENT_BROWSER_PROFILE ("Default", "Profile 4"); `name` is the account label. */
export interface BrowserProfile {
  directory: string;
  name: string;
}

/** An installed Chromium-family browser we can reuse instead of downloading. */
export interface ChromeInfo {
  path: string;
  kind: "chrome" | "chromium" | "edge" | "brave" | string;
}

/** Absolute path to the bundled agent-browser sidecar (for the MCP command).
 *  Throws in browser dev; the caller only needs it inside the desktop app. */
export async function agentBrowserBin(): Promise<string> {
  if (!isTauri) throw new Error("not running in the desktop app");
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<string>("agent_browser_bin");
}

/** Absolute path to the desktop executable's browser MCP proxy mode. */
export async function browserMcpBin(): Promise<string> {
  if (!isTauri) throw new Error("not running in the desktop app");
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<string>("browser_mcp_bin");
}

/** The user's Chrome profiles (empty when no Chrome / not desktop). */
export async function agentBrowserProfiles(): Promise<BrowserProfile[]> {
  if (!isTauri) return [];
  const { invoke } = await import("@tauri-apps/api/core");
  try {
    return await invoke<BrowserProfile[]>("agent_browser_profiles");
  } catch {
    return [];
  }
}

/** Close every browser session in Open Science Desktop's private namespace. */
export async function closeAgentBrowser(): Promise<void> {
  if (!isTauri) return;
  const { invoke } = await import("@tauri-apps/api/core");
  await invoke("close_agent_browser");
}

/** First installed Chrome/Chromium/Edge/Brave, or null. Its executable can run
 *  a separate managed browser and avoids a Chrome-for-Testing download. */
export async function detectChrome(): Promise<ChromeInfo | null> {
  if (!isTauri) return null;
  const { invoke } = await import("@tauri-apps/api/core");
  try {
    return await invoke<ChromeInfo | null>("detect_chrome");
  } catch {
    return null;
  }
}

/** Download a browser (Chrome for Testing) when none is installed. Streams
 *  progress as `setup-progress` (task "browser") and honors the proxy setting. */
export async function setupBrowserChrome(): Promise<void> {
  if (!isTauri) throw new Error("not running in the desktop app");
  const { invoke } = await import("@tauri-apps/api/core");
  await invoke("setup_browser_chrome");
}

/** Auto-start Jupyter on launch when it was enabled before. Silent no-op otherwise. */
export async function ensureJupyter(): Promise<void> {
  try {
    const s = await jupyterStatus();
    if (s?.installed && !s.running) await startJupyter();
  } catch {
    /* Jupyter is optional — never block the app on it */
  }
}

/** Open an http(s) URL in the system browser (never navigates the webview). */
export async function openExternal(url: string): Promise<void> {
  if (!/^https?:\/\//i.test(url)) return;
  if (isTauri) {
    try {
      const { invoke } = await import("@tauri-apps/api/core");
      await invoke("open_url", { url });
    } catch {
      /* opening a link must never break the app */
    }
  } else {
    window.open(url, "_blank", "noopener,noreferrer");
  }
}

export interface LatestRelease {
  version: string;
  url: string;
  name: string | null;
  publishedAt: string | null;
}

export async function latestRelease(): Promise<LatestRelease | null> {
  if (!isTauri) return null;
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<LatestRelease>("latest_release");
}

export type SaveResult =
  | { kind: "saved"; path: string }
  | { kind: "canceled" }
  | { kind: "not-desktop" };

/** Save text via the native "Save As" dialog (desktop only). Throws on write failure. */
export async function saveTextFile(filename: string, content: string): Promise<SaveResult> {
  if (!isTauri) return { kind: "not-desktop" };
  const { invoke } = await import("@tauri-apps/api/core");
  const path = await invoke<string | null>("save_text_file", { filename, content });
  return path ? { kind: "saved", path } : { kind: "canceled" };
}

/** The active workspace directory (desktop only; null in browser). */
export async function workspacePath(): Promise<string | null> {
  if (!isTauri) return null;
  try {
    const { invoke } = await import("@tauri-apps/api/core");
    return await invoke<string>("workspace_path");
  } catch {
    return null;
  }
}

/** The base folder containing `projects/` and `sessions/` (desktop only). */
let webBase: Promise<string | null> | undefined;

export async function workspaceBase(): Promise<string | null> {
  // A browser asks the gateway, once: the base folder does not move under it.
  if (isGatewayWeb) {
    webBase ??= gatewayGet<{ base?: string | null }>("/v1/whoami")
      .then((w) => w?.base ?? null)
      .catch(() => null);
    return webBase;
  }
  if (!isTauri) return null;
  try {
    const { invoke } = await import("@tauri-apps/api/core");
    return await invoke<string>("workspace_base");
  } catch {
    return null;
  }
}

/** Choose the base folder new session workspaces are created under.
 *  Returns the canonical path. Throws in the browser. */
export async function setWorkspaceBase(path: string): Promise<string> {
  if (!isTauri) throw new Error("not running in the desktop app");
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<string>("set_workspace_base", { path });
}

/** Reveal the base workspace folder in the OS file manager. */
export async function openWorkspaceBase(): Promise<void> {
  if (!isTauri) return;
  const { invoke } = await import("@tauri-apps/api/core");
  await invoke("open_workspace_base");
}

/** Switch the active workspace folder (creates it if needed; the runtime
 *  rescopes via `?directory=` — no restart). Returns the canonical path.
 *  Throws in the browser. */
export async function setWorkspace(path: string): Promise<string> {
  if (!isTauri) throw new Error("not running in the desktop app");
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<string>("set_workspace", { path });
}

/** Record which session owns the active workspace (written to
 *  `.openscience/session.txt`) so skill helpers can attribute remote runs. */
export async function markSession(sessionId: string): Promise<void> {
  if (!isTauri) return;
  const { invoke } = await import("@tauri-apps/api/core");
  await invoke("mark_session", { sessionId });
}

/** Best-effort local git checkpoint for the active workspace. Returns false
 *  when there were no changes. Never configures a remote or pushes. */
export async function commitWorkspaceSnapshot(message: string): Promise<boolean> {
  if (!isTauri) return false;
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<boolean>("commit_workspace_snapshot", { message });
}

/** Install a pasted SKILL.md into the app profile's user skills dir, where
 *  OpenCode finds it from every workspace, and restart the sidecar so it is
 *  discovered now. Returns the installed skill's name; throws when the text is
 *  not a SKILL.md (no frontmatter `name:`) or the name is already bundled. */
export async function installSkillMarkdown(text: string): Promise<string> {
  if (!isTauri) throw new Error("not running in the desktop app");
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<string>("install_skill_markdown", { text });
}

/** The specialists the app manages (#144), sorted by id. Agent files the user
 *  wrote by hand are not among them — the app never rewrites those. */
export async function listSpecialists(): Promise<Specialist[]> {
  if (!isTauri) return [];
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<Specialist[]>("list_specialists");
}

/** Create (`create`) or update a specialist. Restarts the sidecar — the runtime
 *  builds its agents when it loads — so call it inside `reloadRuntimeConfig`. */
export async function saveSpecialist(specialist: Specialist, create: boolean): Promise<void> {
  if (!isTauri) throw new Error("not running in the desktop app");
  const { invoke } = await import("@tauri-apps/api/core");
  await invoke("save_specialist", { specialist, create });
}

/** Delete a specialist and the model/effort pinned to it. Restarts the sidecar. */
export async function deleteSpecialist(id: string): Promise<void> {
  if (!isTauri) throw new Error("not running in the desktop app");
  const { invoke } = await import("@tauri-apps/api/core");
  await invoke("delete_specialist", { id });
}

/** Skill names already in the active workspace's `.opencode/skills/`. */
export async function workspaceSkillNames(): Promise<string[]> {
  if (!isTauri) return [];
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<string[]>("workspace_skill_names");
}

/** Move skills the agent just wrote into the workspace into the profile's user
 *  skills dir (skipping `known`, the pre-install listing), so they survive the
 *  session folder. Restarts the sidecar when it adopted anything. */
export async function adoptWorkspaceSkills(known: string[]): Promise<string[]> {
  if (!isTauri) return [];
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<string[]>("adopt_workspace_skills", { known });
}

/** Create a new dated folder under `<base>/sessions` and switch to it. */
export async function newDatedWorkspace(name: string): Promise<string> {
  if (!isTauri) throw new Error("not running in the desktop app");
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<string>("new_dated_workspace", { name });
}

/** A project: a named workspace folder under `<base>/projects`, marked by its
 *  `.openscience/project.json`. Legacy root-level projects remain readable. */
export interface ProjectInfo {
  id: string;
  name: string;
  description?: string;
  createdAt: number;
  /** Absolute workspace folder (canonical, matches session `directory`). For a
   *  copy import this is the managed copy; for in-place it is the source. */
  path: string;
  /** True when this project was brought in from elsewhere (a copy-import, or a
   *  in-place import) — drives the "imported" badge. */
  imported: boolean;
  /** Where an imported project was brought in from (shown as a hint). Absent for
   *  app-created projects. */
  importedFrom?: string;
  /** Whether an imported project is a managed copy or used in place. */
  importMode?: ProjectImportMode;
  /** Whether this project is pinned to the sidebar. */
  pinned: boolean;
  /** Folders outside the project that belong to it — a moved-in session's own
   *  folder, kept where it was and shown in the project folder as a link. The
   *  agent working in the project may reach them. Absent on older backends. */
  linked?: LinkedFolder[];
}

/** One entry of a project's folder index. */
export interface LinkedFolder {
  path: string;
  /** The link to it inside the project folder. */
  link: string;
  /** The session whose folder it was, and that session's title then. */
  sessionId: string;
  title: string;
  linkedAt: number;
}

/** Unlink a folder from a project: its link leaves the project folder and the
 *  index entry goes. The folder itself and its files stay where they are. */
export async function unlinkProjectFolder(id: string, path: string): Promise<void> {
  if (!isTauri) throw new Error("not running in the desktop app");
  const { invoke } = await import("@tauri-apps/api/core");
  await invoke("unlink_project_folder", { id, path });
}

/** Create a project folder (with metadata, harness and an initial git
 *  snapshot). Does not switch the active workspace. */
export async function createProject(name: string): Promise<ProjectInfo> {
  // The web client creates projects through the gateway: a project is a folder
  // plus metadata on the SERVER, which is exactly where a headless install has
  // no desktop to fall back to (#81).
  if (isGatewayWeb) {
    const created = await gatewayPost<ProjectInfo>("/v1/projects", { name });
    if (!created) throw new Error("the gateway did not return the new project");
    return created;
  }
  if (!isTauri) throw new Error("not running in the desktop app");
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<ProjectInfo>("create_project", { name });
}

export type ProjectImportMode = "copy" | "in-place";

/** Import an existing folder as either a managed copy or an in-place project. */
export async function importProject(
  path: string,
  mode: ProjectImportMode,
): Promise<ProjectInfo> {
  if (!isTauri) throw new Error("not running in the desktop app");
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<ProjectInfo>("import_project", { path, mode });
}

/** Every structured or legacy project, sorted by name. */
export async function listProjects(): Promise<ProjectInfo[]> {
  if (isGatewayWeb) return (await gatewayGet<ProjectInfo[]>("/v1/projects")) ?? [];
  if (!isTauri) return [];
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<ProjectInfo[]>("list_projects");
}

/** Rename a project's display name (keyed by id; the folder never moves). */
export async function renameProject(id: string, name: string): Promise<void> {
  if (!isTauri) throw new Error("not running in the desktop app");
  const { invoke } = await import("@tauri-apps/api/core");
  await invoke("rename_project", { id, name });
}

/** Open a project's workspace folder in the OS file manager (Finder / Explorer /
 *  Linux file manager). Resolved server-side from the project id. */
export async function openProjectFolder(id: string): Promise<void> {
  if (!isTauri) throw new Error("not running in the desktop app");
  const { invoke } = await import("@tauri-apps/api/core");
  await invoke("open_project_folder", { id });
}

/** Pin/unpin a project to the sidebar. */
/** What moving a session into a project did: the folder it now lives in, and
 *  the link to the session's own folder that now sits in it (null when it had
 *  no folder of its own with anything in it — or came from another project). */
export interface MoveOutcome {
  directory: string;
  link: string | null;
}

/** Move a conversation into a project — its history and working folder; its
 *  own folder stays put and appears in the project as a link. Desktop only: it
 *  runs the bundled runtime's CLI. */
export async function moveSessionToProject(sessionId: string, projectId: string): Promise<MoveOutcome> {
  if (!isTauri) throw new Error("not running in the desktop app");
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<MoveOutcome>("move_session_to_project", { sessionId, projectId });
}

export async function setProjectPinned(id: string, pinned: boolean): Promise<void> {
  if (!isTauri) throw new Error("not running in the desktop app");
  const { invoke } = await import("@tauri-apps/api/core");
  await invoke("set_project_pinned", { id, pinned });
}

/** Remove a project from the index. Files on disk are NOT deleted (an imported
 *  project's external repo is untouched; an app-created project's folder stays,
 *  demoted to a plain folder). */
export async function deleteProject(id: string): Promise<void> {
  if (!isTauri) throw new Error("not running in the desktop app");
  const { invoke } = await import("@tauri-apps/api/core");
  await invoke("delete_project", { id });
}

/** Native folder picker; null on cancel or in the browser. */
export async function pickFolder(): Promise<string | null> {
  if (!isTauri) return null;
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<string | null>("pick_folder");
}

export interface ToolStatus {
  name: string;
  found: boolean;
  version?: string | null;
  /** The app's own copy (bundled uv / managed Jupyter env), not one on the user's PATH. */
  managed?: boolean;
}

/** Detect scientific/runtime tools on the user's system (desktop only). */
export async function detectTools(): Promise<ToolStatus[]> {
  if (!isTauri) return [];
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<ToolStatus[]>("detect_tools");
}

/** Host aliases from the user's ~/.ssh/config (desktop only). */
export async function listSshHosts(): Promise<string[]> {
  if (!isTauri) return [];
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<string[]>("list_ssh_hosts");
}

export interface GpuInfo {
  name: string;
  mem_total_mib: number;
  mem_used_mib: number;
  util_pct: number;
}

/** One live SSH probe of a remote machine (capabilities + usage snapshot). */
export interface ComputeProbe {
  reachable: boolean;
  message: string | null;
  /** The host answered but wants a password or a one-time code — offer a
   *  sign-in rather than an ssh error the user cannot act on (#73). */
  needs_sign_in: boolean;
  os: string | null;
  cores: number | null;
  load1: number | null;
  mem_total_bytes: number | null;
  mem_avail_bytes: number | null;
  disk_total_bytes: number | null;
  disk_free_bytes: number | null;
  gpus: GpuInfo[];
  slurm: string | null;
}

/** Static capability cache the agent reads to pick a machine. */
export interface MachineCaps {
  cores: number | null;
  mem_total_bytes: number | null;
  gpus: string[];
  slurm: string | null;
}

export interface Machine {
  host: string;
  label: string | null;
  caps: MachineCaps | null;
}

/** A Slurm queue entry. */
export interface ComputeJob {
  id: string;
  state: string;
  time: string;
  partition: string;
  name: string;
}

/** Saved remote machines (migrates a legacy hpc.json on first read). */
export async function computeMachines(): Promise<Machine[]> {
  if (!isTauri) return [];
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<Machine[]>("compute_machines");
}

/** Save (or update the label of) a remote machine. */
export async function addComputeMachine(host: string, label?: string): Promise<void> {
  if (!isTauri) throw new Error("not running in the desktop app");
  const { invoke } = await import("@tauri-apps/api/core");
  await invoke("add_compute_machine", { host, label: label ?? null });
}

export async function removeComputeMachine(host: string): Promise<void> {
  if (!isTauri) throw new Error("not running in the desktop app");
  const { invoke } = await import("@tauri-apps/api/core");
  await invoke("remove_compute_machine", { host });
}

/** Probe a machine over SSH; also caches its static caps for the agent. */
export async function computeProbe(host: string): Promise<ComputeProbe> {
  if (!isTauri) throw new Error("not running in the desktop app");
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<ComputeProbe>("compute_probe", { host });
}

/** A Slurm host's queue. */
export async function computeJobs(host: string): Promise<ComputeJob[]> {
  if (!isTauri) return [];
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<ComputeJob[]>("compute_jobs", { host });
}

export async function computeCancel(host: string, jobId: string): Promise<void> {
  if (!isTauri) throw new Error("not running in the desktop app");
  const { invoke } = await import("@tauri-apps/api/core");
  await invoke("compute_cancel", { host, jobId });
}

// ---- Interactive SSH sign-in (#73) ----

/** One host's shared-connection state. `prompt` is the server's own question,
 *  verbatim (Duo, PAM and campus OTP flows all word it differently), and
 *  `notice` the non-secret lines around it. */
export interface SshSession {
  host: string;
  status: "connecting" | "prompt" | "connected" | "failed";
  prompt: string | null;
  notice: string | null;
  error: string | null;
}

/** Whether this platform can share one authenticated connection across every
 *  later command. False on Windows, whose bundled OpenSSH has no ControlMaster —
 *  a sign-in there would have to be repeated for every single command. */
export async function sshSharingSupported(): Promise<boolean> {
  if (!isTauri) return false;
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<boolean>("ssh_sharing_supported");
}

export async function sshSessions(): Promise<SshSession[]> {
  if (!isTauri) return [];
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<SshSession[]>("ssh_sessions");
}

/** Start (or adopt) the shared connection for a host. Returns as soon as ssh is
 *  running — the sign-in itself reports progress through `ssh:state` events,
 *  because a pushed second factor waits on a human. */
export async function sshConnect(host: string): Promise<void> {
  if (!isTauri) throw new Error("not running in the desktop app");
  const { invoke } = await import("@tauri-apps/api/core");
  await invoke("ssh_connect", { host });
}

/** Answer the pending question. The secret goes straight into ssh's terminal:
 *  never a process argument, never logged, never stored. */
export async function sshAnswer(host: string, secret: string): Promise<void> {
  if (!isTauri) throw new Error("not running in the desktop app");
  const { invoke } = await import("@tauri-apps/api/core");
  await invoke("ssh_answer", { host, secret });
}

/** Close the shared connection (also the cancel path for a dismissed dialog). */
export async function sshDisconnect(host: string): Promise<void> {
  if (!isTauri) return;
  const { invoke } = await import("@tauri-apps/api/core");
  await invoke("ssh_disconnect", { host });
}

export interface ModalStatus {
  installed: boolean;
  version: string | null;
  authenticated: boolean;
  hint: string | null;
}

/** Detect whether the user's Modal CLI is installed and authenticated. */
export async function modalStatus(): Promise<ModalStatus | null> {
  if (!isTauri) return null;
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<ModalStatus>("modal_status");
}

/** Copy a bundled example project into the workspace (idempotent; never
 *  overwrites user edits). Returns the workspace directory name. */
export async function installExample(name: string): Promise<string> {
  if (!isTauri) throw new Error("not running in the desktop app");
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<string>("install_example", { name });
}

/** Append a diagnostic line to <app-data>/debug.log (desktop only; no-op in browser). */
export async function logDebug(message: string): Promise<void> {
  if (!isTauri) return;
  try {
    const { invoke } = await import("@tauri-apps/api/core");
    await invoke("log_debug", { message });
  } catch {
    /* never let diagnostics break the app */
  }
}

/** Sync the native window appearance with the in-app theme so the macOS
 *  vibrancy material behind the translucent sidebar matches (warm and light
 *  are both light appearances). */
export async function setWindowTheme(dark: boolean): Promise<void> {
  if (!isTauri) return;
  try {
    const { getCurrentWindow } = await import("@tauri-apps/api/window");
    await getCurrentWindow().setTheme(dark ? "dark" : "light");
  } catch (e) {
    // Best-effort — without it the material follows the system appearance.
    // Loud in the console: a denied capability here looks like a CSS bug.
    console.warn("setWindowTheme failed:", e);
  }
}

/** Set the webview page zoom (desktop only). We own zoom ourselves rather than
 *  Tauri's `zoomHotkeysEnabled` so the titlebar strips can counter-scale by the
 *  same factor — the native traffic lights don't zoom (see ZoomProvider). */
export async function setWebviewZoom(factor: number): Promise<void> {
  if (!isTauri) return;
  try {
    const { getCurrentWebview } = await import("@tauri-apps/api/webview");
    await getCurrentWebview().setZoom(factor);
  } catch (e) {
    // Best-effort — a denied capability just leaves the page at 100%.
    console.warn("setWebviewZoom failed:", e);
  }
}

/** True when the current UA is macOS (traffic lights live in the window chrome). */
export function isMacUA(): boolean {
  return typeof navigator !== "undefined" && navigator.userAgent.includes("Mac");
}

/** Whether the macOS traffic lights overlap our content and need a left inset.
 *  Only in the packaged macOS webview (overlay titlebar) AND when not fullscreen
 *  — native fullscreen slides the lights away, so the inset would be an empty
 *  gap (the sidebar/expand buttons floated oddly indented in fullscreen). */
export function trafficLightsPresent(tauri: boolean, mac: boolean, fullscreen: boolean): boolean {
  return tauri && mac && !fullscreen;
}

/** Watch the window's fullscreen state (desktop only). Reports the current
 *  value immediately and on every enter/leave — fullscreen resizes the window,
 *  so a resize listener catches it. Returns an unlisten fn; in a plain browser
 *  it reports `false` once and unlisten is a no-op. */
export async function watchFullscreen(cb: (fullscreen: boolean) => void): Promise<() => void> {
  if (!isTauri) {
    cb(false);
    return () => {};
  }
  const { getCurrentWindow } = await import("@tauri-apps/api/window");
  const win = getCurrentWindow();
  const sync = async () => {
    try {
      cb(await win.isFullscreen());
    } catch {
      // Window gone or API unavailable — keep the last known value.
    }
  };
  await sync();
  return win.onResized(() => void sync());
}

/** Write the provider key/model into OpenCode's config via the Rust command. */
export async function configureOpenCode(
  creds: OpenCodeCredentials,
): Promise<ConfigureResult> {
  if (!isTauri) return { ok: false, reason: "not-desktop" };
  try {
    const { invoke } = await import("@tauri-apps/api/core");
    const path = await invoke<string>("configure_opencode", {
      provider: creds.provider,
      apiKey: creds.apiKey,
      model: creds.model,
      baseUrl: creds.baseUrl ?? null,
    });
    return { ok: true, path };
  } catch (e) {
    return { ok: false, reason: "error", message: e instanceof Error ? e.message : String(e) };
  }
}
