import type { ProviderProtocol } from "@teacode/protocol";

/**
 * Declarative catalog of the vendor agent CLIs TeaCode can install and drive.
 *
 * Every provider here speaks a structured protocol (ACP, Claude Code's
 * stream-json, or Codex's app-server), so its turns render as native TeaCode
 * chat rather than a scraped terminal. Adding a provider is one entry; quirks
 * live in data (args, env, instructions) rather than in per-vendor code paths.
 */

/** `${process.platform}-${process.arch}`, e.g. `win32-x64`, `darwin-arm64`. */
export type PlatformKey = string;

export type InstallSpec =
  | {
      kind: "npm";
      /** Package to install into TeaCode's managed folder. */
      package: string;
      /** Executable name from the package's `bin` map. */
      bin: string;
      /** Minimum Node.js major.minor when the bin is a JS entry point. */
      node?: string;
      /** Platforms the package supports; omit for all. */
      platforms?: PlatformKey[];
    }
  | {
      kind: "github-release";
      repo: string;
      /** Release asset per platform (exact name). */
      assets: Record<PlatformKey, string>;
      /** Path of the executable inside the extracted archive (without `.exe`). */
      bin: string;
    }
  | {
      kind: "script";
      /** POSIX one-liner piped to a shell. */
      posix?: string;
      /** PowerShell script URL for `irm <url> | iex`. */
      windows?: string;
    };

export interface ProviderSpec {
  /** Stable id; also `ModelInfo.provider` for this provider's models. */
  id: string;
  displayName: string;
  vendor: string;
  /** `@alias` used in the composer. Must match `[A-Za-z0-9_.-]+` and be unique. */
  agentAlias: string;
  description: string;
  homepage: string;
  /** Logo asset key: `crates/teacode-ui/assets/providers/<logo>.svg`. */
  logo: string;
  brandColor: string;
  protocol: ProviderProtocol;
  /** Executable names to look for, preferred first. */
  binaries: string[];
  /** Extra folders vendor installers commonly use (`~` expands to home). */
  searchPaths?: string[];
  /** Arguments that start the structured protocol server (ACP agents). */
  acpArgs?: string[];
  /** Arguments placed before `--version`. */
  versionArgs?: string[];
  env?: Record<string, string>;
  minVersion?: string;
  /** Install methods in order of preference; the first usable one is offered. */
  install: InstallSpec[];
  /** Interactive sign-in command (run in a TeaCode terminal tab). */
  login?: { argv: string[]; hint?: string };
  /**
   * How TeaCode hands its standing instructions to the agent:
   * - `prompt`: prepended to the first prompt of each fresh session (default).
   * - `meta-rules`: `session/new` `_meta.rules` (Grok).
   */
  instructions?: "prompt" | "meta-rules";
  /** Context window to plan around when the agent doesn't report one. */
  contextWindow?: number;
  /** Notes shown in the setup card. */
  setupNote?: string;
}

const HOME = "~";

