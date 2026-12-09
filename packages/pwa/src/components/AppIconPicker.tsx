import { useState } from "preact/hooks";
import {
  APP_ICON_GROUPS,
  DEFAULT_APP_ICON,
  appIconHasForm,
  appIconUrl,
  type AppIconForm,
  type AppIconVariant,
} from "@teacode/protocol/app-icon";
import { currentAppIcon, setAppIcon } from "../state/app-icon.ts";
import { noteIconPickerDone } from "../state/reinstall.ts";
import { daemonSettings } from "../state/store.ts";

const FORMS: Array<{ form: AppIconForm; label: string; tip: string }> = [
  { form: "detailed", label: "Detailed", tip: "Textured, simplified at small sizes" },
  { form: "simple", label: "Simple", tip: "The flat drawing at every size (not oil)" },
  { form: "shape", label: "Shape", tip: "The art alone, no tile (enamel pins, oil paintings)" },
];

/** The forms a group's variants come in: "Detailed and Simple". */
function groupForms(variants: ReadonlyArray<{ id: AppIconVariant }>): string {
  return FORMS.filter((f) => variants.some((v) => appIconHasForm(v.id, f.form)))
    .map((f) => f.label)
    .join(" and ");
}

/** Devices -> This device -> App icon: eleven variants in four directions, and a form. */
export function AppIconPicker() {
  const icon = currentAppIcon(daemonSettings.value);
  const [open, setOpen] = useState(false);
  const group = APP_ICON_GROUPS.find((g) => g.variants.some((v) => v.id === icon.variant));
  const variant = group?.variants.find((v) => v.id === icon.variant);
  const isDefault = icon.variant === DEFAULT_APP_ICON.variant && icon.form === DEFAULT_APP_ICON.form;
  // The form the grid shows. Picking one applies it at once when the current
  // variant has it; a form the variant lacks (Shape on riso or glaze, Simple on oil)
  // only shows the variants that have it to pick from.
  const [viewPicked, setView] = useState<AppIconForm | null>(null);
  const view = viewPicked ?? icon.form;
  const pickForm = (form: AppIconForm) => {
    setView(form);
    if (appIconHasForm(icon.variant, form) && form !== icon.form) void setAppIcon({ variant: icon.variant, form });
  };

  return (
    <div class="mesh-card app-icon-card">
      <button
        type="button"
        class="app-icon-summary"
        aria-expanded={open}
        onClick={() => {
          if (open) noteIconPickerDone();
          setOpen(!open);
          setView(null);
        }}
      >
        <img class="app-icon-current" src={appIconUrl(icon, 128)} alt="" width={30} height={30} />
        <span class="mesh-row-copy">
          <span class="mesh-row-title">App icon</span>
          <span class="mesh-row-sub">
            {[group?.title, variant?.title, icon.form === "detailed" ? null : icon.form].filter(Boolean).join(" · ")}
            {isDefault ? " · default" : ""}
          </span>
        </span>
        <span class="app-icon-change">{open ? "Done" : "Change"}</span>
      </button>

      {open && (
        <div class="app-icon-body">
          <div class="app-icon-forms" role="radiogroup" aria-label="Form">
            {FORMS.map(({ form, label, tip }) => (
              <button
                key={form}
                type="button"
                role="radio"
                aria-checked={view === form}
                class={view === form ? "app-icon-form is-on" : "app-icon-form"}
                title={tip}
                onClick={() => pickForm(form)}
              >
                {label}
              </button>
            ))}
          </div>

          {APP_ICON_GROUPS.map((g) => {
            // A form a group lacks (Shape: riso, glaze; Simple: oil) greys it out and says why, once per group.
            const lacks = !g.variants.some((v) => appIconHasForm(v.id, view));
            return (
              <div key={g.direction} class={lacks ? "app-icon-group is-off" : "app-icon-group"}>
                <div class="app-icon-group-label">
                  {g.title}
                  {lacks && <span class="app-icon-group-why"> · {groupForms(g.variants)} only</span>}
                </div>
                <div class="app-icon-grid" role="radiogroup" aria-label={g.title}>
                  {g.variants.map((v) => {
                    const has = appIconHasForm(v.id, view);
                    const on = has && icon.variant === v.id && icon.form === view;
                    return (
                      <button
                        key={v.id}
                        type="button"
                        role="radio"
                        aria-checked={on}
                        class={on ? "app-icon-tile is-on" : "app-icon-tile"}
                        title={has ? v.title : `${v.title}: ${groupForms(g.variants)} only`}
                        disabled={!has}
                        onClick={() => void setAppIcon({ variant: v.id, form: view })}
                      >
                        <img src={appIconUrl({ variant: v.id, form: view }, 128)} alt={v.title} width={52} height={52} loading="lazy" />
                        <span class="app-icon-tile-name">{v.title}</span>
                        {v.id === DEFAULT_APP_ICON.variant && <span class="app-icon-default">Default</span>}
                      </button>
                    );
                  })}
                </div>
              </div>
            );
          })}

          <p class="app-icon-note">
            Changes the tab and desktop icons now. An installed app keeps its home-screen icon until it's reinstalled.
          </p>
        </div>
      )}
    </div>
  );
}
