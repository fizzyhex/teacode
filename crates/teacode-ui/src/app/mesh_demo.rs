//! Dev-only mock data for `TEACODE_DEMO_MESH=1` so the Mesh UI surfaces
//! (Devices constellation, `/mcp`, remote models, peer sessions, Run-on) can
//! be exercised and screenshotted before the daemon Mesh RPCs land.

use crate::protocol::{
    DaemonIdentity, DaemonSettingsInfo, DeviceRef, McpServerInfo, McpServerStatus, McpToolInfo,
    ModelInfo, OpenAICompatEndpointInfo, PeerInfo, PeerInstallProgress, PeerLinkState, PeerSsh,
    PeerTailscale, PeerTeacode, ReasoningLevel, SessionSummary,
};

pub fn is_demo_mesh() -> bool {
    matches!(
        std::env::var("TEACODE_DEMO_MESH").ok().as_deref(),
        Some("1") | Some("true") | Some("yes")
    )
}

/// Ghost text for the empty composer when the daemon offers none (demo only).
pub const DEMO_PROMPT_SUGGESTION: &str = "Run the tests and fix whatever fails";

/// A Claude Code command catalog for the `/` picker when the daemon has none (demo only).
pub fn demo_agent_commands() -> Vec<crate::protocol::AgentCommand> {
    let c = |name: &str, description: &str, hint: Option<&str>| crate::protocol::AgentCommand {
        name: name.into(),
        description: description.into(),
        argument_hint: hint.map(str::to_string),
    };
    vec![
        c("review", "Review a pull request", Some("[pr-number]")),
        c("init", "Initialize a CLAUDE.md file with codebase documentation", None),
        c("pr-comments", "Get comments from a GitHub pull request", None),
        c("security-review", "Complete a security review of the pending changes", None),
        c("simplify", "Review changed code for reuse and simplification", None),
        c("loop", "Run a prompt on a recurring interval", Some("[interval] <prompt>")),
        c("schedule", "Create or run cloud scheduled tasks", Some("[task]")),
        c("context", "Show current context usage", None),
        c("cost", "Show the total cost and duration of the session", None),
        c("memory", "Edit Claude memory files", None),
    ]
}

pub fn demo_identity() -> DaemonIdentity {
    DaemonIdentity {
        teacode: true,
        version: "0.2.0".into(),
        protocol: 2,
        device_id: "dev-workstation".into(),
        device_name: "workstation".into(),
        os: "win32".into(),
        arch: Some("x64".into()),
        capabilities: vec!["mesh".into(), "mcp".into(), "model-stream".into()],
    }
}

pub fn demo_settings() -> DaemonSettingsInfo {
    DaemonSettingsInfo {
        approvals: false,
        approval_mode: None,
        licensing: None,
        available_to_devices: true,
        endpoints: vec![
            OpenAICompatEndpointInfo {
                id: "ollama-local".into(),
                name: "Ollama (local)".into(),
                base_url: "http://127.0.0.1:11434/v1".into(),
                has_api_key: false,
                autostart: None,
            },
            OpenAICompatEndpointInfo {
                id: "vllm-lab".into(),
                name: "vLLM lab".into(),
                base_url: "http://127.0.0.1:8000/v1".into(),
                has_api_key: true,
                autostart: None,
            },
        ],
        push_idle_minutes: Some(3),
        memory: true,
        memory_dir: None,
        web_search: None,
        magic_images: None,
        open_search_results: Some(true),
        sandbox_tools: None,
        voice: None,
        app_icon: None,
    }
}

