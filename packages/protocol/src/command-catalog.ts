// teacode's commands, in one typed tree: the composer's `/` menu (PWA; the
// desktop app mirrors it in crates/teacode-ui/src/app/commands.rs) and Discord's
// application commands are both built from it.
//
// Each command (and subcommand) says the least access it needs and where it
// shows. Options carry Discord's shapes (types, choices, an autocomplete source);
// the composer only reads the name, hint and description.
//
// Pure, no zod: the PWA bundles it.

/** Who may run it: the owner, or a guest with at least this level. */
export type CommandLevel = "owner" | "drive" | "chat" | "view";

/** Where it shows: the composer's `/` menu, or Discord. */
export type CommandSurface = "composer" | "discord";

export type CommandOptionType = "string" | "integer" | "boolean" | "user" | "role" | "mentionable" | "attachment";

/** What an option's autocomplete offers. */
export type AutocompleteSource =
  | "model"
  /** The models friends may use now (`/teacode models remove`). */
  | "guest-model"
  | "effort"
  /** How strongly the chosen model's adapter applies, or off. */
  | "adapter"
  | "folder"
  /** Saved voice clones (`/voice switch`, `/voice delete`). */
  | "voice-clone"
  | "session"
  /** Files and folders in the session's folder (as the user may see them). */
  | "workspace-file"
  /** Folders in the session's folder. */
  | "workspace-folder"
  /** Where `/workspace cd` may go: the owner anywhere, a guest within the session's folder. */
  | "cwd"
  /** The session's git branches, latest first. */
  | "branch"
  /** Discord automations the user may manage (the owner: all of them). */
  | "automation";

export interface CommandChoice {
  name: string;
  value: string;
}

export interface CommandOption {
  name: string;
  description: string;
  type: CommandOptionType;
  required?: boolean;
  choices?: readonly CommandChoice[];
  autocomplete?: AutocompleteSource;
  maxLength?: number;
  /** The least access that may set it (the command's own level otherwise). */
  level?: CommandLevel;
}

export interface CatalogSubcommand {
  name: string;
  description: string;
  level: CommandLevel;
  options?: readonly CommandOption[];
}

export interface CatalogGroup {
  name: string;
  description: string;
  subcommands: readonly CatalogSubcommand[];
}

export interface CatalogCommand {
  name: string;
  description: string;
  level: CommandLevel;
  surfaces: readonly CommandSurface[];
  /** A chat command (`/name`), or a message context menu entry (Discord's "Apps → Reply"). */
  kind?: "chat" | "message";
  options?: readonly CommandOption[];
  subcommands?: readonly CatalogSubcommand[];
  groups?: readonly CatalogGroup[];
  /** Composer only: its optional argument shown after the name (`[keep]`). */
  hint?: string;
  /** Composer only: what the card above the composer says. */
  detail?: string;
  /** Composer only: just the desktop app has it (`/ts-serve`). */
  desktopOnly?: boolean;
  /** Discord: also in DMs between people and group DMs, where the bot itself can't be. It must answer through its own response. */
  anywhere?: boolean;
}

export const EFFORT_LEVELS = ["none", "low", "medium", "high", "xhigh"] as const;

const promptOptions: readonly CommandOption[] = [
  { name: "text", description: "What to ask (leave out to write it in a form)", type: "string", maxLength: 4000 },
  { name: "model", description: "Who answers", type: "string", autocomplete: "model" },
  { name: "effort", description: "Reasoning effort", type: "string", autocomplete: "effort" },
  { name: "folder", description: "The session's working folder", type: "string", autocomplete: "folder", level: "owner" },
  { name: "sandbox", description: "Run in the sandbox (the default) or outside it", type: "boolean", level: "owner" },
  { name: "attachment0", description: "A picture to go with it", type: "attachment" },
  { name: "attachment1", description: "Another picture", type: "attachment" },
  { name: "attachment2", description: "Another picture", type: "attachment" },
  { name: "attachment3", description: "Another picture", type: "attachment" },
];

