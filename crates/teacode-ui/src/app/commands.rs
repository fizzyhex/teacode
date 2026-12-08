//! Client-side slash commands (`/ts-serve`, `/ts-share`, `/devices`, `/mcp`, `/approvals`, `/schedule`, `/compact`, `/clear`),
//! the command picker popover anchored to the composer, and the card over it
//! while a command is typed out. Choosing a command that acts on the session
//! (`runs_on_send`) only types it; Enter runs it.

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

/// What follows a command's name.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum SlashArgs {
    /// Nothing.
    None,
    /// One of these words, or nothing.
    Keywords(&'static [&'static str]),
    /// Free text, or nothing.
    Text,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) struct SlashCommand {
    pub name: &'static str,
    /// Its optional argument, shown after the name (`[keep]`); "" for none.
    pub hint: &'static str,
    pub description: &'static str,
    /// What the card above the composer says (falls back to `description`).
    pub detail: &'static str,
    pub icon: Icon,
    pub owner_only: bool,
    /// Acts on the session, so choosing it from the menu only types it into the
    /// composer and Enter then runs it. The rest (a sheet, a toggle, a popover)
    /// run the moment they're chosen. The single place this is decided.
    pub runs_on_send: bool,
    pub args: SlashArgs,
    pub action: SlashCommandAction,
}

impl SlashCommand {
    /// The card's description.
    pub fn info(&self) -> &'static str {
        if self.detail.is_empty() { self.description } else { self.detail }
    }
}

pub(super) const SLASH_COMMANDS: &[SlashCommand] = &[
    SlashCommand {
        name: "ts-serve",
        hint: "",
        description: "Serve teacode on your tailnet",
        detail: "",
        icon: Icon::Broadcast,
        owner_only: true,
        runs_on_send: false,
        args: SlashArgs::None,
        action: SlashCommandAction::TsServe,
    },
    SlashCommand {
        name: "ts-share",
        hint: "",
        description: "Share this session with an invite link",
        detail: "",
        icon: Icon::Link,
        owner_only: true,
        runs_on_send: false,
        args: SlashArgs::None,
        action: SlashCommandAction::TsShare,
    },
    SlashCommand {
        name: "devices",
        hint: "",
        description: "Manage mesh and paired devices",
        detail: "",
        icon: Icon::Laptop,
        owner_only: true,
        runs_on_send: false,
        args: SlashArgs::None,
        action: SlashCommandAction::Devices,
    },
    SlashCommand {
        name: "mcp",
        hint: "",
        description: "Toggle MCP servers across devices",
        detail: "",
        icon: Icon::Stack,
        owner_only: true,
        runs_on_send: false,
        args: SlashArgs::None,
        action: SlashCommandAction::Mcp,
    },
    SlashCommand {
        name: "approvals",
        hint: "",
        description: "Ask before agents run tools",
        detail: "",
        icon: Icon::ShieldCheck,
        owner_only: true,
        runs_on_send: false,
        args: SlashArgs::None,
        action: SlashCommandAction::Approvals,
    },
    SlashCommand {
        name: "schedule",
        hint: "[message]",
        description: "Schedule the current draft for later",
        detail: "Schedule the current draft for later. Whatever follows /schedule is the message.",
        icon: Icon::Clock,
        owner_only: false,
        runs_on_send: false,
        args: SlashArgs::Text,
        action: SlashCommandAction::Schedule,
    },
    SlashCommand {
        name: "compact",
        hint: "[instructions]",
        description: "Summarise the context to free up space",
        detail: "Summarise the context to free up space. Instructions steer the summary, e.g. /compact keep the API decisions.",
        icon: Icon::ArrowsInSimple,
        owner_only: false,
        runs_on_send: true,
        args: SlashArgs::Text,
        action: SlashCommandAction::Compact,
    },
    SlashCommand {
        name: "clear",
        hint: "[keep]",
        description: "Start the conversation fresh; keep leaves the transcript visible",
        detail: "Start the conversation fresh: the transcript is archived (Undo is available). keep: clear the model's context but leave the transcript.",
        icon: Icon::Eraser,
        owner_only: false,
        runs_on_send: true,
        args: SlashArgs::Keywords(&["keep", "--keep"]),
        action: SlashCommandAction::Clear,
    },
];

/// Whether the principal may use `cmd`.
fn slash_available(cmd: &SlashCommand, is_owner: bool, can_chat: bool, can_drive: bool) -> bool {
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
}

/// The typed `/query` in `text` (and the single space after it), which a picked command replaces.
fn slash_strip_range(text: &str, range: Range<usize>) -> Range<usize> {
    let end = if text.as_bytes().get(range.end) == Some(&b' ') { range.end + 1 } else { range.end };
    range.start..end.min(text.len())
}