pub fn demo_peers() -> Vec<PeerInfo> {
    vec![
        PeerInfo {
            device_id: "dev-lab-box".into(),
            name: "lab-box".into(),
            host_name: Some("XRSimPC".into()),
            os: Some("win32".into()),
            tailscale: Some(PeerTailscale {
                dns_name: "lab-box.tail0000.ts.net".into(),
                ips: vec!["100.74.12.9".into()],
                online: true,
                user: Some("alex@github".into()),
            }),
            teacode: Some(PeerTeacode {
                version: "0.2.0".into(),
                protocol: 2,
                capabilities: vec!["mesh".into(), "mcp".into(), "model-stream".into()],
                url: Some("https://lab-box.tail0000.ts.net".into()),
            }),
            ssh: Some(PeerSsh {
                alias: Some("lab-box".into()),
                host: "lab-box".into(),
                installable: true,
            }),
            state: PeerLinkState::Linked,
            rtt_ms: Some(11.4),
            last_seen: Some("2026-12-07T15:02:00Z".into()),
            same_user: true,
        },
        PeerInfo {
            device_id: "dev-macbook".into(),
            name: "macbook-pro".into(),
            host_name: None,
            os: Some("darwin".into()),
            tailscale: Some(PeerTailscale {
                dns_name: "macbook-pro.tail0000.ts.net".into(),
                ips: vec!["100.74.18.42".into()],
                online: true,
                user: Some("alex@github".into()),
            }),
            teacode: Some(PeerTeacode {
                version: "0.2.0".into(),
                protocol: 2,
                capabilities: vec!["mesh".into(), "mcp".into()],
                url: Some("https://macbook-pro.tail0000.ts.net".into()),
            }),
            ssh: Some(PeerSsh {
                alias: None,
                host: "macbook-pro.tail0000.ts.net".into(),
                installable: false,
            }),
            state: PeerLinkState::Linked,
            rtt_ms: Some(46.0),
            last_seen: Some("2026-12-07T15:01:40Z".into()),
            same_user: true,
        },
        PeerInfo {
            device_id: "ts-gpu-rig".into(),
            name: "gpu-rig".into(),
            host_name: None,
            os: Some("linux".into()),
            tailscale: Some(PeerTailscale {
                dns_name: "gpu-rig.tail0000.ts.net".into(),
                ips: vec!["100.74.31.7".into()],
                online: true,
                user: Some("alex@github".into()),
            }),
            teacode: None,
            ssh: Some(PeerSsh {
                alias: Some("gpu-rig".into()),
                host: "gpu-rig".into(),
                installable: true,
            }),
            state: PeerLinkState::Installable,
            rtt_ms: None,
            last_seen: Some("2026-12-07T15:00:00Z".into()),
            same_user: true,
        },
        PeerInfo {
            device_id: "dev-studio".into(),
            name: "studio-mini".into(),
            host_name: None,
            os: Some("darwin".into()),
            tailscale: Some(PeerTailscale {
                dns_name: "studio-mini.tail0000.ts.net".into(),
                ips: vec!["100.74.40.15".into()],
                online: true,
                user: Some("teammate@github".into()),
            }),
            teacode: Some(PeerTeacode {
                version: "0.2.0".into(),
                protocol: 2,
                capabilities: vec!["mesh".into(), "mcp".into()],
                url: Some("https://studio-mini.tail0000.ts.net".into()),
            }),
            ssh: None,
            state: PeerLinkState::Linkable,
            rtt_ms: None,
            last_seen: Some("2026-12-07T14:59:00Z".into()),
            same_user: false,
        },
        PeerInfo {
            device_id: "dev-build-box".into(),
            name: "build-box".into(),
            host_name: None,
            os: Some("linux".into()),
            tailscale: Some(PeerTailscale {
                dns_name: "build-box.tail0000.ts.net".into(),
                ips: vec!["100.74.51.3".into()],
                online: true,
                user: Some("alex@github".into()),
            }),
            teacode: Some(PeerTeacode {
                version: "0.1.0".into(),
                protocol: 1,
                capabilities: vec![],
                url: Some("https://build-box.tail0000.ts.net".into()),
            }),
            ssh: Some(PeerSsh {
                alias: Some("build-box".into()),
                host: "build-box".into(),
                installable: true,
            }),
            state: PeerLinkState::Incompatible,
            rtt_ms: None,
            last_seen: Some("2026-12-07T14:55:00Z".into()),
            same_user: true,
        },
        PeerInfo {
            device_id: "dev-laptop".into(),
            name: "dev-laptop".into(),
            host_name: None,
            os: Some("linux".into()),
            tailscale: Some(PeerTailscale {
                dns_name: "dev-laptop.tail0000.ts.net".into(),
                ips: vec!["100.74.99.2".into()],
                online: false,
                user: Some("alex@github".into()),
            }),
            teacode: Some(PeerTeacode {
                version: "0.2.0".into(),
                protocol: 2,
                capabilities: vec!["mesh".into()],
                url: None,
            }),
            ssh: None,
            state: PeerLinkState::Offline,
            rtt_ms: None,
            last_seen: Some("2026-12-07T11:20:00Z".into()),
            same_user: true,
        },
    ]
}

