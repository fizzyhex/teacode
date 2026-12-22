// Dev-only mock data for `?demoMesh=1` in the PWA so Mesh surfaces (Devices
// constellation, /mcp, remote models, peer sessions, Run-on) can be tested and
// screenshotted before the daemon Mesh RPCs land.

import type {
  AgentCommand,
  DaemonIdentity,
  DaemonSettingsInfo,
  DeviceInfo,
  DeviceRef,
  McpServerInfo,
  ModelInfo,
  PeerInfo,
  PeerInstallProgress,
  SessionDetail,
  SessionSummary,
} from "./protocol.ts";

export function isDemoMesh(): boolean {
  if (typeof window === "undefined") return false;
  const params = new URLSearchParams(window.location.search);
  const v = params.get("demoMesh");
  return v === "1" || v === "true";
}

export const DEMO_IDENTITY: DaemonIdentity = {
  teacode: true,
  version: "0.2.0",
  protocol: 2,
  deviceId: "dev-workstation",
  deviceName: "workstation",
  os: "win32",
  arch: "x64",
  capabilities: ["mesh", "mcp", "model-stream"],
};

export const DEMO_SETTINGS: DaemonSettingsInfo = {
  approvals: false,
  licensing: null,
  availableToDevices: true,
  endpoints: [
    {
      id: "ollama-local",
      name: "Ollama (local)",
      baseUrl: "http://127.0.0.1:11434/v1",
      hasApiKey: false,
    },
    {
      id: "vllm-lab",
      name: "vLLM lab",
      baseUrl: "http://127.0.0.1:8000/v1",
      hasApiKey: true,
    },
  ],
};

export const DEMO_PAIRED_DEVICES: DeviceInfo[] = [
  {
    id: "dev-iphone",
    name: "iPhone 16 Pro",
    kind: "phone",
    createdAt: "2026-12-01T10:00:00Z",
    lastSeenAt: "2026-12-07T15:02:00Z",
    online: true,
  },
];

/** Linked demo devices' settings, as `peer.settings.get` would bring them (secrets as has-flags only). */
export const DEMO_REMOTE_SETTINGS: Record<string, DaemonSettingsInfo> = {
  "dev-lab-box": {
    approvals: false,
    licensing: null,
    availableToDevices: true,
    endpoints: [{ id: "strata", name: "Strata (GPU)", baseUrl: "http://127.0.0.1:8080/v1", hasApiKey: true }],
    memory: true,
    webSearch: { backend: "searxng", searxngUrl: "http://127.0.0.1:8888", shareSearxng: true },
    magicImages: { enabled: true, hasKey: true, verified: true, licence: "commercial", hideSensitive: true },
  },
  "dev-macbook": {
    approvals: false,
    licensing: null,
    availableToDevices: true,
    endpoints: [],
    memory: false,
    webSearch: { backend: "auto" },
    magicImages: { enabled: false, hasKey: false, verified: false, licence: "any", hideSensitive: true },
  },
};

