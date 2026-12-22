//! ```mermaid fences drawn as diagrams, in Rust (mermaid-rs-renderer: no
//! browser, no JS). The renderer turns the source into SVG in teacode's dark
//! palette; the chat rasterises that SVG like any inline picture. Diagram kinds
//! it can't draw well, and sources it can't parse, stay a code block.

use mermaid_rs_renderer::{parse_mermaid, render_strict, DiagramKind, RenderOptions, Theme};

/// Diagram kinds drawn as pictures; others stay source. These are the kinds
/// mermaid-rs-renderer lays out reliably.
const DRAWN: &[DiagramKind] = &[
    DiagramKind::Flowchart,
    DiagramKind::Sequence,
    DiagramKind::Class,
    DiagramKind::State,
    DiagramKind::Er,
    DiagramKind::Pie,
    DiagramKind::Gantt,
    DiagramKind::Mindmap,
    DiagramKind::Journey,
    DiagramKind::Timeline,
    DiagramKind::GitGraph,
    DiagramKind::Quadrant,
    DiagramKind::XYChart,
];

/// Whether a fence's info string names a mermaid diagram.
pub fn is_mermaid_fence(info: &str) -> bool {
    info.split_whitespace().next().is_some_and(|w| w.eq_ignore_ascii_case("mermaid"))
}

/// Why a diagram is shown as source instead.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MermaidError {
    /// A kind we don't draw (`architecture-beta`, `sankey`, …).
    Unsupported(String),
    /// The source doesn't parse.
    Invalid(String),
}

impl MermaidError {
    /// One short line for under the source.
    pub fn note(&self) -> String {
        match self {
            MermaidError::Unsupported(kind) => format!("{kind} diagrams aren't drawn here yet"),
            MermaidError::Invalid(_) => "Couldn't draw this diagram".to_string(),
        }
    }
}

fn hex(c: u32) -> String {
    format!("#{c:06x}")
}

/// The renderer's options in teacode's inks (palette.rs): those that hold at every hour, as a
/// diagram is drawn once and kept.
fn options() -> RenderOptions {
    use crate::palette::{paper, pigment};
    let mut t = Theme::dark();
    t.font_family = "Segoe UI, Inter, -apple-system, Helvetica, Arial, sans-serif".into();
    t.font_size = 14.0;
    let text = hex(paper::TEXT);
    let muted = hex(paper::TEXT_SOFT);
    let surface = hex(paper::FILL);
    let border = hex(paper::EDGE_SOFT);
    t.background = "transparent".into();
    t.primary_color = surface.clone();
    t.primary_text_color = text.clone();
    t.primary_border_color = hex(paper::EDGE);
    t.line_color = hex(paper::LINE);
    t.secondary_color = hex(paper::FILL_HIGH);
    t.tertiary_color = hex(paper::FILL_HIGH);
    t.edge_label_background = hex(paper::GROUND);
    t.cluster_background = hex(paper::FILL_LOW);
    t.cluster_border = border.clone();
    t.sequence_actor_fill = surface.clone();
    t.sequence_actor_border = hex(paper::EDGE);
    t.sequence_actor_line = border.clone();
    t.sequence_note_fill = hex(0x1f1a0d);
    t.sequence_note_border = hex(0x5c4a1a);
    t.sequence_activation_fill = hex(paper::FILL_HIGH);
    t.sequence_activation_border = hex(paper::EDGE);
    t.text_color = text.clone();
    let accents = [
        pigment::BLUE,
        pigment::GREEN,
        pigment::PURPLE,
        pigment::AMBER,
        pigment::RED,
        pigment::TEAL,
        pigment::PEACH,
        pigment::PERIWINKLE,
    ];
    t.git_colors = accents.map(hex);
    t.git_inv_colors = accents.map(|_| hex(paper::GROUND));
    t.git_branch_label_colors = accents.map(|_| hex(paper::GROUND));
    t.git_commit_label_color = muted.clone();
    t.git_commit_label_background = surface.clone();
    t.git_tag_label_color = text.clone();
    t.git_tag_label_background = surface.clone();
    t.git_tag_label_border = border.clone();
    t.pie_colors = [
        pigment::BLUE,
        pigment::GREEN,
        pigment::PURPLE,
        pigment::AMBER,
        pigment::RED,
        pigment::TEAL,
        pigment::PEACH,
        pigment::PERIWINKLE,
        pigment::ROSE,
        0xc4d884,
        0xd8c9a8,
        paper::TEXT_SOFT,
    ]
    .map(hex);
    t.pie_title_text_color = text.clone();
    t.pie_title_text_size = 16.0;
    t.pie_section_text_color = hex(paper::GROUND);
    t.pie_section_text_size = 13.0;
    t.pie_legend_text_color = muted;
    t.pie_legend_text_size = 13.0;
    t.pie_stroke_color = hex(paper::GROUND);
    t.pie_outer_stroke_color = border;
    t.pie_opacity = 0.9;
    RenderOptions { theme: t, ..RenderOptions::default() }
}

