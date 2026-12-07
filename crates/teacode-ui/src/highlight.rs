//! Syntax highlighting for code blocks and tool output, with Tree-sitter.
//!
//! The languages, their aliases, the highlight queries and the colours live in
//! `assets/highlight/` at the repo root and are shared with the phone app
//! (packages/pwa/src/lib/highlight.ts), so a block looks the same on both:
//! - `languages.json`: language names and the fence aliases that pick them;
//! - `queries/<lang>.scm`: highlight queries (scripts/sync-highlight-queries.ts);
//! - `palette.json`: which capture names map to which kind, and its colour.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock};

use gpui::{rgb, Rgba};
use serde::Deserialize;
use tree_sitter_highlight::{HighlightConfiguration, HighlightEvent, Highlighter};

/// Code longer than this is shown plain: highlighting it would cost more than it helps.
pub const MAX_HIGHLIGHT_BYTES: usize = 256 * 1024;

#[derive(Deserialize)]
struct PaletteFile {
    default: String,
    kinds: HashMap<String, String>,
    captures: HashMap<String, String>,
}

#[derive(Deserialize)]
struct LanguagesFile {
    languages: HashMap<String, LanguageEntry>,
}

#[derive(Deserialize)]
struct LanguageEntry {
    aliases: Vec<String>,
}

struct Palette {
    /// Capture names given to tree-sitter-highlight, in index order.
    names: Vec<String>,
    /// Colour per name (same order).
    colors: Vec<Rgba>,
    /// Kind per name (same order), as in palette.json.
    #[cfg_attr(not(test), allow(dead_code))]
    kinds: Vec<String>,
    default: Rgba,
}

fn parse_hex(s: &str) -> Rgba {
    u32::from_str_radix(s.trim_start_matches('#'), 16).map(rgb).unwrap_or(rgb(0xd4d4d8))
}

fn palette() -> &'static Palette {
    static P: OnceLock<Palette> = OnceLock::new();
    P.get_or_init(|| {
        let file: PaletteFile =
            serde_json::from_str(include_str!("../../../assets/highlight/palette.json")).expect("palette.json");
        let mut names: Vec<String> = file.captures.keys().cloned().collect();
        names.sort();
        let kinds: Vec<String> = names.iter().map(|n| file.captures[n].clone()).collect();
        let colors = kinds
            .iter()
            .map(|k| file.kinds.get(k).map(|c| parse_hex(c)).unwrap_or_else(|| parse_hex(&file.default)))
            .collect();
        Palette { names, colors, kinds, default: parse_hex(&file.default) }
    })
}

fn aliases() -> &'static HashMap<String, &'static str> {
    static A: OnceLock<HashMap<String, &'static str>> = OnceLock::new();
    A.get_or_init(|| {
        let file: LanguagesFile =
            serde_json::from_str(include_str!("../../../assets/highlight/languages.json")).expect("languages.json");
        let mut out = HashMap::new();
        for (name, entry) in file.languages {
            let name: &'static str = Box::leak(name.into_boxed_str());
            out.insert(name.to_string(), name);
            for a in entry.aliases {
                out.insert(a, name);
            }
        }
        out
    })
}

/// The language a fence's info string asks for (`py`, `ZSH title=x`, `rust,ignore`), if we highlight it.
pub fn canonical_lang(info: &str) -> Option<&'static str> {
    let first = info.trim().split(|c: char| c.is_whitespace() || c == ',' || c == '{').next()?;
    let lower = first.trim_start_matches('.').to_ascii_lowercase();
    if lower.is_empty() {
        return None;
    }
    aliases().get(&lower).copied()
}