export const DEMO_PEERS: PeerInfo[] = [
  {
    deviceId: "dev-lab-box",
    name: "lab-box",
    os: "win32",
    tailscale: {
      dnsName: "lab-box.tail0000.ts.net",
      ips: ["100.74.12.9"],
      online: true,
      user: "alex@github",
    },
    teacode: {
      version: "0.2.0",
      protocol: 2,
      capabilities: ["mesh", "mcp", "model-stream"],
      url: "https://lab-box.tail0000.ts.net",
    },
    ssh: {
      alias: "lab-box",
      host: "lab-box",
      installable: true,
    },
    hostName: "XRSimPC",
    state: "linked",
    rttMs: 11.4,
    lastSeen: "2026-12-07T15:02:00Z",
    sameUser: true,
  },
  {
    deviceId: "dev-macbook",
    name: "macbook-pro",
    os: "darwin",
    tailscale: {
      dnsName: "macbook-pro.tail0000.ts.net",
      ips: ["100.74.18.42"],
      online: true,
      user: "alex@github",
    },
    teacode: {
      version: "0.2.0",
      protocol: 2,
      capabilities: ["mesh", "mcp"],
      url: "https://macbook-pro.tail0000.ts.net",
    },
    ssh: {
      host: "macbook-pro.tail0000.ts.net",
      installable: false,
    },
    state: "linked",
    rttMs: 46,
    lastSeen: "2026-12-07T15:01:40Z",
    sameUser: true,
  },
  {
    deviceId: "ts-gpu-rig",
    name: "gpu-rig",
    os: "linux",
    tailscale: {
      dnsName: "gpu-rig.tail0000.ts.net",
      ips: ["100.74.31.7"],
      online: true,
      user: "alex@github",
    },
    teacode: null,
    ssh: {
      alias: "gpu-rig",
      host: "gpu-rig",
      installable: true,
    },
    state: "installable",
    lastSeen: "2026-12-07T15:00:00Z",
    sameUser: true,
  },
  {
    deviceId: "dev-studio",
    name: "studio-mini",
    os: "darwin",
    tailscale: {
      dnsName: "studio-mini.tail0000.ts.net",
      ips: ["100.74.40.15"],
      online: true,
      user: "teammate@github",
    },
    teacode: {
      version: "0.2.0",
      protocol: 2,
      capabilities: ["mesh", "mcp"],
      url: "https://studio-mini.tail0000.ts.net",
    },
    ssh: null,
    state: "linkable",
    lastSeen: "2026-12-07T14:59:00Z",
    sameUser: false,
  },
  {
    deviceId: "dev-build-box",
    name: "build-box",
    os: "linux",
    tailscale: {
      dnsName: "build-box.tail0000.ts.net",
      ips: ["100.74.51.3"],
      online: true,
      user: "alex@github",
    },
    teacode: {
      version: "0.1.0",
      protocol: 1,
      capabilities: [],
      url: "https://build-box.tail0000.ts.net",
    },
    ssh: {
      alias: "build-box",
      host: "build-box",
      installable: true,
    },
    state: "incompatible",
    lastSeen: "2026-12-07T14:55:00Z",
    sameUser: true,
  },
  {
    deviceId: "dev-laptop",
    name: "dev-laptop",
    os: "linux",
    tailscale: {
      dnsName: "dev-laptop.tail0000.ts.net",
      ips: ["100.74.99.2"],
      online: false,
      user: "alex@github",
    },
    teacode: {
      version: "0.2.0",
      protocol: 2,
      capabilities: ["mesh"],
    },
    ssh: null,
    state: "offline",
    lastSeen: "2026-12-07T11:20:00Z",
    sameUser: true,
  },
];

const COI_SIM_REF: DeviceRef = { id: "dev-lab-box", name: "lab-box" };
const MACBOOK_REF: DeviceRef = { id: "dev-macbook", name: "macbook-pro" };
const LOCAL_REF: DeviceRef = { id: "dev-workstation", name: "workstation" };

/** Vendor-agent model lists the way a real peer reports them: one row per model, all on one agent. */
function demoAgentModels(
  provider: string,
  alias: string,
  ids: string[],
  device: DeviceRef | undefined,
  name: (id: string) => string,
): ModelInfo[] {
  return ids.map((id) => ({
    id,
    provider,
    transport: device ? "remote" : provider === "claude-code" ? "claude-code" : "acp",
    displayName: name(id),
    agentAlias: alias,
    contextWindow: 200_000,
    maxOutputTokens: 16_384,
    supportsReasoning: false,
    defaultReasoning: "medium" as const,
    supportsPromptCache: true,
    ...(device ? { device, runsOn: "remote-session" as const } : { runsOn: "local" as const }),
  }));
}

