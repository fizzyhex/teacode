//! A sent message drawn as markdown, like a reply (the pure part, which finds the
//! mentions outside code and puts the chips back, is `crate::user_md`).
//!
//! Plain prose keeps its plain bubble text (see `render_user_message`); anything
//! markdown has something to draw (a heading, a list, code, a diagram) is drawn by the
//! same code a reply is, with its mentions as the chips they are in the plain text.

use super::*;
use crate::markdown::{PillKind, PillLink, PillSpan};
use crate::mentions;
use crate::user_md as um;

/// A sent message that markdown has something to draw in.
pub(super) struct UserMd {
    /// Its blocks, mentions as `InlineSpan::Pill`s.
    pub blocks: Vec<MdBlock>,
    /// It holds a diagram, which widens the bubble to its most.
    pub has_diagram: bool,
}

fn overlaps(taken: &[(Range<usize>, PillSpan)], r: &Range<usize>) -> bool {
    taken.iter().any(|(t, _)| t.start < r.end && r.start < t.end)
}

impl TeaCodeApp {
    /// The message as markdown blocks; `None` when it is plain prose (it keeps its plain look).
    pub(super) fn user_markdown(&self, msg: &UserMessage) -> Option<UserMd> {
        let shown = um::display(&msg.text, |h| mentions::handle_label(&self.models, h), self.instance_labeler());
        let tokens = self.user_tokens(msg, &shown);
        let (source, slots) = um::lift(&shown, tokens);
        let parsed = self.parsed(&source, false);
        let blocks = um::restore(&parsed, &slots);
        (!um::is_plain(&blocks)).then(|| UserMd { has_diagram: um::has_diagram(&blocks), blocks })
    }

