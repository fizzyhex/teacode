use gpui::{
    div, px, rgba, ClipboardItem, Context, EventEmitter, FocusHandle, Focusable,
    InteractiveElement, IntoElement, KeyDownEvent, ParentElement, Render, SharedString, Styled,
    Window,
};

use crate::theme::colors;

pub enum TextInputEvent {
    Submit(String),
    Changed(String),
}

#[derive(Clone)]
struct UndoSnapshot {
    value: String,
    cursor: usize,
}

/// Pure text editing state separated from GPUI so it can be unit-tested cleanly.
pub struct EditBuffer {
    pub value: String,
    pub cursor: usize,
    pub selection_anchor: Option<usize>,
    undo_stack: Vec<UndoSnapshot>,
    redo_stack: Vec<UndoSnapshot>,
}

impl EditBuffer {
    pub fn new() -> Self {
        Self {
            value: String::new(),
            cursor: 0,
            selection_anchor: None,
            undo_stack: Vec::new(),
            redo_stack: Vec::new(),
        }
    }

    pub fn selection_range(&self) -> Option<(usize, usize)> {
        let anchor = self.selection_anchor?;
        if anchor == self.cursor {
            return None;
        }
        Some((anchor.min(self.cursor), anchor.max(self.cursor)))
    }

    pub fn selected_text(&self) -> Option<&str> {
        let (start, end) = self.selection_range()?;
        self.value.get(start..end)
    }

    fn push_undo(&mut self) {
        self.undo_stack.push(UndoSnapshot {
            value: self.value.clone(),
            cursor: self.cursor,
        });
        if self.undo_stack.len() > 100 {
            self.undo_stack.remove(0);
        }
        self.redo_stack.clear();
    }

    pub fn undo(&mut self) -> bool {
        let Some(prev) = self.undo_stack.pop() else {
            return false;
        };
        self.redo_stack.push(UndoSnapshot {
            value: self.value.clone(),
            cursor: self.cursor,
        });
        self.value = prev.value;
        self.cursor = prev.cursor.min(self.value.len());
        self.selection_anchor = None;
        true
    }

    pub fn redo(&mut self) -> bool {
        let Some(next) = self.redo_stack.pop() else {
            return false;
        };
        self.undo_stack.push(UndoSnapshot {
            value: self.value.clone(),
            cursor: self.cursor,
        });
        self.value = next.value;
        self.cursor = next.cursor.min(self.value.len());
        self.selection_anchor = None;
        true
    }

    pub fn select_all(&mut self) {
        self.selection_anchor = Some(0);
        self.cursor = self.value.len();
    }

    pub fn clear_selection(&mut self) {
        self.selection_anchor = None;
    }

    pub fn clear(&mut self) {
        if !self.value.is_empty() {
            self.push_undo();
        }
        self.value.clear();
        self.cursor = 0;
        self.selection_anchor = None;
    }

    pub fn insert_str(&mut self, text: &str) {
        self.push_undo();
        if let Some((start, end)) = self.selection_range() {
            self.value.replace_range(start..end, text);
            self.cursor = start + text.len();
            self.selection_anchor = None;
        } else {
            self.value.insert_str(self.cursor, text);
            self.cursor += text.len();
        }
    }

    pub fn delete_selection(&mut self) -> bool {
        let Some((start, end)) = self.selection_range() else {
            return false;
        };
        self.push_undo();
        self.value.replace_range(start..end, "");
        self.cursor = start;
        self.selection_anchor = None;
        true
    }

    pub fn backspace(&mut self, by_word: bool) -> bool {
        if self.delete_selection() {
            return true;
        }
        if self.cursor == 0 {
            return false;
        }
        let target = if by_word {
            prev_word_boundary(&self.value, self.cursor)
        } else {
            prev_char_boundary(&self.value, self.cursor)
        };
        self.push_undo();
        self.value.replace_range(target..self.cursor, "");
        self.cursor = target;
        true
    }