const OPENCODE_IDS = [
  "default",
  ...["anthropic", "openai", "google", "openrouter", "groq", "deepseek", "mistral", "xai", "qwen", "moonshot"].flatMap(
    (vendor) => ["large", "medium", "small", "mini", "reasoning", "coder"].map((size) => `${vendor}/${size}`),
  ),
].slice(0, 60);

const CLAUDE_CODE_IDS = [
  "default",
  "opus",
  "sonnet",
  "haiku",
  "opus[1m]",
  "sonnet[1m]",
  "claude-opus-4-5",
  "claude-opus-4-1",
  "claude-opus-4",
  "claude-sonnet-4-5",
  "claude-sonnet-4",
  "claude-sonnet-3-7",
  "claude-haiku-4-5",
  "claude-haiku-3-5",
  "opusplan",
];

const titleCase = (id: string) =>
  id === "default"
    ? "Default"
    : id
        .split(/[/-]/)
        .map((w) => (w ? w[0]!.toUpperCase() + w.slice(1) : w))
        .join(" ");

const COI_SIM_AGENT_MODELS: ModelInfo[] = [
  ...demoAgentModels("remote:dev-lab-box:opencode", "OpenCode@lab-box", OPENCODE_IDS, COI_SIM_REF, titleCase),
  ...demoAgentModels("remote:dev-lab-box:claude-code", "Claude@lab-box", CLAUDE_CODE_IDS, COI_SIM_REF, titleCase),
];

export const DEMO_LOCAL_MODELS: ModelInfo[] = [
  {
    id: "claude-sonnet-4-5",
    provider: "anthropic",
    transport: "pi-ai",
    displayName: "Claude Sonnet 4.5",
    agentAlias: "Claude",
    contextWindow: 200_000,
    maxOutputTokens: 16_384,
    supportsReasoning: true,
    defaultReasoning: "medium",
    supportedReasoningLevels: ["none", "low", "medium", "high"],
    supportsPromptCache: true,
    runsOn: "local",
  },
  {
    id: "gemini-2.5-pro",
    provider: "google",
    transport: "pi-ai",
    displayName: "Gemini 2.5 Pro",
    agentAlias: "Gemini",
    contextWindow: 1_000_000,
    maxOutputTokens: 65_536,
    supportsReasoning: true,
    defaultReasoning: "medium",
    supportedReasoningLevels: ["low", "medium", "high"],
    supportsPromptCache: true,
    runsOn: "local",
  },
  ...demoAgentModels("claude-code", "ClaudeCode", ["default", "opus", "sonnet", "haiku"], undefined, titleCase),
];

export const DEMO_REMOTE_MODELS: ModelInfo[] = [
  {
    id: "mistral-nano",
    provider: "remote:dev-lab-box:mistral-nano",
    transport: "remote",
    displayName: "Mistral Nano",
    agentAlias: "Nano",
    contextWindow: 131_072,
    maxOutputTokens: 32_768,
    supportsReasoning: true,
    defaultReasoning: "high",
    supportedReasoningLevels: ["low", "high", "xhigh"],
    supportsPromptCache: true,
    device: COI_SIM_REF,
    runsOn: "remote-stream",
    adapters: [{ name: "Mistral-Nano-OpenUncensored", label: "OpenUncensored" }],
    serverState: "stopped",
  },
  {
    id: "teapilot/hf.co-mradermacher-qwen3.5-9b-heretic-gguf:Q4_K_M",
    provider: "remote:dev-lab-box:ollama",
    transport: "remote",
    displayName: "Qwen 3.5 9B Heretic",
    agentAlias: "Qwen9B",
    nickname: "Qwen 9B",
    contextWindow: 131_072,
    maxOutputTokens: 8_192,
    supportsReasoning: true,
    defaultReasoning: "medium",
    supportedReasoningLevels: ["none", "low", "medium", "high"],
    supportsPromptCache: false,
    description: "Ollama on lab-box",
    device: COI_SIM_REF,
    runsOn: "remote-stream",
  },
  {
    id: "hf.co/mradermacher/Qwen3.8-27B-heretic-ara-GGUF:Q4_K_M",
    provider: "remote:dev-lab-box:ollama",
    transport: "remote",
    displayName: "Qwen 3.8 27B Heretic",
    agentAlias: "Qwen27B",
    contextWindow: 131_072,
    maxOutputTokens: 16_384,
    supportsReasoning: true,
    defaultReasoning: "high",
    supportedReasoningLevels: ["low", "medium", "high"],
    supportsPromptCache: false,
    description: "Ollama on lab-box",
    device: COI_SIM_REF,
    runsOn: "remote-stream",
  },
  ...COI_SIM_AGENT_MODELS,
  {
    id: "codex-1",
    provider: "remote:dev-macbook:codex-app-server",
    transport: "remote",
    displayName: "Codex",
    agentAlias: "Codex@macbook",
    contextWindow: 192_000,
    maxOutputTokens: 16_384,
    supportsReasoning: true,
    defaultReasoning: "medium",
    supportedReasoningLevels: ["low", "medium", "high"],
    supportsPromptCache: true,
    device: MACBOOK_REF,
    runsOn: "remote-session",
  },
];

