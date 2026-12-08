//! The toast's XML (ToastGeneric) and its activation arguments. Pure, so the
//! exact markup is checked by golden tests.
//!
//! Layout: app logo override (the agent's provider mark, circle-cropped, or
//! the teacode icon), title, body, the file lines, an attribution line for a
//! peer session's device, and an inline image when the turn made one. Then
//! the actions for the kind (see [`actions_for`]) and the audio element.

use crate::notify_content::{NotifyContent, NotifyKind};

/// The built-in sound cue: the subtle instant-message chime. Unpackaged apps
/// can't point `<audio src>` at their own file (only `ms-winsoundevent:` and
/// `ms-appx:` for packaged apps), so it's a built-in one.
pub const SOUND: &str = "ms-winsoundevent:Notification.IM";
/// The reply box's input id.
pub const REPLY_INPUT: &str = "reply";
/// Most buttons a toast takes (context-menu entries count too).
const MAX_ACTIONS: usize = 5;

/// What the user did with a toast, decoded from its arguments.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Activation {
    /// The body or "Open"/"Answer…": show the window on that session.
    Open { session: String },
    /// "Reply" with the text box.
    Reply { session: String, text: String },
    /// One of a question's options.
    Answer { session: String, ask: String, question: String, option: String },
    /// "Mute for 1 hour".
    Mute { session: String },
}

impl Activation {
    /// The `arguments` string (the reply text arrives separately, as user input).
    pub fn encode(&self) -> String {
        let pairs: Vec<(&str, &str)> = match self {
            Activation::Open { session } => vec![("a", "open"), ("s", session)],
            Activation::Reply { session, .. } => vec![("a", "reply"), ("s", session)],
            Activation::Answer { session, ask, question, option } => {
                vec![("a", "answer"), ("s", session), ("k", ask), ("q", question), ("o", option)]
            }
            Activation::Mute { session } => vec![("a", "mute"), ("s", session)],
        };
        pairs.iter().map(|(k, v)| format!("{k}={}", pct(v))).collect::<Vec<_>>().join("&")
    }

    /// Decodes `arguments` plus the toast's inputs (id, value).
    pub fn decode(args: &str, inputs: &[(String, String)]) -> Option<Activation> {
        let get = |key: &str| {
            args.split('&')
                .filter_map(|kv| kv.split_once('='))
                .find(|(k, _)| *k == key)
                .map(|(_, v)| unpct(v))
        };
        let session = get("s").filter(|s| !s.is_empty())?;
        Some(match get("a")?.as_str() {
            "open" => Activation::Open { session },
            "reply" => {
                let text = inputs.iter().find(|(k, _)| k == REPLY_INPUT).map(|(_, v)| v.trim().to_string()).unwrap_or_default();
                if text.is_empty() {
                    // An empty reply opens the session instead of sending nothing.
                    Activation::Open { session }
                } else {
                    Activation::Reply { session, text }
                }
            }
            "answer" => Activation::Answer { session, ask: get("k")?, question: get("q")?, option: get("o")? },
            "mute" => Activation::Mute { session },
            _ => return None,
        })
    }
}

fn pct(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~' | b'@' | b'/') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

fn unpct(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' && i + 2 < b.len() {
            if let Some(v) = std::str::from_utf8(&b[i + 1..i + 3]).ok().and_then(|h| u8::from_str_radix(h, 16).ok()) {
                out.push(v);
                i += 3;
                continue;
            }
        }
        out.push(b[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// A button or context-menu entry.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ToastAction {
    pub content: String,
    pub activation: Activation,
    /// Brings the app forward (vs. handled in the background).
    pub foreground: bool,
    /// Sits beside the reply box.
    pub beside_input: bool,
    pub context_menu: bool,
}

impl ToastAction {
    fn button(content: &str, activation: Activation, foreground: bool) -> Self {
        Self { content: content.to_string(), activation, foreground, beside_input: false, context_menu: false }
    }
}

/// A question the toast can answer with buttons.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AskChoice {
    pub ask: String,
    pub question: String,
    pub options: Vec<String>,
}

/// Everything about one toast.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ToastSpec {
    pub session: String,
    pub content: NotifyContent,
    /// file:/// URL of the logo (provider mark or teacode icon).
    pub logo: Option<String>,
    /// file:/// URL of an image the turn produced.
    pub image: Option<String>,
    /// ISO 8601 time the event happened.
    pub timestamp: Option<String>,
    pub reply_box: bool,
    pub actions: Vec<ToastAction>,
    pub sound: bool,
}

