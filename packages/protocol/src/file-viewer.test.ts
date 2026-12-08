import { describe, expect, test } from "bun:test";
import {
  clampLineRange,
  decodeText,
  formatLineRange,
  isBinary,
  opensInViewer,
  parseLineRange,
  sniffTextEncoding,
  viewerLangHint,
  viewerLines,
} from "./file-viewer.ts";

const bytes = (s: string) => new TextEncoder().encode(s);

describe("viewer line ranges", () => {
  test("chip suffixes and link fragments parse to an ordered range", () => {
    expect(parseLineRange(":12")).toEqual([12, 12]);
    expect(parseLineRange(":12-40")).toEqual([12, 40]);
    expect(parseLineRange("12-40")).toEqual([12, 40]);
    expect(parseLineRange("#L7")).toEqual([7, 7]);
    expect(parseLineRange("#L12-L40")).toEqual([12, 40]);
    expect(parseLineRange("L12-40")).toEqual([12, 40]);
    expect(parseLineRange(":12:4")).toEqual([12, 12]);
    expect(parseLineRange(":40-12")).toEqual([12, 40]);
    for (const bad of ["", ":", ":0", "0-3", ":a", "12-", ":-3", "C:", "12-40-50", ":1234567890"]) {
      expect(parseLineRange(bad)).toBeNull();
    }
    expect(formatLineRange([3, 3])).toBe(":3");
    expect(formatLineRange([3, 9])).toBe(":3-9");
  });

  test("ranges stop at the lines shown", () => {
    expect(clampLineRange([12, 40], 100)).toEqual([12, 40]);
    expect(clampLineRange([90, 140], 100)).toEqual([90, 100]);
    expect(clampLineRange([101, 140], 100)).toBeNull();
    expect(clampLineRange([1, 1], 0)).toBeNull();
    expect(clampLineRange(null, 10)).toBeNull();
  });
});

describe("binary detection", () => {
  test("text, including UTF-8, ANSI colours and CRLF, is text", () => {
    expect(sniffTextEncoding(bytes("fn main() {\r\n\tprintln!(\"héllo ☕\");\r\n}\n"))).toBe("utf-8");
    expect(sniffTextEncoding(bytes("\x1b[32mok\x1b[0m\n"))).toBe("utf-8");
    expect(sniffTextEncoding(new Uint8Array())).toBe("utf-8");
    // Latin-1 isn't valid UTF-8, but it is still text.
    expect(isBinary(new Uint8Array([0x63, 0x61, 0x66, 0xe9, 0x0a]))).toBe(false);
  });

  test("NUL bytes or many control characters are binary; UTF-16 with a BOM is text", () => {
    expect(isBinary(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d]))).toBe(true);
    expect(isBinary(bytes("MZ\x90\x00\x03"))).toBe(true);
    expect(isBinary(new Uint8Array(Array.from({ length: 100 }, (_, i) => (i % 3 === 0 ? 0x01 : 0x41))))).toBe(true);
    // A NUL past the sniffed start doesn't count.
    const late = new Uint8Array(9000).fill(0x61);
    late[8500] = 0;
    expect(isBinary(late)).toBe(false);
    const utf16 = new Uint8Array([0xff, 0xfe, 0x68, 0, 0x69, 0, 0x0a, 0]);
    expect(sniffTextEncoding(utf16)).toBe("utf-16le");
    expect(decodeText(utf16, "utf-16le")).toBe("hi\n");
    expect(decodeText(bytes("\uFEFFbom"), "utf-8")).toBe("bom");
  });
});

describe("what the viewer shows", () => {
  test("lines split on any newline; a trailing newline adds none", () => {
    expect(viewerLines("a\r\nb\rc\n")).toEqual({ lines: ["a", "b", "c"], truncated: false });
    expect(viewerLines("")).toEqual({ lines: [""], truncated: false });
    expect(viewerLines("a\n\n")).toEqual({ lines: ["a", ""], truncated: false });
  });

  test("a big file shows its first lines, without a cut-off last one", () => {
    expect(viewerLines("1\n2\n3\n4", { maxLines: 2 })).toEqual({ lines: ["1", "2"], truncated: true });
    expect(viewerLines("1\n2\n3 partia", { cut: true })).toEqual({ lines: ["1", "2"], truncated: true });
    expect(viewerLines("one long line with no end", { cut: true })).toEqual({ lines: ["one long line with no end"], truncated: true });
  });

  test("code and text open in the viewer; media, binaries and folders don't", () => {
    for (const p of ["src/app.rs", "README.md", "notes.txt", "Makefile", ".env", "C:/x/y.ts", "data.csv"]) {
      expect(opensInViewer(p)).toBe(true);
    }
    for (const p of ["shot.png", "clip.MP4", "song.mp3", "app.exe", "doc.pdf", "pkg.zip", "src/", "a\\b\\"]) {
      expect(opensInViewer(p)).toBe(false);
    }
  });

  test("the highlighter hint is the extension, or a known file name", () => {
    expect(viewerLangHint("crates/x/src/main.rs")).toBe("rs");
    expect(viewerLangHint("C:\\a\\App.TSX")).toBe("tsx");
    expect(viewerLangHint("~/.zshrc")).toBe("bash");
    expect(viewerLangHint("Cargo.lock")).toBe("toml");
    expect(viewerLangHint("Makefile")).toBe("");
    expect(viewerLangHint(".gitignore")).toBe("");
  });
});
