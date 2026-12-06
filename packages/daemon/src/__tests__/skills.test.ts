import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ModelInfo } from "@teacode/protocol";
import { SkillRegistry, parseSkillMarkdown } from "../context/skills.ts";
import { SessionStore } from "../storage/session-store.ts";
import { SessionEngine } from "../engine/session-engine.ts";
import { ModelRegistry } from "../models/registry.ts";
import type { ModelProviderAdapter, StreamChunk, StreamRequest } from "../models/types.ts";

class MockAdapter implements ModelProviderAdapter {
  readonly capturedRequests: StreamRequest[] = [];

  async *stream(req: StreamRequest): AsyncGenerator<StreamChunk> {
    this.capturedRequests.push(req);
    yield { type: "text_delta", delta: "ok" };
    yield { type: "done", stopReason: "stop" };
  }
}

const MOCK_MODEL: ModelInfo = {
  id: "mock/model",
  provider: "mock",
  transport: "pi-ai",
  displayName: "Mock Model",
  agentAlias: "Mock",
  contextWindow: 128_000,
  supportsReasoning: false,
  defaultReasoning: "none",
  supportsPromptCache: true,
};

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

async function writeSkill(rootDir: string, folderName: string, content: string): Promise<string> {
  const dir = join(rootDir, folderName);
  await mkdir(dir, { recursive: true });
  const filePath = join(dir, "SKILL.md");
  await writeFile(filePath, content, "utf8");
  return filePath;
}