    pub fn delete_forward(&mut self, by_word: bool) -> bool {
        if self.delete_selection() {
            return true;
        }
        if self.cursor >= self.value.len() {
            return false;
        }
        let target = if by_word {
            next_word_boundary(&self.value, self.cursor)
        } else {
            next_char_boundary(&self.value, self.cursor)
        };
        self.push_undo();
        self.value.replace_range(self.cursor..target, "");
        true
    }

    pub fn move_left(&mut self, extend_selection: bool, by_word: bool) {
        if !extend_selection {
            if let Some((start, _)) = self.selection_range() {
                self.cursor = start;
                self.selection_anchor = None;
                return;
            }
        } else if self.selection_anchor.is_none() {
            self.selection_anchor = Some(self.cursor);
        }

        self.cursor = if by_word {
            prev_word_boundary(&self.value, self.cursor)
        } else {
            prev_char_boundary(&self.value, self.cursor)
        };
        if !extend_selection {
            self.selection_anchor = None;
        }
    }

    pub fn move_right(&mut self, extend_selection: bool, by_word: bool) {
        if !extend_selection {
            if let Some((_, end)) = self.selection_range() {
                self.cursor = end;
                self.selection_anchor = None;
                return;
            }
        } else if self.selection_anchor.is_none() {
            self.selection_anchor = Some(self.cursor);
        }

        self.cursor = if by_word {
            next_word_boundary(&self.value, self.cursor)
        } else {
            next_char_boundary(&self.value, self.cursor)
        };
        if !extend_selection {
            self.selection_anchor = None;
        }
    }

    pub fn move_home(&mut self, extend_selection: bool) {
        if extend_selection && self.selection_anchor.is_none() {
            self.selection_anchor = Some(self.cursor);
        } else if !extend_selection {
            self.selection_anchor = None;
        }
        self.cursor = 0;
    }

    pub fn move_end(&mut self, extend_selection: bool) {
        if extend_selection && self.selection_anchor.is_none() {
            self.selection_anchor = Some(self.cursor);
        } else if !extend_selection {
            self.selection_anchor = None;
        }
        self.cursor = self.value.len();
    }
}

fn prev_char_boundary(s: &str, idx: usize) -> usize {
    if idx == 0 {
        return 0;
    }
    let mut i = idx - 1;
    while i > 0 && !s.is_char_boundary(i) {
        i -= 1;
    }
    i
}

fn next_char_boundary(s: &str, idx: usize) -> usize {
    if idx >= s.len() {
        return s.len();
    }
    let mut i = idx + 1;
    while i < s.len() && !s.is_char_boundary(i) {
        i += 1;
    }
    i
}

fn prev_word_boundary(s: &str, idx: usize) -> usize {
    let prefix = &s[..idx.min(s.len())];
    let trimmed = prefix.trim_end_matches(|c: char| c.is_whitespace());
    if trimmed.is_empty() {
        return 0;
    }
    trimmed
        .rfind(|c: char| c.is_whitespace() || matches!(c, '/' | '.' | '-' | '(' | ')'))
        .map(|pos| pos + 1)
        .unwrap_or(0)
}

fn next_word_boundary(s: &str, idx: usize) -> usize {
    let start = idx.min(s.len());
    let rest = &s[start..];
    let ws_len: usize = rest
        .chars()
        .take_while(|c| c.is_whitespace())
        .map(|c| c.len_utf8())
        .sum();
    let after_ws = &rest[ws_len..];
    let word_len: usize = after_ws
        .chars()
        .take_while(|c| !c.is_whitespace())
        .map(|c| c.len_utf8())
        .sum();
    start + ws_len + word_len
}

pub struct TextInput {
    pub buf: EditBuffer,
    pub placeholder: SharedString,
    pub focus_handle: FocusHandle,
    pub multiline: bool,
}

