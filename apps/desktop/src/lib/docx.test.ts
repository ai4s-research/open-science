import { afterEach, describe, expect, it, vi } from "vitest";
import JSZip from "jszip";
import { renderAsync } from "docx-preview";
import { openExternal } from "@/lib/tauri";
import { holdLinks } from "./docx";

vi.mock("@/lib/tauri", () => ({ openExternal: vi.fn(async () => {}) }));

const W = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
const R = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const HYPERLINK = `${R}/hyperlink`;

/** A docx whose body links to each target, plus a bookmark named "end". */
async function docxLinkingTo(targets: string[]): Promise<ArrayBuffer> {
  const zip = new JSZip();
  zip.file(
    "[Content_Types].xml",
    `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
      `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>` +
      `<Default Extension="xml" ContentType="application/xml"/>` +
      `<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>` +
      `</Types>`,
  );
  zip.file(
    "_rels/.rels",
    `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
      `<Relationship Id="rId1" Type="${R}/officeDocument" Target="word/document.xml"/></Relationships>`,
  );
  zip.file(
    "word/_rels/document.xml.rels",
    `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
      targets
        .map((t, i) => `<Relationship Id="rL${i}" Type="${HYPERLINK}" Target="${t}" TargetMode="External"/>`)
        .join("") +
      `</Relationships>`,
  );
  const run = (text: string) => `<w:r><w:t>${text}</w:t></w:r>`;
  zip.file(
    "word/document.xml",
    `<w:document xmlns:w="${W}" xmlns:r="${R}"><w:body>` +
      targets.map((_, i) => `<w:p><w:hyperlink r:id="rL${i}">${run(`link ${i}`)}</w:hyperlink></w:p>`).join("") +
      `<w:p><w:hyperlink w:anchor="end">${run("to the end")}</w:hyperlink></w:p>` +
      `<w:p><w:bookmarkStart w:id="0" w:name="end"/>${run("the end")}<w:bookmarkEnd w:id="0"/></w:p>` +
      `</w:body></w:document>`,
  );
  return zip.generateAsync({ type: "arraybuffer" });
}

afterEach(() => {
  document.body.replaceChildren();
  vi.mocked(openExternal).mockClear();
});

describe("holdLinks", () => {
  it("leaves no link the window could follow, and opens web links outside", async () => {
    const bytes = await docxLinkingTo(["javascript:window.pwned=1", "https://example.org/paper"]);
    const host = document.createElement("div");
    document.body.append(host);
    const page = document.createElement("div");
    host.attachShadow({ mode: "open" }).append(page);
    await renderAsync(bytes, page, page, { inWrapper: true });

    const links = [...page.querySelectorAll("a")];
    expect(links.map((a) => a.getAttribute("href"))).toEqual(["javascript:window.pwned=1", "https://example.org/paper", "#end"]);

    holdLinks(page);
    expect(page.querySelectorAll("a[href]")).toHaveLength(0);

    links[0].click();
    expect(openExternal).not.toHaveBeenCalled();
    links[1].click();
    expect(openExternal).toHaveBeenCalledWith("https://example.org/paper");

    const end = host.shadowRoot!.getElementById("end")!;
    end.scrollIntoView = vi.fn();
    links[2].click();
    expect(end.scrollIntoView).toHaveBeenCalled();
    expect(openExternal).toHaveBeenCalledTimes(1);
  });

  it("stops handling clicks once released", () => {
    const page = document.createElement("div");
    page.innerHTML = `<a href="https://example.org">x</a>`;
    document.body.append(page);
    holdLinks(page)();
    page.querySelector("a")!.click();
    expect(openExternal).not.toHaveBeenCalled();
  });
});
