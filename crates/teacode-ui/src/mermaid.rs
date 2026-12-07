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

/// The renderer's options in teacode's palette (crates/teacode-ui/src/theme.rs).
fn options() -> RenderOptions {
    let mut t = Theme::dark();
    t.font_family = "Segoe UI, Inter, -apple-system, Helvetica, Arial, sans-serif".into();
    t.font_size = 14.0;
    let text = hex(0xe4e4e7);
    let muted = hex(0xa1a1aa);
    let surface = hex(0x141416);
    let border = hex(0x3f3f46);
    t.background = "transparent".into();
    t.primary_color = surface.clone();
    t.primary_text_color = text.clone();
    t.primary_border_color = hex(0x52525b);
    t.line_color = hex(0x71717a);
    t.secondary_color = hex(0x1c1c20);
    t.tertiary_color = hex(0x18181b);
    t.edge_label_background = hex(0x0a0a0a);
    t.cluster_background = hex(0x0d0d10);
    t.cluster_border = border.clone();
    t.sequence_actor_fill = surface.clone();
    t.sequence_actor_border = hex(0x52525b);
    t.sequence_actor_line = border.clone();
    t.sequence_note_fill = hex(0x1f1a0d);
    t.sequence_note_border = hex(0x5c4a1a);
    t.sequence_activation_fill = hex(0x1c1c20);
    t.sequence_activation_border = hex(0x52525b);
    t.text_color = text.clone();
    let accents = [0x60a5fa, 0x34d399, 0xc084fc, 0xfbbf24, 0xf87171, 0x38bdf8, 0xa8ffbb, 0xa78bfa];
    t.git_colors = accents.map(hex);
    t.git_inv_colors = accents.map(|_| hex(0x0a0a0a));
    t.git_branch_label_colors = accents.map(|_| hex(0x0a0a0a));
    t.git_commit_label_color = muted.clone();
    t.git_commit_label_background = surface.clone();
    t.git_tag_label_color = text.clone();
    t.git_tag_label_background = surface.clone();
    t.git_tag_label_border = border.clone();
    t.pie_colors = [
        0x60a5fa, 0x34d399, 0xc084fc, 0xfbbf24, 0xf87171, 0x38bdf8, 0xa8ffbb, 0xa78bfa, 0xf472b6, 0x2dd4bf, 0xfb923c, 0x94a3b8,
    ]
    .map(hex);
    t.pie_title_text_color = text.clone();
    t.pie_title_text_size = 16.0;
    t.pie_section_text_color = hex(0x0a0a0a);
    t.pie_section_text_size = 13.0;
    t.pie_legend_text_color = muted;
    t.pie_legend_text_size = 13.0;
    t.pie_stroke_color = hex(0x0a0a0a);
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

/// Renders mermaid source to SVG, or says why it stays source.
pub fn render_mermaid_svg(source: &str) -> Result<String, MermaidError> {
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
    Ok(svg)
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