describe("Skills Discovery & Macros", () => {
  test("parses YAML frontmatter including folded/literal multiline descriptions", () => {
    const raw = `---
name: do-anything
description: >
  Helps the agent perform
  arbitrary tasks efficiently.
disable-model-invocation: true
---

# Do Anything

Follow these instructions.
`;
    const parsed = parseSkillMarkdown(raw);
    expect(parsed.name).toBe("do-anything");
    expect(parsed.description).toBe("Helps the agent perform arbitrary tasks efficiently.");
    expect(parsed.disableModelInvocation).toBe(true);
    expect(parsed.body).toContain("# Do Anything");
  });

  test("discovers Claude, Codex, and .agents skills with project-ON and global-OFF defaults", async () => {
    const root = await mkdtemp(join(tmpdir(), "teacode-skills-"));
    tempDirs.push(root);

    const chatRoot = join(root, "chat");
    const homeDir = join(root, "home");
    const repoDir = join(root, "repo");
    const subDir = join(repoDir, "packages", "app");
    await mkdir(join(repoDir, ".git"), { recursive: true });
    await mkdir(subDir, { recursive: true });

    // Global skills (default OFF)
    await writeSkill(
      join(homeDir, ".claude", "skills"),
      "claude-global",
      `---\nname: claude-global\ndescription: Global Claude skill\n---\nClaude body`,
    );
    await writeSkill(
      join(homeDir, ".codex", "skills"),
      "codex-global",
      `---\nname: codex-global\ndescription: Global Codex skill\n---\nCodex body`,
    );
    await writeSkill(
      join(homeDir, ".agents", "skills"),
      "agents-global",
      `---\nname: agents-global\ndescription: Global Agents skill\n---\nAgents body`,
    );

    // Project skills in git root (default ON, unless disable-model-invocation: true)
    await writeSkill(
      join(repoDir, ".claude", "skills"),
      "repo-helper",
      `---\nname: repo-helper\ndescription: Repo helper from Claude dir\n---\nRepo helper body`,
    );
    await writeSkill(
      join(repoDir, ".agents", "skills"),
      "manual-only",
      `---\nname: manual-only\ndescription: Explicit only\ndisable-model-invocation: true\n---\nManual body`,
    );

    // Duplicate slug in global should be shadowed by project skill
    await writeSkill(
      join(homeDir, ".claude", "skills"),
      "repo-helper",
      `---\nname: repo-helper\ndescription: Shadowed global version\n---\nGlobal body`,
    );

    const registry = new SkillRegistry({ chatRoot, homeDir });
    const skills = await registry.discover(subDir);

    const byId = new Map(skills.map((s) => [s.id, s]));
    expect(byId.size).toBe(5);

    expect(byId.get("skill:repo-helper")?.scope).toBe("project");
    expect(byId.get("skill:repo-helper")?.enabled).toBe(true);
    expect(byId.get("skill:repo-helper")?.description).toBe("Repo helper from Claude dir");

    expect(byId.get("skill:manual-only")?.scope).toBe("project");
    expect(byId.get("skill:manual-only")?.enabled).toBe(false);

    expect(byId.get("skill:claude-global")?.scope).toBe("global");
    expect(byId.get("skill:claude-global")?.source).toBe("claude");
    expect(byId.get("skill:claude-global")?.enabled).toBe(false);

    expect(byId.get("skill:codex-global")?.source).toBe("codex");
    expect(byId.get("skill:codex-global")?.enabled).toBe(false);

    expect(byId.get("skill:agents-global")?.source).toBe("agents");
    expect(byId.get("skill:agents-global")?.enabled).toBe(false);

    // Global toggle persists across instances
    await registry.setEnabled("skill:claude-global", true);
    await registry.setEnabled("skill:repo-helper", false);

    const registry2 = new SkillRegistry({ chatRoot, homeDir });
    const skills2 = await registry2.discover(subDir);
    const byId2 = new Map(skills2.map((s) => [s.id, s]));
    expect(byId2.get("skill:claude-global")?.enabled).toBe(true);
    expect(byId2.get("skill:repo-helper")?.enabled).toBe(false);
  });

  test("explicit $skill:<name> works even when OFF, and auto-discovery index injects once per compaction", async () => {
    const root = await mkdtemp(join(tmpdir(), "teacode-skills-engine-"));
    tempDirs.push(root);

    const chatRoot = join(root, "chat");
    const tmpRoot = join(root, "tmp");
    const homeDir = join(root, "home");
    const projectDir = join(root, "project");
    await mkdir(projectDir, { recursive: true });

    await writeSkill(
      join(homeDir, ".claude", "skills"),
      "do-anything",
      `---\nname: do-anything\ndescription: Global off skill\n---\nRun script at \${CLAUDE_SKILL_DIR}/run.sh`,
    );
    await writeSkill(
      join(projectDir, ".codex", "skills"),
      "local-lint",
      `---\nname: local-lint\ndescription: Lint the repo cleanly\n---\nRun bun run lint`,
    );

    const store = new SessionStore({ chatRoot, tmpRoot });
    const adapter = new MockAdapter();
    const modelRegistry = new ModelRegistry({
      enableAgyProbe: false,
      customAdapters: new Map([["mock", adapter]]),
    });
    modelRegistry.registerModels([MOCK_MODEL]);
    const skills = new SkillRegistry({ chatRoot, homeDir });
    const engine = new SessionEngine({ store, registry: modelRegistry, skills });

    const session = await engine.createSession({ title: "Skills Test", cwd: projectDir });

    // List macros returns built-ins + skills with kind/enabled/source/scope
    const macros = await engine.listMacros({ sessionId: session.id });
    expect(macros.some((m) => m.id === "tuneables" && m.kind === "builtin")).toBe(true);
    const offSkill = macros.find((m) => m.id === "skill:do-anything");
    const onSkill = macros.find((m) => m.id === "skill:local-lint");
    expect(offSkill?.kind).toBe("skill");
    expect(offSkill?.enabled).toBe(false);
    expect(onSkill?.kind).toBe("skill");
    expect(onSkill?.enabled).toBe(true);

    // 1st message: invokes OFF skill explicitly via $skill:do-anything;
    // should inject full do-anything body AND compact index containing only enabled local-lint!
    await engine.sendMessage({
      sessionId: session.id,
      text: "Please help using $skill:do-anything right now.",
    });

    const msg1 = adapter.capturedRequests[0]!.messages[0]!;
    const content1 = msg1.role === "user" ? msg1.content : "";
    expect(content1).toContain("using skill:do-anything right now.");
    expect(content1).not.toContain("$skill:do-anything");
    expect(content1).toContain("Run script at ");
    expect(content1).not.toContain("${CLAUDE_SKILL_DIR}");
    expect(content1).toContain("Available skills (run `tc skill <name>`");
    expect(content1).toContain("- local-lint: Lint the repo cleanly");
    expect(content1).not.toContain("- do-anything:");

    // 2nd message before compaction: neither the index nor do-anything should be re-injected
    await engine.sendMessage({
      sessionId: session.id,
      text: "Follow up with $skill:do-anything again.",
    });
    const req2Msgs = adapter.capturedRequests[1]!.messages;
    const msg2 = req2Msgs[req2Msgs.length - 1]!;
    const content2 = msg2.role === "user" ? msg2.content : "";
    expect(content2).not.toContain("Available skills");
    expect(content2).not.toContain("Run script at ");

    // tc skill command loads full instructions and emits skill tool events
    const events: string[] = [];
    engine.onEvent((ev) => {
      if (ev.type === "tool.started" || ev.type === "tool.finished") {
        events.push(`${ev.type}:${ev.tool.tool}:${ev.tool.status}`);
      }
    });
    const readRes = await engine.runSkillCommand({
      sessionId: session.id,
      action: "read",
      name: "local-lint",
    });
    expect(readRes.ok).toBe(true);
    expect(readRes.output).toContain("Run bun run lint");
    expect(events).toEqual([
      "tool.started:skill:running",
      "tool.finished:skill:completed",
    ]);
  });
});
