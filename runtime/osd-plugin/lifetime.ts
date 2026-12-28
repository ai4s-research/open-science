// The app's OpenCode server ends when the app ends, however the app ends.
//
// The app stops its server when it quits, but a force quit, a crash or a hang
// the user ends gives it no chance, and on macOS the kernel cannot do it for us
// (Linux has PR_SET_PDEATHSIG, Windows the app's job). A server left behind
// keeps the session database open and keeps running its own copy of this
// plugin, on state it no longer sees change: on 2026-12-27 five of them sat
// beside the live one, and the idle-compaction timer of one, armed when it last
// ran a conversation, compacted that conversation half an hour later in the
// middle of a turn the live server was running.
//
// So the app names itself in OSD_PARENT_PID. A process whose parent ends is
// handed to init (or a subreaper), so its parent id changes and never comes
// back: the server exits on that change. Windows never changes a parent id; the
// app's job covers it there.

export const PARENT_PID_ENV = "OSD_PARENT_PID";
export const PARENT_CHECK_MS = 2_000;

export interface LifetimeHost {
  env: Record<string, string | undefined>;
  ppid(): number;
  setInterval(fn: () => void, ms: number): unknown;
  exit(): void;
}

/** Exit when the app that started this server is gone. Only a server the app
 *  started itself watches: one an agent runs inside a conversation inherits the
 *  variable but has another parent. Returns whether it watches. */
export function watchParent(host: LifetimeHost): boolean {
  const parent = Number(host.env[PARENT_PID_ENV]);
  if (!Number.isInteger(parent) || parent <= 1 || host.ppid() !== parent) return false;
  const timer = host.setInterval(() => {
    if (host.ppid() !== parent) host.exit();
  }, PARENT_CHECK_MS);
  (timer as { unref?: () => void }).unref?.();
  return true;
}

/** Once per process, however many times the plugin is set up or reloaded. */
const WATCHING = Symbol.for("osd.exitWithParent");

export function exitWithParent(): void {
  const g = globalThis as { [WATCHING]?: boolean };
  if (g[WATCHING]) return;
  g[WATCHING] = watchParent({
    env: process.env,
    ppid: () => process.ppid,
    setInterval: (fn, ms) => setInterval(fn, ms),
    exit: () => process.exit(0),
  });
}
