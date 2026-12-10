// The window's last line of defence (#189).
//
// Without this, a render error inside a route lands on React Router's own
// fallback — "Unexpected Application Error!" plus the exception's stack trace,
// absolute paths included — and a throw anywhere above the router (the
// providers in main.tsx, or the router itself) is caught by nobody, so React
// unmounts the root and the window is simply blank. Both now become one
// localized screen with a Reload button; the stack still goes to the app log.
import { Component, useEffect, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { useRouteError } from "react-router-dom";
import { logDebug } from "@/lib/tauri";

/** The error as the app log wants it: a stack when there is one. */
function errorText(error: unknown): string {
  if (error instanceof Error) return error.stack ?? `${error.name}: ${error.message}`;
  return String(error);
}

/**
 * What a crash looks like: what happened, and the one action that helps.
 *
 * Deliberately no stack trace and no "technical details" disclosure — a user
 * cannot act on a stack, and it is what makes a screenshot of the old page a
 * privacy problem. `debug.log` keeps it for whoever fixes the bug.
 */
export function CrashScreen({ error }: { error?: unknown }) {
  const { t } = useTranslation("errors");
  useEffect(() => {
    void logDebug(`screen crashed: ${errorText(error)}`);
  }, [error]);
  return (
    <div className="flex h-screen w-screen flex-col items-center justify-center gap-3 bg-surface px-6 text-center">
      <h1 className="text-lg text-text">{t("crash.title")}</h1>
      <p className="max-w-md text-sm leading-relaxed text-muted">{t("crash.body")}</p>
      <button
        className="mt-1 rounded-input bg-accent px-3 py-1.5 text-sm font-medium text-accent-fg hover:opacity-90"
        onClick={() => window.location.reload()}
      >
        {t("crash.reload")}
      </button>
    </div>
  );
}

/**
 * Wraps the whole app, providers included.
 *
 * Route-level errors are answered by React Router first, through the router's
 * `errorElement` — which renders the same screen (see `RouteCrash`). What is
 * left for this boundary is everything above or around the router, where
 * nothing else catches and React would otherwise take the root down.
 */
interface BoundaryState {
  crashed: boolean;
  error?: unknown;
}

export class AppErrorBoundary extends Component<{ children: ReactNode }, BoundaryState> {
  state: BoundaryState = { crashed: false };

  static getDerivedStateFromError(error: unknown): BoundaryState {
    return { crashed: true, error };
  }

  render(): ReactNode {
    if (this.state.crashed) return <CrashScreen error={this.state.error} />;
    return this.props.children;
  }
}

/** The root route's `errorElement`: React Router hands the error over instead
 *  of rethrowing, so a failing page renders the same crash screen. */
export function RouteCrash() {
  const error = useRouteError();
  return <CrashScreen error={error} />;
}
