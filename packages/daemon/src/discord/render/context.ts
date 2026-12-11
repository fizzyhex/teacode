export interface RenderContext {
  /** Custom emoji for a key (`check`, `box`), e.g. `<:check:123>`; undefined falls back to unicode. */
  emoji?(key: string): string | undefined;
  /** The attachment name when the adapter can upload this local image; undefined renders a text link. */
  localImage?(path: string): { name: string } | undefined;
  /** custom_id for a `[Label]("reply")` chip button; undefined renders the label in bold. */
  replyButton?(label: string, target: string): string | undefined;
  /** custom_id for a button that opens the file viewer (`range` is `12-40`). */
  fileButton?(path: string, range?: string): string | undefined;
}
