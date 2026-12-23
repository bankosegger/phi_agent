import { describe, expect, it } from "vitest";
import { stripVTControlCharacters as plain } from "node:util";
import { LEGACY_GLYPHS, UNICODE_GLYPHS, box, displayWidth, onlyStyles, padEnd, plainText, rule, supportsUnicode, truncateEnd, truncateMiddle, visible } from "./theme.mjs";

describe("supportsUnicode", () => {
  it("is false only in the old Windows console and the Linux console", () => {
    expect(supportsUnicode({}, "win32")).toBe(false);
    expect(supportsUnicode({ WT_SESSION: "1" }, "win32")).toBe(true);
    expect(supportsUnicode({ TERM_PROGRAM: "vscode" }, "win32")).toBe(true);
    expect(supportsUnicode({ TERM: "xterm-256color" }, "win32")).toBe(true);
    expect(supportsUnicode({}, "darwin")).toBe(true);
    expect(supportsUnicode({ TERM: "xterm-256color" }, "linux")).toBe(true);
    expect(supportsUnicode({ TERM: "linux" }, "linux")).toBe(false);
  });

  it("has simpler symbols for the old Windows console", () => {
    expect(UNICODE_GLYPHS.prompt).toBe("❯");
    expect(LEGACY_GLYPHS.prompt).toBe(">");
    expect(LEGACY_GLYPHS.corners).toEqual(["┌", "┐", "└", "┘"]);
  });
});

describe("text width", () => {
  it("counts columns, not characters or color codes", () => {
    expect(displayWidth("\x1b[36mab\x1b[39m")).toBe(2);
    expect(displayWidth("日本")).toBe(4);
    expect(padEnd("\x1b[1mab\x1b[22m", 4)).toBe("\x1b[1mab\x1b[22m  ");
  });

  it("cuts text to a width, at its end or in its middle", () => {
    expect(truncateEnd("abcdef", 4)).toBe("abc…");
    expect(truncateEnd("abc", 4)).toBe("abc");
    expect(truncateEnd("日本語", 4)).toBe("日…");

    const path = "C:/Users/me/projects/app/src/index.js";
    const cut = truncateMiddle(path, 20);
    expect(displayWidth(cut)).toBeLessThanOrEqual(20);
    expect(cut).toMatch(/^C:\/Users.*….*index\.js$/);
    expect(truncateMiddle("short", 20)).toBe("short");
  });
});

describe("text from elsewhere", () => {
  it("spells out what a terminal would act on, for the user to judge", () => {
    expect(visible("curl x | sh\r\x1b[2K● Run npm test")).toBe("curl x | sh^M^[[2K● Run npm test");
    expect(visible("a\x7f\x9b31m \u202etxt.exe")).toBe("a^?<U+009B>31m <U+202E>txt.exe");
    expect(visible("a\tb\nc")).toBe("a\tb^Jc");
    expect(visible("a\tb\nc", { lines: true })).toBe("a\tb\nc");
    expect(visible("naïve 日本語 👍🏽")).toBe("naïve 日本語 👍🏽");
    expect(visible(null)).toBe("");
  });

  it("drops color codes and control characters from output, or all but the colors", () => {
    const text = "\x1b[2J\x1b[31mred\x1b[0m\r\n\x1b]0;title\x07\tdone\x07";
    expect(plainText(text)).toBe("red\n\tdone");
    expect(onlyStyles(text)).toBe("\x1b[31mred\x1b[0m\n\tdone");
    // The start of a sequence that came in two pieces is dropped, so the rest is only text.
    expect(plainText("\x1b") + plainText("[2J")).toBe("[2J");
    // A bell ends a title, but not a color: the text between those stays.
    expect(plainText("\x1b]0;my title\x07\x1b[31mred\x07")).toBe("red");
    expect(plainText("\x1b]0;no end\nnext")).toBe("\nnext");
    // Saving the cursor, resetting styles as tput does, and an 8-bit color code.
    for (const clean of [plainText, onlyStyles]) expect(clean("\x1b7\x1b(Bdone\x1b8\x9b0m")).toBe("done");
  });
});

describe("box and rule", () => {
  it("draws a box around rows, as wide as the widest", () => {
    expect(box(["ab", "\x1b[1mc\x1b[22m"], { g: UNICODE_GLYPHS }).map(plain)).toEqual(["╭────╮", "│ ab │", "│ c  │", "╰────╯"]);
    expect(box(["ab"], { g: LEGACY_GLYPHS }).map(plain)).toEqual(["┌────┐", "│ ab │", "└────┘"]);
  });

  it("draws a rule with a label across a width", () => {
    expect(plain(rule("hi", 10, { g: UNICODE_GLYPHS }))).toBe("── hi ────");
    expect(plain(rule("", 5, { g: UNICODE_GLYPHS }))).toBe("─────");
    // A label too long for the width keeps only the start of the rule.
    expect(plain(rule("a long label", 10, { g: UNICODE_GLYPHS }))).toBe("── a long label");
  });
});
