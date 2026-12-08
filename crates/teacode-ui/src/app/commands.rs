//! Client-side slash commands (`/ts-serve`, `/ts-share`, `/devices`, `/mcp`, `/approvals`, `/schedule`, `/compact`, `/clear`)
//! and the command picker popover anchored to the composer.

use super::*;
use crate::app::remote::RemoteFocus;
use crate::protocol::{AccessLevel, AuthorKind};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum SlashCommandAction {
    TsServe,
    TsShare,
    Devices,
    Mcp,
    Approvals,
    Schedule,
    Compact,
    Clear,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) struct SlashCommand {
    pub name: &'static str,
    /// Its optional argument, shown after the name (`[keep]`); "" for none.
    pub hint: &'static str,
    pub description: &'static str,
    pub icon: Icon,
    pub owner_only: bool,
    pub action: SlashCommandAction,
}

pub(super) const SLASH_COMMANDS: &[SlashCommand] = &[
    SlashCommand {
        name: "ts-serve",
        hint: "",
        description: "Serve teacode on your tailnet",
        icon: Icon::Broadcast,
        owner_only: true,
        action: SlashCommandAction::TsServe,
    },
    SlashCommand {
        name: "ts-share",
        hint: "",
        description: "Share this session with an invite link",
        icon: Icon::Link,
        owner_only: true,
        action: SlashCommandAction::TsShare,
    },
    SlashCommand {
        name: "devices",
        hint: "",
        description: "Manage mesh and paired devices",
        icon: Icon::Laptop,
        owner_only: true,
        action: SlashCommandAction::Devices,
    },
    SlashCommand {
        name: "mcp",
        hint: "",
        description: "Toggle MCP servers across devices",
        icon: Icon::Stack,
        owner_only: true,
        action: SlashCommandAction::Mcp,
    },
    SlashCommand {
        name: "approvals",
        hint: "",
        description: "Ask before agents run tools",
        icon: Icon::ShieldCheck,
        owner_only: true,
        action: SlashCommandAction::Approvals,
    },
    SlashCommand {
        name: "schedule",
        hint: "",
        description: "Schedule the current draft for later",
        icon: Icon::Clock,
        owner_only: false,
        action: SlashCommandAction::Schedule,
    },
    SlashCommand {
        name: "compact",
        hint: "",
        description: "Summarise the context to free up space",
        icon: Icon::ArrowsInSimple,
        owner_only: false,
        action: SlashCommandAction::Compact,
    },
    SlashCommand {
        name: "clear",
        hint: "[keep]",
        description: "Start the conversation fresh; keep leaves the transcript visible",
        icon: Icon::Eraser,
        owner_only: false,
        action: SlashCommandAction::Clear,
    },
];

/// Filters `SLASH_COMMANDS` by `query` and the principal's permissions.
/// Prefix matches on `name` sort ahead of substring matches on `name` or `description`.
pub(super) fn filter_slash_commands(
    query: &str,
    is_owner: bool,
    can_chat: bool,
    can_drive: bool,
) -> Vec<&'static SlashCommand> {
    let q = query.trim().to_ascii_lowercase();
    let mut scored: Vec<(u8, usize, &'static SlashCommand)> = SLASH_COMMANDS
        .iter()
        .enumerate()
        .filter(|(_, cmd)| {
            if cmd.owner_only && !is_owner {
                return false;
            }
            if cmd.action == SlashCommandAction::Schedule && !can_chat {
                return false;
            }
            if matches!(cmd.action, SlashCommandAction::Compact | SlashCommandAction::Clear) && !can_drive {
                return false;
            }
            true
        })
        .filter_map(|(ix, cmd)| {
            if q.is_empty() {
                return Some((0, ix, cmd));
            }
            let name = cmd.name.to_ascii_lowercase();
            let desc = cmd.description.to_ascii_lowercase();
            let rank = if name.starts_with(&q) {
                0
            } else if name.contains(&q) {
                1
            } else if desc.contains(&q) {
                2
            } else {
                return None;
            };
            Some((rank, ix, cmd))
        })
        .collect();
    scored.sort_by_key(|(rank, ix, _)| (*rank, *ix));
    scored.into_iter().map(|(_, _, cmd)| cmd).collect()
}

