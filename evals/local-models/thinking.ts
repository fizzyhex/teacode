/**
 * How long a model thinks before its answer starts, by how the conversation reaches it: one long
 * message, the same request as a second turn (without and with the first turn's thinking sent
 * back), and a short follow-up. Each at effort high and low. Nothing limits the thinking but the
 * server's own rules, so max_tokens is large.
 *
 *   bun evals/local-models/thinking.ts --url http://127.0.0.1:18455/v1 --runs 2
 */
import { parseArgs } from "node:util";

const { values: args } = parseArgs({
  options: { url: { type: "string" }, runs: { type: "string", default: "2" }, tokens: { type: "string", default: "14000" } },
});
if (!args.url) throw new Error("--url is needed");
const base = args.url.replace(/\/$/, "");
const model = ((await (await fetch(`${base}/models`)).json()) as any).data[0].id;

const ASKED = "I'm planning a two-week trip through Portugal in late April with my parents, who are in their seventies. Trains or a rental car?";
const ANSWER = "For that mix I'd combine them. The line between Lisbon, Coimbra and Porto is quick and comfortable, so use trains there and skip city parking. Rent a car only for the parts trains serve badly: the Douro valley's side roads, or the Alentejo around Évora. Late April is mild, 12 to 20 degrees, with a few showers.";
const THOUGHT = "They want an answer to trains or car. Late April, parents in their seventies. Trains on the main line, a car for the Douro and the Alentejo. Keep it short.";
const LONG = "Write me the whole itinerary day by day, with where to stay, how long each leg takes, what to do if it rains, and where the walking is hard on older knees. Say why you chose each stop.";
const user = (content: string) => ({ role: "user", content });
const CASES: Record<string, any[]> = {
  "one message": [user(`${ASKED} I want trains between the cities and a car for the Douro. ${LONG}`)],
  "history, no thinking": [user(ASKED), { role: "assistant", content: ANSWER }, user(`That makes sense. ${LONG}`)],
  "history with thinking": [user(ASKED), { role: "assistant", content: ANSWER, reasoning_content: THOUGHT }, user(`That makes sense. ${LONG}`)],
  "short follow-up": [user(ASKED), { role: "assistant", content: ANSWER, reasoning_content: THOUGHT }, user("And is the Douro worth two nights?")],
};

for (const [name, conversation] of Object.entries(CASES)) {
  for (const effort of ["high", "low"]) {
    for (let run = 0; run < Number(args.runs); run++) {
      const messages = structuredClone(conversation);
      messages[0].content = `[${crypto.randomUUID()}] ${messages[0].content}`;
      const started = performance.now();
      const res = await fetch(`${base}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model, messages, stream: true, stream_options: { include_usage: true }, max_tokens: Number(args.tokens),
          temperature: 1, top_p: 1, min_p: 0.005, reasoning_effort: effort, chat_template_kwargs: { reasoning_effort: effort },
        }),
      });
      if (!res.ok || !res.body) throw new Error(`HTTP ${res.status} ${(await res.text()).slice(0, 300)}`);
      let [first, thought, answer, finish, buffer] = [0, "", "", "", ""];
      let usage: any;
      const decoder = new TextDecoder();
      for await (const bytes of res.body as unknown as AsyncIterable<Uint8Array>) {
        buffer += decoder.decode(bytes, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop()!;
        for (const line of lines) {
          if (!line.startsWith("data:") || line.includes("[DONE]")) continue;
          const chunk = JSON.parse(line.slice(5));
          const choice = chunk.choices?.[0];
          if (choice?.delta?.content) first ||= performance.now();
          answer += choice?.delta?.content ?? "";
          thought += choice?.delta?.reasoning_content ?? choice?.delta?.reasoning ?? "";
          finish = choice?.finish_reason ?? finish;
          if (chunk.usage) usage = chunk.usage;
        }
      }
      const seconds = (at: number) => ((at - started) / 1000).toFixed(1);
      console.log(`${name} | ${effort} | ${usage?.completion_tokens} tokens | thought ${thought.length} chars | answer after ${first ? seconds(first) : "-"} s, ${answer.length} chars | done ${seconds(performance.now())} s | ${finish}`);
    }
  }
}