    /// The mentions in the message's plain text (never code), each as the chip it is: model and
    /// subagent pills, then files (they outrank an alias sharing their first word), `@Alias`es,
    /// `$macro`s and attachment marks, none over another.
    fn user_tokens(&self, msg: &UserMessage, shown: &um::Shown) -> Vec<(Range<usize>, PillSpan)> {
        let text = shown.text.as_str();
        let masked = shown.masked.as_str();
        let mut out: Vec<(Range<usize>, PillSpan)> = Vec::new();

        for p in &shown.pills {
            let range = p.range();
            let instance = mentions::parse_agent_handle(&p.handle);
            let span = match &instance {
                Some(sub_id) => PillSpan {
                    kind: PillKind::Instance,
                    label: text[range.clone()].to_string(),
                    suffix: None,
                    link: PillLink::Tab(format!("{}:sub:{sub_id}", self.active_session_id.as_deref().unwrap_or_default())),
                    tip: self.instance_title(sub_id),
                    tip_hint: None,
                    missing: false,
                },
                None => {
                    let device = crate::input::pill_device_suffix(text, p);
                    let label_end = device.as_ref().map_or(range.end, |d| d.start);
                    PillSpan {
                        kind: PillKind::Model,
                        label: text[range.start..label_end].to_string(),
                        suffix: device.map(|d| text[d].to_string()),
                        link: PillLink::Model(p.handle.clone()),
                        tip: mentions::parse_model_handle(&p.handle)
                            .map(|h| self.mention_tip(&mentions::mention_for_handle(&self.models, &h))),
                        tip_hint: None,
                        missing: false,
                    }
                }
            };
            out.push((range, span));
        }

        // A file token `@src/app.rs:12`: its name, the lines dimmed; struck through when the file is gone.
        let cwd = self.active_detail().and_then(|d| d.cwd.as_deref());
        let file_labels: Vec<String> = msg.files.iter().map(|f| f.label.clone()).collect();
        for (r, label) in crate::input::file_token_ranges(masked, &file_labels) {
            if overlaps(&out, &r) {
                continue;
            }
            let Some(file) = msg.files.iter().find(|f| f.label == label) else { continue };
            // A network share stays plain text: no chip, no lookup.
            if crate::util::is_non_local_path(&file.path) {
                continue;
            }
            let at = crate::input::file_token_lines(text, &r, &label);
            let look = file_chips::look_up_session_file(self.active_session_id.as_deref(), &file.path, cwd, None);
            out.push((
                r,
                PillSpan {
                    kind: PillKind::File,
                    label,
                    suffix: at.as_ref().map(|(s, _)| text[s.clone()].to_string()),
                    link: PillLink::File {
                        path: file.path.clone(),
                        lines: at.map(|(_, l)| l),
                        dir: look.dir,
                        image: file_chips::is_image_name(&file.path),
                    },
                    tip: Some(look.path.to_string_lossy().into_owned()),
                    tip_hint: look.gone().then(|| file_chips::FileUnavailable::Missing.label()),
                    missing: look.gone(),
                },
            ));
        }

        // A typed `@Alias`: its routed model and reasoning on hover, its profile on click.
        let aliases = unique_aliases(&self.models);
        let mut seen: HashMap<String, usize> = HashMap::new();
        for (r, label) in mention_ranges(masked, &aliases) {
            if overlaps(&out, &r) {
                continue;
            }
            let base = Self::base_alias(&label).to_lowercase();
            let nth = seen.entry(base.clone()).or_insert(0);
            let m = msg.mentions.iter().filter(|m| Self::base_alias(&m.agent).eq_ignore_ascii_case(&base)).nth(*nth).cloned();
            *nth += 1;
            let m = m.unwrap_or_else(|| self.mentions_for(vec![(r.clone(), label.clone())]).remove(0));
            let handle = m.provider.clone().zip(m.model.clone()).map(|(provider, model)| {
                mentions::format_model_handle(&mentions::ModelHandle { provider, model, reasoning: m.reasoning })
            });
            out.push((
                r.clone(),
                PillSpan {
                    kind: PillKind::Agent,
                    label: text[r].to_string(),
                    suffix: None,
                    tip: handle.is_some().then(|| self.mention_tip(&m)),
                    link: handle.map_or(PillLink::None, PillLink::Model),
                    tip_hint: None,
                    missing: false,
                },
            ));
        }

        let macro_names = Self::all_macro_names(&self.macros);
        let att_names: Vec<String> = msg.attachments.iter().map(|a| a.name.clone()).collect();
        let plain = |kind: PillKind, r: &Range<usize>| PillSpan {
            kind,
            label: text[r.clone()].to_string(),
            suffix: None,
            link: PillLink::None,
            tip: None,
            tip_hint: None,
            missing: false,
        };
        for (r, _) in macro_ranges(masked, &macro_names) {
            if !overlaps(&out, &r) {
                let span = plain(PillKind::Macro, &r);
                out.push((r, span));
            }
        }
        for (r, _) in media_token_ranges(masked, &att_names) {
            if !overlaps(&out, &r) {
                let span = plain(PillKind::Media, &r);
                out.push((r, span));
            }
        }
        out
    }

    /// A sent message's markdown, in the bubble: a reply's blocks with tighter spacing.
    pub(super) fn render_user_markdown(&self, msg_id: &str, md: &UserMd, cx: &mut Context<Self>) -> AnyElement {
        let session_id = self.active_session_id.clone().unwrap_or_default();
        let key = format!("msg:{msg_id}");
        let children = self.render_md_block_list(&md.blocks, MdStyle::Sent, &key, GROUP_CHAT, &session_id, "", cx);
        div()
            .min_w_0()
            .w_full()
            // Room for chip padding at the edges, with the text kept in line.
            .mx(-CHIP_PAD_X)
            .px(CHIP_PAD_X)
            .flex()
            .flex_col()
            .gap(px(6.0))
            .text_size(px(13.5))
            .line_height(px(21.0))
            .text_color(colors::TEXT_PRIMARY())
            .children(children)
            .into_any_element()
    }
}
