//! ```svg fences (and ```xml / ```html ones that hold an `<svg>`) drawn as pictures,
//! like ```mermaid ones are drawn as diagrams (app/rich_code.rs). The PWA's
//! counterpart is packages/pwa/src/lib/svgBlock.ts: keep the two in step.
//!
//! The picture is rasterised by usvg/resvg, which runs no script and (see
//! svg_anim::sandboxed_options) opens no file or URL named by an `href`; only
//! embedded `data:` images are drawn. SVG that doesn't parse stays a code block.

use crate::svg_anim::sandboxed_svg_size;

/// The longest side an image is shown at least, in logical pixels. A 24px icon is
/// drawn up to this (it is a vector), so it reads in a block.
pub const MIN_SHOWN_PX: f32 = 96.0;

/// Whether a fence is drawn as an image: the info string's first word is `svg`, or
/// it is `xml` or `html` and the code is an SVG document (an `<svg>` root, after any
/// `<?xml ?>` prolog, comments and doctype).
pub fn is_svg_fence(info: &str, code: &str) -> bool {
    let word = fence_label(info);
    word == "svg" || ((word == "xml" || word == "html") && starts_with_svg(code))
}

/// The fence's language word, lower case (`{.SVG title=x}` is `svg`): the label the block wears.
pub fn fence_label(info: &str) -> String {
    let first = info.trim().trim_start_matches('{').split(|c: char| c.is_whitespace() || c == ',' || c == '}').next().unwrap_or("");
    first.trim_start_matches('.').to_ascii_lowercase()
}

/// Whether `code` begins with an `<svg>` element, past an XML prolog, comments and a doctype.
pub fn starts_with_svg(code: &str) -> bool {
    svg_root_at(code).is_some()
}

/// Where the `<svg` that opens the document is in `code` (a byte offset).
pub fn svg_root_at(code: &str) -> Option<usize> {
    let mut rest = code.trim_start_matches('﻿').trim_start();
    loop {
        let skipped = if let Some(after) = rest.strip_prefix("<?") {
            after.find("?>").map(|i| &after[i + 2..])
        } else if let Some(after) = rest.strip_prefix("<!--") {
            after.find("-->").map(|i| &after[i + 3..])
        } else if rest.get(..9).is_some_and(|w| w.eq_ignore_ascii_case("<!doctype")) {
            doctype_end(rest)
        } else {
            break;
        };
        rest = skipped?.trim_start();
    }
    let open = rest.get(..4).is_some_and(|w| w.eq_ignore_ascii_case("<svg"));
    (open && rest[4..].chars().next().is_some_and(|c| c.is_whitespace() || c == '>' || c == '/')).then(|| code.len() - rest.len())
}

/// The text after a `<!DOCTYPE ...>`, which may hold an `[ ... ]` subset.
fn doctype_end(s: &str) -> Option<&str> {
    let close = s.find('>')?;
    match s.find('[') {
        Some(open) if open < close => {
            let end = s[open..].find("]>")?;
            Some(&s[open + end + 2..])
        }
        _ => Some(&s[close + 1..]),
    }
}

/// The end of the root tag (the offset of its `>`), skipping quoted attribute values.
fn tag_end(code: &str, from: usize) -> Option<usize> {
    let mut quote: Option<char> = None;
    for (i, c) in code[from..].char_indices() {
        match quote {
            Some(q) if c == q => quote = None,
            Some(_) => {}
            None if c == '"' || c == '\'' => quote = Some(c),
            None if c == '>' => return Some(from + i),
            None => {}
        }
    }
    None
}

fn declares(tag: &str, name: &str) -> bool {
    tag.match_indices(name).any(|(i, _)| {
        let before = tag[..i].chars().next_back().is_some_and(char::is_whitespace);
        before && tag[i + name.len()..].trim_start().starts_with('=')
    })
}

/// `code` with the namespaces an SVG file needs but one pasted into a chat often
/// leaves off: `xmlns` on the root (nothing draws without it), and `xmlns:xlink`
/// when `xlink:` is used.
pub fn with_namespaces(code: &str) -> std::borrow::Cow<'_, str> {
    let Some(root) = svg_root_at(code) else { return code.into() };
    let Some(end) = tag_end(code, root + 4) else { return code.into() };
    let tag = &code[root..end];
    let mut add = String::new();
    if !declares(tag, "xmlns") {
        add.push_str(" xmlns=\"http://www.w3.org/2000/svg\"");
    }
    if code.contains("xlink:") && !declares(tag, "xmlns:xlink") {
        add.push_str(" xmlns:xlink=\"http://www.w3.org/1999/xlink\"");
    }
    if add.is_empty() {
        return code.into();
    }
    format!("{}{add}{}", &code[..root + 4], &code[root + 4..]).into()
}

/// The size to show `svg` at (before fitting it to the frame), or `None` when it
/// doesn't parse. Respects its width and height, else its viewBox; small ones are
/// scaled up to [`MIN_SHOWN_PX`] with their aspect kept.
pub fn shown_size(svg: &str) -> Option<(f32, f32)> {
    let (w, h) = sandboxed_svg_size(svg.as_bytes())?;
    let longest = w.max(h);
    let k = if longest < MIN_SHOWN_PX { MIN_SHOWN_PX / longest } else { 1.0 };
    Some((w * k, h * k))
}

