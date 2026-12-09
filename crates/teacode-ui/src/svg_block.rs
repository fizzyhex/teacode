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

/// What [`complete_partial_svg`] made of the markup so far.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PartialSvg {
    /// Well-formed SVG: the complete part of the markup, its open elements closed.
    pub svg: String,
    /// How many elements it has (start tags, the root's included).
    pub elements: usize,
    /// The root had closed: nothing was cut off or added.
    pub complete: bool,
}

/// The longest prefix of the CSS `css` that ends between rules (after a `}` or a top-level `;`).
pub fn complete_css(css: &str) -> &str {
    let b = css.as_bytes();
    let (mut depth, mut quote, mut safe, mut i) = (0usize, 0u8, 0usize, 0usize);
    while i < b.len() {
        let c = b[i];
        if quote != 0 {
            if c == b'\\' {
                i += 1;
            } else if c == quote {
                quote = 0;
            }
        } else if c == b'/' && b.get(i + 1) == Some(&b'*') {
            match css[i + 2..].find("*/") {
                Some(end) => i = i + 2 + end + 1,
                None => break,
            }
        } else if c == b'"' || c == b'\'' {
            quote = c;
        } else if c == b'{' {
            depth += 1;
        } else if c == b'}' {
            depth = depth.saturating_sub(1);
            if depth == 0 {
                safe = i + 1;
            }
        } else if c == b';' && depth == 0 {
            safe = i + 1;
        }
        i += 1;
    }
    &css[..safe]
}

/// Text cut off at the end of the markup, up to its last whole character reference.
fn complete_text(text: &str) -> &str {
    match text.rfind('&') {
        Some(amp) if !text[amp..].contains(|c: char| c == ';' || c.is_whitespace() || c == '<') => &text[..amp],
        _ => text,
    }
}

fn is_name(name: &str) -> bool {
    let mut chars = name.chars();
    chars.next().is_some_and(|c| c.is_ascii_alphabetic() || c == '_')
        && chars.all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | ':' | '-'))
}

