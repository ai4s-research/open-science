// The owner's settings, from the gateway web client. Reads come from
// `GET /v1/settings` (the desktop window answers with every registry setting
// and its value). Writes go through `POST /v1/settings/requests` marked
// `apply: "owner"`: with a live owner elevation they are applied by the window
// without its dialog; without one the gateway answers 403 `{elevate: true}`
// instead of queueing a dialog nobody is at the screen to answer.
//
// Elevation is this tab's: the typed passphrase buys a short-lived token from
// `POST /v1/owner/elevate`, kept in sessionStorage and sent as
// `x-osd-elevation` on every write — the gateway token alone must never
// change settings unattended, because every local process holds it too.
import { create } from "zustand";
import { gatewayOrigin, gatewayToken, isGatewayWeb } from "./webMode";

/** One registry setting as the window serves it: its value, typed loosely —
 *  the local registry defs carry the labels, kinds and options. */
export interface WebSettingValue {
  key: string;
  value: unknown;
}

const LIFT_KEY = "osd.owner.elevation";

interface Elevation {
  token: string;
  /** Unix seconds. */
  expires: number;
}

function storedElevation(): Elevation | null {
  try {
    const raw = sessionStorage.getItem(LIFT_KEY);
    if (!raw) return null;
    const lift = JSON.parse(raw) as Elevation;
    if (typeof lift.token !== "string" || Date.now() / 1000 >= lift.expires) return null;
    return lift;
  } catch {
    return null;
  }
}

/** Re-renders whoever shows or hides on elevation. The value is the expiry in
 *  Unix seconds, 0 while not elevated. */
export const useElevationStore = create<{ until: number }>(() => ({
  until: storedElevation()?.expires ?? 0,
}));

/** Relock the UI when the elevation lapses: nothing re-renders at the quarter
 *  hour on its own, and controls must not sit enabled over a dead token. */
function armRelock(expires: number): void {
  const left = expires * 1000 - Date.now();
  setTimeout(() => {
    if (!elevationLive()) useElevationStore.setState({ until: 0 });
  }, Math.max(left, 0) + 1000);
}

// A tab reloaded mid-elevation re-arms from what it stored.
if (useElevationStore.getState().until > 0) armRelock(useElevationStore.getState().until);

export function elevationLive(): boolean {
  return storedElevation() !== null;
}

/** The error shape of a write refused for want of elevation. */
export function needsElevation(e: unknown): boolean {
  return e instanceof Error && e.message === NEEDS_ELEVATION_MESSAGE;
}

const NEEDS_ELEVATION_MESSAGE = "owner passphrase needed";

