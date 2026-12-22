import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// On Linux the .deb and .rpm install every bundled binary into /usr/bin under
// its bundled name. Shipping one as `opencode` (or `uv`, `agent-browser`) made
// the package own /usr/bin/opencode, and upstream OpenCode's own package could
// no longer be installed beside it (#197).
describe("bundled sidecars", () => {
  // Through a variable: Vite rewrites a literal `new URL("…", import.meta.url)`
  // into a served asset URL, which is not a file path.
  const rel = "../../src-tauri/tauri.conf.json";
  const conf = JSON.parse(readFileSync(fileURLToPath(new URL(rel, import.meta.url)), "utf8")) as {
    bundle: { externalBin: string[] };
  };

  it("are all named osd or osd-<tool>, never a tool's own name", () => {
    for (const bin of conf.bundle.externalBin) {
      expect(bin).toMatch(/^binaries\/osd(-[a-z-]+)?$/);
    }
  });
});