/// The grammar and query of a canonical language name.
fn grammar(lang: &str) -> Option<(tree_sitter::Language, &'static str)> {
    macro_rules! q {
        ($f:literal) => {
            include_str!(concat!("../../../assets/highlight/queries/", $f, ".scm"))
        };
    }
    Some(match lang {
        "bash" => (tree_sitter_bash::LANGUAGE.into(), q!("bash")),
        "c" => (tree_sitter_c::LANGUAGE.into(), q!("c")),
        "cpp" => (tree_sitter_cpp::LANGUAGE.into(), q!("cpp")),
        "c_sharp" => (tree_sitter_c_sharp::LANGUAGE.into(), q!("c_sharp")),
        "css" => (tree_sitter_css::LANGUAGE.into(), q!("css")),
        "diff" => (tree_sitter_diff::LANGUAGE.into(), q!("diff")),
        "go" => (tree_sitter_go::LANGUAGE.into(), q!("go")),
        "html" => (tree_sitter_html::LANGUAGE.into(), q!("html")),
        "java" => (tree_sitter_java::LANGUAGE.into(), q!("java")),
        "javascript" => (tree_sitter_javascript::LANGUAGE.into(), q!("javascript")),
        "json" => (tree_sitter_json::LANGUAGE.into(), q!("json")),
        "lua" => (tree_sitter_lua::LANGUAGE.into(), q!("lua")),
        "luau" => (tree_sitter_luau::LANGUAGE.into(), q!("luau")),
        "markdown" => (tree_sitter_md::LANGUAGE.into(), q!("markdown")),
        "powershell" => (tree_sitter_powershell::LANGUAGE.into(), q!("powershell")),
        "python" => (tree_sitter_python::LANGUAGE.into(), q!("python")),
        "rust" => (tree_sitter_rust::LANGUAGE.into(), q!("rust")),
        "sql" => (tree_sitter_sequel::LANGUAGE.into(), q!("sql")),
        "toml" => (tree_sitter_toml_ng::LANGUAGE.into(), q!("toml")),
        "tsx" => (tree_sitter_typescript::LANGUAGE_TSX.into(), q!("tsx")),
        "typescript" => (tree_sitter_typescript::LANGUAGE_TYPESCRIPT.into(), q!("typescript")),
        "yaml" => (tree_sitter_yaml::LANGUAGE.into(), q!("yaml")),
        _ => return None,
    })
}

type ConfigCache = Mutex<HashMap<&'static str, Option<Arc<HighlightConfiguration>>>>;

fn configs() -> &'static ConfigCache {
    static C: OnceLock<ConfigCache> = OnceLock::new();
    C.get_or_init(Default::default)
}

/// Whether `lang`'s query is compiled already (so highlighting it is quick).
pub fn is_ready(lang: &str) -> bool {
    canonical_lang(lang).is_some_and(|l| configs().lock().map(|c| c.contains_key(l)).unwrap_or(false))
}

/// The compiled highlighter of a canonical language (compiling a query takes
/// up to ~100ms the first time, so this is called off the UI thread then).
fn config(lang: &'static str) -> Option<Arc<HighlightConfiguration>> {
    if let Some(hit) = configs().lock().ok()?.get(lang) {
        return hit.clone();
    }
    let built = grammar(lang).and_then(|(language, query)| {
        let mut cfg = HighlightConfiguration::new(language, lang, query, "", "").ok()?;
        cfg.configure(&palette().names);
        Some(Arc::new(cfg))
    });
    configs().lock().ok()?.insert(lang, built.clone());
    built
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HighlightSpan {
    pub text: String,
    pub highlight_idx: Option<usize>,
}

pub fn color_for_highlight(idx: Option<usize>) -> Rgba {
    let p = palette();
    idx.and_then(|i| p.colors.get(i).copied()).unwrap_or(p.default)
}

/// The palette kind (`keyword`, `string`, …) of a highlight index.
#[cfg_attr(not(test), allow(dead_code))]
pub fn kind_for_highlight(idx: Option<usize>) -> Option<&'static str> {
    idx.and_then(|i| palette().kinds.get(i)).map(String::as_str)
}

fn plain_lines(code: &str) -> Vec<Vec<HighlightSpan>> {
    code.split('\n')
        .map(|l| vec![HighlightSpan { text: l.trim_end_matches('\r').to_string(), highlight_idx: None }])
        .collect()
}