/// A row of the `/` picker: one of teacode's commands, or one of the
/// session's vendor agent's own (sent to it as `/name args`).
#[derive(Clone, Debug)]
pub(super) enum PickerCommand {
    Teacode(&'static SlashCommand),
    Agent { provider: String, cmd: crate::protocol::AgentCommand },
}

impl PickerCommand {
    fn key(&self) -> String {
        match self {
            Self::Teacode(c) => c.name.to_string(),
            Self::Agent { cmd, .. } => format!("agent-{}", cmd.name),
        }
    }
}

#[derive(Clone)]
pub(super) struct CommandPicker {
    pub opened_at: Instant,
    pub range: Range<usize>,
    pub query: String,
    pub highlighted: usize,
    pub anchor: Point<Pixels>,
}

impl TeaCodeApp {
    pub(super) fn is_owner_principal(&self) -> bool {
        self.principal
            .as_ref()
            .is_none_or(|p| p.kind == AuthorKind::Owner)
    }

    pub(super) fn can_chat_principal(&self) -> bool {
        let Some(p) = &self.principal else {
            return true;
        };
        if p.kind == AuthorKind::Owner {
            return true;
        }
        matches!(p.level, Some(AccessLevel::Chat | AccessLevel::Drive))
    }

    /// teacode's commands, then the session's vendor agent's (a name teacode
    /// has is teacode's), at most `MAX_COMMAND_ROWS` in all.
    pub(super) fn command_picker_items_for(&self, query: &str) -> Vec<PickerCommand> {
        let mut out: Vec<PickerCommand> =
            filter_slash_commands(query, self.is_owner_principal(), self.can_chat_principal(), self.can_drive_principal())
                .into_iter()
                .map(PickerCommand::Teacode)
                .collect();
        if !self.can_chat_principal() {
            return out;
        }
        // The picker only opens on a draft starting with `/`, so it has no
        // leading pill: the target is the session's agent, else the default.
        if let Some((provider, entries)) = self.draft_agent_commands("") {
            let taken: Vec<&str> = SLASH_COMMANDS.iter().map(|c| c.name).collect();
            let room = agent_commands::MAX_COMMAND_ROWS.saturating_sub(out.len());
            for e in agent_commands::filter_agent_commands(&entries, query, &taken, room) {
                out.push(PickerCommand::Agent { provider: provider.clone(), cmd: e.cmd.clone() });
            }
        }
        out
    }

    pub(super) fn command_picker_items(&self) -> Vec<PickerCommand> {
        let Some(picker) = &self.command_picker else {
            return Vec::new();
        };
        self.command_picker_items_for(&picker.query)
    }

    pub(super) fn dismiss_command_picker(&mut self) {
        if let Some(picker) = &self.command_picker {
            self.command_picker_dismissed_at = Some(picker.range.start);
        }
        self.command_picker = None;
    }

    pub(super) fn choose_slash_command(
        &mut self,
        cmd: PickerCommand,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(picker) = self.command_picker.take() else {
            return;
        };
        self.command_picker_dismissed_at = None;
        let cmd = match cmd {
            PickerCommand::Teacode(c) => c,
            PickerCommand::Agent { cmd, .. } => {
                // The agent's own command: typed out for the user to finish and send.
                let token = format!("/{} ", cmd.name);
                self.chat_input.update(cx, |i, cx| i.replace_range(picker.range.clone(), &token, cx));
                self.command_picker_dismissed_at = Some(picker.range.start);
                self.focus_composer(window, cx);
                cx.notify();
                return;
            }
        };

        // Strip `/query` (and a single following space if present) from the composer.
        let mut strip_end = picker.range.end;
        let current_text = self.chat_input.read(cx).value().to_string();
        if current_text.as_bytes().get(strip_end) == Some(&b' ') {
            strip_end += 1;
        }
        let strip_range = picker.range.start..strip_end.min(current_text.len());
        self.chat_input.update(cx, |i, cx| i.replace_range(strip_range, "", cx));

        match cmd.action {
            SlashCommandAction::TsServe => {
                self.open_remote_sheet(RemoteFocus::Serve, cx);
            }
            SlashCommandAction::TsShare => {
                self.open_remote_sheet(RemoteFocus::Share, cx);
            }
            SlashCommandAction::Devices => {
                self.open_devices_sheet(cx);
            }
            SlashCommandAction::Mcp => {
                self.open_mcp_sheet(cx);
            }
            SlashCommandAction::Approvals => {
                let next = !self.approvals_enabled;
                self.set_approvals_enabled(next, cx);
            }
            SlashCommandAction::Schedule => {
                self.open_schedule_popover_for_draft(Some(picker.anchor), window, cx);
            }
            SlashCommandAction::Compact => {
                // Whatever else is in the composer is the instructions.
                let instructions = self.chat_input.read(cx).value().trim().to_string();
                self.chat_input.update(cx, |i, cx| i.clear(cx));
                self.run_compaction(instructions, cx);
            }
            SlashCommandAction::Clear => {
                // `keep` after it keeps the transcript.
                let keep = context_ring::clear_keep_arg(self.chat_input.read(cx).value());
                self.chat_input.update(cx, |i, cx| i.clear(cx));
                self.run_clear(keep, cx);
            }
        }
        cx.notify();
    }

