// The card over the composer while the draft starts with one of teacode's
// slash commands: its syntax, what it does, and the argument typed.
// Mirrors `render_command_card` in crates/teacode-ui/src/app/commands.rs.
import { commandInfo, type SlashInput } from "../lib/composer.ts";
import { Icon } from "./Icon.tsx";

export function CommandCard(props: { input: SlashInput; onCancel: () => void }) {
  const { command, args, valid } = props.input;
  return (
    <div class="command-card" role="status" aria-label={`/${command.name} command`}>
      <div class="command-card-head">
        <Icon name={command.icon} class="icon-sm command-card-icon" />
        <span class="command-card-name">/{command.name}</span>
        {command.hint && <span class="command-card-hint">{command.hint}</span>}
        {args && <span class={valid ? "command-card-arg" : "command-card-arg command-card-arg-bad"}>{args}</span>}
        <button
          type="button"
          class="icon-btn icon-btn-xs command-card-close"
          aria-label="Cancel command"
          onPointerDown={(e) => e.preventDefault()}
          onClick={props.onCancel}
        >
          <Icon name="x" />
        </button>
      </div>
      <div class="command-card-info">{commandInfo(command)}</div>
    </div>
  );
}
