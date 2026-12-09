import { useState } from "preact/hooks";
import {
  APP_ICON_GROUPS,
  DEFAULT_APP_ICON,
  appIconHasForm,
  appIconUrl,
  type AppIconForm,
} from "@teacode/protocol/app-icon";
import { currentAppIcon, setAppIcon } from "../state/app-icon.ts";
import { noteIconPickerDone } from "../state/reinstall.ts";
import { daemonSettings } from "../state/store.ts";

const FORMS: Array<{ form: AppIconForm; label: string; tip: string }> = [
  { form: "detailed", label: "Detailed", tip: "Textured, simplified at small sizes" },
  { form: "simple", label: "Simple", tip: "The flat drawing at every size" },
  { form: "shape", label: "Shape", tip: "The pin alone, no tile (enamel pins)" },
];

/** Devices -> This device -> App icon: nine variants in three directions, and a form. */
export function AppIconPicker() {
  const icon = currentAppIcon(daemonSettings.value);
  const [open, setOpen] = useState(false);
  const group = APP_ICON_GROUPS.find((g) => g.variants.some((v) => v.id === icon.variant));
  const variant = group?.variants.find((v) => v.id === icon.variant);
  const isDefault = icon.variant === DEFAULT_APP_ICON.variant && icon.form === DEFAULT_APP_ICON.form;

  return (
    <div class="mesh-card app-icon-card">
      <button
        type="button"
        class="app-icon-summary"
        aria-expanded={open}
        onClick={() => {
          if (open) noteIconPickerDone();
          setOpen(!open);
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
            {FORMS.map(({ form, label, tip }) => {
              const available = appIconHasForm(icon.variant, form);
              return (
                <button
                  key={form}
                  type="button"
                  role="radio"
                  aria-checked={icon.form === form}
                  class={icon.form === form ? "app-icon-form is-on" : "app-icon-form"}
                  disabled={!available}
                  title={available ? tip : "Enamel pins only"}
                  onClick={() => void setAppIcon({ variant: icon.variant, form })}
                >
                  {label}
                </button>
              );
            })}
          </div>

          {APP_ICON_GROUPS.map((g) => (
            <div key={g.direction} class="app-icon-group">
              <div class="app-icon-group-label">{g.title}</div>
              <div class="app-icon-grid" role="radiogroup" aria-label={g.title}>
                {g.variants.map((v) => {
                  // Each tile previews the chosen form where the variant has it.
                  const form = appIconHasForm(v.id, icon.form) ? icon.form : "detailed";
                  const on = icon.variant === v.id;
                  return (
                    <button
                      key={v.id}
                      type="button"
                      role="radio"
                      aria-checked={on}
                      class={on ? "app-icon-tile is-on" : "app-icon-tile"}
                      title={v.title}
                      onClick={() => void setAppIcon({ variant: v.id, form })}
                    >
                      <img src={appIconUrl({ variant: v.id, form }, 128)} alt={v.title} width={52} height={52} loading="lazy" />
                      <span class="app-icon-tile-name">{v.title}</span>
                      {v.id === DEFAULT_APP_ICON.variant && <span class="app-icon-default">Default</span>}
                    </button>
                  );
                })}
              </div>
            </div>
          ))}

          <p class="app-icon-note">
            Changes the tab and desktop icons now. An installed app keeps its home-screen icon until it's reinstalled.
          </p>
        </div>
      )}
    </div>
  );
}