    pub(super) fn render_command_picker(&self, cx: &mut Context<Self>) -> Option<AnyElement> {
        let picker = self.command_picker.as_ref()?;
        let items = self.command_picker_items_for(&picker.query);
        if items.is_empty() {
            return None;
        }
        let presence = popover_open_presence(picker.opened_at, &self.motion_live);
        Some(self.render_command_picker_panel(picker, items, true, presence, cx))
    }

    pub(super) fn render_closing_command_picker(&self, cx: &mut Context<Self>) -> Option<AnyElement> {
        let (picker, presence) = self.command_picker_track.closing(&self.motion_live)?;
        let items = self.command_picker_items_for(&picker.query);
        if items.is_empty() {
            return None;
        }
        Some(self.render_command_picker_panel(&picker, items, false, presence, cx))
    }

    fn render_command_picker_panel(
        &self,
        picker: &CommandPicker,
        items: Vec<PickerCommand>,
        live: bool,
        presence: f32,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let id_pfx = if live { "cmd" } else { "cmd-closing" };
        let any_teacode = items.iter().any(|c| matches!(c, PickerCommand::Teacode(_)));
        let mut rows: Vec<AnyElement> = Vec::with_capacity(items.len() + 1);
        let mut agent_heading = false;
        for (pos, item) in items.into_iter().enumerate() {
            let highlighted = pos == picker.highlighted;
            let cmd = match item {
                PickerCommand::Teacode(cmd) => cmd,
                PickerCommand::Agent { provider, cmd } => {
                    if !agent_heading && any_teacode {
                        agent_heading = true;
                        rows.push(
                            section_label(self.provider_label(&provider))
                                .px(px(12.))
                                .pt(px(8.))
                                .pb(px(4.))
                                .into_any_element(),
                        );
                    }
                    rows.push(self.render_agent_command_row(&provider, cmd, pos, highlighted, id_pfx, live, cx));
                    continue;
                }
            };
            rows.push(div()
                    .id(SharedString::from(format!("{id_pfx}-pick-{}", cmd.name)))
                    .mx(px(4.))
                    .px(px(8.))
                    .py(px(6.))
                    .rounded(px(scale::RADIUS))
                    .when(highlighted, |d| d.bg(colors::BG_ACTIVE()))
                    .flex()
                    .items_center()
                    .gap(px(9.))
                    .when(live, |d| {
                        d.cursor_pointer()
                            .hover(|s| s.bg(colors::BG_HOVER()))
                            .on_click(cx.listener(move |this, _ev, window, cx| {
                                this.choose_slash_command(PickerCommand::Teacode(cmd), window, cx);
                            }))
                    })
                    .child(icon(
                        cmd.icon,
                        scale::ICON,
                        if highlighted {
                            colors::ACCENT_LEAF()
                        } else {
                            colors::TEXT_SECONDARY()
                        },
                    ))
                    .child(
                        div()
                            .flex_1()
                            .min_w_0()
                            .flex()
                            .flex_col()
                            .gap(px(2.))
                            .child(
                                div()
                                    .truncate()
                                    .font_family(MONO_FONT)
                                    .text_size(px(12.))
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .text_color(colors::TEXT_PRIMARY())
                                    .child(format!("/{}", cmd.name))
                                    .when(!cmd.hint.is_empty(), |d| {
                                        d.child(
                                            div()
                                                .ml(px(6.))
                                                .font_weight(FontWeight::NORMAL)
                                                .text_size(px(11.))
                                                .text_color(colors::TEXT_MUTED())
                                                .child(cmd.hint),
                                        )
                                        .flex()
                                        .items_baseline()
                                    }),
                            )
                            .child(
                                div()
                                    .truncate()
                                    .text_size(px(11.))
                                    .text_color(colors::TEXT_MUTED())
                                    .child(cmd.description),
                            ),
                    )
                    .when(cmd.action == SlashCommandAction::Approvals, |d| {
                        let enabled = self.approvals_enabled;
                        d.child(toggle_switch(
                            SharedString::from(format!("{id_pfx}-approvals-toggle")),
                            enabled,
                            live,
                            None,
                            cx.listener(move |this, _ev, _w, cx| {
                                this.set_approvals_enabled(!enabled, cx);
                            }),
                        ))
                    })
                    .into_any_element());
        }

        let query_label = format!("/{}", picker.query);
        deferred(
            anchored()
                .position(point(picker.anchor.x - px(6.), self.above_composer(picker.anchor.y)))
                .anchor(Corner::BottomLeft)
                .snap_to_window_with_margin(px(8.))
                .child(
                    div()
                        .id(if live { "command-picker" } else { "command-picker-closing" })
                        .relative()
                        .top(px((1.0 - presence) * 6.0))
                        .opacity(presence)
                        .when(live, |d| d.occlude())
                        .w(px(scale::PICKER_W))
                        .rounded(px(scale::RADIUS_FLOAT))
                        .bg(colors::BG_POPOVER())
                        .border_1()
                        .border_color(colors::BORDER_STRONG())
                        .shadow(popover_shadow(presence))
                        .flex()
                        .flex_col()
                        .overflow_hidden()
                        .child(rim_light(0.09))
                        .when(live, |d| {
                            d.on_mouse_down_out(cx.listener(|this, _ev, _w, cx| {
                                this.dismiss_command_picker();
                                cx.notify();
                            }))
                        })
                        .child(popover_header("Commands", Some((query_label, colors::ACCENT_LEAF()))))
                        .child(
                            div()
                                .id(SharedString::from(format!("{id_pfx}-list")))
                                .py(px(4.))
                                .max_h(px(320.))
                                .overflow_y_scroll()
                                .scroll_area(format!("{id_pfx}-list"))
                                .flex()
                                .flex_col()
                                .gap(px(1.))
                                .children(rows),
                        ),
                ),
        )
        .with_priority(2)
        .into_any_element()
    }
}

impl TeaCodeApp {
    /// A vendor agent's command in the `/` picker: its mark, `/name` with the
    /// argument hint muted after it, and its description under them.
    #[allow(clippy::too_many_arguments)]
    fn render_agent_command_row(
        &self,
        provider: &str,
        cmd: crate::protocol::AgentCommand,
        pos: usize,
        highlighted: bool,
        id_pfx: &str,
        live: bool,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let chosen = PickerCommand::Agent { provider: provider.to_string(), cmd: cmd.clone() };
        let key = chosen.key();
        div()
            .id(SharedString::from(format!("{id_pfx}-pick-{key}-{pos}")))
            .mx(px(4.))
            .px(px(8.))
            .py(px(6.))
            .rounded(px(scale::RADIUS))
            .when(highlighted, |d| d.bg(colors::BG_ACTIVE()))
            .flex()
            .items_center()
            .gap(px(9.))
            .when(live, |d| {
                d.cursor_pointer()
                    .hover(|s| s.bg(colors::BG_HOVER()))
                    .on_click(cx.listener(move |this, _ev, window, cx| this.choose_slash_command(chosen.clone(), window, cx)))
            })
            .child(div().flex_shrink_0().size(px(scale::ICON)).flex().items_center().justify_center().child(self.provider_logo(provider, scale::ICON - 1.0)))
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .flex()
                    .flex_col()
                    .gap(px(2.))
                    .child(
                        div()
                            .flex()
                            .items_baseline()
                            .gap(px(6.))
                            .min_w_0()
                            .child(
                                div()
                                    .flex_shrink_0()
                                    .font_family(MONO_FONT)
                                    .text_size(px(12.))
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .text_color(colors::TEXT_PRIMARY())
                                    .child(format!("/{}", cmd.name)),
                            )
                            .when_some(cmd.argument_hint.filter(|h| !h.trim().is_empty()), |d, hint| {
                                d.child(div().min_w_0().truncate().font_family(MONO_FONT).text_size(px(11.)).text_color(colors::TEXT_MUTED()).child(hint))
                            }),
                    )
                    .when(!cmd.description.trim().is_empty(), |d| {
                        d.child(div().truncate().text_size(px(11.)).text_color(colors::TEXT_MUTED()).child(cmd.description.clone()))
                    }),
            )
            .into_any_element()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn owner_sees_all_commands_and_guest_sees_only_non_owner() {
        let owner_all = filter_slash_commands("", true, true, true);
        let names: Vec<&str> = owner_all.iter().map(|c| c.name).collect();
        assert_eq!(names, vec!["ts-serve", "ts-share", "devices", "mcp", "approvals", "schedule", "compact", "clear"]);

        let guest_chat = filter_slash_commands("", false, true, false);
        let guest_names: Vec<&str> = guest_chat.iter().map(|c| c.name).collect();
        assert_eq!(guest_names, vec!["schedule"]);

        let guest_view = filter_slash_commands("", false, false, false);
        assert!(guest_view.is_empty());

        // A guest who can drive the session may compact or clear it.
        let guest_drive: Vec<&str> = filter_slash_commands("", false, true, true).iter().map(|c| c.name).collect();
        assert_eq!(guest_drive, vec!["schedule", "compact", "clear"]);
        let comp = filter_slash_commands("comp", true, true, true);
        assert_eq!(comp.len(), 1);
        assert_eq!(comp[0].action, SlashCommandAction::Compact);
    }