impl TextInput {
    pub fn new(
        placeholder: impl Into<SharedString>,
        multiline: bool,
        cx: &mut Context<Self>,
    ) -> Self {
        Self {
            buf: EditBuffer::new(),
            placeholder: placeholder.into(),
            focus_handle: cx.focus_handle(),
            multiline,
        }
    }

    pub fn value(&self) -> &str {
        &self.buf.value
    }

    pub fn clear(&mut self, cx: &mut Context<Self>) {
        self.buf.clear();
        cx.emit(TextInputEvent::Changed(String::new()));
        cx.notify();
    }

    pub fn replace_trailing_mention(&mut self, alias: &str, cx: &mut Context<Self>) {
        if let Some(pos) = self.buf.value.rfind('@') {
            self.buf.value.truncate(pos);
            self.buf.cursor = self.buf.value.len();
            self.buf.selection_anchor = None;
        }
        self.buf.insert_str(&format!("@{} ", alias));
        cx.emit(TextInputEvent::Changed(self.buf.value.clone()));
        cx.notify();
    }

    fn on_key_down(&mut self, ev: &KeyDownEvent, _window: &mut Window, cx: &mut Context<Self>) {
        let key = ev.keystroke.key.as_str();
        let mods = ev.keystroke.modifiers;
        let cmd = mods.control || mods.platform;

        if cmd {
            match key {
                "a" => {
                    self.buf.select_all();
                    cx.notify();
                    return;
                }
                "c" => {
                    let text = self
                        .buf
                        .selected_text()
                        .unwrap_or(&self.buf.value)
                        .to_string();
                    if !text.is_empty() {
                        cx.write_to_clipboard(ClipboardItem::new_string(text));
                    }
                    return;
                }
                "x" => {
                    if let Some(sel) = self.buf.selected_text().map(|s| s.to_string()) {
                        cx.write_to_clipboard(ClipboardItem::new_string(sel));
                        self.buf.delete_selection();
                        cx.emit(TextInputEvent::Changed(self.buf.value.clone()));
                        cx.notify();
                    }
                    return;
                }
                "v" => {
                    if let Some(item) = cx.read_from_clipboard() {
                        if let Some(text) = item.text() {
                            self.buf.insert_str(&text);
                            cx.emit(TextInputEvent::Changed(self.buf.value.clone()));
                            cx.notify();
                        }
                    }
                    return;
                }
                "z" => {
                    let changed = if mods.shift {
                        self.buf.redo()
                    } else {
                        self.buf.undo()
                    };
                    if changed {
                        cx.emit(TextInputEvent::Changed(self.buf.value.clone()));
                        cx.notify();
                    }
                    return;
                }
                "y" => {
                    if self.buf.redo() {
                        cx.emit(TextInputEvent::Changed(self.buf.value.clone()));
                        cx.notify();
                    }
                    return;
                }
                "u" => {
                    self.clear(cx);
                    return;
                }
                _ => {}
            }
        }

        match key {
            "enter" => {
                if self.multiline && mods.shift {
                    self.buf.insert_str("\n");
                    cx.emit(TextInputEvent::Changed(self.buf.value.clone()));
                    cx.notify();
                } else {
                    let submitted = self.buf.value.clone();
                    cx.emit(TextInputEvent::Submit(submitted));
                }
                return;
            }
            "backspace" => {
                if self.buf.backspace(cmd) {
                    cx.emit(TextInputEvent::Changed(self.buf.value.clone()));
                    cx.notify();
                }
                return;
            }
            "delete" => {
                if self.buf.delete_forward(cmd) {
                    cx.emit(TextInputEvent::Changed(self.buf.value.clone()));
                    cx.notify();
                }
                return;
            }
            "left" => {
                self.buf.move_left(mods.shift, cmd);
                cx.notify();
                return;
            }
            "right" => {
                self.buf.move_right(mods.shift, cmd);
                cx.notify();
                return;
            }
            "home" => {
                self.buf.move_home(mods.shift);
                cx.notify();
                return;
            }
            "end" => {
                self.buf.move_end(mods.shift);
                cx.notify();
                return;
            }
            "escape" => {
                self.buf.clear_selection();
                cx.notify();
                return;
            }
            _ => {}
        }

        if cmd {
            return;
        }

        if let Some(key_char) = &ev.keystroke.key_char {
            self.buf.insert_str(key_char);
            cx.emit(TextInputEvent::Changed(self.buf.value.clone()));
            cx.notify();
        } else if key == "space" {
            self.buf.insert_str(" ");
            cx.emit(TextInputEvent::Changed(self.buf.value.clone()));
            cx.notify();
        }
    }
}