/// What picking a session command types into the composer.
fn slash_token(cmd: &SlashCommand) -> String {
    format!("/{} ", cmd.name)
}

/// The composer after picking `cmd` from the menu while `range` of `text` was
/// the typed `/query`, and whether the pick only typed the command out (false:
/// it ran on the spot and the `/query` just went). Mirrors the choose path.
#[cfg(test)]
fn picked_text(text: &str, range: Range<usize>, cmd: &SlashCommand) -> (String, bool) {
    let strip = slash_strip_range(text, range);
    let insert = if cmd.runs_on_send { slash_token(cmd) } else { String::new() };
    (format!("{}{}{}", &text[..strip.start], insert, &text[strip.end..]), cmd.runs_on_send)
}

/// A composer draft that starts with one of teacode's commands.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct SlashInput {
    pub cmd: &'static SlashCommand,
    /// What follows the name, trimmed.
    pub args: String,
    /// Whether `args` is something the command takes; if not, Enter sends the
    /// draft as text instead of running it.
    pub valid: bool,
}

/// `/clear keep` → (clear, "keep"). The name must be the whole first word.
/// Mirrors `parseSlashInput` in the PWA.
pub(super) fn parse_slash_input(text: &str) -> Option<SlashInput> {
    let rest = text.trim_start().strip_prefix('/')?;
    let name_end = rest.find(char::is_whitespace).unwrap_or(rest.len());
    let name = &rest[..name_end];
    if name.is_empty() {
        return None;
    }
    let cmd = SLASH_COMMANDS.iter().find(|c| c.name.eq_ignore_ascii_case(name))?;
    let args = rest[name_end..].trim().to_string();
    let valid = match cmd.args {
        SlashArgs::None => args.is_empty(),
        SlashArgs::Text => true,
        SlashArgs::Keywords(words) => args.is_empty() || words.iter().any(|w| w.eq_ignore_ascii_case(&args)),
    };
    Some(SlashInput { cmd, args, valid })
}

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
        .filter(|(_, cmd)| slash_available(cmd, is_owner, can_chat, can_drive))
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

        // `/query` (and a single following space if present) leaves the composer.
        let current_text = self.chat_input.read(cx).value().to_string();
        let strip_range = slash_strip_range(&current_text, picker.range.clone());
        if cmd.runs_on_send {
            // A command that acts on the session is typed out for Enter to run,
            // with the caret after it (a typed argument stays).
            let token = slash_token(cmd);
            self.chat_input.update(cx, |i, cx| i.replace_range(strip_range, &token, cx));
            self.focus_composer(window, cx);
            cx.notify();
            return;
        }
        self.chat_input.update(cx, |i, cx| i.replace_range(strip_range, "", cx));
        self.run_slash_action(cmd, "", Some(picker.anchor), cx);
        cx.notify();
    }

    /// Does `cmd`; `args` is what followed its name.
    fn run_slash_action(&mut self, cmd: &'static SlashCommand, args: &str, anchor: Option<Point<Pixels>>, cx: &mut Context<Self>) {
        match cmd.action {
            SlashCommandAction::TsServe => self.open_remote_sheet(RemoteFocus::Serve, cx),
            SlashCommandAction::TsShare => self.open_remote_sheet(RemoteFocus::Share, cx),
            SlashCommandAction::Devices => self.open_devices_sheet(cx),
            SlashCommandAction::Mcp => self.open_mcp_sheet(cx),
            SlashCommandAction::Approvals => {
                let next = !self.approvals_enabled;
                self.set_approvals_enabled(next, cx);
            }
            SlashCommandAction::Schedule => self.open_schedule_popover_for_draft(anchor, cx),
            // The words after it are the instructions.
            SlashCommandAction::Compact => self.run_compaction(args.to_string(), cx),
            // `keep` keeps the transcript.
            SlashCommandAction::Clear => self.run_clear(context_ring::clear_keep_arg(args), cx),
        }
    }

    /// The draft's command, when the principal may use it.
    pub(super) fn recognised_slash(&self, text: &str) -> Option<SlashInput> {
        let input = parse_slash_input(text)?;
        slash_available(input.cmd, self.is_owner_principal(), self.can_chat_principal(), self.can_drive_principal()).then_some(input)
    }

    /// Enter on a draft that is a command: runs it with its arguments and
    /// clears the composer (a `/schedule`'s message stays for it). False when
    /// the draft isn't a command, or its arguments aren't ones it takes.
    pub(super) fn run_slash_draft(&mut self, text: &str, cx: &mut Context<Self>) -> bool {
        let Some(input) = self.recognised_slash(text).filter(|i| i.valid) else {
            return false;
        };
        if input.cmd.action == SlashCommandAction::Schedule {
            // Only `/schedule ` goes; the rest is the draft to schedule.
            let value = self.chat_input.read(cx).value().to_string();
            let lead = value.len() - value.trim_start().len();
            let name_end = lead + value[lead..].find(char::is_whitespace).unwrap_or(value.len() - lead);
            let end = name_end + value[name_end..].len() - value[name_end..].trim_start().len();
            self.chat_input.update(cx, |i, cx| i.replace_range(0..end, "", cx));
        } else {
            self.chat_input.update(cx, |i, cx| i.clear(cx));
        }
        let anchor = self.composer_bounds.get().map(|b| point(b.left() + px(12.), b.top()));
        self.run_slash_action(input.cmd, &input.args, anchor, cx);
        cx.notify();
        true
    }

    /// Enter in the open menu on a session command typed out in full: the
    /// second Enter would only repeat it, so this one runs it.
    pub(super) fn enter_runs_typed_command(&self, item: Option<&PickerCommand>, cx: &Context<Self>) -> bool {
        let (Some(PickerCommand::Teacode(cmd)), Some(picker)) = (item, &self.command_picker) else {
            return false;
        };
        cmd.runs_on_send
            && picker.query.eq_ignore_ascii_case(cmd.name)
            && self.chat_input.read(cx).value().eq_ignore_ascii_case(&format!("/{}", cmd.name))
    }

    /// Esc with a command's card showing: the command leaves the composer.
    pub(super) fn cancel_slash_draft(&mut self, window: &mut Window, cx: &mut Context<Self>) -> bool {
        if self.command_picker.is_some() || !self.pending_attachments.is_empty() || !self.chat_input.read(cx).focus_handle.is_focused(window) {
            return false;
        }
        let text = self.chat_input.read(cx).value().to_string();
        if self.recognised_slash(&text).is_none() {
            return false;
        }
        self.chat_input.update(cx, |i, cx| i.clear(cx));
        cx.notify();
        true
    }

    /// The card above the composer while the draft starts with one of
    /// teacode's commands (the menu is closed): what it does, the argument it
    /// takes, the one typed. Sits directly over the composer, so
    /// the pills stack above it.
    pub(super) fn render_command_card(&self, cx: &mut Context<Self>) -> Option<AnyElement> {
        let text = self.chat_input.read(cx).value().to_string();
        // Not while the menu is open (it says it), nor with attachments (Enter sends those as text).
        let hidden = self.command_picker.is_some() || !self.pending_attachments.is_empty();
        let input = if hidden { None } else { self.recognised_slash(&text) };
        let Some(input) = input else {
            self.command_card_since.set(None);
            return None;
        };
        let since = match self.command_card_since.get() {
            Some(t) => t,
            None => {
                let now = Instant::now();
                self.command_card_since.set(Some(now));
                now
            }
        };
        let presence = popover_open_presence(since, &self.motion_live);
        let cmd = input.cmd;
        let accent = colors::ACCENT_LEAF();
        let warn = colors::ACCENT_AMBER();
        let arg_tone = if input.valid { accent } else { warn };
        Some(
            div()
                .id("command-card")
                .w_full()
                .max_w(px(CHAT_MAX_W + 40.))
                .relative()
                .top(px((1.0 - presence) * 4.0))
                .opacity(presence)
                .child(
                    div()
                        .w_full()
                        .min_w_0()
                        .px(px(12.))
                        .py(px(8.))
                        .rounded(px(10.))
                        .border_1()
                        .border_color(colors::BORDER_SUBTLE())
                        .bg(colors::BG_SURFACE())
                        .flex()
                        .flex_col()
                        .gap(px(3.))
                        .child(
                            div()
                                .flex()
                                .items_center()
                                .gap(px(8.))
                                .child(icon(cmd.icon, scale::ICON, accent))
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
                                        .when(!cmd.hint.is_empty(), |d| {
                                            d.child(
                                                div()
                                                    .font_family(MONO_FONT)
                                                    .text_size(px(11.))
                                                    .text_color(colors::TEXT_MUTED())
                                                    .child(cmd.hint),
                                            )
                                        }),
                                )
                                .when(!input.args.is_empty(), |d| {
                                    d.child(
                                        div()
                                            .min_w_0()
                                            .max_w(px(360.))
                                            .truncate()
                                            .px(px(6.))
                                            .py(px(1.))
                                            .rounded(px(5.))
                                            .bg(tint(arg_tone, 0.14))
                                            .border_1()
                                            .border_color(tint(arg_tone, 0.32))
                                            .font_family(MONO_FONT)
                                            .text_size(px(11.))
                                            .text_color(arg_tone)
                                            .child(input.args.clone()),
                                    )
                                })
                                .child(div().flex_1())
                                .child(
                                    div()
                                        .id("command-card-close")
                                        .flex_shrink_0()
                                        .size(px(18.))
                                        .rounded(px(5.))
                                        .flex()
                                        .items_center()
                                        .justify_center()
                                        .cursor_pointer()
                                        .hover(|s| s.bg(colors::BG_HOVER()))
                                        .child(icon(Icon::X, 10.0, colors::TEXT_MUTED()))
                                        .on_click(cx.listener(|this, _ev, window, cx| {
                                            this.chat_input.update(cx, |i, cx| i.clear(cx));
                                            this.focus_composer(window, cx);
                                        })),
                                ),
                        )
                        .child(div().text_size(px(11.5)).text_color(colors::TEXT_SECONDARY()).child(cmd.info())),
                )
                .into_any_element(),
        )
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

    fn cmd(name: &str) -> &'static SlashCommand {
        SLASH_COMMANDS.iter().find(|c| c.name == name).expect("a command")
    }

    #[test]
    fn parses_a_command_and_its_arguments() {
        let clear = parse_slash_input("/clear").unwrap();
        assert_eq!((clear.cmd.name, clear.args.as_str(), clear.valid), ("clear", "", true));
        let keep = parse_slash_input("/clear keep").unwrap();
        assert_eq!((keep.args.as_str(), keep.valid), ("keep", true));
        assert!(parse_slash_input("  /clear --keep ").unwrap().valid);
        assert!(parse_slash_input("/CLEAR Keep").unwrap().valid);
        // An argument it doesn't take: still its command (the card says so), but not runnable.
        let bad = parse_slash_input("/clear the cache").unwrap();
        assert_eq!((bad.args.as_str(), bad.valid), ("the cache", false));
        assert!(!parse_slash_input("/devices now").unwrap().valid);
        // Free text is the instructions.
        let compact = parse_slash_input("/compact focus on the API design ").unwrap();
        assert_eq!((compact.cmd.name, compact.args.as_str(), compact.valid), ("compact", "focus on the API design", true));
        assert_eq!(parse_slash_input("/compact\nkeep the TODOs").unwrap().args, "keep the TODOs");
        // Not a command: a longer word, a word mid-message, an unknown one, a bare slash.
        assert!(parse_slash_input("/clearing").is_none());
        assert!(parse_slash_input("please /compact").is_none());
        assert!(parse_slash_input("/foo").is_none());
        assert!(parse_slash_input("/").is_none());
        assert!(parse_slash_input("").is_none());
    }

    #[test]
    fn only_commands_that_act_on_the_session_wait_for_enter() {
        // The single classification; the PWA's table says the same.
        let waits: Vec<&str> = SLASH_COMMANDS.iter().filter(|c| c.runs_on_send).map(|c| c.name).collect();
        assert_eq!(waits, vec!["compact", "clear"]);
        let at_once: Vec<&str> = SLASH_COMMANDS.iter().filter(|c| !c.runs_on_send).map(|c| c.name).collect();
        assert_eq!(at_once, vec!["ts-serve", "ts-share", "devices", "mcp", "approvals", "schedule"]);
    }

    #[test]
    fn every_command_has_its_card_text() {
        for c in SLASH_COMMANDS {
            assert!(!c.info().is_empty(), "{} has no card text", c.name);
            // A hint and the argument it takes go together.
            assert_eq!(c.hint.is_empty(), c.args == SlashArgs::None, "{}", c.name);
        }
        assert_eq!(
            cmd("clear").info(),
            "Start the conversation fresh: the transcript is archived (Undo is available). keep: clear the model's context but leave the transcript."
        );
        // The menu keeps its short line.
        assert_eq!(cmd("clear").description, "Start the conversation fresh; keep leaves the transcript visible");
    }

    #[test]
    fn picking_a_session_command_types_it_out_and_the_rest_run_at_once() {
        // `/cl` + pick: `/clear ` with nothing run.
        assert_eq!(picked_text("/cl", 0..3, cmd("clear")), ("/clear ".to_string(), true));
        // A typed argument after the query stays, and no double space.
        assert_eq!(picked_text("/cl keep", 0..3, cmd("clear")), ("/clear keep".to_string(), true));
        assert_eq!(picked_text("/comp", 0..5, cmd("compact")), ("/compact ".to_string(), true));
        // A sheet command: the `/query` just goes, and it runs.
        assert_eq!(picked_text("/dev", 0..4, cmd("devices")), (String::new(), false));
        // Typed out, the draft is the command: Enter would run it.
        let typed = parse_slash_input(&picked_text("/cl", 0..3, cmd("clear")).0).unwrap();
        assert_eq!((typed.cmd.name, typed.valid), ("clear", true));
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