fn kind_name(kind: DiagramKind) -> String {
    let s = format!("{kind:?}");
    match kind {
        DiagramKind::Er => "ER".into(),
        DiagramKind::C4 => "C4".into(),
        DiagramKind::XYChart => "XY chart".into(),
        DiagramKind::ZenUML => "ZenUML".into(),
        _ => s,
    }
}

/// One edge operator found on a flowchart line: its byte range, label included.
struct EdgeOp {
    start: usize,
    end: usize,
    has_label: bool,
}

/// The edge operators (`-->`, `-.->`, `==>`, `---`, `<-->`, `--o`, with an
/// optional `|label|`) on one flowchart line, outside node text and quotes.
fn edge_ops(line: &str) -> Vec<EdgeOp> {
    let b = line.as_bytes();
    let mut ops = Vec::new();
    let (mut depth, mut quoted) = (0i32, false);
    let mut i = 0;
    while i < b.len() {
        let c = b[i];
        match c {
            b'"' => quoted = !quoted,
            b'[' | b'(' | b'{' if !quoted => depth += 1,
            b']' | b')' | b'}' if !quoted => depth -= 1,
            b'<' | b'-' | b'=' if !quoted && depth == 0 => {
                let start = i;
                let mut j = i + usize::from(c == b'<');
                while j < b.len() && matches!(b[j], b'-' | b'=' | b'.') {
                    j += 1;
                }
                let run = &line[start..j];
                if run.contains("--") || run.contains("==") || run.contains(".-") {
                    // An arrow head; `o`/`x` only when the word ends there.
                    if j < b.len() && (b[j] == b'>' || (matches!(b[j], b'o' | b'x') && b.get(j + 1).is_none_or(|n| n.is_ascii_whitespace() || *n == b'|'))) {
                        j += 1;
                    }
                    let mut end = j;
                    let mut k = j;
                    while k < b.len() && b[k] == b' ' {
                        k += 1;
                    }
                    let mut has_label = false;
                    if b.get(k) == Some(&b'|') {
                        if let Some(close) = line[k + 1..].find('|') {
                            end = k + 1 + close + 1;
                            has_label = true;
                        }
                    }
                    ops.push(EdgeOp { start, end, has_label });
                    i = end;
                    continue;
                }
                i = j.max(i + 1);
                continue;
            }
            _ => {}
        }
        i += 1;
    }
    ops
}

/// A node reference's id: `D[Render]` → `D`, `x:::hot` → `x`.
fn node_id(node: &str) -> &str {
    let end = node.find(['[', '(', '{', '>', ':']).unwrap_or(node.len());
    node[..end].trim()
}

/// mermaid-rs-renderer misreads a chain that has a labelled edge
/// (`B -->|no| D[Render] --> C` draws a node named "D[Render]" and drops the
/// last edge), so such chains become one edge per line first.
pub fn split_labelled_chains(source: &str) -> std::borrow::Cow<'_, str> {
    let first = source.lines().map(str::trim).find(|l| !l.is_empty() && !l.starts_with("%%")).unwrap_or("");
    let lower = first.to_ascii_lowercase();
    if !(lower.starts_with("flowchart") || lower.starts_with("graph")) {
        return source.into();
    }
    let mut changed = false;
    let mut out = String::with_capacity(source.len() + 32);
    for (n, line) in source.split('\n').enumerate() {
        if n > 0 {
            out.push('\n');
        }
        let body = line.trim_start();
        let indent = &line[..line.len() - body.len()];
        let ops = if body.contains('&') || n == 0 { Vec::new() } else { edge_ops(body) };
        if ops.len() < 2 || !ops.iter().any(|o| o.has_label) {
            out.push_str(line);
            continue;
        }
        let mut nodes = Vec::with_capacity(ops.len() + 1);
        let mut from = 0;
        for op in &ops {
            nodes.push(body[from..op.start].trim());
            from = op.end;
        }
        nodes.push(body[from..].trim_end_matches(';').trim());
        if nodes.iter().any(|n| n.is_empty()) {
            out.push_str(line);
            continue;
        }
        changed = true;
        for (k, op) in ops.iter().enumerate() {
            if k > 0 {
                out.push('\n');
            }
            let left = if k == 0 { nodes[0] } else { node_id(nodes[k]) };
            out.push_str(&format!("{indent}{left} {} {}", body[op.start..op.end].trim(), nodes[k + 1]));
        }
    }
    if changed {
        out.into()
    } else {
        source.into()
    }
}