export const DEMO_SESSIONS: SessionSummary[] = [
  {
    id: "local-mesh-ui",
    title: "Mesh UI polish & constellation",
    cwd: "C:\\Users\\alex\\projects\\teacode\\mesh-ui",
    createdAt: "2026-12-07T14:10:00Z",
    updatedAt: "2026-12-07T15:02:00Z",
    pinnedSections: [],
    activeAgents: [{ agent: "Claude", provider: "anthropic", model: "claude-sonnet-4-5" }],
    delegateUnlocked: false,
    runningTools: 0,
    runningSubagents: 0,
    activeTurn: false,
  },
  {
    id: "@dev-lab-box/sim-bench-01",
    title: "Benchmark Qwen3.8 27B on CUDA",
    cwd: "C:\\Projects\\lab-box",
    createdAt: "2026-12-07T14:20:00Z",
    updatedAt: "2026-12-07T15:01:00Z",
    pinnedSections: [],
    activeAgents: [],
    delegateUnlocked: false,
    runningTools: 1,
    runningSubagents: 0,
    activeTurn: false,
    hasError: true,
    device: COI_SIM_REF,
    offline: false,
  },
  {
    id: "@dev-macbook/ios-build-04",
    title: "SwiftUI layout pass",
    cwd: "/Users/alex/code/mobile",
    createdAt: "2026-12-07T13:10:00Z",
    updatedAt: "2026-12-07T14:42:00Z",
    pinnedSections: [],
    activeAgents: [],
    delegateUnlocked: false,
    runningTools: 0,
    runningSubagents: 0,
    activeTurn: false,
    device: MACBOOK_REF,
    offline: false,
  },
  {
    id: "@dev-laptop/kernel-trace",
    title: "eBPF trace cleanup",
    cwd: "/home/alex/trace",
    createdAt: "2026-12-07T09:00:00Z",
    updatedAt: "2026-12-07T11:20:00Z",
    pinnedSections: [],
    activeAgents: [],
    delegateUnlocked: false,
    runningTools: 0,
    runningSubagents: 0,
    activeTurn: false,
    device: { id: "dev-laptop", name: "dev-laptop" },
    offline: true,
  },
];