/// The SVG an unfinished one would be so far: the trailing tag, attribute, comment or reference
/// that is still being written left off, the text of an unfinished `<style>` cut back to its last
/// whole rule, an unfinished CDATA section ended, and the elements still open closed. `None` until
/// the root's start tag is whole, or when what has come is not well-formed (a stray end tag).
/// Markup that is already complete comes back as it is. The PWA's twin is
/// completePartialSvg in packages/pwa/src/lib/svgBlock.ts.
pub fn complete_partial_svg(code: &str) -> Option<PartialSvg> {
    let root = svg_root_at(code)?;
    let mut out = code[..root].to_string();
    let mut stack: Vec<&str> = Vec::new();
    let in_style = |stack: &Vec<&str>| stack.last().is_some_and(|n| n.eq_ignore_ascii_case("style"));
    let mut elements = 0usize;
    let mut i = root;
    while i < code.len() && !(elements > 0 && stack.is_empty()) {
        let rest = &code[i..];
        let Some(lt) = rest.find('<') else {
            // Text to the end: as far as it has come.
            if !stack.is_empty() {
                out.push_str(complete_text(if in_style(&stack) { complete_css(rest) } else { rest }));
            }
            break;
        };
        if lt > 0 {
            out.push_str(&rest[..lt]);
            i += lt;
            continue;
        }
        let mut n = rest.len().min(9);
        while !rest.is_char_boundary(n) {
            n -= 1;
        }
        let ahead = &rest[..n];
        // Too little of it to tell a comment or CDATA from a tag: wait for more.
        if ahead.len() < 9 && ("<!--".starts_with(ahead) || "<![CDATA[".starts_with(ahead)) {
            break;
        }
        if ahead.starts_with("<!--") {
            let Some(end) = rest[4..].find("-->") else { break };
            let end = 4 + end + 3;
            out.push_str(&rest[..end]);
            i += end;
        } else if ahead == "<![CDATA[" {
            if let Some(end) = rest[9..].find("]]>") {
                let end = 9 + end + 3;
                out.push_str(&rest[..end]);
                i += end;
                continue;
            }
            let body = &rest[9..];
            let body = if in_style(&stack) { complete_css(body) } else { body.strip_suffix("]]").or_else(|| body.strip_suffix(']')).unwrap_or(body) };
            out.push_str("<![CDATA[");
            out.push_str(body);
            out.push_str("]]>");
            break;
        } else if ahead.starts_with("<?") || ahead.starts_with("<!") {
            let close = if ahead.starts_with("<?") { "?>" } else { ">" };
            let Some(end) = rest[2..].find(close) else { break };
            let end = 2 + end + close.len();
            out.push_str(&rest[..end]);
            i += end;
        } else if ahead.starts_with("</") {
            let Some(end) = rest.find('>') else { break };
            let name = rest[2..end].trim();
            if stack.pop() != Some(name) {
                return None;
            }
            out.push_str(&rest[..=end]);
            i += end + 1;
        } else {
            // A start tag: whole once its `>` (outside quotes) has come.
            let Some(end) = tag_end(code, i + 1) else { break };
            let tag = &code[i..=end];
            let name_len = tag[1..].find(|c: char| c.is_whitespace() || c == '/' || c == '>').unwrap_or(tag.len() - 1);
            let name = &tag[1..1 + name_len];
            if !is_name(name) {
                return None;
            }
            elements += 1;
            out.push_str(tag);
            if !tag[..tag.len() - 1].ends_with('/') {
                stack.push(name);
            }
            i = end + 1;
        }
    }
    if elements == 0 {
        return None;
    }
    let complete = stack.is_empty();
    for name in stack.iter().rev() {
        out.push_str("</");
        out.push_str(name);
        out.push('>');
    }
    Some(PartialSvg { svg: out, elements, complete })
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

    // An SVG cut off mid-stream (the same cases as packages/pwa/test/svg-partial.test.ts).

    const OPEN: &str = "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 100 50\">";
    /// A real reply's SVG (session d646fba0), replayed as it streamed.
    const DINNER: &str = include_str!("../../../packages/pwa/test/fixtures/streamed-dinner.svg");

    fn done(code: &str) -> Option<String> {
        complete_partial_svg(code).map(|p| p.svg)
    }

    fn open(rest: &str) -> String {
        format!("{OPEN}{rest}")
    }

    #[test]
    fn partial_nothing_until_the_root_start_tag_is_whole() {
        assert_eq!(done(""), None);
        assert_eq!(done("<sv"), None);
        assert_eq!(done("<svg viewBox=\"0 0 1"), None);
        assert_eq!(done("<?xml version=\"1.0\""), None);
        assert_eq!(done(OPEN), Some(open("</svg>")));
    }

    #[test]
    fn partial_tag_cut_mid_way_is_left_off() {
        assert_eq!(done(&open("<rect x=\"1\"/><circ")), Some(open("<rect x=\"1\"/></svg>")));
        assert_eq!(done(&open("<rect x=\"1\"/><")), Some(open("<rect x=\"1\"/></svg>")));
        assert_eq!(done(&open("<g><rect/></g")), Some(open("<g><rect/></g></svg>")));
        assert_eq!(done(&open("<rect/")), Some(open("</svg>")));
    }

    #[test]
    fn partial_attribute_cut_mid_way_leaves_its_tag_off() {
        assert_eq!(done(&open("<path d=\"M0 0 L10")), Some(open("</svg>")));
        assert_eq!(done(&open("<path d=\"M0 0\" fill=")), Some(open("</svg>")));
        assert_eq!(done(&open("<text title=\"a > b")), Some(open("</svg>")));
        assert_eq!(done(&open("<text title='a > b' x=\"1\">hi</text>")), Some(open("<text title='a > b' x=\"1\">hi</text></svg>")));
    }

    #[test]
    fn partial_text_cut_mid_way_is_kept_without_a_half_reference() {
        assert_eq!(done(&open("<text x=\"1\">Hello wor")), Some(open("<text x=\"1\">Hello wor</text></svg>")));
        assert_eq!(done(&open("<text>fish &amp; chi")), Some(open("<text>fish &amp; chi</text></svg>")));
        assert_eq!(done(&open("<text>fish &am")), Some(open("<text>fish </text></svg>")));
        assert_eq!(done(&open("<text>&#12")), Some(open("<text></text></svg>")));
        assert_eq!(done(&open("<text>café ☕ to")), Some(open("<text>café ☕ to</text></svg>")));
    }

    #[test]
    fn partial_nested_groups_close_innermost_first() {
        let code = open("<g id=\"a\"><g id=\"b\"><rect/><circle r=\"1\"/>");
        assert_eq!(done(&code), Some(format!("{code}</g></g></svg>")));
        assert_eq!(
            done(&open("<g><g><g><path d=\"M1 1\"/></g><g><text>x")),
            Some(open("<g><g><g><path d=\"M1 1\"/></g><g><text>x</text></g></g></g></svg>"))
        );
    }

    #[test]
    fn partial_comments_cdata_and_processing_instructions() {
        assert_eq!(done(&open("<!-- a --><rect/>")), Some(open("<!-- a --><rect/></svg>")));
        assert_eq!(done(&open("<rect/><!-- unfinished <circle/>")), Some(open("<rect/></svg>")));
        assert_eq!(done(&open("<rect/><!-")), Some(open("<rect/></svg>")));
        assert_eq!(done(&open("<rect/><![CDA")), Some(open("<rect/></svg>")));
        assert_eq!(done(&open("<text><![CDATA[a < b")), Some(open("<text><![CDATA[a < b]]></text></svg>")));
        assert_eq!(done(&open("<text><![CDATA[a]]")), Some(open("<text><![CDATA[a]]></text></svg>")));
        assert_eq!(done(&open("<text><![CDATA[a]]></text>")), Some(open("<text><![CDATA[a]]></text></svg>")));
        assert_eq!(done(&open("<?pi x?><rect/><?pi")), Some(open("<?pi x?><rect/></svg>")));
        let prolog = format!("<?xml version=\"1.0\"?>\n<!-- art -->\n<!DOCTYPE svg>\n{OPEN}<rect/>");
        assert_eq!(done(&prolog), Some(format!("{prolog}</svg>")));
    }

    #[test]
    fn partial_style_keeps_whole_rules_only() {
        assert_eq!(done(&open("<style>.a{fill:red}.b{fill:bl")), Some(open("<style>.a{fill:red}</style></svg>")));
        assert_eq!(done(&open("<style>@media (x){.a{fill:red}.b{")), Some(open("<style></style></svg>")));
        assert_eq!(done(&open("<style>.a{content:\"}\"}/* half")), Some(open("<style>.a{content:\"}\"}</style></svg>")));
        assert_eq!(done(&open("<style><![CDATA[.a{fill:red} .b{fill")), Some(open("<style><![CDATA[.a{fill:red}]]></style></svg>")));
        assert_eq!(complete_css("@import url(x.css); .a{"), "@import url(x.css);");
        assert_eq!(complete_css(".a{b:c}"), ".a{b:c}");
    }

    #[test]
    fn partial_whole_markup_comes_back_and_stray_end_tags_fail() {
        let whole = open("<g><rect/></g></svg>");
        assert_eq!(complete_partial_svg(&whole), Some(PartialSvg { svg: whole.clone(), elements: 3, complete: true }));
        assert_eq!(done(&format!("{whole}\n trailing")), Some(whole));
        assert_eq!(complete_partial_svg(&open("<g></rect>")), None);
        let cut = complete_partial_svg(&open("<g><rect/>")).unwrap();
        assert_eq!((cut.elements, cut.complete), (3, false));
    }

    #[test]
    fn partial_real_svg_replayed_in_chunks_draws_at_one_size() {
        assert_eq!(shown_size(DINNER), Some((900.0, 520.0)));
        let root_end = DINNER.find('>').unwrap() + 1;
        let (mut n, mut last_elements, mut drawn) = (1usize, 0usize, 0usize);
        while n <= DINNER.len() {
            if !DINNER.is_char_boundary(n) {
                n += 1;
                continue;
            }
            match complete_partial_svg(&DINNER[..n]) {
                None => assert!(n < root_end, "cut at {n}"),
                Some(p) => {
                    assert!(p.elements >= last_elements);
                    last_elements = p.elements;
                    // Every 9th cut through usvg itself (they are all checked as XML).
                    assert!(roxmltree::Document::parse(&p.svg).is_ok(), "cut at {n}: {}", p.svg);
                    if drawn % 9 == 0 {
                        assert_eq!(shown_size(&p.svg), Some((900.0, 520.0)), "cut at {n}");
                    }
                    drawn += 1;
                }
            }
            n += 1 + n % 7;
        }
        assert!(drawn > 1000);
        let whole = complete_partial_svg(DINNER).unwrap();
        assert!(whole.complete);
        assert_eq!(whole.svg, DINNER.trim_end());
    }
}
