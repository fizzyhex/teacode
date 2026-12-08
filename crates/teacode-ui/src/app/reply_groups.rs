//! A run of replies by one model is one message. Every step a model writes
//! beside a tool call is saved as its own reply, so one turn can hold many
//! short replies with tool calls between them; the chat draws them as a
//! single card under one byline, the model's tool calls inside it in order,
//! with one action bar (PWA: lib/section-author.ts `groupReplies`).
//!
//! Display only: each reply stays its own section in the log, keeps its own
//! right-click menu (copy it, its file, open it in a tab), and stays its own
//! row of the virtualised list, so streaming, the turn's tool fold and the
//! list's measuring work as before. The rows of a message just draw as parts
//! of one card: the first has the top edge and the byline, the last the
//! bottom edge, and those between run on with no gap.
//!
//! What joins: a reply joins the message above when only that model's own
//! steps sit between them (its tool calls, their pictures, its thinking, the
//! waiting dots). Steps right after a message's last reply sit in it too.
//! Anything else (a user message, a turn's line, a handover, an ask, a
//! compaction, another model or agent) starts a new one. A reply open in its
//! own tab stays in its message, its part of the card marked.

use std::rc::Rc;

use super::*;
use crate::protocol::SectionAuthor;

/// Who wrote a reply, as far as joining goes.
#[derive(Clone, Debug, Default, PartialEq)]
pub(super) struct Who {
    pub subagent: Option<String>,
    /// Provider and model, when the reply names them.
    pub model: Option<(String, String)>,
    /// The agent, for replies from before authors were stored.
    pub agent: Option<String>,
}

impl Who {
    pub fn of(section: &ChatSection) -> Self {
        Self {
            subagent: section.subagent_id.clone(),
            model: section.author.as_ref().map(|a| (a.provider.clone(), a.model.clone())),
            agent: section.agent_id.clone(),
        }
    }

    /// Whether `next` continues a message by `self`: the same model (or,
    /// without stored authors, the same agent) in the same conversation. A
    /// reply open in its own tab stays in its message, marked there.
    pub fn continued_by(&self, next: &Who) -> bool {
        if self.subagent != next.subagent {
            return false;
        }
        match (&self.model, &next.model) {
            (Some(a), Some(b)) => a == b,
            (None, None) => self.agent.is_some() && self.agent == next.agent,
            _ => false,
        }
    }
}

/// What a conversation row is to a message.
#[derive(Clone, Debug)]
pub(super) enum Part {
    Reply(Who),
    /// A tool call, its pictures, thinking, the waiting dots: part of the
    /// message it follows, if any.
    Step,
    /// Anything else: ends the message.
    Other,
}

/// Where a row sits in its message.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub(super) struct Place {
    /// Row index of the message's first reply.
    pub start: usize,
    /// The top of the card: the edge and the byline.
    pub first: bool,
    /// The bottom of the card: the edge and the action bar.
    pub last: bool,
    /// The row above it in the card is a step, not a reply.
    pub after_step: bool,
}

impl Place {
    /// A card on its own (a reply open in its own tab).
    pub const SOLO: Place = Place { start: 0, first: true, last: true, after_step: false };
}

/// Each row's place in its message, or `None` for a row in none.
pub(super) fn plan(parts: &[Part]) -> Vec<Option<Place>> {
    let mut out: Vec<Option<Place>> = vec![None; parts.len()];
    // The open message: its first row, its last reply's author, its last row.
    let mut open: Option<(usize, Who, usize)> = None;
    for (ix, part) in parts.iter().enumerate() {
        match part {
            Part::Reply(who) => match open.as_mut().filter(|(_, last, _)| last.continued_by(who)) {
                Some((start, last, end)) => {
                    let after_step = matches!(parts[*end], Part::Step);
                    out[ix] = Some(Place { start: *start, first: false, last: false, after_step });
                    *last = who.clone();
                    *end = ix;
                }
                None => {
                    out[ix] = Some(Place { start: ix, first: true, last: false, after_step: false });
                    open = Some((ix, who.clone(), ix));
                }
            },
            Part::Step => {
                if let Some((start, _, end)) = open.as_mut() {
                    out[ix] = Some(Place { start: *start, first: false, last: false, after_step: matches!(parts[*end], Part::Step) });
                    *end = ix;
                }
            }
            Part::Other => open = None,
        }
    }
    // Each message's last row is the one with no later row of the same message.
    let mut seen = std::collections::HashSet::new();
    for place in out.iter_mut().rev().flatten() {
        if seen.insert(place.start) {
            place.last = true;
        }
    }
    out
}