/// The actions for a kind:
/// - handoff: a reply box with "Reply", and "Open";
/// - question: one button per option when there's a single single-select
///   question with at most five, else "Answer…";
/// - failure: "Open" (teacode has no retry action to offer);
/// - always "Mute for 1 hour" in the context menu, when there's room.
pub fn actions_for(kind: NotifyKind, session: &str, choice: Option<&AskChoice>) -> (bool, Vec<ToastAction>) {
    let open = || Activation::Open { session: session.to_string() };
    let (reply_box, mut actions) = match kind {
        NotifyKind::Handoff => {
            let reply = ToastAction {
                content: "Reply".into(),
                activation: Activation::Reply { session: session.to_string(), text: String::new() },
                foreground: false,
                beside_input: true,
                context_menu: false,
            };
            (true, vec![reply, ToastAction::button("Open", open(), true)])
        }
        NotifyKind::Question => match choice.filter(|c| !c.options.is_empty() && c.options.len() <= MAX_ACTIONS) {
            Some(c) => (
                false,
                c.options
                    .iter()
                    .map(|o| {
                        ToastAction::button(
                            o,
                            Activation::Answer {
                                session: session.to_string(),
                                ask: c.ask.clone(),
                                question: c.question.clone(),
                                option: o.clone(),
                            },
                            false,
                        )
                    })
                    .collect(),
            ),
            None => (false, vec![ToastAction::button("Answer…", open(), true)]),
        },
        NotifyKind::Failure => (false, vec![ToastAction::button("Open", open(), true)]),
    };
    if actions.len() < MAX_ACTIONS {
        actions.push(ToastAction {
            content: "Mute for 1 hour".into(),
            activation: Activation::Mute { session: session.to_string() },
            foreground: false,
            beside_input: false,
            context_menu: true,
        });
    }
    (reply_box, actions)
}

/// Escapes text for XML content and attributes.
pub fn esc(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for c in s.chars() {
        match c {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&apos;"),
            // Control characters aren't allowed in XML 1.0.
            c if (c as u32) < 0x20 && c != '\n' && c != '\t' => {}
            c => out.push(c),
        }
    }
    out
}

/// A local path as a file:/// URL for `<image src>`.
pub fn file_url(path: &str) -> String {
    let p = path.replace('\\', "/");
    let p = p.trim_start_matches('/');
    let encoded: String = p
        .split('/')
        .map(|seg| {
            seg.bytes()
                .map(|b| {
                    if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~' | b':') {
                        (b as char).to_string()
                    } else {
                        format!("%{b:02X}")
                    }
                })
                .collect::<String>()
        })
        .collect::<Vec<_>>()
        .join("/");
    format!("file:///{encoded}")
}

/// The toast XML.
pub fn toast_xml(spec: &ToastSpec) -> String {
    let c = &spec.content;
    let launch = Activation::Open { session: spec.session.clone() }.encode();
    let mut x = String::new();
    x.push_str(&format!("<toast launch=\"{}\" activationType=\"foreground\"", esc(&launch)));
    if let Some(ts) = &spec.timestamp {
        x.push_str(&format!(" displayTimestamp=\"{}\"", esc(ts)));
    }
    x.push_str("><visual><binding template=\"ToastGeneric\">");
    x.push_str(&format!("<text hint-maxLines=\"1\">{}</text>", esc(&c.title)));
    x.push_str(&format!("<text>{}</text>", esc(&c.body)));
    // ToastGeneric shows three text elements at most: the file lines share the third.
    if !c.file_lines.is_empty() {
        x.push_str(&format!("<text>{}</text>", esc(&c.file_lines.join("\n"))));
    }
    if let Some(ctx) = &c.context {
        x.push_str(&format!("<text placement=\"attribution\">{}</text>", esc(ctx)));
    }
    if let Some(logo) = &spec.logo {
        x.push_str(&format!("<image placement=\"appLogoOverride\" hint-crop=\"circle\" src=\"{}\"/>", esc(logo)));
    }
    if let Some(img) = &spec.image {
        x.push_str(&format!("<image src=\"{}\"/>", esc(img)));
    }
    x.push_str("</binding></visual>");
    if spec.reply_box || !spec.actions.is_empty() {
        x.push_str("<actions>");
        if spec.reply_box {
            x.push_str(&format!("<input id=\"{REPLY_INPUT}\" type=\"text\" placeHolderContent=\"Reply…\"/>"));
        }
        for a in &spec.actions {
            x.push_str(&format!(
                "<action content=\"{}\" arguments=\"{}\" activationType=\"{}\"",
                esc(&a.content),
                esc(&a.activation.encode()),
                if a.foreground { "foreground" } else { "background" }
            ));
            if a.beside_input && spec.reply_box {
                x.push_str(&format!(" hint-inputId=\"{REPLY_INPUT}\""));
            }
            if a.context_menu {
                x.push_str(" placement=\"contextMenu\"");
            }
            x.push_str("/>");
        }
        x.push_str("</actions>");
    }
    if spec.sound {
        x.push_str(&format!("<audio src=\"{SOUND}\"/>"));
    } else {
        x.push_str("<audio silent=\"true\"/>");
    }
    x.push_str("</toast>");
    x
}

