//! Syntax highlighting for code blocks and tool output, with Tree-sitter.
//!
//! The languages, their aliases, the highlight queries and the colours live in
//! `assets/highlight/` at the repo root and are shared with the phone app
//! (packages/pwa/src/lib/highlight.ts), so a block looks the same on both:
//! - `languages.json`: language names and the fence aliases that pick them;
//! - `queries/<lang>.scm`: highlight queries (scripts/sync-highlight-queries.ts);
//! - `palette.json`: which capture names map to which kind, and the phone app's colours. The
//!   desktop's own are in palette.rs; one is taken from here only for a kind that isn't there.

use std::collections::{HashMap, HashSet};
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
    #[serde(default)]
    fallback: Option<FallbackSpec>,
}

/// languages.json `fallback`: a small keyword tokeniser for languages the
/// desktop has no Tree-sitter grammar for (the phone app uses the same one).
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct FallbackSpec {
    #[serde(default)]
    keywords: String,
    #[serde(default)]
    constants: String,
    #[serde(default)]
    types: String,
    #[serde(default)]
    line_comment: Option<String>,
    #[serde(default)]
    block_comment: bool,
    #[serde(default)]
    quotes: String,
    #[serde(default)]
    case_insensitive: bool,
    #[serde(default = "default_true")]
    backslash_escapes: bool,
}

fn default_true() -> bool {
    true
}

struct Fallback {
    keywords: HashSet<String>,
    constants: HashSet<String>,
    types: HashSet<String>,
    line_comment: Option<String>,
    block_comment: bool,
    quotes: Vec<char>,
    case_insensitive: bool,
    backslash_escapes: bool,
}

impl Fallback {
    fn new(f: FallbackSpec) -> Self {
        let ci = f.case_insensitive;
        let set = |s: &str| -> HashSet<String> {
            s.split_whitespace().map(|w| if ci { w.to_ascii_lowercase() } else { w.to_string() }).collect()
        };
        Fallback {
            keywords: set(&f.keywords),
            constants: set(&f.constants),
            types: set(&f.types),
            line_comment: f.line_comment.filter(|c| !c.is_empty()),
            block_comment: f.block_comment,
            quotes: f.quotes.chars().collect(),
            case_insensitive: ci,
            backslash_escapes: f.backslash_escapes,
        }
    }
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
        let default = parse_hex(&file.default);
        let colors = kinds
            .iter()
            .map(|k| crate::palette::code::of(k).map(rgb).unwrap_or_else(|| file.kinds.get(k).map_or(default, |c| parse_hex(c))))
            .collect();
        Palette { names, colors, kinds, default }
    })
}

struct Languages {
    aliases: HashMap<String, &'static str>,
    fallbacks: HashMap<&'static str, Fallback>,
}

fn languages() -> &'static Languages {
    static L: OnceLock<Languages> = OnceLock::new();
    L.get_or_init(|| {
        let file: LanguagesFile =
            serde_json::from_str(include_str!("../../../assets/highlight/languages.json")).expect("languages.json");
        let mut aliases = HashMap::new();
        let mut fallbacks = HashMap::new();
        for (name, entry) in file.languages {
            let name: &'static str = Box::leak(name.into_boxed_str());
            aliases.insert(name.to_string(), name);
            for a in entry.aliases {
                aliases.insert(a, name);
            }
            if let Some(f) = entry.fallback {
                fallbacks.insert(name, Fallback::new(f));
            }
        }
        Languages { aliases, fallbacks }
    })
}