/// One message, as its rows share it.
#[derive(Debug, Default)]
pub(super) struct ReplyGroup {
    /// The message's key, kept while it grows: its first reply's row key.
    pub key: SharedString,
    /// The row keys of its rows (replies and steps), for hover.
    pub rows: Vec<SharedString>,
    /// Its replies' section ids, in order (one may still be streaming).
    pub sections: Vec<String>,
    /// The file of its reply when it is the only one with a file: the bar's
    /// "Open in tab". With more, each reply opens from its own menu.
    pub file: Option<String>,
    /// How many of its replies have a file.
    files: usize,
}

/// A row's part in its message.
#[derive(Clone, Debug)]
pub(super) struct Seg {
    pub group: Rc<ReplyGroup>,
    pub place: Place,
}

impl Seg {
    /// What a change to it means for the row's height.
    pub fn signature(&self) -> u64 {
        let mut h = DefaultHasher::new();
        (self.place.first, self.place.last, self.place.after_step).hash(&mut h);
        h.finish()
    }
}

/// What Copy on a message gives: its replies, a blank line apart; a lone
/// reply as it is.
pub(super) fn join_replies(texts: &[&str]) -> String {
    match texts {
        [one] => one.to_string(),
        _ => texts.iter().map(|t| t.trim()).filter(|t| !t.is_empty()).collect::<Vec<_>>().join("\n\n"),
    }
}

/// Space between a step and what follows it in the card.
const STEP_GAP: f32 = 10.0;
/// Space below a card's last row and above its first, as a lone card has.
const CARD_PAD: f32 = 14.0;
pub(super) const CARD_RADIUS: f32 = 10.0;

impl TeaCodeApp {
    /// Who is writing a reply still streaming: the author the daemon sent
    /// with it, else (an older daemon) the turn's model.
    pub(super) fn streaming_author(&self, sec_id: &str) -> Option<SectionAuthor> {
        let live = self.active_live();
        live.and_then(|l| l.streaming_authors.get(sec_id).cloned()).or_else(|| {
            let raw = live?.active_model.as_deref()?;
            let m = self.models.iter().find(|m| format!("{}/{}", m.provider, m.id) == raw || m.id == raw)?;
            Some(SectionAuthor {
                agent: m.agent_alias.clone(),
                provider: m.provider.clone(),
                model: m.id.clone(),
                label: crate::mentions::model_label(m),
                effort: None,
            })
        })
    }

    /// Each conversation row's part in a message (see the module docs).
    pub(super) fn plan_reply_groups(&self, rows: &[ConvRow], keys: &[SharedString]) -> Vec<Option<Seg>> {
        let parts: Vec<Part> = rows
            .iter()
            .map(|row| match row {
                ConvRow::Section(s) => Part::Reply(Who::of(s)),
                ConvRow::Streaming(id) => {
                    let author = self.streaming_author(id);
                    Part::Reply(Who {
                        subagent: self.active_subagent_id().map(str::to_string),
                        model: author.as_ref().map(|a| (a.provider.clone(), a.model.clone())),
                        agent: author.map(|a| a.agent),
                    })
                }
                // A handover is another model's turn starting.
                ConvRow::Tool { tool, .. } if tool.tool == "handover" => Part::Other,
                ConvRow::Tool { .. } | ConvRow::Images(_) | ConvRow::Thinking(_) | ConvRow::Dots => Part::Step,
                _ => Part::Other,
            })
            .collect();
        let places = plan(&parts);
        let mut groups: HashMap<usize, ReplyGroup> = HashMap::new();
        for (ix, place) in places.iter().enumerate() {
            let Some(place) = place else { continue };
            let g = groups.entry(place.start).or_insert_with(|| ReplyGroup { key: keys[place.start].clone(), ..Default::default() });
            g.rows.push(keys[ix].clone());
            match &rows[ix] {
                ConvRow::Section(s) => {
                    g.sections.push(s.id.clone());
                    if !s.path.is_empty() {
                        g.files += 1;
                        g.file = (g.files == 1).then(|| s.display_path.clone());
                    }
                }
                ConvRow::Streaming(id) => g.sections.push(id.clone()),
                _ => {}
            }
        }
        let groups: HashMap<usize, Rc<ReplyGroup>> = groups.into_iter().map(|(k, g)| (k, Rc::new(g))).collect();
        places
            .into_iter()
            .map(|p| p.map(|place| Seg { group: groups[&place.start].clone(), place }))
            .collect()
    }