    #[test]
    fn clear_command_lists_for_drivers_only() {
        let clear = filter_slash_commands("cle", true, true, true);
        assert_eq!(clear.len(), 1);
        assert_eq!(clear[0].action, SlashCommandAction::Clear);
        assert_eq!(clear[0].description, "Start the conversation fresh; keep leaves the transcript visible");
        assert_eq!(clear[0].hint, "[keep]");
        assert!(!clear[0].owner_only);
        // Found by what it does, too.
        assert!(filter_slash_commands("transcript", true, true, true).iter().any(|c| c.action == SlashCommandAction::Clear));
        // A chat-only guest can't.
        assert!(filter_slash_commands("clear", false, true, false).is_empty());
    }

    #[test]
    fn approvals_command_filters_for_owner_and_stays_hidden_for_guests() {
        let by_prefix = filter_slash_commands("app", true, true, true);
        assert_eq!(by_prefix.len(), 1);
        assert_eq!(by_prefix[0].action, SlashCommandAction::Approvals);
        assert!(by_prefix[0].owner_only);

        let by_desc = filter_slash_commands("tools", true, true, true);
        assert_eq!(by_desc.len(), 1);
        assert_eq!(by_desc[0].action, SlashCommandAction::Approvals);

        assert!(filter_slash_commands("approvals", false, true, false).is_empty());
        assert!(filter_slash_commands("approvals", false, false, false).is_empty());
    }

    #[test]
    fn slash_command_filter_matches_prefix_and_returns_empty_for_unknown() {
        let ts = filter_slash_commands("ts", true, true, true);
        let names: Vec<&str> = ts.iter().map(|c| c.name).collect();
        assert_eq!(names, vec!["ts-serve", "ts-share", "approvals"]);

        let dev = filter_slash_commands("dev", true, true, true);
        assert_eq!(dev.len(), 2);
        assert_eq!(dev[0].action, SlashCommandAction::Devices);
        assert_eq!(dev[1].action, SlashCommandAction::Mcp);

        let mcp = filter_slash_commands("mcp", true, true, true);
        assert_eq!(mcp.len(), 1);
        assert_eq!(mcp[0].action, SlashCommandAction::Mcp);
        assert!(mcp[0].owner_only);

        assert!(filter_slash_commands("foo", true, true, true).is_empty());
    }
}