pub fn demo_remote_models() -> Vec<ModelInfo> {
    let coi_sim = DeviceRef {
        id: "dev-lab-box".into(),
        name: "lab-box".into(),
    };
    let macbook = DeviceRef {
        id: "dev-macbook".into(),
        name: "macbook-pro".into(),
    };
    vec![
        ModelInfo {
            id: "mistral-nano".into(),
            provider: "remote:dev-lab-box:mistral-nano".into(),
            transport: "remote".into(),
            display_name: "Mistral Nano".into(),
            agent_alias: "Nano".into(),
            context_window: 131_072,
            max_output_tokens: Some(32_768),
            supports_reasoning: true,
            default_reasoning: ReasoningLevel::High,
            supported_reasoning_levels: vec![ReasoningLevel::Low, ReasoningLevel::High, ReasoningLevel::Xhigh],
            supports_prompt_cache: true,
            input_modalities: vec![],
            usage_limits: None,
            role: None,
            placeholder: false,
            description: None,
            provider_label: Some("Mistral Nano".into()),
            device: Some(coi_sim.clone()),
            runs_on: Some("remote-stream".into()),
            nickname: None,
            stock: false,
            prose: false,
            behaviors: Vec::new(),
            is_default: false,
            adapters: vec![crate::protocol::ModelAdapter { name: "Mistral-Nano-OpenUncensored".into(), label: "OpenUncensored".into() }],
            server_state: Some("stopped".into()),
        },
        ModelInfo {
            id: "teapilot/hf.co-mradermacher-qwen3.5-9b-heretic-gguf:Q4_K_M".into(),
            provider: "remote:dev-lab-box:ollama".into(),
            transport: "remote".into(),
            display_name: "Qwen 3.5 9B Heretic".into(),
            agent_alias: "Qwen9B".into(),
            context_window: 131_072,
            max_output_tokens: Some(8192),
            supports_reasoning: true,
            default_reasoning: ReasoningLevel::Medium,
            supported_reasoning_levels: vec![
                ReasoningLevel::None,
                ReasoningLevel::Low,
                ReasoningLevel::Medium,
                ReasoningLevel::High,
            ],
            supports_prompt_cache: false,
            input_modalities: vec![],
            usage_limits: None,
            role: None,
            placeholder: false,
            description: Some("Ollama on lab-box".into()),
            provider_label: Some("Ollama".into()),
            device: Some(coi_sim.clone()),
            runs_on: Some("remote-stream".into()),
            nickname: None,
            stock: false,
            prose: false,
            behaviors: Vec::new(),
            is_default: false,
            adapters: Vec::new(),
            server_state: None,
        },
        ModelInfo {
            id: "hf.co/mradermacher/Qwen3.8-27B-heretic-ara-GGUF:Q4_K_M".into(),
            provider: "remote:dev-lab-box:ollama".into(),
            transport: "remote".into(),
            display_name: "Qwen 3.8 27B Heretic".into(),
            agent_alias: "Qwen27B".into(),
            context_window: 131_072,
            max_output_tokens: Some(16384),
            supports_reasoning: true,
            default_reasoning: ReasoningLevel::High,
            supported_reasoning_levels: vec![
                ReasoningLevel::Low,
                ReasoningLevel::Medium,
                ReasoningLevel::High,
            ],
            supports_prompt_cache: false,
            input_modalities: vec![],
            usage_limits: None,
            role: None,
            placeholder: false,
            description: Some("Ollama on lab-box".into()),
            provider_label: Some("Ollama".into()),
            device: Some(coi_sim.clone()),
            runs_on: Some("remote-stream".into()),
            nickname: None,
            stock: false,
            prose: false,
            behaviors: Vec::new(),
            is_default: false,
            adapters: Vec::new(),
            server_state: None,
        },
        ModelInfo {
            id: "codex-1".into(),
            provider: "remote:dev-macbook:codex-app-server".into(),
            transport: "remote".into(),
            display_name: "Codex".into(),
            agent_alias: "Codex@macbook".into(),
            context_window: 192_000,
            max_output_tokens: Some(16384),
            supports_reasoning: true,
            default_reasoning: ReasoningLevel::Medium,
            supported_reasoning_levels: vec![
                ReasoningLevel::Low,
                ReasoningLevel::Medium,
                ReasoningLevel::High,
            ],
            supports_prompt_cache: true,
            input_modalities: vec![],
            usage_limits: None,
            role: None,
            placeholder: false,
            description: None,
            provider_label: None,
            device: Some(macbook),
            runs_on: Some("remote-session".into()),
            nickname: None,
            stock: false,
            prose: false,
            behaviors: Vec::new(),
            is_default: false,
            adapters: Vec::new(),
            server_state: None,
        },
    ]
    .into_iter()
    .chain(demo_peer_agent_models())
    .collect()
}

