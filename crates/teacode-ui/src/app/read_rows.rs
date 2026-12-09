//! `tc read` inside a shell call: the read is drawn as a read, with its image
//! inlined, wherever the agent put it (`cd dir && tc read a.png`, several
//! files, a chain, a subshell, a script).
//!
//! What ran decides it, not the command's text. Every read is its own row, a
//! child of the shell run that called it (`parent_tool_id`), carrying the file
//! the `tc` process resolved itself in its real working directory
//! (`image_path`). So the shell call's children say which images to draw.
//! Only whether the shell call itself is worth keeping beside them reads its
//! text: a call that is just `cd`s and `tc read`s gives way to its reads, as
//! a bare `tc read a.png` does; anything else (a script, `make && tc read
//! out.png`) keeps its card, with the images drawn right below it.
//!
//! The same rules are in the PWA (packages/pwa/src/lib/read-rows.ts); both
//! are tested against packages/pwa/test/fixtures/read-wrapper.json.

use std::collections::{HashMap, HashSet};

use crate::protocol::ToolRunInfo;

/// What one simple command of a shell call is.
#[derive(PartialEq)]
enum Step {
    /// `cd`, `pushd`, `popd`: moves about, shows nothing.
    Cd,
    /// `tc read ...` / `teacode read ...`.
    Read,
    Other,
}

/// The commands of a shell call, cut at `&&`, `||`, `;`, newlines and
/// subshell or group brackets, each as its words with quotes taken off. None
/// when the text has something we won't judge: a pipe, `&`, a redirect to
/// anywhere but the void, `$(...)`, backticks or a heredoc.
fn simple_commands(cmd: &str) -> Option<Vec<Vec<String>>> {
    let mut commands: Vec<Vec<String>> = Vec::new();
    let mut words: Vec<String> = Vec::new();
    let mut word = String::new();
    let mut in_word = false;
    let mut quote: Option<char> = None;
    let chars: Vec<char> = cmd.chars().collect();
    let mut i = 0;
    let end_word = |words: &mut Vec<String>, word: &mut String, in_word: &mut bool| {
        if *in_word {
            words.push(std::mem::take(word));
            *in_word = false;
        }
    };
    let end_command = |commands: &mut Vec<Vec<String>>, words: &mut Vec<String>| {
        // `{ a; }`: the braces are words of their own.
        words.retain(|w| w != "{" && w != "}");
        if !words.is_empty() {
            commands.push(std::mem::take(words));
        }
    };
    while i < chars.len() {
        let c = chars[i];
        match quote {
            Some('\'') => {
                if c == '\'' {
                    quote = None;
                } else {
                    word.push(c);
                }
            }
            Some(_) => match c {
                '"' => quote = None,
                '\\' if i + 1 < chars.len() => {
                    i += 1;
                    word.push(chars[i]);
                }
                '`' => return None,
                '$' if chars.get(i + 1) == Some(&'(') => return None,
                _ => word.push(c),
            },
            None => match c {
                '\'' | '"' => {
                    quote = Some(c);
                    in_word = true;
                }
                '\\' if i + 1 < chars.len() => {
                    i += 1;
                    word.push(chars[i]);
                    in_word = true;
                }
                '`' => return None,
                '$' if chars.get(i + 1) == Some(&'(') => return None,
                '\n' | ';' | '(' | ')' => {
                    end_word(&mut words, &mut word, &mut in_word);
                    end_command(&mut commands, &mut words);
                }
                '&' if chars.get(i + 1) == Some(&'&') => {
                    i += 1;
                    end_word(&mut words, &mut word, &mut in_word);
                    end_command(&mut commands, &mut words);
                }
                '|' if chars.get(i + 1) == Some(&'|') => {
                    i += 1;
                    end_word(&mut words, &mut word, &mut in_word);
                    end_command(&mut commands, &mut words);
                }
                '|' => return None,
                // `2>&1`, `>/dev/null` and the like only silence; any other
                // redirect writes or reads something.
                '>' | '<' | '&' => {
                    let skip = silent_redirect_len(&chars[i..])?;
                    // The `2` of `2>&1` was taken for a word of its own.
                    if in_word && (word == "1" || word == "2") {
                        word.clear();
                        in_word = false;
                    }
                    end_word(&mut words, &mut word, &mut in_word);
                    i += skip - 1;
                }
                c if c.is_whitespace() => end_word(&mut words, &mut word, &mut in_word),
                _ => {
                    word.push(c);
                    in_word = true;
                }
            },
        }
        i += 1;
    }
    if quote.is_some() {
        return None;
    }
    end_word(&mut words, &mut word, &mut in_word);
    end_command(&mut commands, &mut words);
    Some(commands)
}