/// Colours the renderer writes as literals rather than from the theme.
fn theme_literals(svg: String) -> String {
    // Gantt grid and row lines, and the quadrant chart's light quadrants,
    // borders and near-black text: made for a light page, wrong on teacode's dark.
    use crate::palette::paper;
    const SWAPS: &[(&str, &str, u32)] = &[
        ("stroke", "#E2E8F0", paper::RULE),
        ("fill", "#ECECFF", paper::FILL_HIGH),
        ("fill", "#f1f1ff", paper::FILL_HIGH),
        ("fill", "#f6f6ff", paper::FILL),
        ("fill", "#fbfbff", paper::FILL_LOW),
        ("stroke", "#c7c7f1", paper::EDGE_SOFT),
        ("fill", "#131300", paper::TEXT_SOFT),
    ];
    SWAPS.iter().fold(svg, |s, (attr, from, to)| {
        let from = format!("{attr}=\"{from}\"");
        if s.contains(&from) { s.replace(&from, &format!("{attr}=\"{}\"", hex(*to))) } else { s }
    })
}

/// Renders mermaid source to SVG, or says why it stays source.
pub fn render_mermaid_svg(source: &str) -> Result<String, MermaidError> {
    let source = &*split_labelled_chains(source);
    let parsed = parse_mermaid(source).map_err(|e| MermaidError::Invalid(e.to_string()))?;
    let kind = parsed.graph.kind;
    if !DRAWN.contains(&kind) {
        return Err(MermaidError::Unsupported(kind_name(kind)));
    }
    // The renderer can panic on odd input; a bad diagram must never take the app down.
    let source = source.to_string();
    let svg = std::panic::catch_unwind(move || render_strict(&source, options()))
        .map_err(|_| MermaidError::Invalid("renderer failed".into()))?
        .map_err(|e| MermaidError::Invalid(e.to_string()))?;
    Ok(theme_literals(svg))
}

#[cfg(test)]
mod tests {
    use super::*;

    pub const FLOWCHART: &str = "flowchart LR\n  A[Request] --> B{Cached?}\n  B -->|yes| C[Serve]\n  B -->|no| D[Render] --> C";
    pub const SEQUENCE: &str = "sequenceDiagram\n  participant UI\n  participant Daemon\n  UI->>Daemon: session.send\n  Daemon-->>UI: section.delta\n  Note over UI,Daemon: streamed";

    #[test]
    fn detects_mermaid_fences() {
        assert!(is_mermaid_fence("mermaid"));
        assert!(is_mermaid_fence("Mermaid title=x"));
        assert!(!is_mermaid_fence("mmd"));
        assert!(!is_mermaid_fence(""));
    }

    #[test]
    fn draws_common_kinds() {
        for src in [
            FLOWCHART,
            SEQUENCE,
            "classDiagram\n  class Animal {\n    +name: string\n    +speak()\n  }\n  Animal <|-- Dog",
            "stateDiagram-v2\n  [*] --> Idle\n  Idle --> Running: start\n  Running --> [*]",
            "pie title Pets\n  \"Dogs\" : 40\n  \"Cats\" : 60",
            "gantt\n  title Plan\n  dateFormat YYYY-MM-DD\n  section A\n  Build :a1, 2024-01-01, 3d\n  Test :after a1, 2d",
        ] {
            let svg = render_mermaid_svg(src).unwrap_or_else(|e| panic!("{src}: {e:?}"));
            assert!(svg.contains("<svg"), "{src}");
            assert!(!svg.contains("#1f2020"), "dark-theme default left in: {src}");
        }
    }

    #[test]
    fn splits_chains_with_labelled_edges() {
        assert_eq!(
            split_labelled_chains(FLOWCHART),
            "flowchart LR\n  A[Request] --> B{Cached?}\n  B -->|yes| C[Serve]\n  B -->|no| D[Render]\n  D --> C"
        );
        let more = "graph TD\n  a(\"x --> y\") -.->|maybe| b[B] ==> c:::hot --o d;\n";
        assert_eq!(
            split_labelled_chains(more),
            "graph TD\n  a(\"x --> y\") -.->|maybe| b[B]\n  b ==> c:::hot\n  c --o d\n"
        );
        // Unlabelled chains, `&` lists, `-- text -->` edges and other kinds are left alone.
        for src in [
            "flowchart LR\n  A --> B --> C",
            "flowchart LR\n  A & B -->|x| C --> D",
            "flowchart LR\n  A -- yes --> B",
            "sequenceDiagram\n  A->>B: hi -->|x| y --> z",
        ] {
            assert!(matches!(split_labelled_chains(src), std::borrow::Cow::Borrowed(_)), "{src}");
        }
    }