/// A vendor agent on a peer that exposes many models (OpenCode lists ~60,
/// Claude Code ~15): the picker should show one row per agent per device.
fn demo_agent_models(device: &DeviceRef, provider: &str, alias: &str, ids: &[&str]) -> Vec<ModelInfo> {
    ids.iter()
        .map(|id| ModelInfo {
            id: (*id).into(),
            provider: format!("remote:{}:{provider}", device.id),
            transport: "remote".into(),
            display_name: (*id).into(),
            agent_alias: alias.into(),
            context_window: 200_000,
            max_output_tokens: Some(16384),
            supports_reasoning: false,
            default_reasoning: ReasoningLevel::None,
            supported_reasoning_levels: vec![],
            supports_prompt_cache: true,
            input_modalities: vec![],
            usage_limits: None,
            role: None,
            placeholder: false,
            description: None,
            provider_label: None,
            device: Some(device.clone()),
            runs_on: Some("remote-session".into()),
            nickname: None,
            stock: false,
            prose: false,
            behaviors: Vec::new(),
            is_default: false,
            adapters: Vec::new(),
            server_state: None,
        })
        .collect()
}

pub fn demo_peer_agent_models() -> Vec<ModelInfo> {
    let coi_sim = DeviceRef { id: "dev-lab-box".into(), name: "lab-box".into() };
    let mut opencode: Vec<String> = vec!["default".into()];
    for vendor in ["anthropic", "openai", "google", "openrouter", "groq", "deepseek"] {
        for n in 1..=10 {
            opencode.push(format!("{vendor}/model-{n:02}"));
        }
    }
    let opencode: Vec<&str> = opencode.iter().map(|s| s.as_str()).take(60).collect();
    let mut out = demo_agent_models(&coi_sim, "opencode", "OpenCode@lab-box", &opencode);
    out.extend(demo_agent_models(
        &coi_sim,
        "claude-code",
        "Claude@lab-box",
        &[
            "default", "opus", "opus[1m]", "sonnet", "sonnet[1m]", "haiku", "claude-opus-4-5",
            "claude-opus-4-1", "claude-sonnet-4-5", "claude-sonnet-4", "claude-haiku-4-5",
            "claude-3-7-sonnet", "claude-3-5-haiku", "opusplan", "claude-opus-4",
        ],
    ));
    out
}