/// Highlights code into lines of coloured spans. Unknown languages, failed
/// parses and code over [`MAX_HIGHLIGHT_BYTES`] come back as plain lines.
pub fn highlight_code(lang: &str, code: &str) -> Vec<Vec<HighlightSpan>> {
    let Some(cfg) = canonical_lang(lang).filter(|_| code.len() <= MAX_HIGHLIGHT_BYTES).and_then(config) else {
        return plain_lines(code);
    };

    let mut highlighter = Highlighter::new();
    let Ok(events) = highlighter.highlight(&cfg, code.as_bytes(), None, |_| None) else {
        return plain_lines(code);
    };

    let mut lines: Vec<Vec<HighlightSpan>> = vec![Vec::new()];
    let mut stack: Vec<usize> = Vec::new();

    for ev in events {
        let Ok(ev) = ev else { return plain_lines(code) };
        match ev {
            HighlightEvent::HighlightStart(h) => stack.push(h.0),
            HighlightEvent::HighlightEnd => {
                stack.pop();
            }
            HighlightEvent::Source { start, end } => {
                let slice = &code[start..end];
                let current_hl = stack.last().copied();
                let mut parts = slice.split('\n').peekable();
                while let Some(part) = parts.next() {
                    let part = part.trim_end_matches('\r');
                    if !part.is_empty() {
                        let line = lines.last_mut().unwrap();
                        match line.last_mut() {
                            Some(last) if last.highlight_idx == current_hl => last.text.push_str(part),
                            _ => line.push(HighlightSpan { text: part.to_string(), highlight_idx: current_hl }),
                        }
                    }
                    if parts.peek().is_some() {
                        lines.push(Vec::new());
                    }
                }
            }
        }
    }

    lines
}