/// How many chars of `rest` (starting at `>`, `<` or `&`) are a redirect that
/// only silences or merges output.
fn silent_redirect_len(rest: &[char]) -> Option<usize> {
    let text: String = rest.iter().take(16).collect();
    ["&>/dev/null", "&> /dev/null", ">>/dev/null", ">/dev/null", "> /dev/null", ">&1", ">&2"]
        .iter()
        .find(|p| text.starts_with(**p))
        .map(|p| p.chars().count())
}

fn classify(words: &[String]) -> Step {
    match words {
        [first, ..] if matches!(first.as_str(), "cd" | "pushd" | "popd") => Step::Cd,
        [first, second, ..] if matches!(first.as_str(), "tc" | "teacode") && second == "read" => Step::Read,
        _ => Step::Other,
    }
}

/// A shell call that does nothing but move about and `tc read`: its reads
/// are what it was for. At least one read, and nothing else.
pub(super) fn is_read_wrapper(command: &str) -> bool {
    let Some(commands) = simple_commands(command) else { return false };
    let mut reads = 0;
    for words in &commands {
        match classify(words) {
            Step::Cd => {}
            Step::Read => reads += 1,
            Step::Other => return false,
        }
    }
    reads > 0
}

fn is_shell(t: &ToolRunInfo) -> bool {
    matches!(t.tool.as_str(), "bash" | "shell")
}

/// The tool rows of a conversation as the timeline draws them.
#[derive(Default)]
pub(super) struct Arranged {
    /// In order: the shell calls that stay, the rows promoted out of one that
    /// gave way, and the image reads drawn below one that stayed.
    pub rows: Vec<ToolRunInfo>,
    /// What stays inside a shell call's card, by its id.
    pub nested: HashMap<String, Vec<ToolRunInfo>>,
}

