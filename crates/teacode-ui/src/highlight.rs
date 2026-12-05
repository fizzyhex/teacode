use gpui::{rgb, Rgba};
use tree_sitter_highlight::{HighlightConfiguration, HighlightEvent, Highlighter};

const HIGHLIGHT_NAMES: &[&str] = &[
    "attribute",
    "comment",
    "constant",
    "constant.builtin",
    "constructor",
    "escape",
    "function",
    "function.builtin",
    "function.method",
    "keyword",
    "number",
    "operator",
    "property",
    "punctuation",
    "punctuation.bracket",
    "punctuation.delimiter",
    "string",
    "string.special",
    "tag",
    "type",
    "type.builtin",
    "variable",
    "variable.builtin",
    "variable.parameter",
];

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HighlightSpan {
    pub text: String,
    pub highlight_idx: Option<usize>,
}

pub fn color_for_highlight(idx: Option<usize>) -> Rgba {
    let Some(i) = idx else {
        return rgb(0xd4d4d8);
    };
    let name = HIGHLIGHT_NAMES.get(i).copied().unwrap_or("");
    if name.starts_with("comment") {
        rgb(0x63636e)
    } else if name.starts_with("keyword") {
        rgb(0xc084fc)
    } else if name.starts_with("string") {
        rgb(0x34d399)
    } else if name.starts_with("number") || name.starts_with("constant") {
        rgb(0xfbbf24)
    } else if name.starts_with("function") {
        rgb(0x60a5fa)
    } else if name.starts_with("type") || name.starts_with("constructor") {
        rgb(0x38bdf8)
    } else if name.starts_with("property") || name.starts_with("attribute") {
        rgb(0xa78bfa)
    } else if name.starts_with("operator") || name.starts_with("punctuation") {
        rgb(0x9ca3af)
    } else {
        rgb(0xe4e4e7)
    }
}

fn config_for_lang(lang: &str) -> Option<HighlightConfiguration> {
    let normalized = lang.trim().to_lowercase();
    let mut cfg = match normalized.as_str() {
        "rs" | "rust" => HighlightConfiguration::new(
            tree_sitter_rust::LANGUAGE.into(),
            "rust",
            tree_sitter_rust::HIGHLIGHTS_QUERY,
            "",
            "",
        )
        .ok()?,
        "ts" | "typescript" | "js" | "javascript" => HighlightConfiguration::new(
            tree_sitter_typescript::LANGUAGE_TYPESCRIPT.into(),
            "typescript",
            tree_sitter_typescript::HIGHLIGHTS_QUERY,
            "",
            "",
        )
        .ok()?,
        "tsx" | "jsx" => HighlightConfiguration::new(
            tree_sitter_typescript::LANGUAGE_TSX.into(),
            "tsx",
            tree_sitter_typescript::HIGHLIGHTS_QUERY,
            "",
            "",
        )
        .ok()?,
        "sh" | "bash" | "zsh" | "shell" => HighlightConfiguration::new(
            tree_sitter_bash::LANGUAGE.into(),
            "bash",
            tree_sitter_bash::HIGHLIGHT_QUERY,
            "",
            "",
        )
        .ok()?,
        "json" | "jsonc" => HighlightConfiguration::new(
            tree_sitter_json::LANGUAGE.into(),
            "json",
            tree_sitter_json::HIGHLIGHTS_QUERY,
            "",
            "",
        )
        .ok()?,
        _ => return None,
    };
    cfg.configure(HIGHLIGHT_NAMES);
    Some(cfg)
}

/// Highlights a fenced code block into lines of colored spans using Tree-sitter.
/// Falls back to plain monochrome lines for unsupported languages.
pub fn highlight_code(lang: &str, code: &str) -> Vec<Vec<HighlightSpan>> {
    let Some(cfg) = config_for_lang(lang) else {
        return code
            .lines()
            .map(|l| {
                vec![HighlightSpan {
                    text: l.to_string(),
                    highlight_idx: None,
                }]
            })
            .collect();
    };

    let mut highlighter = Highlighter::new();
    let Ok(events) = highlighter.highlight(&cfg, code.as_bytes(), None, |_| None) else {
        return code
            .lines()
            .map(|l| {
                vec![HighlightSpan {
                    text: l.to_string(),
                    highlight_idx: None,
                }]
            })
            .collect();
    };

    let mut lines: Vec<Vec<HighlightSpan>> = vec![Vec::new()];
    let mut stack: Vec<usize> = Vec::new();

    for ev in events.flatten() {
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
                    if !part.is_empty() {
                        lines.last_mut().unwrap().push(HighlightSpan {
                            text: part.to_string(),
                            highlight_idx: current_hl,
                        });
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn highlights_rust_and_bash_snippets() {
        let rust_lines = highlight_code("rust", "fn main() {\n    let x = 42;\n}");
        assert!(rust_lines.len() >= 3);
        assert!(rust_lines[0].iter().any(|s| s.text == "fn" && s.highlight_idx.is_some()));

        let bash_lines = highlight_code("bash", "echo \"hello\"");
        assert_eq!(bash_lines.len(), 1);
        assert!(bash_lines[0].iter().any(|s| s.highlight_idx.is_some()));
    }
}