/// What a command's output most likely is, when that is clear from a cheap
/// look: `json` for a whole JSON document, `diff` for a unified diff.
pub fn sniff_output_lang(command: Option<&str>, output: &str) -> Option<&'static str> {
    let trimmed = output.trim();
    if trimmed.is_empty() {
        return None;
    }
    let cmd = command.unwrap_or("").trim_start();
    let first = trimmed.lines().next().unwrap_or("");
    if first.starts_with("diff --git ")
        || (first.starts_with("--- ") && trimmed.lines().nth(1).is_some_and(|l| l.starts_with("+++ ")))
        || ((cmd.starts_with("git diff") || cmd.starts_with("git show") || cmd.starts_with("diff ")) && trimmed.contains("\n@@ "))
    {
        return Some("diff");
    }
    if (trimmed.starts_with('{') && trimmed.ends_with('}')) || (trimmed.starts_with('[') && trimmed.ends_with(']')) {
        if trimmed.len() <= MAX_HIGHLIGHT_BYTES && serde_json::from_str::<serde::de::IgnoredAny>(trimmed).is_ok() {
            return Some("json");
        }
    }
    // A stream of JSON lines (`jq -c`, NDJSON logs).
    let mut lines = trimmed.lines().take(8).peekable();
    if lines.peek().is_some_and(|l| l.starts_with('{'))
        && lines.all(|l| serde_json::from_str::<serde::de::IgnoredAny>(l.trim()).is_ok())
    {
        return Some("json");
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    fn kinds(lang: &str, code: &str) -> Vec<(String, Option<&'static str>)> {
        highlight_code(lang, code)
            .into_iter()
            .flatten()
            .map(|s| (s.text, kind_for_highlight(s.highlight_idx)))
            .collect()
    }

    fn kind_of(spans: &[(String, Option<&'static str>)], text: &str) -> Option<&'static str> {
        spans.iter().find(|(t, _)| t.trim() == text).and_then(|(_, k)| *k)
    }

    #[test]
    fn maps_fence_aliases() {
        for (alias, lang) in [
            ("py", "python"),
            ("Python3", "python"),
            ("js", "javascript"),
            ("jsx", "javascript"),
            ("ts", "typescript"),
            ("tsx", "tsx"),
            ("sh", "bash"),
            ("zsh", "bash"),
            ("shell", "bash"),
            ("console", "bash"),
            ("ZSH title=demo", "bash"),
            ("ps1", "powershell"),
            ("pwsh", "powershell"),
            ("yml", "yaml"),
            ("rust,ignore", "rust"),
            ("c#", "c_sharp"),
            ("cs", "c_sharp"),
            ("c++", "cpp"),
            ("golang", "go"),
            ("patch", "diff"),
            ("luau", "luau"),
            ("md", "markdown"),
        ] {
            assert_eq!(canonical_lang(alias), Some(lang), "{alias}");
        }
        assert_eq!(canonical_lang(""), None);
        assert_eq!(canonical_lang("brainfuck"), None);
        assert_eq!(canonical_lang("mermaid"), None);
    }

    #[test]
    fn every_language_compiles_and_colours_something() {
        let samples = [
            ("bash", "echo \"hi\" # note"),
            ("c", "int main(void) { return 0; }"),
            ("cpp", "class A { public: int x = 1; };"),
            ("c_sharp", "public class A { int X() { return 1; } }"),
            ("css", ".a { color: red; }"),
            ("diff", "--- a/x\n+++ b/x\n@@ -1 +1 @@\n-old\n+new"),
            ("go", "package main\nfunc main() { return }"),
            ("html", "<div class=\"a\">hi</div>"),
            ("java", "class A { void f() { return; } }"),
            ("javascript", "const x = () => 1;"),
            ("json", "{\"a\": 1}"),
            ("lua", "local x = 1 -- c"),
            ("luau", "local x: number = 1"),
            ("markdown", "# Title\n\ntext"),
            ("powershell", "$x = Get-Item \"a\""),
            ("python", "def f():\n    return 'x'"),
            ("rust", "fn main() { let x = 42; }"),
            ("sql", "SELECT a FROM t WHERE b = 1;"),
            ("toml", "[a]\nb = \"c\""),
            ("tsx", "const A = () => <div />;"),
            ("typescript", "const x: number = 1;"),
            ("yaml", "a: b # c"),
        ];
        for (lang, code) in samples {
            assert!(config(lang).is_some(), "{lang}: query does not compile");
            let spans = kinds(lang, code);
            assert!(spans.iter().any(|(_, k)| k.is_some()), "{lang}: nothing highlighted in {spans:?}");
        }
    }

    #[test]
    fn highlights_known_tokens() {
        let py = kinds("python", "def f(x):\n    return 'hi'  # done");
        assert_eq!(kind_of(&py, "def"), Some("keyword"), "{py:?}");
        assert_eq!(kind_of(&py, "'hi'"), Some("string"));
        assert_eq!(kind_of(&py, "# done"), Some("comment"));

        let ts = kinds("ts", "const n: number = 1;");
        assert_eq!(kind_of(&ts, "const"), Some("keyword"));
        assert_eq!(kind_of(&ts, "number"), Some("type"));

        let diff = kinds("diff", "@@ -1 +1 @@\n-old\n+new");
        assert!(diff.iter().any(|(t, k)| t.contains("new") && *k == Some("added")), "{diff:?}");
        assert!(diff.iter().any(|(t, k)| t.contains("old") && *k == Some("removed")), "{diff:?}");
    }

    #[test]
    fn keeps_text_and_falls_back_plain() {
        let code = "let a = 1;\r\nlet b = 2;\n";
        let lines = highlight_code("rust", code);
        let joined: Vec<String> = lines.iter().map(|l| l.iter().map(|s| s.text.as_str()).collect()).collect();
        assert_eq!(joined.join("\n"), code.replace('\r', ""));

        let plain = highlight_code("nope", "a\nb");
        assert_eq!(plain.len(), 2);
        assert!(plain.iter().flatten().all(|s| s.highlight_idx.is_none()));

        let huge = "x = 1\n".repeat(MAX_HIGHLIGHT_BYTES / 4);
        assert!(highlight_code("python", &huge).iter().flatten().all(|s| s.highlight_idx.is_none()));
    }

    #[test]
    fn sniffs_tool_output() {
        assert_eq!(sniff_output_lang(Some("curl x"), "{\"a\": [1, 2]}\n"), Some("json"));
        assert_eq!(sniff_output_lang(None, "[1, 2"), None);
        assert_eq!(sniff_output_lang(Some("git diff"), "diff --git a/x b/x\nindex 1..2\n"), Some("diff"));
        assert_eq!(sniff_output_lang(Some("git diff"), "M x\n@@ -1 +1 @@\n-a\n+b"), Some("diff"));
        assert_eq!(sniff_output_lang(None, "{\"a\":1}\n{\"b\":2}"), Some("json"));
        assert_eq!(sniff_output_lang(Some("ls"), "a.txt\nb.txt"), None);
        assert_eq!(sniff_output_lang(None, "   "), None);
    }
}
