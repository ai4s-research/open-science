// `acpTransport`'s web twin: the same `JsonRpcTransport`, over the gateway.
//
// The agent still runs on the DESKTOP host (`src-tauri/src/acp.rs`); only the
// screen is here. The gateway mints the child id, resolves the agent id
// against the list the desktop published, and runs the command the desktop
// user configured — this client never names a command (see the gateway's
// `acp_start`). Where the desktop transport attaches listeners BEFORE the
// child starts, this one starts first and follows after: the host buffers
// every line from the child's first, so nothing is lost in the gap.
import { follow } from "./gatewayMux";
import { gatewayOrigin, gatewayToken } from "./webMode";

import type { JsonRpcTransport } from "@ai4s/sdk/acp";

/** This tab's live child per conversation agent id, so the next transport for
 *  the same conversation replaces it — the stop-before-start rule, by name
 *  instead of by key reuse (the gateway mints a fresh id per start). Kept in
 *  sessionStorage: a reloaded page still replaces its own child, and two tabs
 *  never fight over one slot (each runs its own children). */
const CHILDREN_KEY = "ai4s.acp.webChildren.v1";

function readChildren(): Record<string, string> {
  try {
    const raw: unknown = JSON.parse(window.sessionStorage.getItem(CHILDREN_KEY) ?? "{}");
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
    return Object.fromEntries(Object.entries(raw).filter((e): e is [string, string] => typeof e[1] === "string"));
  } catch {
    return {};
  }
}

function rememberChild(agentId: string, child: string): void {
  try {
    const children = readChildren();
    children[agentId] = child;
    window.sessionStorage.setItem(CHILDREN_KEY, JSON.stringify(children));
  } catch {
    /* replaced on reload at worst: the gateway caps children per client */
  }
}

/** Forget `child` — only while the slot still names it, so a newer child
 *  recorded for the same conversation is never erased by an older one's end. */
function forgetChild(agentId: string, child: string): void {
  try {
    const children = readChildren();
    if (children[agentId] !== child) return;
    delete children[agentId];
    window.sessionStorage.setItem(CHILDREN_KEY, JSON.stringify(children));
  } catch {
    /* same as rememberChild */
  }
}

const headers = (json: boolean): Record<string, string> => {
  const token = gatewayToken();
  return {
    ...(json ? { "Content-Type": "application/json" } : {}),
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  };
};

/** Kill one child, quietly: a missing one (already exited, or the desktop
 *  stopped it) is the outcome asked for. */
async function deleteChild(child: string): Promise<void> {
  await fetch(`${gatewayOrigin()}/v1/acp/${encodeURIComponent(child)}`, {
    method: "DELETE",
    headers: headers(false),
  }).catch(() => {});
}

/**
 * Start the published agent `agent` on the desktop host, as `agentId`'s
 * conversation runs it, and return its line transport.
 */
export async function acpGatewayTransport(
  agentId: string,
  agent: string,
  /** The account to run as; the gateway lets only the desktop owner's token
   *  name one, and resolves it to credentials on the host. */
  account?: { kind: string; id: string },
): Promise<JsonRpcTransport> {
  const previous = readChildren()[agentId];
  if (previous) await deleteChild(previous);
  const res = await fetch(`${gatewayOrigin()}/v1/acp`, {
    method: "POST",
    headers: headers(true),
    body: JSON.stringify(account ? { agent, account } : { agent }),
  });
  if (!res.ok) {
    const detail = await res
      .json()
      .then((j: { error?: string }) => j.error)
      .catch(() => null);
    throw new Error(detail ?? `HTTP ${res.status}`);
  }
  const child = ((await res.json()) as { id: string }).id;
  rememberChild(agentId, child);

  const lineListeners = new Set<(line: string) => void>();
  const closeListeners = new Set<(reason?: string) => void>();
  let closed = false;

  /** The child's story is over: it exited, or its stop was asked for. */
  const ended = (reason?: string) => {
    if (closed) return;
    closed = true;
    stopFollow();
    forgetChild(agentId, child);
    closeListeners.forEach((l) => l(reason));
  };

  /** The child may still be running, unreachable from here: the stream
   *  dropped, or a send failed. The slot keeps naming it, so this
   *  conversation's next start replaces it instead of leaving an orphan. */
  const lost = (reason: string) => {
    if (closed) return;
    closed = true;
    stopFollow();
    closeListeners.forEach((l) => l(reason));
  };

  const stopFollow = follow(
    { kind: "acp", id: child },
    {
      onOpen: () => {},
      onData: (line) => lineListeners.forEach((l) => l(line)),
      onEnd: (why, detail) => {
        // `exit` carries the child's exit status as its value. `gone` is the
        // child out of reach for good (stopped on the desktop, killed by a
        // newer start, or agents switched off); `drop` is this tab's stream
        // dying — an ACP stream cannot be re-followed (the missed lines break
        // the JSON-RPC peer), so both end the transport, and the conversation
        // resumes on a fresh child (`AcpRuntime.ensureSession`).
        if (why === "exit") ended(detail ?? "the agent exited");
        else if (why === "gone") ended("the agent was stopped on the desktop, or agents were turned off");
        else lost("the connection to the desktop dropped");
      },
    },
  );

  /** Sends go out one after the other: the JSON-RPC peer needs its lines in
   *  order, and parallel fetches can land in any. */
  let sending: Promise<void> = Promise.resolve();

  const sendLine = async (line: string): Promise<void> => {
    if (closed) return;
    let res: Response;
    try {
      res = await fetch(`${gatewayOrigin()}/v1/acp/${encodeURIComponent(child)}/send`, {
        method: "POST",
        headers: headers(true),
        body: JSON.stringify({ line }),
      });
    } catch (err) {
      lost(err instanceof Error ? err.message : String(err));
      return;
    }
    if (res.ok) return;
    const detail = await res
      .json()
      .then((j: { error?: string }) => j.error)
      .catch(() => null);
    // A refused line (bad folder, rate limit) fails its own call, not the
    // whole peer: answer it locally so the other conversations live on.
    if (res.status === 400 || res.status === 429) {
      let id: unknown;
      try {
        id = (JSON.parse(line) as { id?: unknown }).id;
      } catch {
        id = undefined;
      }
      if (typeof id === "number" || typeof id === "string") {
        const error = { code: -32000, message: detail ?? `HTTP ${res.status}` };
        const reply = JSON.stringify({ jsonrpc: "2.0", id, error });
        lineListeners.forEach((l) => l(reply));
        return;
      }
    }
    lost(detail ?? `HTTP ${res.status}`);
  };

  return {
    send(line) {
      if (closed) return;
      // Fire and forget, as on the desktop: the peer's own request timeouts
      // surface a write that never landed.
      sending = sending.then(() => sendLine(line));
    },
    onLine(listener) {
      lineListeners.add(listener);
      return () => lineListeners.delete(listener);
    },
    onClose(listener) {
      closeListeners.add(listener);
      return () => closeListeners.delete(listener);
    },
    close() {
      if (closed) return;
      closed = true;
      stopFollow();
      forgetChild(agentId, child);
      void deleteChild(child);
    },
  };
}