export const PROVIDER_CATALOG: ProviderSpec[] = [
  {
    id: "claude-code",
    displayName: "Claude Code",
    vendor: "Anthropic",
    agentAlias: "ClaudeCode",
    description: "Anthropic's agentic coding CLI, with its own tools, memory and approvals.",
    homepage: "https://claude.com/claude-code",
    logo: "claude",
    brandColor: "#D97757",
    protocol: "claude-code",
    binaries: ["claude"],
    searchPaths: [`${HOME}/.local/bin`, `${HOME}/.claude/local`],
    install: [
      { kind: "npm", package: "@anthropic-ai/claude-code", bin: "claude" },
      { kind: "script", posix: "curl -fsSL https://claude.ai/install.sh | bash", windows: "https://claude.ai/install.ps1" },
    ],
    login: { argv: ["claude", "auth", "login"], hint: "Opens your browser to sign in with Claude." },
    contextWindow: 200_000,
  },
  {
    id: "codex",
    displayName: "Codex",
    vendor: "OpenAI",
    agentAlias: "Codex",
    description: "OpenAI's coding agent, driven through its native app-server protocol.",
    homepage: "https://developers.openai.com/codex/cli",
    logo: "codex",
    brandColor: "#7A9DFF",
    protocol: "codex-app-server",
    binaries: ["codex"],
    searchPaths: [`${HOME}/.codex/bin`, `${HOME}/.local/bin`],
    minVersion: "0.120.0",
    install: [
      { kind: "npm", package: "@openai/codex", bin: "codex" },
      { kind: "script", posix: "curl -fsSL https://chatgpt.com/codex/install.sh | sh", windows: "https://chatgpt.com/codex/install.ps1" },
    ],
    login: { argv: ["codex", "login"], hint: "Sign in with ChatGPT or an API key." },
    contextWindow: 272_000,
  },
  {
    id: "gemini",
    displayName: "Gemini CLI",
    vendor: "Google",
    agentAlias: "GeminiCLI",
    description: "Google's open-source Gemini agent for the terminal.",
    homepage: "https://github.com/google-gemini/gemini-cli",
    logo: "gemini",
    brandColor: "#4796E3",
    protocol: "acp",
    binaries: ["gemini"],
    acpArgs: ["--acp", "--approval-mode", "default"],
    env: { NO_BROWSER: "true" },
    minVersion: "0.68.0",
    install: [{ kind: "npm", package: "@google/gemini-cli", bin: "gemini", node: "20.0" }],
    login: { argv: ["gemini"], hint: "Run Gemini once and choose /auth to sign in with Google." },
    contextWindow: 1_000_000,
  },
  {
    id: "agy",
    displayName: "Antigravity",
    vendor: "Google",
    agentAlias: "Antigravity",
    description: "Google Antigravity's agent, running with TeaCode's own tools.",
    homepage: "https://antigravity.google",
    logo: "antigravity",
    brandColor: "#3186FF",
    protocol: "agy-acp",
    binaries: ["agy"],
    searchPaths: [`${HOME}/AppData/Local/agy/bin`, `${HOME}/.local/bin`],
    install: [
      {
        kind: "script",
        posix: "curl -fsSL https://antigravity.google/cli/install.sh | bash",
        windows: "https://antigravity.google/cli/install.ps1",
      },
    ],
    login: { argv: ["agy"], hint: "Run agy once to sign in with Google." },
    contextWindow: 1_000_000,
  },
  {
    id: "copilot",
    displayName: "GitHub Copilot",
    vendor: "GitHub",
    agentAlias: "Copilot",
    description: "GitHub Copilot's coding agent, using your Copilot plan.",
    homepage: "https://github.com/features/copilot/cli",
    logo: "copilot",
    brandColor: "#8534F3",
    protocol: "acp",
    binaries: ["copilot"],
    acpArgs: ["--acp"],
    minVersion: "1.0.88",
    install: [{ kind: "npm", package: "@github/copilot", bin: "copilot" }],
    login: { argv: ["copilot", "login"], hint: "Sign in with your GitHub account." },
  },
  {
    id: "cursor",
    displayName: "Cursor Agent",
    vendor: "Anysphere",
    agentAlias: "Cursor",
    description: "Cursor's agent CLI, with every model on your Cursor plan.",
    homepage: "https://cursor.com/cli",
    logo: "cursor",
    brandColor: "#EDECEC",
    protocol: "acp",
    binaries: ["cursor-agent", "agent"],
    searchPaths: [`${HOME}/.local/bin`, `${HOME}/AppData/Local/cursor-agent`],
    acpArgs: ["--disable-auto-update", "acp"],
    install: [
      { kind: "script", posix: "curl https://cursor.com/install -fsS | bash", windows: "https://cursor.com/install?win32=true" },
    ],
    login: { argv: ["cursor-agent", "login"], hint: "Opens your browser to sign in to Cursor." },
  },
  {
    id: "opencode",
    displayName: "OpenCode",
    vendor: "SST",
    agentAlias: "OpenCode",
    description: "The open-source agent that works with any model provider.",
    homepage: "https://opencode.ai",
    logo: "opencode",
    brandColor: "#EDECEC",
    protocol: "acp",
    binaries: ["opencode"],
    acpArgs: ["acp"],
    env: { OPENCODE_CLIENT: "acp", OPENCODE_ENABLE_QUESTION_TOOL: "false" },
    minVersion: "1.18.31",
    install: [
      { kind: "npm", package: "opencode-ai", bin: "opencode" },
      { kind: "script", posix: "curl -fsSL https://opencode.ai/install | bash" },
    ],
    login: { argv: ["opencode", "auth", "login"], hint: "Pick a provider and add its credentials." },
  },
  {
    id: "goose",
    displayName: "Goose",
    vendor: "Block",
    agentAlias: "Goose",
    description: "Block's open-source, extensible on-machine agent.",
    homepage: "https://block.github.io/goose",
    logo: "goose",
    brandColor: "#EDECEC",
    protocol: "acp",
    binaries: ["goose"],
    searchPaths: [`${HOME}/.local/bin`],
    acpArgs: ["acp"],
    minVersion: "1.42.0",
    install: [
      {
        kind: "github-release",
        repo: "block/goose",
        bin: "goose",
        assets: {
          "win32-x64": "goose-x86_64-pc-windows-msvc.zip",
          "darwin-arm64": "goose-aarch64-apple-darwin.tar.gz",
          "darwin-x64": "goose-x86_64-apple-darwin.tar.gz",
          "linux-x64": "goose-x86_64-unknown-linux-gnu.tar.gz",
          "linux-arm64": "goose-aarch64-unknown-linux-gnu.tar.gz",
        },
      },
    ],
    login: { argv: ["goose", "configure"], hint: "Choose a model provider and enter its key." },
  },
  {
    id: "qwen-code",
    displayName: "Qwen Code",
    vendor: "Alibaba",
    agentAlias: "Qwen",
    description: "Alibaba's Qwen coding agent.",
    homepage: "https://github.com/QwenLM/qwen-code",
    logo: "qwen-code",
    brandColor: "#615CED",
    protocol: "acp",
    binaries: ["qwen"],
    acpArgs: ["--acp"],
    minVersion: "0.16.0",
    install: [{ kind: "npm", package: "@qwen-code/qwen-code", bin: "qwen", node: "22.0" }],
    login: { argv: ["qwen"], hint: "Run Qwen once and choose /auth." },
  },
  {
    id: "kimi",
    displayName: "Kimi Code",
    vendor: "Moonshot AI",
    agentAlias: "Kimi",
    description: "Moonshot AI's Kimi coding agent.",
    homepage: "https://www.kimi.com/code",
    logo: "kimi",
    brandColor: "#1783FF",
    protocol: "acp",
    binaries: ["kimi", "kimi-code"],
    acpArgs: ["acp"],
    env: { KIMI_CODE_NO_AUTO_UPDATE: "1" },
    minVersion: "2.5.0",
    install: [
      { kind: "npm", package: "@moonshot-ai/kimi-code", bin: "kimi", node: "22.19" },
      { kind: "script", posix: "curl -fsSL https://code.kimi.com/kimi-code/install.sh | bash" },
    ],
    login: { argv: ["kimi", "login"], hint: "Sign in with a device code." },
  },
  {
    id: "droid",
    displayName: "Droid",
    vendor: "Factory",
    agentAlias: "Droid",
    description: "Factory's software-development agent.",
    homepage: "https://factory.ai",
    logo: "droid",
    brandColor: "#EDECEC",
    protocol: "acp",
    binaries: ["droid"],
    acpArgs: ["exec", "--output-format", "acp"],
    env: { DROID_DISABLE_AUTO_UPDATE: "true", FACTORY_DROID_AUTO_UPDATE_ENABLED: "false" },
    minVersion: "0.236.0",
    install: [
      { kind: "npm", package: "@factory/cli", bin: "droid" },
      { kind: "script", posix: "curl -fsSL https://app.factory.ai/cli | sh" },
    ],
    login: { argv: ["droid"], hint: "Run Droid once and choose /login." },
  },
  {
    id: "grok",
    displayName: "Grok",
    vendor: "xAI",
    agentAlias: "Grok",
    description: "xAI's Grok coding agent.",
    homepage: "https://x.ai",
    logo: "grok",
    brandColor: "#EDECEC",
    protocol: "acp",
    binaries: ["grok"],
    acpArgs: ["agent", "stdio"],
    instructions: "meta-rules",
    install: [{ kind: "npm", package: "@xai-official/grok", bin: "grok" }],
    login: { argv: ["grok", "login"], hint: "Sign in with your xAI account." },
  },
  {
    id: "devin",
    displayName: "Devin",
    vendor: "Cognition",
    agentAlias: "Devin",
    description: "Cognition's Devin, running locally in your workspace.",
    homepage: "https://devin.ai",
    logo: "devin",
    brandColor: "#2BB5A0",
    protocol: "acp",
    binaries: ["devin"],
    searchPaths: [`${HOME}/.local/bin`, `${HOME}/.devin/bin`],
    acpArgs: ["acp", "--process-model", "in-process"],
    install: [
      {
        kind: "script",
        posix: "curl -fsSL https://cli.devin.ai/install.sh | bash",
        windows: "https://cli.devin.ai/install.ps1",
      },
    ],
    login: { argv: ["devin", "auth", "login"], hint: "Sign in to your Devin account." },
  },
  {
    id: "kiro",
    displayName: "Kiro",
    vendor: "AWS",
    agentAlias: "Kiro",
    description: "AWS's spec-driven agent.",
    homepage: "https://kiro.dev",
    logo: "kiro",
    brandColor: "#9046FF",
    protocol: "acp",
    binaries: ["kiro-cli"],
    searchPaths: [`${HOME}/.local/bin`],
    acpArgs: ["acp", "--agent-engine", "v3", "--auth-method", "cli"],
    minVersion: "3.1.0",
    install: [
      {
        kind: "script",
        posix: "curl -fsSL https://cli.kiro.dev/install | bash",
        windows: "https://cli.kiro.dev/install.ps1",
      },
    ],
    login: { argv: ["kiro-cli", "login"], hint: "Sign in with your AWS Builder ID or Kiro account." },
  },
  {
    id: "kilo",
    displayName: "Kilo Code",
    vendor: "Kilo",
    agentAlias: "Kilo",
    description: "Kilo Code's open-source agent, with hundreds of models.",
    homepage: "https://kilo.ai",
    logo: "kilo",
    brandColor: "#F8F675",
    protocol: "acp",
    binaries: ["kilo", "kilocode"],
    acpArgs: ["acp"],
    env: { KILO_ENABLE_QUESTION_TOOL: "false" },
    install: [{ kind: "npm", package: "@kilocode/cli", bin: "kilo" }],
    login: { argv: ["kilo", "auth", "login"], hint: "Sign in to Kilo or add a provider key." },
  },
  {
    id: "auggie",
    displayName: "Auggie",
    vendor: "Augment Code",
    agentAlias: "Auggie",
    description: "Augment's agent with its codebase context engine.",
    homepage: "https://www.augmentcode.com",
    logo: "auggie",
    brandColor: "#3BBF7A",
    protocol: "acp",
    binaries: ["auggie"],
    acpArgs: ["--acp"],
    minVersion: "1.2.0",
    install: [{ kind: "npm", package: "@augmentcode/auggie", bin: "auggie", node: "20.6" }],
    login: { argv: ["auggie", "login"], hint: "Sign in to your Augment account." },
  },
  {
    id: "cline",
    displayName: "Cline",
    vendor: "Cline",
    agentAlias: "Cline",
    description: "The open-source autonomous coding agent.",
    homepage: "https://cline.bot",
    logo: "cline",
    brandColor: "#EDECEC",
    protocol: "acp",
    binaries: ["cline"],
    acpArgs: ["--acp"],
    env: { CLINE_SESSION_BACKEND_MODE: "local" },
    minVersion: "3.0.66",
    install: [{ kind: "npm", package: "cline", bin: "cline" }],
    login: { argv: ["cline", "auth"], hint: "Sign in to Cline or add a provider key." },
  },
  {
    id: "hermes",
    displayName: "Hermes Agent",
    vendor: "Nous Research",
    agentAlias: "Hermes",
    description: "Nous Research's self-improving agent.",
    homepage: "https://hermes-agent.nousresearch.com",
    logo: "hermes",
    brandColor: "#EDECEC",
    protocol: "acp",
    binaries: ["hermes"],
    searchPaths: [`${HOME}/.local/bin`],
    acpArgs: ["acp"],
    versionArgs: ["acp"],
    minVersion: "0.23.0",
    install: [{ kind: "script", posix: "curl -fsSL https://hermes-agent.nousresearch.com/install.sh | bash" }],
    login: { argv: ["hermes", "model"], hint: "Choose a model provider." },
  },
  {
    id: "codebuddy",
    displayName: "CodeBuddy",
    vendor: "Tencent",
    agentAlias: "CodeBuddy",
    description: "Tencent's CodeBuddy coding agent.",
    homepage: "https://www.codebuddy.ai",
    logo: "codebuddy",
    brandColor: "#6C4DFF",
    protocol: "acp",
    binaries: ["codebuddy", "cbc"],
    acpArgs: ["--acp"],
    minVersion: "2.121.0",
    install: [{ kind: "npm", package: "@tencent-ai/codebuddy-code", bin: "codebuddy" }],
    login: { argv: ["codebuddy"], hint: "Run CodeBuddy once and choose /login." },
  },
  {
    id: "mimo",
    displayName: "MiMo Code",
    vendor: "Xiaomi",
    agentAlias: "MiMo",
    description: "Xiaomi's MiMo coding agent.",
    homepage: "https://mimo.xiaomi.com",
    logo: "mimo",
    brandColor: "#FF6900",
    protocol: "acp",
    binaries: ["mimo"],
    acpArgs: ["acp"],
    env: { MIMOCODE_ENABLE_QUESTION_TOOL: "false" },
    install: [{ kind: "npm", package: "@mimo-ai/cli", bin: "mimo", node: "20.10" }],
    login: { argv: ["mimo", "auth", "login"], hint: "Sign in to your MiMo account." },
  },
  {
    id: "qoder-cn",
    displayName: "Qoder CLI",
    vendor: "Qoder",
    agentAlias: "Qoder",
    description: "Qoder's agentic coding CLI (China region).",
    homepage: "https://qoder.com.cn",
    logo: "qoder-cn",
    brandColor: "#2ADB5C",
    protocol: "acp",
    binaries: ["qoderclicn", "qodercn"],
    searchPaths: [`${HOME}/.local/bin`, `${HOME}/.qoder-cn/bin`],
    acpArgs: ["--acp"],
    install: [
      {
        kind: "script",
        posix: "curl -fsSL https://qoder.com.cn/install | bash",
        windows: "https://qoder.com.cn/install.ps1",
      },
    ],
    login: { argv: ["qoderclicn"], hint: "Run Qoder once and choose /login." },
  },
  {
    id: "omp",
    displayName: "Oh My Pi",
    vendor: "Oh My Pi",
    agentAlias: "OMP",
    description: "A batteries-included fork of the Pi coding agent.",
    homepage: "https://omp.sh",
    logo: "omp",
    brandColor: "#8B5CF0",
    protocol: "acp",
    binaries: ["omp"],
    acpArgs: ["acp"],
    env: { PI_NO_PTY: "1" },
    minVersion: "17.0.5",
    install: [{ kind: "npm", package: "@oh-my-pi/pi-coding-agent", bin: "omp" }],
    login: { argv: ["omp"], hint: "Run omp once and choose /login." },
  },
  {
    id: "dsh",
    displayName: "DeepSeek Harness",
    vendor: "DeepSeek",
    agentAlias: "DSH",
    description: "DeepSeek's agent harness.",
    homepage: "https://www.deepseek.com",
    logo: "dsh",
    brandColor: "#4D6BFE",
    protocol: "acp",
    binaries: ["dsh"],
    acpArgs: ["--profile", "acp"],
    minVersion: "0.2.0",
    install: [{ kind: "npm", package: "@deepseek-ai/dsh", bin: "dsh", node: "24.9" }],
    login: { argv: ["dsh", "web"], hint: "Opens DeepSeek's web sign-in." },
  },
];

export function getProviderSpec(id: string): ProviderSpec | undefined {
  return PROVIDER_CATALOG.find((p) => p.id === id);
}

export function currentPlatformKey(): PlatformKey {
  return `${process.platform}-${process.arch}`;
}