export const DEMO_ACTIVE_SESSION: SessionDetail = {
  ...DEMO_SESSIONS[0]!,
  compactions: [],
  messages: [
    {
      id: "m-demo-1",
      text: "Compare latency on @Qwen27B vs local Claude for the mesh benchmark.",
      mentions: [{ agent: "Qwen27B", provider: "remote:dev-lab-box:ollama", model: "hf.co/mradermacher/Qwen3.8-27B-heretic-ara-GGUF:Q4_K_M" }],
      timestamp: "2026-12-07T15:01:10Z",
    },
    {
      id: "m-demo-2",
      text: '@model:"claude-code/opus" @model:"remote:dev-lab-box:ollama/teapilot/hf.co-mradermacher-qwen3.5-9b-heretic-gguf:Q4_K_M" review the retry path, then ask @Gemini for a second opinion.',
      mentions: [
        { agent: "ClaudeCode", provider: "claude-code", model: "opus" },
        {
          agent: "Qwen9B",
          provider: "remote:dev-lab-box:ollama",
          model: "teapilot/hf.co-mradermacher-qwen3.5-9b-heretic-gguf:Q4_K_M",
          reasoning: "medium",
        },
      ],
      timestamp: "2026-12-07T15:02:10Z",
    },
  ],
  sections: [
    {
      id: "response-00001",
      path: "~/.chat/local-mesh-ui/response-00001.md",
      displayPath: "~/.chat/local-mesh-ui/response-00001.md",
      content:
        "Streaming from **lab-box** over Tailscale (`11 ms` RTT) while keeping file edits and bash tools local.\n\n- **Qwen 3.8 27B Heretic**: `64 tok/s`, first token `180 ms`\n- **Local tools**: zero file sync needed",
      pinned: false,
      author: {
        agent: "Qwen27B",
        provider: "remote:dev-lab-box:ollama",
        model: "hf.co/mradermacher/Qwen3.8-27B-heretic-ara-GGUF:Q4_K_M",
        label: "Qwen 3.8 27B Heretic",
      },
      createdAt: "2026-12-07T15:01:14Z",
      updatedAt: "2026-12-07T15:01:28Z",
    },
    {
      id: "response-00002",
      path: "~/.chat/local-mesh-ui/response-00002.md",
      displayPath: "~/.chat/local-mesh-ui/response-00002.md",
      content: "The retry path backs off correctly; the only gap is the missing jitter on the third attempt.",
      pinned: false,
      author: { agent: "ClaudeCode", provider: "claude-code", model: "opus", label: "Opus" },
      createdAt: "2026-12-07T15:02:20Z",
      updatedAt: "2026-12-07T15:02:31Z",
    },
  ],
  tools: [],
  turns: [
    {
      id: "turn-demo-failed",
      startedAt: "2026-12-07T15:01:30Z",
      finishedAt: "2026-12-07T15:01:42Z",
      durationMs: 12_000,
      error: "lab-box stopped answering (model.stream timed out after 10 s)",
    },
  ],
  subagents: [],
  browsers: [],
  schedules: [],
  hasInterruptedWork: false,
};

export const DEMO_MCP_SERVERS: McpServerInfo[] = [
  {
    id: "claude:github",
    name: "github",
    device: LOCAL_REF,
    source: "claude",
    transport: "stdio",
    command: "npx",
    args: ["-y", "@modelcontextprotocol/server-github"],
    envKeys: ["GITHUB_TOKEN"],
    enabled: true,
    status: "ready",
    tools: [
      { name: "list_pull_requests", description: "List open pull requests for a repository" },
      { name: "create_issue", description: "Create a new GitHub issue" },
      { name: "get_file_contents", description: "Read a file from a GitHub repository" },
    ],
  },
  {
    id: "teacode:postgres",
    name: "postgres",
    device: LOCAL_REF,
    source: "teacode",
    transport: "stdio",
    command: "uvx",
    args: ["mcp-server-postgres"],
    enabled: true,
    status: "ready",
    tools: [
      { name: "query", description: "Execute a read-only SQL query" },
      { name: "list_tables", description: "Inspect schema tables and columns" },
    ],
  },
  {
    id: "project:linear",
    name: "linear",
    device: LOCAL_REF,
    source: "project",
    projectPath: "C:\\Users\\alex\\projects\\teacode\\mesh-ui",
    transport: "http",
    url: "https://mcp.linear.app/sse",
    headerKeys: ["Authorization"],
    enabled: true,
    status: "error",
    error: "401 Unauthorized — refresh Linear API token",
    tools: [],
  },
  {
    id: "claude:blender",
    name: "blender",
    device: COI_SIM_REF,
    source: "claude",
    transport: "stdio",
    command: "uvx",
    args: ["blender-mcp"],
    enabled: true,
    status: "ready",
    tools: [
      { name: "get_scene_info", description: "Inspect objects and cameras in the active Blender scene" },
      { name: "execute_blender_code", description: "Run Python inside the connected Blender instance" },
      { name: "render_viewport", description: "Capture a viewport preview PNG" },
    ],
  },
  {
    id: "codex:cuda-prof",
    name: "cuda-prof",
    device: COI_SIM_REF,
    source: "codex",
    transport: "stdio",
    command: "nsys-mcp",
    enabled: false,
    status: "disabled",
    tools: [{ name: "profile_kernel", description: "Profile a CUDA kernel with Nsight Systems" }],
  },
  {
    id: "claude-project:xcode",
    name: "xcode",
    device: MACBOOK_REF,
    source: "claude-project",
    projectPath: "/Users/alex/code/mobile",
    transport: "stdio",
    command: "xcrun",
    args: ["mcp-bridge"],
    enabled: true,
    status: "ready",
    tools: [
      { name: "build_scheme", description: "Build an Xcode scheme for simulator" },
      { name: "run_tests", description: "Run XCTest suite" },
    ],
  },
];