export const COMMAND_CATALOG: readonly CatalogCommand[] = [
  // --- composer -----------------------------------------------------------
  {
    name: "ts-serve",
    description: "Serve teacode on your tailnet",
    level: "owner",
    surfaces: ["composer"],
    desktopOnly: true,
  },
  {
    name: "ts-share",
    description: "Share this session with an invite link",
    level: "owner",
    surfaces: ["composer"],
    desktopOnly: true,
  },
  { name: "devices", description: "Manage mesh and paired devices", level: "owner", surfaces: ["composer"] },
  { name: "mcp", description: "Toggle MCP servers across devices", level: "owner", surfaces: ["composer"] },
  {
    name: "approvals",
    description: "Choose how agents' actions are approved",
    detail: "Unrestricted, Auto review or Manual approvals, for this session or as the default, and who reviews.",
    level: "owner",
    surfaces: ["composer"],
  },
  { name: "discord", description: "Connect a Discord bot to chat with teacode", level: "owner", surfaces: ["composer"] },
  {
    name: "schedule",
    hint: "[message]",
    description: "Schedule the current draft for later",
    detail: "Schedule the current draft for later. Whatever follows /schedule is the message.",
    level: "chat",
    surfaces: ["composer"],
  },
  {
    name: "compact",
    hint: "[instructions]",
    description: "Summarise the context to free up space",
    detail: "Summarise the context to free up space. Instructions steer the summary, e.g. /compact keep the API decisions.",
    level: "drive",
    surfaces: ["composer"],
  },
  {
    name: "clear",
    hint: "[keep]",
    description: "Start the conversation fresh; keep leaves the transcript visible",
    detail:
      "Start the conversation fresh: the transcript is archived (Undo is available). keep: clear the model's context but leave the transcript.",
    level: "drive",
    surfaces: ["composer"],
  },

  // --- discord ------------------------------------------------------------
  // Answered through the interaction where the bot isn't (answer-only mode): group DMs too.
  { name: "prompt", description: "Ask teacode", level: "chat", surfaces: ["discord"], anywhere: true, options: promptOptions },
  {
    name: "thread",
    description: "Ask teacode in a new thread",
    level: "chat",
    surfaces: ["discord"],
    options: [{ name: "name", description: "The thread's name", type: "string", maxLength: 100 }, ...promptOptions],
  },
  {
    name: "personal",
    description: "Starts your own session in this channel in its own context",
    level: "chat",
    surfaces: ["discord"],
    anywhere: true,
    options: [{ name: "off", description: "Back to the channel's shared session", type: "boolean" }],
  },
  {
    name: "fork",
    description: "Copy the channel's session into your own",
    level: "chat",
    surfaces: ["discord"],
    anywhere: true,
  },
  {
    name: "btw",
    description: "Ask a quick side question (only you see it, out of context)",
    level: "chat",
    surfaces: ["discord"],
    anywhere: true,
    options: [{ name: "question", description: "What to ask", type: "string", required: true, maxLength: 4000 }],
  },
  {
    name: "session",
    description: "The session you talk to here",
    level: "chat",
    surfaces: ["discord"],
    anywhere: true,
    subcommands: [
      { name: "stop", description: "Stop the running turn", level: "drive" },
      { name: "channel", description: "Your messages here go to the channel's shared session", level: "chat" },
      { name: "personal", description: "Your messages here go to your own session (your fork, if you made one)", level: "chat" },
      {
        name: "clear",
        description: "Start the conversation fresh",
        level: "drive",
        options: [{ name: "keep", description: "Keep the transcript visible", type: "boolean" }],
      },
      {
        name: "compact",
        description: "Summarise the context to free up space",
        level: "drive",
        options: [{ name: "instructions", description: "What the summary should keep", type: "string", maxLength: 1000 }],
      },
      {
        name: "model",
        description: "Who answers from now on",
        level: "chat",
        options: [
          { name: "model", description: "The model", type: "string", required: true, autocomplete: "model" },
          { name: "effort", description: "Reasoning effort", type: "string", autocomplete: "effort" },
          { name: "adapter", description: "For a model with an adapter: off, or its strength from 0 to 1", type: "string", autocomplete: "adapter" },
        ],
      },
      {
        name: "rename",
        description: "Name the session",
        level: "owner",
        options: [{ name: "title", description: "The new name", type: "string", required: true, maxLength: 200 }],
      },
      { name: "new", description: "A fresh session for this channel", level: "drive" },
      {
        name: "sandbox",
        description: "Run this session in the sandbox or outside it",
        level: "owner",
        options: [
          {
            name: "mode",
            description: "On or off",
            type: "string",
            required: true,
            choices: [
              { name: "on", value: "on" },
              { name: "off", value: "off" },
            ],
          },
        ],
      },
      {
        name: "resume",
        description: "Talk to another of your sessions here",
        level: "owner",
        options: [
          { name: "session", description: "The session", type: "string", required: true, autocomplete: "session" },
        ],
      },
    ],
  },
  {
    name: "teacode",
    description: "Set up teacode",
    level: "owner",
    surfaces: ["discord"],
    anywhere: true,
    groups: [
      {
        name: "access",
        description: "Who may talk to teacode",
        subcommands: [
          {
            name: "grant",
            description: "Let a user or role talk to teacode",
            level: "owner",
            options: [
              { name: "who", description: "A user or role", type: "mentionable", required: true },
              {
                name: "level",
                description: "Owner: full access. Friend: talks to teacode in the sandbox. None: ignored",
                type: "string",
                required: true,
                choices: [
                  { name: "owner", value: "owner" },
                  { name: "friend", value: "friend" },
                  { name: "none", value: "none" },
                ],
              },
            ],
          },
          {
            name: "revoke",
            description: "Take a user's or role's access away",
            level: "owner",
            options: [{ name: "who", description: "A user or role", type: "mentionable", required: true }],
          },
          { name: "list", description: "Who has access here", level: "owner" },
        ],
      },
      {
        name: "models",
        description: "Which models friends may use",
        subcommands: [
          { name: "list", description: "The models friends may use", level: "owner" },
          {
            name: "add",
            description: "Let friends use a model",
            level: "owner",
            options: [{ name: "model", description: "The model", type: "string", required: true, autocomplete: "model" }],
          },
          {
            name: "remove",
            description: "Take a model away from friends",
            level: "owner",
            options: [{ name: "model", description: "The model", type: "string", required: true, autocomplete: "guest-model" }],
          },
          {
            name: "default",
            description: "The model everyone gets, you and friends, unless another is picked",
            level: "owner",
            options: [{ name: "model", description: "The model", type: "string", required: true, autocomplete: "model" }],
          },
        ],
      },
      {
        name: "sandbox",
        description: "The sandbox sessions run in",
        subcommands: [
          { name: "status", description: "Whether the sandbox is ready on this device", level: "owner" },
          { name: "grants", description: "The hosts allowed for folders, with a way to revoke", level: "owner" },
        ],
      },
    ],
    subcommands: [
      {
        name: "automations",
        description: "Automations: see, pause, resume or remove them",
        // Anyone who may chat can manage their own; the owner sees all.
        level: "chat",
        options: [{ name: "automation", description: "Pick one", type: "string", autocomplete: "automation" }],
      },
      {
        name: "approvals",
        description: "How agents' actions are approved",
        level: "owner",
        options: [
          {
            name: "mode",
            description: "The default mode",
            type: "string",
            required: true,
            choices: [
              { name: "unrestricted", value: "unrestricted" },
              { name: "auto review", value: "auto" },
              { name: "manual", value: "manual" },
            ],
          },
        ],
      },
      {
        name: "coins",
        description: "Your 🪙 on someone's message: their next one gets an answer",
        level: "owner",
        options: [{ name: "on", description: "On or off", type: "boolean", required: true }],
      },
    ],
  },
  {
    name: "workspace",
    description: "The session's folder: browse it, open files, move, switch branch",
    level: "chat",
    surfaces: ["discord"],
    anywhere: true,
    subcommands: [
      {
        name: "browse",
        description: "Explore the session's folder (only you see it)",
        level: "chat",
        options: [{ name: "path", description: "A folder in it", type: "string", autocomplete: "workspace-folder" }],
      },
      {
        name: "open",
        description: "Open a file from the session's folder (only you see it)",
        level: "chat",
        options: [{ name: "path", description: "The file", type: "string", required: true, autocomplete: "workspace-file" }],
      },
      {
        name: "cd",
        description: "Move the session to another folder",
        level: "drive",
        options: [{ name: "folder", description: "The folder", type: "string", required: true, autocomplete: "cwd" }],
      },
      {
        name: "branch",
        description: "Switch the session's repository to a branch (made if it's new)",
        level: "drive",
        options: [
          { name: "name", description: "The branch", type: "string", required: true, autocomplete: "branch", maxLength: 200 },
        ],
      },
    ],
  },
  {
    name: "voice",
    description: "Bring teacode into your voice call",
    level: "drive",
    surfaces: ["discord"],
    subcommands: [
      { name: "join", description: "Join your voice channel: listen to everyone and talk", level: "drive" },
      { name: "listen", description: "Join (or stay in) your voice channel, only listening; replies go to its chat", level: "drive" },
      { name: "leave", description: "Leave the call", level: "drive" },
      { name: "hush", description: "Stop talking now", level: "chat" },
      {
        name: "switch",
        description: "Talk in a saved voice clone, or teacode's own voice (here and in later calls)",
        level: "drive",
        options: [{ name: "voice", description: "The voice", type: "string", required: true, autocomplete: "voice-clone" }],
      },
      {
        name: "delete",
        description: "Delete a saved voice clone (from ElevenLabs too)",
        level: "owner",
        options: [{ name: "voice", description: "The clone", type: "string", required: true, autocomplete: "voice-clone" }],
      },
      {
        name: "effort",
        description: "How hard I think in calls I talk in (default medium); with none, what it is now",
        level: "drive",
        options: [
          {
            name: "level",
            description: "The reasoning level",
            type: "string",
            choices: [
              { name: "Session's own", value: "session" },
              ...(["none", "low", "medium", "high", "xhigh"] as const).map((l) => ({ name: l, value: l })),
            ],
          },
        ],
      },
    ],
  },
  {
    name: "clone",
    description: "Clone someone's voice from the call for teacode to talk in (ElevenLabs)",
    level: "owner",
    surfaces: ["discord"],
    options: [
      { name: "user", description: "Whose voice", type: "user", required: true },
      { name: "seconds", description: "How much of their speech to gather (default 30)", type: "string", choices: [10, 30, 60, 120].map((n) => ({ name: `${n} seconds`, value: String(n) })) },
    ],
  },
  {
    name: "paste",
    description: "Paste the answer you Shared",
    // Anyone may paste what they copied: it was in front of them already.
    level: "view",
    surfaces: ["discord"],
    anywhere: true,
    options: [
      { name: "comment", description: "A line to go with it", type: "string", maxLength: 1000 },
      {
        name: "style",
        description: "How it's shown: tucked in a collapsible, or behind a View Response button",
        type: "string",
        choices: [
          { name: "collapsible", value: "collapsible" },
          { name: "button", value: "button" },
        ],
      },
    ],
  },
  { name: "Reply", description: "Ask teacode about this message", level: "chat", surfaces: ["discord"], kind: "message", anywhere: true },
  { name: "Share", description: "Copy this answer, to /paste it elsewhere", level: "view", surfaces: ["discord"], kind: "message", anywhere: true },
  // A friend's rewrite waits for the owner's review (the Prose lab); the owner's is kept at once.
  { name: "Fine Tune", description: "Write a better version of this answer", level: "chat", surfaces: ["discord"], kind: "message", anywhere: true },
];