/// A toast tag for a session: the id itself when it fits Windows' 64-character
/// limit, else a stable hash of it.
pub fn tag_for(session: &str) -> String {
    if session.chars().count() <= 64 {
        return session.to_string();
    }
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for b in session.bytes() {
        h ^= b as u64;
        h = h.wrapping_mul(0x0100_0000_01b3);
    }
    format!("s-{h:016x}")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::notify_content::NotifyKind::*;

    fn content(kind: NotifyKind) -> NotifyContent {
        NotifyContent {
            kind,
            title: "Atlas · Research".into(),
            body: "I've finished the market analysis & generated the following files:".into(),
            file_lines: vec!["📄 report.pdf".into(), "📊 findings.xlsx".into()],
            context: None,
        }
    }

    #[test]
    fn handoff_golden() {
        let (reply_box, actions) = actions_for(Handoff, "s1", None);
        let spec = ToastSpec {
            session: "s1".into(),
            content: content(Handoff),
            logo: Some(file_url(r"C:\Users\me\.teacode\notify\anthropic.png")),
            image: Some(file_url("C:/w/chart one.png")),
            timestamp: Some("2026-12-08T10:00:00Z".into()),
            reply_box,
            actions,
            sound: true,
        };
        assert_eq!(
            toast_xml(&spec),
            concat!(
                "<toast launch=\"a=open&amp;s=s1\" activationType=\"foreground\" displayTimestamp=\"2026-12-08T10:00:00Z\">",
                "<visual><binding template=\"ToastGeneric\">",
                "<text hint-maxLines=\"1\">Atlas · Research</text>",
                "<text>I&apos;ve finished the market analysis &amp; generated the following files:</text>",
                "<text>📄 report.pdf\n📊 findings.xlsx</text>",
                "<image placement=\"appLogoOverride\" hint-crop=\"circle\" src=\"file:///C:/Users/me/.teacode/notify/anthropic.png\"/>",
                "<image src=\"file:///C:/w/chart%20one.png\"/>",
                "</binding></visual>",
                "<actions>",
                "<input id=\"reply\" type=\"text\" placeHolderContent=\"Reply…\"/>",
                "<action content=\"Reply\" arguments=\"a=reply&amp;s=s1\" activationType=\"background\" hint-inputId=\"reply\"/>",
                "<action content=\"Open\" arguments=\"a=open&amp;s=s1\" activationType=\"foreground\"/>",
                "<action content=\"Mute for 1 hour\" arguments=\"a=mute&amp;s=s1\" activationType=\"background\" placement=\"contextMenu\"/>",
                "</actions>",
                "<audio src=\"ms-winsoundevent:Notification.IM\"/>",
                "</toast>"
            )
        );
    }

    #[test]
    fn question_golden_with_option_buttons() {
        let choice = AskChoice { ask: "ask-1".into(), question: "Which DB?".into(), options: vec!["SQLite".into(), "Postgres".into()] };
        let (reply_box, actions) = actions_for(Question, "@laptop/s2", Some(&choice));
        let spec = ToastSpec {
            session: "@laptop/s2".into(),
            content: NotifyContent {
                kind: Question,
                title: "Atlas".into(),
                body: "Asked: Which DB?".into(),
                file_lines: vec![],

                context: Some("on laptop".into()),
            },
            logo: None,
            image: None,
            timestamp: None,
            reply_box,
            actions,
            sound: false,
        };
        assert_eq!(
            toast_xml(&spec),
            concat!(
                "<toast launch=\"a=open&amp;s=@laptop/s2\" activationType=\"foreground\">",
                "<visual><binding template=\"ToastGeneric\">",
                "<text hint-maxLines=\"1\">Atlas</text>",
                "<text>Asked: Which DB?</text>",
                "<text placement=\"attribution\">on laptop</text>",
                "</binding></visual>",
                "<actions>",
                "<action content=\"SQLite\" arguments=\"a=answer&amp;s=@laptop/s2&amp;k=ask-1&amp;q=Which%20DB%3F&amp;o=SQLite\" activationType=\"background\"/>",
                "<action content=\"Postgres\" arguments=\"a=answer&amp;s=@laptop/s2&amp;k=ask-1&amp;q=Which%20DB%3F&amp;o=Postgres\" activationType=\"background\"/>",
                "<action content=\"Mute for 1 hour\" arguments=\"a=mute&amp;s=@laptop/s2\" activationType=\"background\" placement=\"contextMenu\"/>",
                "</actions>",
                "<audio silent=\"true\"/>",
                "</toast>"
            )
        );
    }

    #[test]
    fn question_without_buttons_offers_answer() {
        let (reply_box, actions) = actions_for(Question, "s", None);
        assert!(!reply_box);
        assert_eq!(actions[0].content, "Answer…");
        assert!(actions[0].foreground);
        let mut c = content(Question);
        c.file_lines.clear();
        c.body = "Asked: Pick (A / B)".into();
        let xml = toast_xml(&ToastSpec { session: "s".into(), content: c, logo: None, image: None, timestamp: None, reply_box, actions, sound: true });
        assert!(xml.contains("<text>Asked: Pick (A / B)</text><text placement") || xml.contains("<text>Asked: Pick (A / B)</text></binding>"), "{xml}");
    }

    #[test]
    fn five_options_leave_no_room_for_mute() {
        let choice = AskChoice { ask: "a".into(), question: "q".into(), options: (1..=5).map(|i| i.to_string()).collect() };
        let (_, actions) = actions_for(Question, "s", Some(&choice));
        assert_eq!(actions.len(), 5);
        assert!(actions.iter().all(|a| !a.context_menu));
        let six = AskChoice { options: (1..=6).map(|i| i.to_string()).collect(), ..choice };
        let (_, actions) = actions_for(Question, "s", Some(&six));
        assert_eq!(actions[0].content, "Answer…");
    }

    #[test]
    fn failure_actions() {
        let (reply_box, actions) = actions_for(Failure, "s", None);
        assert!(!reply_box);
        let names: Vec<&str> = actions.iter().map(|a| a.content.as_str()).collect();
        assert_eq!(names, vec!["Open", "Mute for 1 hour"]);
    }

    #[test]
    fn activation_round_trips() {
        let cases = [
            Activation::Open { session: "@dev/s 1&x=y".into() },
            Activation::Mute { session: "s".into() },
            Activation::Answer { session: "s".into(), ask: "k".into(), question: "Is it ok? a=b&c".into(), option: "Yes, ship it".into() },
        ];
        for c in cases {
            assert_eq!(Activation::decode(&c.encode(), &[]), Some(c.clone()));
        }
        let reply = Activation::Reply { session: "s".into(), text: String::new() }.encode();
        assert_eq!(
            Activation::decode(&reply, &[("reply".into(), "  ship it ".into())]),
            Some(Activation::Reply { session: "s".into(), text: "ship it".into() })
        );
        assert_eq!(Activation::decode(&reply, &[]), Some(Activation::Open { session: "s".into() }));
        assert_eq!(Activation::decode("a=open", &[]), None);
        assert_eq!(Activation::decode("a=nope&s=x", &[]), None);
    }

    #[test]
    fn tags_fit() {
        assert_eq!(tag_for("abc"), "abc");
        let long = "@device-with-a-long-name/".to_string() + &"x".repeat(60);
        let t = tag_for(&long);
        assert!(t.len() <= 64 && t.starts_with("s-"));
        assert_eq!(t, tag_for(&long));
    }

    #[test]
    fn xml_parses() {
        let (reply_box, actions) = actions_for(Handoff, "s<1>", None);
        let mut c = content(Handoff);
        c.title = "\"quoted\" <tag> & \u{1}ctl".into();
        let xml = toast_xml(&ToastSpec { session: "s<1>".into(), content: c, logo: None, image: None, timestamp: None, reply_box, actions, sound: true });
        let doc = roxmltree::Document::parse(&xml).expect("well-formed");
        let title = doc.descendants().find(|n| n.has_tag_name("text")).unwrap().text().unwrap();
        assert_eq!(title, "\"quoted\" <tag> & ctl");
    }
}