/// Which rows are drawn on their own and which stay in a shell call's card.
/// `children`: each parent's children (rows with a `parent_tool_id` among
/// `tools`), `is_single_tc`: whether a command is one `tc ...` command (the
/// old rule: its lone child stands in for it), `is_image`: whether a read is
/// drawn as an image.
pub(super) fn arrange(
    tools: &[ToolRunInfo],
    children: &HashMap<String, Vec<ToolRunInfo>>,
    is_single_tc: impl Fn(Option<&str>) -> bool,
    is_image: impl Fn(&ToolRunInfo) -> bool,
) -> Arranged {
    let ids: HashSet<&str> = tools.iter().map(|t| t.id.as_str()).collect();
    let mut out = Arranged::default();
    for t in tools {
        if t.parent_tool_id.as_deref().is_some_and(|p| ids.contains(p)) {
            continue;
        }
        let kids = children.get(&t.id).map(Vec::as_slice).unwrap_or(&[]);
        if kids.is_empty() {
            out.rows.push(t.clone());
            continue;
        }
        let promote = |kid: &ToolRunInfo| {
            // It takes the call's place in the conversation.
            let mut promoted = kid.clone();
            promoted.started_at = t.started_at.clone();
            promoted
        };
        let only_reads = kids.iter().all(|k| k.tool == "read");
        if is_shell(t) && only_reads && t.command.as_deref().is_some_and(is_read_wrapper) {
            out.rows.extend(kids.iter().map(promote));
        } else if kids.len() == 1 && is_single_tc(t.command.as_deref()) {
            out.rows.push(promote(&kids[0]));
        } else {
            let (images, rest): (Vec<_>, Vec<_>) = kids.iter().cloned().partition(|k| is_image(k));
            out.rows.push(t.clone());
            // Each image keeps its own time: after the call started, in the order read.
            out.rows.extend(images);
            if !rest.is_empty() {
                out.nested.insert(t.id.clone(), rest);
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn wrapper_text_matches_the_shared_cases() {
        let cases: Vec<(String, bool)> =
            serde_json::from_str(include_str!("../../../../packages/pwa/test/fixtures/read-wrapper.json")).unwrap();
        assert!(cases.len() > 20);
        for (cmd, want) in cases {
            assert_eq!(is_read_wrapper(&cmd), want, "{cmd:?}");
        }
    }

    fn tool(id: &str, name: &str, command: Option<&str>, parent: Option<&str>, started: &str, image: Option<&str>) -> ToolRunInfo {
        serde_json::from_value(json!({
            "id": id, "sessionId": "s", "tool": name, "title": id, "status": "completed",
            "command": command, "logPath": null, "imagePath": image, "parentToolId": parent,
            "exitCode": 0, "startedAt": started, "finishedAt": null,
        }))
        .unwrap()
    }

    fn run(tools: &[ToolRunInfo]) -> Arranged {
        let mut children: HashMap<String, Vec<ToolRunInfo>> = HashMap::new();
        for t in tools {
            if let Some(p) = t.parent_tool_id.as_deref() {
                children.entry(p.to_string()).or_default().push(t.clone());
            }
        }
        let single = |c: Option<&str>| c.is_some_and(|c| c.starts_with("tc ") && !c.contains("&&"));
        arrange(tools, &children, single, |t| t.image_path.is_some())
    }

    fn ids(rows: &[ToolRunInfo]) -> Vec<&str> {
        rows.iter().map(|t| t.id.as_str()).collect()
    }

    #[test]
    fn a_cd_then_read_shows_only_the_read() {
        let tools = [
            tool("sh-1", "bash", Some("cd /tmp/emb && tc read out.png"), None, "10", None),
            tool("tc-1", "read", Some("out.png"), Some("sh-1"), "11", Some("/tmp/emb/out.png")),
        ];
        let a = run(&tools);
        assert_eq!(ids(&a.rows), ["tc-1"]);
        // In the shell call's place in time.
        assert_eq!(a.rows[0].started_at, "10");
        assert!(a.nested.is_empty());
    }

    #[test]
    fn several_files_each_stand_in_for_the_call() {
        let tools = [
            tool("sh-1", "bash", Some("tc read a.png b.png"), None, "10", None),
            tool("tc-1", "read", None, Some("sh-1"), "11", Some("/w/a.png")),
            tool("tc-2", "read", None, Some("sh-1"), "12", Some("/w/b.png")),
        ];
        assert_eq!(ids(&run(&tools).rows), ["tc-1", "tc-2"]);
    }

    #[test]
    fn a_text_read_in_a_wrapper_is_still_a_plain_read_row() {
        let tools = [
            tool("sh-1", "bash", Some("cd src && tc read main.rs"), None, "10", None),
            tool("tc-1", "read", Some("main.rs"), Some("sh-1"), "11", None),
        ];
        let a = run(&tools);
        assert_eq!(ids(&a.rows), ["tc-1"]);
        assert!(a.rows[0].image_path.is_none());
    }

    #[test]
    fn a_script_keeps_its_card_and_the_image_is_drawn_below() {
        let tools = [
            tool("sh-1", "bash", Some("bash show.sh"), None, "10", None),
            tool("tc-1", "read", Some("o.png"), Some("sh-1"), "11", Some("/w/o.png")),
            tool("tc-2", "read", Some("n.txt"), Some("sh-1"), "12", None),
        ];
        let a = run(&tools);
        assert_eq!(ids(&a.rows), ["sh-1", "tc-1"]);
        // Only the text read stays in the card.
        assert_eq!(ids(&a.nested["sh-1"]), ["tc-2"]);
    }

    #[test]
    fn make_then_read_keeps_the_call_and_draws_the_image() {
        let tools = [
            tool("sh-1", "bash", Some("make && tc read out.png"), None, "10", None),
            tool("tc-1", "read", Some("out.png"), Some("sh-1"), "11", Some("/w/out.png")),
        ];
        let a = run(&tools);
        assert_eq!(ids(&a.rows), ["sh-1", "tc-1"]);
        assert!(a.nested.is_empty());
    }

    #[test]
    fn a_call_without_reads_is_untouched_and_a_lone_tc_command_still_stands_in() {
        let tools = [
            tool("sh-1", "bash", Some("ls"), None, "10", None),
            tool("sh-2", "bash", Some("tc browser open x"), None, "11", None),
            tool("tc-2", "browser", None, Some("sh-2"), "12", None),
        ];
        assert_eq!(ids(&run(&tools).rows), ["sh-1", "tc-2"]);
    }
}