    /// The text of a message's replies, as they are now (one may still be
    /// streaming), for Copy.
    pub(super) fn reply_text(&self, group: &ReplyGroup) -> String {
        let detail = self.active_detail();
        let sections = match (self.active_subagent_id(), detail) {
            (Some(sub), Some(d)) => d.subagents.iter().find(|s| s.id == sub).map(|s| &s.sections),
            (None, Some(d)) => Some(&d.sections),
            _ => None,
        };
        let streaming = self.active_streaming_sections();
        let texts: Vec<&str> = group
            .sections
            .iter()
            .filter_map(|id| {
                sections
                    .and_then(|ss| ss.iter().find(|s| &s.id == id).map(|s| s.content.as_str()))
                    .or_else(|| streaming.iter().find(|s| &s.0 == id).map(|s| s.2.as_str()))
            })
            .collect();
        join_replies(&texts)
    }

    /// A step of a message (a tool call, a picture, thinking), drawn inside
    /// the card: its sides, and the bottom edge when it ends the message.
    pub(super) fn reply_step(&self, place: Place, el: AnyElement) -> AnyElement {
        div()
            .w_full()
            .min_w_0()
            .flex_shrink_0()
            .flex()
            .flex_col()
            .px(px(16.0))
            .pb(px(if place.last { CARD_PAD } else { STEP_GAP }))
            .bg(colors::BG_ELEVATED())
            .border_color(colors::BORDER_SUBTLE())
            .border_l_1()
            .border_r_1()
            .when(place.last, |d| d.border_b_1().rounded_b(px(CARD_RADIUS)))
            .child(el)
            .into_any_element()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn by(model: &str) -> Part {
        Part::Reply(Who { model: Some(("ollama".into(), model.into())), ..Default::default() })
    }

    /// Rows as letters: `a` a reply by qwen, `b` one by llama, `.` a step, `|` anything else.
    fn parts(s: &str) -> Vec<Part> {
        s.chars()
            .map(|c| match c {
                'a' => by("qwen"),
                'b' => by("llama"),
                '.' => Part::Step,
                _ => Part::Other,
            })
            .collect()
    }

    /// Each row's place as `start:` then `f` first, `l` last, `s` after a step; `-` in none.
    fn shape(s: &str) -> Vec<String> {
        plan(&parts(s))
            .into_iter()
            .map(|p| match p {
                None => "-".to_string(),
                Some(p) => format!(
                    "{}:{}{}{}",
                    p.start,
                    if p.first { "f" } else { "" },
                    if p.last { "l" } else { "" },
                    if p.after_step { "s" } else { "" }
                ),
            })
            .collect()
    }

    #[test]
    fn replies_with_only_their_steps_between_make_one_message() {
        assert_eq!(shape("a.a..a."), ["0:f", "0:", "0:s", "0:", "0:s", "0:s", "0:l"]);
    }

    #[test]
    fn anything_else_or_another_model_starts_a_new_message() {
        // Steps before any reply, or after a break, are in no message.
        assert_eq!(shape(".a|.ab."), ["-", "1:fl", "-", "-", "4:fl", "5:f", "5:l"]);
    }

    #[test]
    fn a_lone_reply_is_a_whole_card() {
        assert_eq!(shape("a"), ["0:fl"]);
        assert_eq!(Place::SOLO, Place { start: 0, first: true, last: true, after_step: false });
    }

    #[test]
    fn who_continues_a_message() {
        let qwen = Who { model: Some(("ollama".into(), "qwen".into())), ..Default::default() };
        assert!(qwen.continued_by(&qwen.clone()));
        assert!(!qwen.continued_by(&Who { model: Some(("ollama".into(), "llama".into())), ..Default::default() }));
        assert!(!qwen.continued_by(&Who { subagent: Some("s1".into()), ..qwen.clone() }));
        // Replies from before authors were stored join by agent.
        let old = Who { agent: Some("Ollama".into()), ..Default::default() };
        assert!(old.continued_by(&old.clone()));
        assert!(!Who::default().continued_by(&Who::default()));
    }

    #[test]
    fn copy_joins_the_replies() {
        assert_eq!(join_replies(&["Let me look:\n", " ", "Done."]), "Let me look:\n\nDone.");
        assert_eq!(join_replies(&["Just this\n"]), "Just this\n");
    }
}