const RANK: Record<CommandLevel, number> = { view: 0, chat: 1, drive: 2, owner: 3 };

/** Whether `have` (the owner, a guest's level, or nothing) meets `need`. */
export function meetsLevel(have: CommandLevel | null | undefined, need: CommandLevel): boolean {
  return have != null && RANK[have] >= RANK[need];
}

/** The commands a surface shows, in catalog order. */
export function commandsFor(surface: CommandSurface): CatalogCommand[] {
  return COMMAND_CATALOG.filter((c) => c.surfaces.includes(surface));
}

/** One command by name (throws for a name the catalog doesn't have: callers name their own). */
export function catalogCommand(name: string): CatalogCommand {
  const c = COMMAND_CATALOG.find((x) => x.name === name);
  if (!c) throw new Error(`No command ${name} in the catalog`);
  return c;
}

/**
 * What the composer's menu takes from a catalog entry: its name, words,
 * and who may use it.
 */
export function composerEntry(name: string): {
  name: string;
  description: string;
  hint?: string;
  detail?: string;
  ownerOnly: boolean;
  requiresChat?: boolean;
  requiresDrive?: boolean;
} {
  const c = catalogCommand(name);
  return {
    name: c.name,
    description: c.description,
    ...(c.hint ? { hint: c.hint } : {}),
    ...(c.detail ? { detail: c.detail } : {}),
    ownerOnly: c.level === "owner",
    ...(c.level === "chat" ? { requiresChat: true } : {}),
    ...(c.level === "drive" ? { requiresDrive: true } : {}),
  };
}