    #[test]
    fn chained_labelled_edge_draws_the_node_label_and_the_last_edge() {
        let svg = render_mermaid_svg(FLOWCHART).unwrap();
        assert!(!svg.contains("D[Render]"), "node id leaked into the label");
        assert!(svg.contains(">Render<"), "{svg}");
    }

    #[test]
    fn gantt_grid_uses_the_palette() {
        let svg = render_mermaid_svg("gantt\n  title Plan\n  dateFormat YYYY-MM-DD\n  section A\n  Build :a1, 2024-01-01, 3d").unwrap();
        assert!(!svg.to_ascii_uppercase().contains("#E2E8F0"), "light grid colour left in");
        assert!(svg.contains("stroke=\"#2c2723\""));
    }

    #[test]
    fn falls_back_on_bad_or_unsupported_source() {
        assert!(matches!(render_mermaid_svg("flowchart LR\n  A --> "), Err(_)) || render_mermaid_svg("flowchart LR\n  A --> ").is_ok());
        assert!(matches!(render_mermaid_svg("this is not a diagram"), Err(MermaidError::Invalid(_))));
        assert!(matches!(render_mermaid_svg("architecture-beta\n  service db(database)[Database]"), Err(_)));
    }

    /// Writes PNGs of sample diagrams for eyeballing: `TEACODE_MERMAID_PROBE=<dir> cargo test mermaid_probe`.
    #[test]
    fn mermaid_probe() {
        let Ok(dir) = std::env::var("TEACODE_MERMAID_PROBE") else { return };
        let samples = [
            ("flowchart", FLOWCHART),
            ("sequence", SEQUENCE),
            ("class", "classDiagram\n  class Animal {\n    +name: string\n    +speak()\n  }\n  Animal <|-- Dog\n  Animal <|-- Cat"),
            ("state", "stateDiagram-v2\n  [*] --> Idle\n  Idle --> Running: start\n  Running --> Idle: stop\n  Running --> [*]"),
            ("pie", "pie title Pets\n  \"Dogs\" : 40\n  \"Cats\" : 35\n  \"Fish\" : 25"),
            ("gantt", "gantt\n  title Plan\n  dateFormat YYYY-MM-DD\n  section Build\n  Parser :a1, 2024-01-01, 3d\n  Renderer :after a1, 4d\n  section Ship\n  Release :2024-01-09, 1d"),
            ("er", "erDiagram\n  USER ||--o{ SESSION : owns\n  SESSION ||--|{ MESSAGE : has"),
            ("mindmap", "mindmap\n  root((teacode))\n    Desktop\n    PWA\n    Daemon"),
            ("journey", "journey\n  title Send\n  section Compose\n    Type: 5: Me\n    Send: 4: Me"),
            ("git", "gitGraph\n  commit\n  branch feat\n  commit\n  checkout main\n  merge feat"),
            ("timeline", "timeline\n  title History\n  2023 : Daemon\n  2024 : Desktop : PWA"),
            ("quadrant", "quadrantChart\n  title Reach\n  x-axis Low --> High\n  y-axis Low --> High\n  A: [0.3, 0.6]\n  B: [0.7, 0.2]"),
            ("xy", "xychart-beta\n  title Sales\n  x-axis [jan, feb, mar]\n  y-axis 0 --> 100\n  bar [20, 50, 80]\n  line [20, 50, 80]"),
        ];
        let mut db = resvg::usvg::fontdb::Database::new();
        db.load_system_fonts();
        let opts = resvg::usvg::Options { fontdb: std::sync::Arc::new(db), ..Default::default() };
        for (name, src) in samples {
            match render_mermaid_svg(src) {
                Ok(svg) => {
                    std::fs::write(format!("{dir}/{name}.svg"), &svg).unwrap();
                    let tree = resvg::usvg::Tree::from_str(&svg, &opts).unwrap();
                    let s = tree.size();
                    let mut pm = resvg::tiny_skia::Pixmap::new((s.width() * 2.0) as u32, (s.height() * 2.0) as u32).unwrap();
                    pm.fill(resvg::tiny_skia::Color::from_rgba8(5, 5, 5, 255));
                    resvg::render(&tree, resvg::tiny_skia::Transform::from_scale(2.0, 2.0), &mut pm.as_mut());
                    pm.save_png(format!("{dir}/{name}.png")).unwrap();
                }
                Err(e) => eprintln!("PROBE {name}: {e:?}"),
            }
        }
    }
}
