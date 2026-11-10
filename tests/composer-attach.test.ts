import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

/**
 * Attaching must be OBVIOUS — a teammate missed the old bare paperclip
 * entirely — and must work by button, drag-and-drop, and pasted screenshot,
 * on mobile and desktop, without a horizontal scroll at 390px.
 *
 * Structural guards over the source, the same style as composer-collapse:
 * these assert the affordances exist and are wired to the one upload path
 * (which carries the HEIC→JPEG conversion). The visual fit is proven
 * separately with headless-Chromium screenshots.
 */
const read = (p: string) => readFileSync(resolve(__dirname, p), "utf8");
const box = read("../components/ReplyBox.tsx");
const editor = read("../components/RichTextEditor.tsx");

// The expanded composer, from its container down.
const expanded = box.slice(box.indexOf("max-w-[680px]"));

describe("the expanded Attach control is a labeled button", () => {
  it("shows a 20px paperclip and the word Attach", () => {
    expect(expanded).toMatch(/PaperclipIcon size=\{20\}/);
    expect(expanded).toMatch(/>\s*Attach\s*</);
  });

  it("uses a defined border and secondary→primary text, not light-grey-on-white", () => {
    expect(expanded).toContain("border-strong");
    expect(expanded).toMatch(/text-secondary[\s\S]*hover:text-primary/);
  });

  it("is 44px on touch and 36px on desktop", () => {
    // h-11 (44px) by default, sm:h-9 (36px) on a pointer device.
    expect(expanded).toMatch(/h-11[^"]*sm:h-9/);
  });
});

describe("the toolbar never forces a horizontal scroll at 390px", () => {
  it("wraps the control row instead of overflowing", () => {
    expect(box).toContain("flex flex-wrap items-center gap-2");
  });

  it("groups Macros + Attach so they wrap as a unit (ml-auto, not a flex-1 spacer)", () => {
    expect(box).toContain('"ml-auto flex items-center gap-2"');
    expect(box).not.toContain('<div className="flex-1" />');
  });
});

describe("drag-and-drop onto the composer", () => {
  it("accepts a dropped file through the shared receiveFiles path", () => {
    expect(box).toMatch(/onDrop=\{\(e\)[\s\S]*receiveFiles\(Array\.from\(e\.dataTransfer\.files/);
  });

  it("arms a visible 'Drop to attach' overlay while dragging", () => {
    expect(box).toContain("Drop to attach");
    expect(box).toMatch(/onDragOver=/);
  });

  it("never arms the overlay for an internal note", () => {
    // Both drag handlers bail on a note before doing anything.
    expect(box).toMatch(/onDragOver=\{\(e\) => \{\s*if \(isNote\) return;/);
    expect(box).toMatch(/onDrop=\{\(e\) => \{\s*if \(isNote\) return;/);
  });
});

describe("pasting a screenshot", () => {
  it("passes a paste-files handler to the editor", () => {
    expect(box).toContain("onPasteFiles={receiveFiles}");
  });

  it("routes clipboard image/PDF files out of the editor and into the upload path", () => {
    expect(editor).toContain("onPasteFiles");
    expect(editor).toMatch(/clipboardData\.files/);
    expect(editor).toMatch(/f\.type\.startsWith\("image\/"\)/);
  });
});

describe("one upload path for every entry point", () => {
  it("button, drop and paste all go through receiveFiles → uploads.addFiles", () => {
    expect(box).toMatch(/receiveFiles = useCallback[\s\S]*uploads\.addFiles\(files\)/);
  });

  it("receiveFiles ignores files on a note (notes are internal)", () => {
    expect(box).toMatch(/if \(mode === "note" \|\| !files\.length\) return;/);
  });

  it("the file input onChange uses receiveFiles too", () => {
    expect(box).toMatch(/receiveFiles\(Array\.from\(event\.target\.files/);
  });
});