/** Opening a demo session: the full demo transcript for the local one, an empty one for the rest. */
/** Claude Code's own commands and skills, as `agentCommands.list` reports them. */
export const DEMO_AGENT_COMMANDS: Record<string, AgentCommand[]> = {
  "claude-code": [
    { name: "review", description: "Review a pull request", argumentHint: "[pr]" },
    { name: "init", description: "Initialize a CLAUDE.md file with codebase documentation" },
    { name: "security-review", description: "Complete a security review of the pending changes" },
    { name: "pr-comments", description: "Get comments from a GitHub pull request" },
    { name: "compact", description: "Clear history but keep a summary in context", argumentHint: "[instructions]" },
    { name: "simplify", description: "Review changed code for reuse, quality and efficiency" },
    { name: "loop", description: "Run a prompt on a recurring interval", argumentHint: "[interval] [prompt]" },
    { name: "schedule", description: "Create or run scheduled cloud agents" },
    { name: "code-review", description: "Review the current diff for correctness bugs", argumentHint: "[level] [target]" },
    { name: "statusline", description: "Set up the status line" },
  ],
};

/** The prompt suggestion the demo shows when the daemon sends none. */
export const DEMO_PROMPT_SUGGESTION = "Add jitter to the third retry and rerun the benchmark";

export function demoSessionDetail(id: string): SessionDetail | null {
  if (id === DEMO_ACTIVE_SESSION.id) return DEMO_ACTIVE_SESSION;
  const summary = DEMO_SESSIONS.find((s) => s.id === id);
  if (!summary) return null;
  return { ...DEMO_ACTIVE_SESSION, ...summary, messages: [], sections: [], tools: [], turns: [] };
}

export function demoInstallSequence(target: string): PeerInstallProgress[] {
  return [
    { target, step: "connect", status: "done", message: `SSH connected to ${target}` },
    { target, step: "detect", status: "done", message: "linux x64 (systemd)" },
    { target, step: "build", status: "done", message: "Using cached teacode-daemon-linux-x64" },
    { target, step: "upload", status: "done", message: "Copied binary to ~/.local/share/teacode/" },
    { target, step: "configure", status: "done", message: "Minted peer token and linked" },
    { target, step: "autostart", status: "done", message: "Enabled systemd --user unit" },
    { target, step: "start", status: "done", message: "Daemon listening" },
    { target, step: "serve", status: "done", message: "Tailscale serve active" },
    { target, step: "link", status: "done", message: "Peer link verified (18 ms)" },
    { target, step: "done", status: "done", message: "Ready" },
  ];
}
