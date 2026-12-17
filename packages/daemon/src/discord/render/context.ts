export type LocalEmbed =
  | { name: string; kind?: undefined }
  | { name: string; kind: "file" }
  | { name: string; kind: "too-big" }
  | { name: string; kind: "svg"; source: string; fallbackName: string };

export interface RenderContext {
  /** Custom emoji for a key (`check`, `box`), e.g. `<:check:123>`; undefined falls back to unicode. */
  emoji?(key: string): string | undefined;
  /**
   * How a local file embedded with image syntax goes up; undefined renders a text link.
   * An image (no `kind`) shows in a gallery; `svg` is rasterized to `name` (a .webp; on
   * failure `fallbackName`, the .svg itself, is attached instead); `file` is attached as
   * a file (audio, video, anything else); `too-big` leaves a note naming it.
   */
  localImage?(path: string): LocalEmbed | undefined;
  /**
   * A local file a plain link points at (`[song](./song.mp3)`, `[the zip](./out.zip)`;
   * never a link to lines): `file` attaches it (the link keeps its words, without the
   * target); undefined: the link shows as before.
   */
  linkedFile?(path: string): Extract<LocalEmbed, { kind: "file" | "too-big" }> | undefined;
  /** custom_id for a `[Label]("reply")` chip button; undefined renders the label in bold. */
  replyButton?(label: string, target: string): string | undefined;
  /** custom_id for a button that opens the file viewer (`range` is `12-40`). */
  fileButton?(path: string, range?: string): string | undefined;
}