#[cfg(test)]
mod tests {
    use super::*;

    const BALL: &str = "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 200 100\"><circle cx=\"50\" cy=\"50\" r=\"40\" fill=\"#c8e04a\"/></svg>";

    #[test]
    fn svg_fences_always_count() {
        assert!(is_svg_fence("svg", "anything"));
        assert!(is_svg_fence("SVG", ""));
        assert!(is_svg_fence("svg title=x", BALL));
        assert!(is_svg_fence("{.svg}", BALL));
        assert!(is_svg_fence(".svg", BALL));
    }

    #[test]
    fn xml_and_html_fences_count_only_when_they_hold_an_svg() {
        for lang in ["xml", "html", "XML", "Html title=x"] {
            assert!(is_svg_fence(lang, BALL), "{lang}");
            assert!(is_svg_fence(lang, &format!("\n  {BALL}\n")), "{lang} padded");
            assert!(is_svg_fence(lang, "<svg>\n</svg>"), "{lang} bare");
            assert!(is_svg_fence(lang, "<svg/>"), "{lang} self-closing");
            assert!(is_svg_fence(lang, "<SVG viewBox=\"0 0 1 1\"></SVG>"), "{lang} upper");
        }
        assert!(!is_svg_fence("xml", "<note><to>x</to></note>"));
        assert!(!is_svg_fence("html", "<div><svg></svg></div>"));
        assert!(!is_svg_fence("html", "<svgfoo></svgfoo>"));
        assert!(!is_svg_fence("html", "<!-- nothing --> text"));
        assert!(!is_svg_fence("xml", ""));
        assert!(!is_svg_fence("rust", BALL));
        assert!(!is_svg_fence("", BALL));
        assert!(!is_svg_fence("svgz", BALL));
    }

    #[test]
    fn a_prolog_comments_and_doctype_may_come_before_the_svg() {
        let prolog = format!("<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n{BALL}");
        assert!(is_svg_fence("xml", &prolog));
        let doctype = "<?xml version=\"1.0\"?>\n<!-- made by hand -->\n<!DOCTYPE svg PUBLIC \"-//W3C//DTD SVG 1.1//EN\" \"http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd\">\n<svg xmlns=\"http://www.w3.org/2000/svg\"/>";
        assert!(is_svg_fence("xml", doctype));
        assert!(is_svg_fence("xml", "<!DOCTYPE svg [ <!ENTITY a \"b\"> ]>\n<svg/>"));
        // A prolog that isn't followed by an svg, or never ends.
        assert!(!is_svg_fence("xml", "<?xml version=\"1.0\"?>\n<feed></feed>"));
        assert!(!is_svg_fence("xml", "<?xml version=\"1.0\""));
        assert!(!is_svg_fence("xml", "<!-- never closed <svg>"));
    }

    #[test]
    fn sizes_come_from_the_svg_and_small_ones_are_scaled_up() {
        assert_eq!(shown_size(BALL), Some((200.0, 100.0)));
        let sized = "<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"300\" height=\"150\" viewBox=\"0 0 30 15\"/>";
        assert_eq!(shown_size(sized), Some((300.0, 150.0)));
        let (w, h) = shown_size("<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 24 12\"/>").unwrap();
        assert!((w - 96.0).abs() < 0.01 && (h - 48.0).abs() < 0.01, "{w}x{h}");
    }

    #[test]
    fn missing_namespaces_are_added_to_the_root() {
        let bare = "<svg viewBox=\"0 0 10 10\"><circle r=\"3\"/></svg>";
        let fixed = with_namespaces(bare);
        assert_eq!(fixed, "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 10 10\"><circle r=\"3\"/></svg>");
        assert!(shown_size(&fixed).is_some());
        // Already there: left alone (borrowed), whatever the quote style and the xml prolog.
        assert!(matches!(with_namespaces(BALL), std::borrow::Cow::Borrowed(_)));
        assert!(matches!(with_namespaces("<?xml version=\"1.0\"?><svg xmlns='http://www.w3.org/2000/svg'/>"), std::borrow::Cow::Borrowed(_)));
        // `xmlns:xlink` is not `xmlns`; and xlink: use needs its declaration.
        let xlink = with_namespaces("<svg xmlns:svg=\"x\" viewBox=\"0 0 4 4\"><use xlink:href=\"#a\"/></svg>");
        assert!(xlink.contains("xmlns=\"http://www.w3.org/2000/svg\"") && xlink.contains("xmlns:xlink=\"http://www.w3.org/1999/xlink\""), "{xlink}");
        // Not an svg: untouched.
        assert!(matches!(with_namespaces("<div/>"), std::borrow::Cow::Borrowed(_)));
    }

    #[test]
    fn invalid_svg_has_no_size_so_it_stays_source() {
        assert_eq!(shown_size("not svg at all"), None);
        assert_eq!(shown_size(""), None);
        assert_eq!(shown_size("<svg xmlns=\"http://www.w3.org/2000/svg\"><circle></svg>"), None);
        assert_eq!(shown_size("<div>hello</div>"), None);
        // No area.
        assert_eq!(shown_size("<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"0\" height=\"0\"/>"), None);
    }
}