pub fn demo_peer_sessions() -> Vec<SessionSummary> {
    vec![
        SessionSummary {
            id: "@dev-lab-box/sim-bench-01".into(),
            title: "Benchmark Qwen3.8 27B on CUDA".into(),
            cwd: Some("C:\\Projects\\lab-box".into()),
            pending_cwd: None,
            cwd_auto: false,
            created_at: "2026-12-07T14:20:00Z".into(),
            updated_at: "2026-12-07T15:01:00Z".into(),
            pinned_sections: vec![],
            active_agents: vec![],
            delegate_unlocked: false,
            running_tools: 1,
            running_subagents: 0,
            active_turn: true,
            cache_stats: None,
            agents: vec![],
            pending_approvals: 0,
            approval_mode: None,
            pending_asks: 0,
            scheduled_count: 0,
            has_error: false,
            shared: false,
            device: Some(DeviceRef {
                id: "dev-lab-box".into(),
                name: "lab-box".into(),
            }),
            offline: false,
            adapters: Default::default(),
        },
        SessionSummary {
            id: "@dev-macbook/ios-build-04".into(),
            title: "SwiftUI layout pass".into(),
            cwd: Some("/Users/alex/code/mobile".into()),
            pending_cwd: None,
            cwd_auto: false,
            created_at: "2026-12-07T13:10:00Z".into(),
            updated_at: "2026-12-07T14:42:00Z".into(),
            pinned_sections: vec![],
            active_agents: vec![],
            delegate_unlocked: false,
            running_tools: 0,
            running_subagents: 0,
            active_turn: false,
            cache_stats: None,
            agents: vec![],
            pending_approvals: 0,
            approval_mode: None,
            pending_asks: 0,
            scheduled_count: 0,
            has_error: true,
            shared: false,
            device: Some(DeviceRef {
                id: "dev-macbook".into(),
                name: "macbook-pro".into(),
            }),
            offline: false,
            adapters: Default::default(),
        },
        SessionSummary {
            id: "@dev-laptop/kernel-trace".into(),
            title: "eBPF trace cleanup".into(),
            cwd: Some("/home/alex/trace".into()),
            pending_cwd: None,
            cwd_auto: false,
            created_at: "2026-12-07T09:00:00Z".into(),
            updated_at: "2026-12-07T11:20:00Z".into(),
            pinned_sections: vec![],
            active_agents: vec![],
            delegate_unlocked: false,
            running_tools: 0,
            running_subagents: 0,
            active_turn: false,
            cache_stats: None,
            agents: vec![],
            pending_approvals: 0,
            approval_mode: None,
            pending_asks: 0,
            scheduled_count: 0,
            has_error: false,
            shared: false,
            device: Some(DeviceRef {
                id: "dev-laptop".into(),
                name: "dev-laptop".into(),
            }),
            offline: true,
            adapters: Default::default(),
        },
    ]
}