fn aliases() -> &'static HashMap<String, &'static str> {
    &languages().aliases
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

/// The grammar and query of a canonical language name. Languages marked
/// `"desktop": false` in languages.json (SQL, C#: large native parsers) have
/// none here and use their keyword `fallback` instead.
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

/// Appends `text` (which may span lines) to `lines` with highlight `idx`.
fn push_span(lines: &mut Vec<Vec<HighlightSpan>>, idx: Option<usize>, text: &str) {
    let mut parts = text.split('\n').peekable();
    while let Some(part) = parts.next() {
        let part = part.trim_end_matches('\r');
        if !part.is_empty() {
            let line = lines.last_mut().expect("at least one line");
            match line.last_mut() {
                Some(last) if last.highlight_idx == idx => last.text.push_str(part),
                _ => line.push(HighlightSpan { text: part.to_string(), highlight_idx: idx }),
            }
        }
        if parts.peek().is_some() {
            lines.push(Vec::new());
        }
    }
}

/// The highlight index of a palette kind (`keyword` → a capture name of that kind).
fn index_of_kind(kind: &str) -> Option<usize> {
    palette().kinds.iter().position(|k| k == kind)
}

/// Byte length of a quoted string starting at `rest[0]` (unterminated: the rest).
fn string_len(spec: &Fallback, rest: &str, quote: char) -> usize {
    let mut chars = rest.char_indices().skip(1);
    while let Some((j, ch)) = chars.next() {
        if spec.backslash_escapes && ch == '\\' {
            chars.next();
        } else if ch == quote {
            return j + ch.len_utf8();
        }
    }
    rest.len()
}

/// The keyword tokeniser of a language with no grammar here (languages.json
/// `fallback`); mirrors `tokenize` in packages/pwa/src/lib/highlight.ts.
fn fallback_lines(spec: &Fallback, code: &str) -> Vec<Vec<HighlightSpan>> {
    let mut lines: Vec<Vec<HighlightSpan>> = vec![Vec::new()];
    let is_word = |c: char| c.is_alphanumeric() || c == '_';
    let mut i = 0;
    while i < code.len() {
        let rest = &code[i..];
        let c = rest.chars().next().expect("non-empty");
        let after_word = code[..i].chars().next_back().is_some_and(is_word);
        let (kind, len) = if spec.line_comment.as_deref().is_some_and(|lc| rest.starts_with(lc)) {
            (Some("comment"), rest.find('\n').unwrap_or(rest.len()))
        } else if spec.block_comment && rest.starts_with("/*") {
            (Some("comment"), rest[2..].find("*/").map_or(rest.len(), |e| e + 4))
        } else if spec.quotes.contains(&c) {
            (Some("string"), string_len(spec, rest, c))
        } else if c.is_ascii_digit() && !after_word {
            (Some("number"), rest.find(|ch: char| !(ch.is_ascii_alphanumeric() || ch == '.' || ch == '_')).unwrap_or(rest.len()))
        } else if (c.is_alphabetic() || c == '_') && !after_word {
            let end = rest.char_indices().find(|&(_, ch)| !is_word(ch)).map_or(rest.len(), |(e, _)| e);
            let word = &rest[..end];
            let key = if spec.case_insensitive { word.to_ascii_lowercase() } else { word.to_string() };
            let kind = if spec.keywords.contains(&key) {
                Some("keyword")
            } else if spec.constants.contains(&key) {
                Some("number")
            } else if spec.types.contains(&key) {
                Some("type")
            } else if rest[end..].trim_start().starts_with('(') {
                Some("function")
            } else {
                None
            };
            (kind, end)
        } else if c.is_ascii_punctuation() {
            (Some("punct"), 1)
        } else {
            (None, c.len_utf8())
        };
        push_span(&mut lines, kind.and_then(index_of_kind), &rest[..len]);
        i += len;
    }
    lines
}

/// Highlights code into lines of coloured spans. Unknown languages, failed
/// parses and code over [`MAX_HIGHLIGHT_BYTES`] come back as plain lines.
pub fn highlight_code(lang: &str, code: &str) -> Vec<Vec<HighlightSpan>> {
    let Some(name) = canonical_lang(lang).filter(|_| code.len() <= MAX_HIGHLIGHT_BYTES) else {
        return plain_lines(code);
    };
    let Some(cfg) = config(name) else {
        return match languages().fallbacks.get(name) {
            Some(spec) => fallback_lines(spec, code),
            None => plain_lines(code),
        };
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
            HighlightEvent::Source { start, end } => push_span(&mut lines, stack.last().copied(), &code[start..end]),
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

    /// Every language either has a grammar here or a keyword fallback, never neither.
    #[test]
    fn grammarless_languages_use_the_keyword_fallback() {
        let raw: serde_json::Value =
            serde_json::from_str(include_str!("../../../assets/highlight/languages.json")).unwrap();
        for (name, entry) in raw["languages"].as_object().unwrap() {
            let desktop = entry.get("desktop").and_then(|v| v.as_bool()).unwrap_or(true);
            assert_eq!(grammar(name).is_some(), desktop, "{name}: `desktop` and grammar() disagree");
            if !desktop {
                assert!(languages().fallbacks.contains_key(name.as_str()), "{name}: no fallback");
            }
        }

        let sql = kinds("sql", "select name, 'it''s' -- why\nFROM users WHERE id = 42 AND count(x) IS NULL;");
        assert_eq!(kind_of(&sql, "select"), Some("keyword"), "{sql:?}");
        assert_eq!(kind_of(&sql, "FROM"), Some("keyword"));
        assert_eq!(kind_of(&sql, "'it''s'"), Some("string"));
        assert_eq!(kind_of(&sql, "-- why"), Some("comment"));
        assert_eq!(kind_of(&sql, "42"), Some("number"));
        assert_eq!(kind_of(&sql, "count"), Some("function"));
        assert_eq!(kind_of(&sql, "NULL"), Some("number"));
        assert_eq!(kind_of(&sql, "users"), None);

        let cs = kinds("cs", "public class A { string X() => \"a\\\"b\"; } // done");
        assert_eq!(kind_of(&cs, "public"), Some("keyword"), "{cs:?}");
        assert_eq!(kind_of(&cs, "string"), Some("type"));
        assert_eq!(kind_of(&cs, "\"a\\\"b\""), Some("string"));
        assert_eq!(kind_of(&cs, "// done"), Some("comment"));

        // Text survives the tokeniser exactly.
        let code = "SELECT 1;\r\n/* multi\nline */ SELECT 'x";
        let joined: Vec<String> =
            highlight_code("sql", code).iter().map(|l| l.iter().map(|s| s.text.as_str()).collect()).collect();
        assert_eq!(joined.join("\n"), code.replace('\r', ""));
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
