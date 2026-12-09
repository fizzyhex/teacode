/**
 * The brewing throbber: a tiny cup whose tea deepens and lightens as it
 * steeps while two wisps of steam rise from it in turn. teacode's loading
 * glyph for small inline spots (for now, a tip being run).
 *
 * The paths and timing match the desktop's (crates/teacode-ui/src/brewing.rs,
 * assets/brew/): one 2 s loop; the tea goes from faint to full and back, each
 * wisp rises 2.5 units while fading in and out, the second half a loop
 * behind. With reduced motion it is a still, brewed cup (styles.css).
 */
export function Brewing({ size = 14, class: cls = "" }: { size?: number; class?: string }) {
  return (
    <svg
      class={`brewing ${cls}`.trim()}
      width={size}
      height={size}
      viewBox="0 0 16 16"
      role="img"
      aria-label="Running"
    >
      <g class="brewing-cup" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round">
        <path d="M3 8h8.5v1.6a3.4 3.4 0 0 1-3.4 3.4H6.4A3.4 3.4 0 0 1 3 9.6z" />
        <path d="M11.5 8.6h.6a1.65 1.65 0 0 1 0 3.3h-.9" />
        <path d="M2.5 15h10" />
      </g>
      <path class="brewing-tea" d="M4.1 9.1h6.3v.5a2.3 2.3 0 0 1-2.3 2.3H6.4a2.3 2.3 0 0 1-2.3-2.3z" />
      <g fill="none" stroke-width="1.2" stroke-linecap="round">
        <path class="brewing-steam" d="M5.6 6.2c-.9-.8.9-1.5 0-2.4" />
        <g transform="translate(3.3 0)">
          <path class="brewing-steam brewing-steam-late" d="M5.6 6.2c-.9-.8.9-1.5 0-2.4" />
        </g>
      </g>
    </svg>
  );
}