pub fn demo_mcp_servers(local_id: &str, local_name: &str) -> Vec<McpServerInfo> {
    let local = DeviceRef {
        id: local_id.to_string(),
        name: local_name.to_string(),
    };
    let coi_sim = DeviceRef {
        id: "dev-lab-box".into(),
        name: "lab-box".into(),
    };
    let macbook = DeviceRef {
        id: "dev-macbook".into(),
        name: "macbook-pro".into(),
    };
    vec![
        McpServerInfo {
            id: "claude:github".into(),
            name: "github".into(),
            device: local.clone(),
            source: "claude".into(),
            project_path: None,
            transport: "stdio".into(),
            command: Some("npx".into()),
            args: Some(vec!["-y".into(), "@modelcontextprotocol/server-github".into()]),
            env_keys: Some(vec!["GITHUB_TOKEN".into()]),
            url: None,
            header_keys: None,
            enabled: true,
            status: McpServerStatus::Ready,
            error: None,
            tools: vec![
                McpToolInfo {
                    name: "list_pull_requests".into(),
                    description: Some("List open pull requests for a repository".into()),
                    input_schema: None,
                },
                McpToolInfo {
                    name: "create_issue".into(),
                    description: Some("Create a new GitHub issue".into()),
                    input_schema: None,
                },
                McpToolInfo {
                    name: "get_file_contents".into(),
                    description: Some("Read a file from a GitHub repository".into()),
                    input_schema: None,
                },
            ],
        },
        McpServerInfo {
            id: "teacode:postgres".into(),
            name: "postgres".into(),
            device: local.clone(),
            source: "teacode".into(),
            project_path: None,
            transport: "stdio".into(),
            command: Some("uvx".into()),
            args: Some(vec!["mcp-server-postgres".into()]),
            env_keys: None,
            url: None,
            header_keys: None,
            enabled: true,
            status: McpServerStatus::Ready,
            error: None,
            tools: vec![
                McpToolInfo {
                    name: "query".into(),
                    description: Some("Execute a read-only SQL query".into()),
                    input_schema: None,
                },
                McpToolInfo {
                    name: "list_tables".into(),
                    description: Some("Inspect schema tables and columns".into()),
                    input_schema: None,
                },
            ],
        },
        McpServerInfo {
            id: "project:linear".into(),
            name: "linear".into(),
            device: local,
            source: "project".into(),
            project_path: Some("C:\\Users\\alex\\projects\\teacode\\mesh-ui".into()),
            transport: "http".into(),
            command: None,
            args: None,
            env_keys: None,
            url: Some("https://mcp.linear.app/sse".into()),
            header_keys: Some(vec!["Authorization".into()]),
            enabled: true,
            status: McpServerStatus::Error,
            error: Some("401 Unauthorized — refresh Linear API token".into()),
            tools: vec![],
        },
        McpServerInfo {
            id: "claude:blender".into(),
            name: "blender".into(),
            device: coi_sim.clone(),
            source: "claude".into(),
            project_path: None,
            transport: "stdio".into(),
            command: Some("uvx".into()),
            args: Some(vec!["blender-mcp".into()]),
            env_keys: None,
            url: None,
            header_keys: None,
            enabled: true,
            status: McpServerStatus::Ready,
            error: None,
            tools: vec![
                McpToolInfo {
                    name: "get_scene_info".into(),
                    description: Some("Inspect objects and cameras in the active Blender scene".into()),
                    input_schema: None,
                },
                McpToolInfo {
                    name: "execute_blender_code".into(),
                    description: Some("Run Python inside the connected Blender instance".into()),
                    input_schema: None,
                },
                McpToolInfo {
                    name: "render_viewport".into(),
                    description: Some("Capture a viewport preview PNG".into()),
                    input_schema: None,
                },
            ],
        },
        McpServerInfo {
            id: "codex:cuda-prof".into(),
            name: "cuda-prof".into(),
            device: coi_sim,
            source: "codex".into(),
            project_path: None,
            transport: "stdio".into(),
            command: Some("nsys-mcp".into()),
            args: None,
            env_keys: None,
            url: None,
            header_keys: None,
            enabled: false,
            status: McpServerStatus::Disabled,
            error: None,
            tools: vec![McpToolInfo {
                name: "profile_kernel".into(),
                description: Some("Profile a CUDA kernel with Nsight Systems".into()),
                input_schema: None,
            }],
        },
        McpServerInfo {
            id: "claude-project:xcode".into(),
            name: "xcode".into(),
            device: macbook,
            source: "claude-project".into(),
            project_path: Some("/Users/alex/code/mobile".into()),
            transport: "stdio".into(),
            command: Some("xcrun".into()),
            args: Some(vec!["mcp-bridge".into()]),
            env_keys: None,
            url: None,
            header_keys: None,
            enabled: true,
            status: McpServerStatus::Ready,
            error: None,
            tools: vec![
                McpToolInfo {
                    name: "build_scheme".into(),
                    description: Some("Build an Xcode scheme for simulator".into()),
                    input_schema: None,
                },
                McpToolInfo {
                    name: "run_tests".into(),
                    description: Some("Run XCTest suite".into()),
                    input_schema: None,
                },
            ],
        },
    ]
}

