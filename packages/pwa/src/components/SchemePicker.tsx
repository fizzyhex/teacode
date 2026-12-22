import { LOOK_VARS, SCHEMES, lookOf, type Look } from "../lib/palette.ts";
import { chooseScheme, scene, scheme } from "../state/theme.ts";

/** Devices -> This device -> Colours: the two schemes, each a small teacode in its colours for this hour. */
export function SchemePicker() {
  return (
    <div class="mesh-card scheme-card">
      <div class="mesh-row-copy">
        <span class="mesh-row-title">Colours</span>
        <span class="mesh-row-sub scheme-sub">The highlight follows the time of day. Adaptive tints everything else too.</span>
      </div>
      <div class="scheme-tiles" role="radiogroup" aria-label="Colours">
        {SCHEMES.map(({ id, name }) => {
          const on = scheme.value === id;
          const look = lookOf(id, scene.value);
          const style = Object.fromEntries(Object.entries(LOOK_VARS).map(([ink, v]) => [v, look[ink as keyof Look]]));
          return (
            <button
              key={id}
              type="button"
              role="radio"
              aria-checked={on}
              class={on ? "scheme-tile is-on" : "scheme-tile"}
              onClick={() => chooseScheme(id)}
            >
              <span class="scheme-mini" style={style} aria-hidden="true">
                <span class="scheme-mini-side">
                  <i />
                  <i class="is-chosen" />
                  <i />
                </span>
                <span class="scheme-mini-chat">
                  <i />
                  <i />
                  <i />
                </span>
              </span>
              <span class="scheme-name">{name}</span>
            </button>
          );
        })}
      </div>
    </div>
  );
}