async function gateway(method: string, path: string, body?: unknown): Promise<Response> {
  const token = gatewayToken();
  const lift = storedElevation();
  return fetch(`${gatewayOrigin()}${path}`, {
    method,
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(lift ? { "x-osd-elevation": lift.token } : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

async function refuse(res: Response): Promise<Error> {
  const detail = (await res.json().catch(() => ({}))) as { error?: string; elevate?: boolean; retryAfter?: number };
  if (detail.elevate) {
    // The host no longer honors what this tab holds — it expired, or the
    // desktop revoked it (a restart, a passphrase change). Drop it so the
    // unlock bar the error points at actually reappears.
    dropElevation();
    return new Error(NEEDS_ELEVATION_MESSAGE);
  }
  if (res.status === 429 && detail.retryAfter) {
    return new Error(`${detail.error ?? "locked"} (${detail.retryAfter}s)`);
  }
  return new Error(detail.error ?? `HTTP ${res.status}`);
}

function dropElevation(): void {
  try {
    sessionStorage.removeItem(LIFT_KEY);
  } catch {
    /* nothing held */
  }
  useElevationStore.setState({ until: 0 });
}

/** Type the passphrase, hold the elevation. Throws with the gateway's message
 *  on a wrong passphrase or a lockout. */
export async function elevate(passphrase: string): Promise<void> {
  const res = await gateway("POST", "/v1/owner/elevate", { passphrase });
  if (!res.ok) throw await refuse(res);
  const lift = (await res.json()) as Elevation;
  try {
    sessionStorage.setItem(LIFT_KEY, JSON.stringify(lift));
  } catch {
    /* a browser refusing sessionStorage still elevates for this load */
  }
  useElevationStore.setState({ until: lift.expires });
  armRelock(lift.expires);
}

/** Every setting's current value, by key, as the desktop window answers. */
export async function readSettings(): Promise<Map<string, unknown>> {
  if (!isGatewayWeb) return new Map();
  const res = await gateway("GET", "/v1/settings");
  if (!res.ok) throw await refuse(res);
  const payload = (await res.json()) as { settings?: Array<{ key?: unknown; value?: unknown }> };
  const map = new Map<string, unknown>();
  for (const s of payload.settings ?? []) {
    if (typeof s.key === "string") map.set(s.key, s.value);
  }
  return map;
}

/** Write one memory layer through the gateway (`PUT /v1/memory`). */
export async function putMemory(scope: string, directory: string | null, text: string): Promise<void> {
  const res = await gateway("PUT", "/v1/memory", {
    scope,
    ...(directory ? { dir: directory } : {}),
    text,
  });
  if (!res.ok) throw await refuse(res);
}

/** Pin one agent's model or effort through the gateway. */
export async function putAgentModel(agent: string, body: { model?: string; variant?: string }): Promise<void> {
  const res = await gateway("PUT", `/v1/agent-models/${encodeURIComponent(agent)}`, body);
  if (!res.ok) throw await refuse(res);
}

/** Choose the account agents of `kind` run as when a start names none (null:
 *  the agent's own sign-in) — Settings' own select, through the gateway. */
export async function postAccountSelect(kind: string, id: string | null): Promise<void> {
  const res = await gateway("POST", "/v1/acp/accounts/select", { kind, ...(id ? { id } : {}) });
  if (!res.ok) throw await refuse(res);
}

/** Remove an account on the host — folder and keychain login. The gateway
 *  answers 409 with the reason while anything still runs as it. */
export async function deleteAccount(kind: string, id: string): Promise<void> {
  const res = await gateway("DELETE", `/v1/acp/accounts/${encodeURIComponent(kind)}/${encodeURIComponent(id)}`);
  if (!res.ok) throw await refuse(res);
}

/** How long a write waits for the window to apply an owner change. The window
 *  answers in well under a second; this only bounds a wedged one. */
const APPLY_TIMEOUT_MS = 10_000;

/** Change one setting as the owner. Resolves when the window applied it;
 *  throws `needsElevation` without a live elevation, or with the window's own
 *  failure message. */
export async function writeSetting(key: string, value: unknown): Promise<void> {
  const res = await gateway("POST", "/v1/settings/requests", {
    changes: { [key]: value },
    reason: "changed in the browser's Settings page",
    apply: "owner",
  });
  if (!res.ok) throw await refuse(res);
  const { id } = (await res.json()) as { id: string };
  const deadline = Date.now() + APPLY_TIMEOUT_MS;
  for (;;) {
    const status = await gateway("GET", `/v1/settings/requests/${id}`);
    if (!status.ok) throw await refuse(status);
    const answer = (await status.json()) as {
      status?: string;
      failed?: Record<string, string>;
      error?: string;
    };
    if (answer.status === "approved") {
      const failure = answer.failed?.[key];
      if (failure) throw new Error(failure);
      return;
    }
    if (answer.status === "invalid") throw new Error(answer.error ?? "invalid");
    if (answer.status && answer.status !== "pending") throw new Error(answer.status);
    if (Date.now() > deadline) throw new Error("the desktop window did not answer");
    await new Promise((r) => setTimeout(r, 250));
  }
}