pub fn demo_install_sequence(target: &str) -> Vec<PeerInstallProgress> {
    let t = target.to_string();
    vec![
        PeerInstallProgress {
            target: t.clone(),
            step: "connect".into(),
            status: "done".into(),
            message: Some(format!("SSH connected to {target}")),
        },
        PeerInstallProgress {
            target: t.clone(),
            step: "detect".into(),
            status: "done".into(),
            message: Some("linux x64 (systemd)".into()),
        },
        PeerInstallProgress {
            target: t.clone(),
            step: "build".into(),
            status: "done".into(),
            message: Some("Using cached teacode-daemon-linux-x64".into()),
        },
        PeerInstallProgress {
            target: t.clone(),
            step: "upload".into(),
            status: "done".into(),
            message: Some("Copied binary to ~/.local/share/teacode/".into()),
        },
        PeerInstallProgress {
            target: t.clone(),
            step: "configure".into(),
            status: "done".into(),
            message: Some("Minted peer token and linked".into()),
        },
        PeerInstallProgress {
            target: t.clone(),
            step: "autostart".into(),
            status: "done".into(),
            message: Some("Enabled systemd --user unit".into()),
        },
        PeerInstallProgress {
            target: t.clone(),
            step: "start".into(),
            status: "done".into(),
            message: Some("Daemon listening".into()),
        },
        PeerInstallProgress {
            target: t.clone(),
            step: "serve".into(),
            status: "done".into(),
            message: Some("Tailscale serve active".into()),
        },
        PeerInstallProgress {
            target: t.clone(),
            step: "link".into(),
            status: "done".into(),
            message: Some("Peer link verified (18 ms)".into()),
        },
        PeerInstallProgress {
            target: t,
            step: "done".into(),
            status: "done".into(),
            message: Some("Ready".into()),
        },
    ]
}

/// A linked demo device's settings, as `peer.settings.get` would bring them (secrets as has-flags only).
pub fn demo_remote_settings(device_id: &str) -> Option<DaemonSettingsInfo> {
    use crate::protocol::{MagicImagesInfo, WebSearchSettingsInfo};
    let base = DaemonSettingsInfo { endpoints: Vec::new(), memory_dir: None, app_icon: None, ..demo_settings() };
    match device_id {
        "dev-lab-box" => Some(DaemonSettingsInfo {
            endpoints: vec![OpenAICompatEndpointInfo {
                id: "strata".into(),
                name: "Strata (GPU)".into(),
                base_url: "http://127.0.0.1:8080/v1".into(),
                has_api_key: true,
                autostart: None,
            }],
            memory: true,
            web_search: Some(WebSearchSettingsInfo {
                backend: Some("searxng".into()),
                searxng_url: Some("http://127.0.0.1:8888".into()),
                peer_id: None,
                share_searxng: Some(true),
            }),
            magic_images: Some(MagicImagesInfo {
                enabled: true,
                has_key: true,
                verified: true,
                licence: "commercial".into(),
                hide_sensitive: true,
            }),
            ..base
        }),
        "dev-macbook" => Some(DaemonSettingsInfo {
            memory: false,
            web_search: Some(WebSearchSettingsInfo { backend: Some("auto".into()), ..Default::default() }),
            magic_images: Some(MagicImagesInfo::default()),
            ..base
        }),
        _ => None,
    }
}
