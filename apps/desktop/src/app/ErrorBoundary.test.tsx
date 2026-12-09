// A view that throws, and what the user gets (#189): one localized screen with
// a way back, not React Router's stack-trace page and not a blank window.
import { render, screen } from "@testing-library/react";
import { RouterProvider, createMemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const i18n = (await import("@/i18n")).default;
const tauri = await import("@/lib/tauri");
const { AppErrorBoundary } = await import("./ErrorBoundary");
const { routes } = await import("./router");

function Boom(): JSX.Element {
  throw new Error("boom from a view");
}

describe("a view that throws", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("en");
    // React logs the caught error itself; the test asserts our screen instead.
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("is answered by the app boundary with the crash screen and a reload", () => {
    const logged = vi.spyOn(tauri, "logDebug").mockResolvedValue(undefined);
    render(
      <AppErrorBoundary>
        <Boom />
      </AppErrorBoundary>,
    );
    expect(screen.getByRole("heading", { name: "Something went wrong" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Reload" })).toBeInTheDocument();
    expect(logged).toHaveBeenCalledWith(expect.stringContaining("boom from a view"));
  });

  it("is answered the same way through the app router's own error element", async () => {
    // The app's root route, not a stand-in: an `errorElement` that the router
    // is not wired to is the bug this pins (#189).
    const root = routes[0];
    expect(root.errorElement).toBeTruthy();
    const router = createMemoryRouter([{ path: "/", element: <Boom />, errorElement: root.errorElement }]);
    render(<RouterProvider router={router} />);
    expect(await screen.findByRole("heading", { name: "Something went wrong" })).toBeInTheDocument();
  });

  it("leaves a healthy tree alone", () => {
    render(
      <AppErrorBoundary>
        <div>the app</div>
      </AppErrorBoundary>,
    );
    expect(screen.getByText("the app")).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Something went wrong" })).not.toBeInTheDocument();
  });
});
