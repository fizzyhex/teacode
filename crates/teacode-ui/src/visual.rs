//! Declarative, context-efficient native GPUI visual cards.
//!
//! Agents emit a compact ```` ```visual ```` JSON block (or point to a sidecar
//! JSON file via `{"file": "./report.visual.json"}`), and `teacode-ui` renders
//! it natively in GPUI using the app's theme tokens — no WebView overhead and
//! no base64 image bloat in the conversation transcript.

use std::path::PathBuf;

use gpui::Rgba;
use serde::Deserialize;

use crate::theme::colors;

const MAX_VISUAL_FILE_BYTES: u64 = 256 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum VisualTone {
    #[default]
    Default,
    Green,
    Blue,
    Amber,
    Purple,
    Red,
    Muted,
}

impl VisualTone {
    pub fn color(self) -> Rgba {
        match self {
            Self::Default => colors::TEXT_PRIMARY(),
            Self::Green => colors::ACCENT_GREEN(),
            Self::Blue => colors::ACCENT_BLUE(),
            Self::Amber => colors::ACCENT_AMBER(),
            Self::Purple => colors::ACCENT_PURPLE(),
            Self::Red => colors::ACCENT_RED(),
            Self::Muted => colors::TEXT_MUTED(),
        }
    }

    pub fn bar_color(self) -> Rgba {
        match self {
            Self::Default => colors::ACCENT_GREEN(),
            other => other.color(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct CompareItem {
    #[serde(default, alias = "title", alias = "name")]
    pub label: String,
    #[serde(default)]
    pub badge: Option<String>,
    #[serde(default)]
    pub accent: bool,
    #[serde(alias = "image", alias = "path", alias = "url")]
    pub src: String,
    #[serde(default)]
    pub caption: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct CompareTab {
    #[serde(alias = "title", alias = "name")]
    pub label: String,
    #[serde(alias = "panels")]
    pub items: Vec<CompareItem>,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct SizeStripItem {
    #[serde(alias = "image", alias = "path", alias = "url")]
    pub src: String,
    #[serde(default, alias = "title", alias = "name")]
    pub label: Option<String>,
    /// Optional square display size in logical pixels (clamped to 12..128).
    #[serde(default)]
    pub size: Option<f32>,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct SizeStrip {
    #[serde(default)]
    pub title: Option<String>,
    pub items: Vec<SizeStripItem>,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct CarouselSlide {
    #[serde(default, alias = "title", alias = "name")]
    pub label: String,
    #[serde(alias = "image", alias = "path", alias = "url")]
    pub src: String,
    #[serde(default)]
    pub caption: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct MetricItem {
    #[serde(alias = "title", alias = "name")]
    pub label: String,
    pub value: String,
    #[serde(default)]
    pub delta: Option<String>,
    #[serde(default)]
    pub tone: VisualTone,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct ChartBar {
    #[serde(alias = "name", alias = "x")]
    pub label: String,
    #[serde(alias = "y")]
    pub value: f64,
    #[serde(default)]
    pub display: Option<String>,
    #[serde(default)]
    pub tone: VisualTone,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(untagged)]
pub enum VisualSpec {
    /// Sidecar file reference: `{"file": "./preview.visual.json"}`.
    File { file: String },
    /// Inline declarative visual card.
    Inline(InlineVisual),
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum InlineVisual {
    /// Side-by-side comparison with optional tab switcher and size strip.
    Compare {
        #[serde(default)]
        title: Option<String>,
        #[serde(default)]
        tabs: Vec<CompareTab>,
        #[serde(default)]
        items: Vec<CompareItem>,
        #[serde(default)]
        strip: Option<SizeStrip>,
    },
    /// Multi-slide image/SVG carousel with prev/next controls and slide pills.
    Carousel {
        #[serde(default)]
        title: Option<String>,
        slides: Vec<CarouselSlide>,
    },
    /// Compact KPI / stat strip.
    Metrics {
        #[serde(default)]
        title: Option<String>,
        items: Vec<MetricItem>,
    },
    /// Native horizontal bar chart.
    Chart {
        #[serde(default)]
        title: Option<String>,
        #[serde(default)]
        unit: Option<String>,
        bars: Vec<ChartBar>,
    },
    /// Structured data table.
    Table {
        #[serde(default)]
        title: Option<String>,
        columns: Vec<String>,
        rows: Vec<Vec<String>>,
    },
}

pub fn parse_visual_spec(raw: &str) -> Result<VisualSpec, serde_json::Error> {
    let val: serde_json::Value = serde_json::from_str(raw.trim())?;
    let normalized = normalize_visual_value(val);
    serde_json::from_value(normalized)
}

/// Normalizes common LLM JSON variations into the canonical `VisualSpec` shape:
/// - Accepts `"type"` as an alias for `"kind"`.
/// - Unwraps nested payloads like `{"type": "chart", "chart": { ... }}`.
/// - Accepts `x` + `series: [{ name?, data: [...] }]` (or `labels` + `values`) for `chart`.
/// - Accepts `items` as an alias for `slides` on `carousel`, `metrics` on `metrics`,
///   and `headers` as an alias for `columns` on `table`.
fn normalize_visual_value(val: serde_json::Value) -> serde_json::Value {
    let serde_json::Value::Object(mut obj) = val else {
        return val;
    };
    if obj.contains_key("file") {
        return serde_json::Value::Object(obj);
    }

    // Determine kind from `kind` or `type`.
    let kind = obj
        .get("kind")
        .or_else(|| obj.get("type"))
        .and_then(|v| v.as_str())
        .map(|s| s.to_ascii_lowercase());

    let Some(kind) = kind else {
        return serde_json::Value::Object(obj);
    };

    // Unwrap nested `{"type": "chart", "chart": { ... }}` if present.
    if let Some(serde_json::Value::Object(inner)) = obj.remove(&kind) {
        let outer_title = obj.remove("title");
        for (k, v) in inner {
            if k != "type" && k != "kind" {
                obj.entry(k).or_insert(v);
            }
        }
        if let Some(t) = outer_title {
            obj.entry("title").or_insert(t);
        }
    }

    obj.insert("kind".into(), serde_json::Value::String(kind.clone()));

    match kind.as_str() {
        "chart" => {
            if !obj.contains_key("bars") {
                let labels: Option<Vec<String>> = obj
                    .get("x")
                    .or_else(|| obj.get("labels"))
                    .and_then(|v| v.as_array())
                    .map(|arr| {
                        arr.iter()
                            .map(|x| match x {
                                serde_json::Value::String(s) => s.clone(),
                                other => other.to_string(),
                            })
                            .collect()
                    });

                let mut unit_hint: Option<String> = None;
                let values: Option<Vec<f64>> = if let Some(series) =
                    obj.get("series").and_then(|v| v.as_array()).and_then(|a| a.first())
                {
                    if let Some(name) = series.get("name").and_then(|v| v.as_str()) {
                        if !name.is_empty() && name.len() <= 8 {
                            unit_hint = Some(name.to_string());
                        }
                    }
                    series
                        .get("data")
                        .and_then(|v| v.as_array())
                        .map(|arr| arr.iter().filter_map(|n| n.as_f64()).collect())
                } else {
                    obj.get("values")
                        .or_else(|| obj.get("data"))
                        .and_then(|v| v.as_array())
                        .map(|arr| arr.iter().filter_map(|n| n.as_f64()).collect())
                };

                if let (Some(xs), Some(ys)) = (labels, values) {
                    let bars: Vec<serde_json::Value> = xs
                        .into_iter()
                        .zip(ys)
                        .map(|(label, value)| serde_json::json!({ "label": label, "value": value }))
                        .collect();
                    obj.insert("bars".into(), serde_json::Value::Array(bars));
                    if !obj.contains_key("unit") {
                        if let Some(u) = unit_hint {
                            obj.insert("unit".into(), serde_json::Value::String(u));
                        }
                    }
                }
            }
        }
        "carousel" => {
            if !obj.contains_key("slides") {
                if let Some(items) = obj.remove("items") {
                    obj.insert("slides".into(), items);
                }
            }
        }
        "metrics" => {
            if !obj.contains_key("items") {
                if let Some(metrics) = obj.remove("metrics") {
                    obj.insert("items".into(), metrics);
                }
            }
        }
        "table" => {
            if !obj.contains_key("columns") {
                if let Some(headers) = obj.remove("headers") {
                    obj.insert("columns".into(), headers);
                }
            }
        }
        _ => {}
    }

    serde_json::Value::Object(obj)
}

/// Parses an inline `visual` spec or resolves a single-hop sidecar `{"file": "..."}` spec.
pub fn resolve_visual_spec<F>(raw: &str, resolve_path: F) -> Option<InlineVisual>
where
    F: Fn(&str) -> Option<PathBuf>,
{
    match parse_visual_spec(raw).ok()? {
        VisualSpec::Inline(v) => Some(v),
        VisualSpec::File { file } => {
            let path = resolve_path(&file)?;
            let meta = std::fs::metadata(&path).ok()?;
            if !meta.is_file() || meta.len() > MAX_VISUAL_FILE_BYTES {
                return None;
            }
            let content = std::fs::read_to_string(&path).ok()?;
            match parse_visual_spec(&content).ok()? {
                VisualSpec::Inline(v) => Some(v),
                VisualSpec::File { .. } => None, // Disallow nested file indirection
            }
        }
    }
}

/// Formats a numeric bar value nicely when no custom `display` string is given.
pub fn format_chart_value(value: f64, unit: Option<&str>) -> String {
    let num = if (value - value.round()).abs() < 1e-6 {
        format!("{}", value.round() as i64)
    } else if value.abs() >= 100.0 {
        format!("{value:.1}")
    } else {
        format!("{value:.2}")
    };
    match unit {
        Some(u) if !u.is_empty() => {
            if u.starts_with('%') || u.len() <= 2 {
                format!("{num}{u}")
            } else {
                format!("{num} {u}")
            }
        }
        _ => num,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_compare_with_tabs_and_strip() {
        let raw = r#"{
            "kind": "compare",
            "title": "Handle resculpt",
            "tabs": [
                {
                    "label": "Dark tile",
                    "items": [
                        { "label": "Before", "badge": "Oval", "src": "./before.png" },
                        { "label": "After", "badge": "Ear-handle", "accent": true, "src": "./after.png" }
                    ]
                }
            ],
            "strip": {
                "title": "Taskbar sizes",
                "items": [{ "src": "./icon-32.png", "size": 32, "label": "32px" }]
            }
        }"#;
        let spec = parse_visual_spec(raw).expect("should parse compare");
        match spec {
            VisualSpec::Inline(InlineVisual::Compare { title, tabs, strip, .. }) => {
                assert_eq!(title.as_deref(), Some("Handle resculpt"));
                assert_eq!(tabs.len(), 1);
                assert_eq!(tabs[0].items.len(), 2);
                assert!(tabs[0].items[1].accent);
                assert_eq!(strip.unwrap().items[0].size, Some(32.0));
            }
            other => panic!("unexpected: {other:?}"),
        }
    }

    #[test]
    fn parses_carousel_metrics_chart_table_and_file_ref() {
        assert!(matches!(
            parse_visual_spec(r#"{"kind":"carousel","slides":[{"label":"One","src":"a.png"}]}"#).unwrap(),
            VisualSpec::Inline(InlineVisual::Carousel { .. })
        ));
        assert!(matches!(
            parse_visual_spec(r#"{"kind":"metrics","items":[{"label":"Tests","value":"61/61","tone":"green"}]}"#).unwrap(),
            VisualSpec::Inline(InlineVisual::Metrics { .. })
        ));
        assert!(matches!(
            parse_visual_spec(r#"{"kind":"chart","unit":"ms","bars":[{"label":"Parse","value":12.5,"tone":"blue"}]}"#).unwrap(),
            VisualSpec::Inline(InlineVisual::Chart { .. })
        ));
        assert!(matches!(
            parse_visual_spec(r#"{"kind":"table","columns":["A","B"],"rows":[["1","2"]]}"#).unwrap(),
            VisualSpec::Inline(InlineVisual::Table { .. })
        ));
        assert!(matches!(
            parse_visual_spec(r#"{"file":"./preview.visual.json"}"#).unwrap(),
            VisualSpec::File { file } if file == "./preview.visual.json"
        ));
    }

    #[test]
    fn formats_chart_values_cleanly() {
        assert_eq!(format_chart_value(12.0, Some("ms")), "12ms");
        assert_eq!(format_chart_value(42.5, Some("%")), "42.50%");
        assert_eq!(format_chart_value(128.4, Some("req/s")), "128.4 req/s");
        assert_eq!(format_chart_value(7.0, None), "7");
    }

    #[test]
    fn normalizes_llm_chart_and_type_aliases() {
        let raw = r#"{
            "type": "chart",
            "chart": {
                "type": "bar",
                "title": "assets/icon file sizes (KB)",
                "x": ["icon-light 1024", "icon 1024", "icon-16"],
                "series": [{ "name": "KB", "data": [978.4, 950.2, 0.9] }]
            }
        }"#;
        let spec = parse_visual_spec(raw).expect("should parse nested chart");
        match spec {
            VisualSpec::Inline(InlineVisual::Chart { title, unit, bars }) => {
                assert_eq!(title.as_deref(), Some("assets/icon file sizes (KB)"));
                assert_eq!(unit.as_deref(), Some("KB"));
                assert_eq!(bars.len(), 3);
                assert_eq!(bars[0].label, "icon-light 1024");
                assert!((bars[0].value - 978.4).abs() < 1e-6);
            }
            other => panic!("unexpected: {other:?}"),
        }
    }
}
