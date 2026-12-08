import type { SessionSummary } from "../lib/protocol.ts";
import { folderChip } from "../lib/format.ts";
import { Icon } from "./Icon.tsx";

/**
 * The composer's working-folder chip. A new session shows the default folder it will get as
 * pending (dimmed italic, "Created when you send your first message"); its X unsets it to `~`,
 * where the chip then reads `~`. Once made it shows the folder like any other.
 */
export function FolderChip({ session, onUnset }: { session: Pick<SessionSummary, "cwd" | "pendingCwd">; onUnset: () => void }) {
  const chip = folderChip(session);
  return (
    <span class={`folder-chip folder-chip-${chip.kind}`} title={chip.title}>
      <Icon name="folder" class="icon-xs" />
      <span class="folder-chip-name">{chip.label}</span>
      {chip.clearable && (
        <button
          type="button"
          class="folder-chip-clear"
          onClick={onUnset}
          aria-label="Use your home folder"
          title="Use your home folder"
        >
          <Icon name="x" class="icon-2xs" />
        </button>
      )}
    </span>
  );
}