impl EventEmitter<TextInputEvent> for TextInput {}

impl Focusable for TextInput {
    fn focus_handle(&self, _cx: &gpui::App) -> FocusHandle {
        self.focus_handle.clone()
    }
}

impl Render for TextInput {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let is_focused = self.focus_handle.is_focused(window);
        let is_empty = self.buf.value.is_empty();
        let val = &self.buf.value;
        let sel = self.buf.selection_range();
        let cursor = self.buf.cursor.min(val.len());

        let content_el = if is_empty {
            div()
                .w_full()
                .min_w_0()
                .text_color(colors::TEXT_MUTED())
                .child(self.placeholder.clone())
                .into_any_element()
        } else if let Some((start, end)) = sel {
            let before = val[..start].to_string();
            let selected = val[start..end].to_string();
            let after = val[end..].to_string();
            div()
                .w_full()
                .min_w_0()
                .flex()
                .flex_wrap()
                .items_center()
                .child(div().text_color(colors::TEXT_PRIMARY()).child(before))
                .child(
                    div()
                        .rounded(px(2.0))
                        .bg(rgba(0x60a5fa4d))
                        .text_color(colors::TEXT_PRIMARY())
                        .child(selected),
                )
                .child(div().text_color(colors::TEXT_PRIMARY()).child(after))
                .into_any_element()
        } else if is_focused {
            let before = val[..cursor].to_string();
            let after = val[cursor..].to_string();
            div()
                .w_full()
                .min_w_0()
                .text_color(colors::TEXT_PRIMARY())
                .child(SharedString::from(format!("{}│{}", before, after)))
                .into_any_element()
        } else {
            div()
                .w_full()
                .min_w_0()
                .text_color(colors::TEXT_PRIMARY())
                .child(SharedString::from(val.clone()))
                .into_any_element()
        };

        div()
            .track_focus(&self.focus_handle)
            .on_key_down(cx.listener(Self::on_key_down))
            .on_mouse_down(
                gpui::MouseButton::Left,
                cx.listener(|this, _ev, window, cx| {
                    this.focus_handle.focus(window);
                    this.buf.clear_selection();
                    cx.notify();
                }),
            )
            .w_full()
            .min_w_0()
            .px(px(10.0))
            .py(px(7.0))
            .rounded(px(6.0))
            .bg(colors::BG_SURFACE())
            .border_1()
            .border_color(if is_focused {
                colors::BORDER_STRONG()
            } else {
                colors::BORDER_SUBTLE()
            })
            .text_size(px(13.0))
            .child(content_el)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn supports_select_all_replace_word_nav_and_undo_redo() {
        let mut buf = EditBuffer::new();
        buf.insert_str("hello world");
        assert_eq!(buf.value, "hello world");

        buf.select_all();
        assert_eq!(buf.selected_text(), Some("hello world"));

        buf.insert_str("teacode harness");
        assert_eq!(buf.value, "teacode harness");
        assert!(buf.selection_range().is_none());

        // Word backspace
        buf.backspace(true);
        assert_eq!(buf.value, "teacode ");

        // Undo & Redo
        assert!(buf.undo());
        assert_eq!(buf.value, "teacode harness");
        assert!(buf.redo());
        assert_eq!(buf.value, "teacode ");
    }
}
