import { z } from "zod";

// ---------------------------------------------------------------------------
// Asks: multiple-choice questions an agent puts to the user (`tc ask`, and
// Claude Code's own AskUserQuestion, routed here). The same shape as Claude's
// AskUserQuestion: 1-4 questions, each with a short header chip and 2-4
// options; the user may always answer "Other" with free text instead, and add
// notes.
// ---------------------------------------------------------------------------

export const ASK_LIMITS = {
  questions: { min: 1, max: 4 },
  options: { min: 2, max: 4 },
  header: 12,
  label: 60,
  question: 1000,
  description: 400,
  preview: 4000,
  /** Free text ("Other") and notes. */
  text: 4000,
} as const;

export const AskOptionSchema = z.object({
  label: z.string().trim().min(1).max(ASK_LIMITS.label),
  description: z.string().trim().max(ASK_LIMITS.description),
  /** Markdown or monospace content shown beside the options (mockups, code, diagrams). */
  preview: z.string().max(ASK_LIMITS.preview).optional(),
});
export type AskOption = z.infer<typeof AskOptionSchema>;

export const AskQuestionSchema = z.object({
  question: z.string().trim().min(1).max(ASK_LIMITS.question),
  /** A short chip, 12 characters or fewer. */
  header: z.string().trim().min(1).max(ASK_LIMITS.header),
  options: z.array(AskOptionSchema).min(ASK_LIMITS.options.min).max(ASK_LIMITS.options.max),
  multiSelect: z.boolean().default(false),
});
export type AskQuestion = z.infer<typeof AskQuestionSchema>;

export const AskQuestionsSchema = z
  .array(AskQuestionSchema)
  .min(ASK_LIMITS.questions.min)
  .max(ASK_LIMITS.questions.max)
  .superRefine((questions, ctx) => {
    const seen = new Set<string>();
    questions.forEach((q, qi) => {
      if (seen.has(q.question)) {
        ctx.addIssue({ code: "custom", path: [qi, "question"], message: "duplicate question text (answers are keyed by it)" });
      }
      seen.add(q.question);
      const labels = new Set<string>();
      q.options.forEach((o, oi) => {
        const key = o.label.toLowerCase();
        if (labels.has(key)) ctx.addIssue({ code: "custom", path: [qi, "options", oi, "label"], message: "duplicate label" });
        if (key === "other") {
          ctx.addIssue({ code: "custom", path: [qi, "options", oi, "label"], message: '"Other" is added automatically' });
        }
        labels.add(key);
      });
    });
  });

/** Per question text: the chosen option labels, plus any free text ("Other"). */
export const AskAnswersSchema = z.record(z.string(), z.array(z.string().max(ASK_LIMITS.text)).max(ASK_LIMITS.options.max + 1));
export type AskAnswers = z.infer<typeof AskAnswersSchema>;
/** Per question text: the user's notes on their answer. */
export const AskNotesSchema = z.record(z.string(), z.string().max(ASK_LIMITS.text));
export type AskNotes = z.infer<typeof AskNotesSchema>;

export const AskStatusSchema = z.enum(["pending", "answered", "dismissed"]);
export type AskStatus = z.infer<typeof AskStatusSchema>;

export const AskInfoSchema = z.object({
  /** Short id; the agent sees it as `ask-<id>`. */
  id: z.string(),
  sessionId: z.string(),
  /** Set when a subagent asked (its tab shows the card). */
  subagentId: z.string().optional(),
  questions: z.array(AskQuestionSchema),
  status: AskStatusSchema,
  /** `tc ask --needed-to-continue=false`: the agent kept working while it waits. */
  background: z.boolean().default(false),
  /** Who asked, for display ("Claude Code"). */
  agent: z.string().optional(),
  createdAt: z.string(),
  resolvedAt: z.string().optional(),
  /** Display name of who answered or dismissed it. */
  resolvedBy: z.string().optional(),
  answers: AskAnswersSchema.optional(),
  notes: AskNotesSchema.optional(),
  /** Why it was dismissed, if the user said. */
  reason: z.string().optional(),
  /** `~/.chat/...` path of the ask's .md file. */
  path: z.string(),
});
export type AskInfo = z.infer<typeof AskInfoSchema>;

/** The option labels and free text of one answer, split. */
export function splitAskAnswer(q: AskQuestion, values: string[] | undefined): { labels: string[]; other?: string } {
  const labels: string[] = [];
  let other: string | undefined;
  for (const v of values ?? []) {
    if (q.options.some((o) => o.label === v)) labels.push(v);
    else if (v.trim()) other = v.trim();
  }
  return other !== undefined ? { labels, other } : { labels };
}

/** Problems with an answer set (empty when it's acceptable). */
export function askAnswerProblems(questions: AskQuestion[], answers: AskAnswers): string[] {
  const problems: string[] = [];
  const known = new Set(questions.map((q) => q.question));
  for (const key of Object.keys(answers)) if (!known.has(key)) problems.push(`Unknown question: ${key}`);
  for (const q of questions) {
    const { labels, other } = splitAskAnswer(q, answers[q.question]);
    const count = labels.length + (other ? 1 : 0);
    if (count === 0) problems.push(`No answer for: ${q.question}`);
    else if (!q.multiSelect && count > 1) problems.push(`Pick one answer for: ${q.question}`);
  }
  return problems;
}

/**
 * Parse `tc ask` input: `{"questions":[...]}`, a bare array of questions, or
 * one question object. Errors are short lines an agent can act on.
 */
export function parseAskQuestions(input: unknown): { ok: true; questions: AskQuestion[] } | { ok: false; errors: string[] } {
  let raw = input;
  if (typeof raw === "string") {
    try {
      raw = JSON.parse(raw);
    } catch (err) {
      return { ok: false, errors: [`Invalid JSON: ${err instanceof Error ? err.message : String(err)}`] };
    }
  }
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const obj = raw as Record<string, unknown>;
    if ("questions" in obj) raw = obj.questions;
    else if ("question" in obj) raw = [obj];
  }
  if (!Array.isArray(raw)) return { ok: false, errors: ['Expected {"questions":[...]} or an array of questions.'] };
  const parsed = AskQuestionsSchema.safeParse(raw);
  if (parsed.success) return { ok: true, questions: parsed.data };
  const errors = parsed.error.issues.slice(0, 8).map((issue) => {
    const where = issue.path.map((p) => (typeof p === "number" ? `[${p}]` : `.${p}`)).join("");
    return `questions${where}: ${issueText(issue)}`;
  });
  return { ok: false, errors };
}

function issueText(issue: z.ZodIssue): string {
  switch (issue.code) {
    case "too_big":
      return issue.type === "string" ? `at most ${issue.maximum} characters` : `at most ${issue.maximum} items`;
    case "too_small":
      return issue.type === "string"
        ? issue.minimum === 1
          ? "required (non-empty)"
          : `at least ${issue.minimum} characters`
        : `at least ${issue.minimum} items`;
    case "invalid_type":
      return issue.received === "undefined" ? `required (${issue.expected})` : `expected ${issue.expected}, got ${issue.received}`;
    default:
      return issue.message;
  }
}
