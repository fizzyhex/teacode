// The app icon options (Devices -> This device -> App icon). No zod here: the PWA imports it.
// Files: assets/icon/app (scripts/icon/build_icons.py); desktop mirror: crates/teacode-ui/src/app_icon.rs.

/** The options, grouped by direction; the default comes first. */
export const APP_ICON_GROUPS = [
  {
    direction: "riso",
    title: "Risograph",
    variants: [
      { id: "riso-green-orange", title: "Green + orange" },
      { id: "riso-teal-pink", title: "Teal + pink" },
      { id: "riso-blue-yellow", title: "Blue + yellow" },
    ],
  },
  {
    direction: "enamel",
    title: "Enamel pin",
    variants: [
      { id: "enamel-black-nickel", title: "Black nickel + cream" },
      { id: "enamel-gold", title: "Gold + celadon" },
      { id: "enamel-silver-cobalt", title: "Silver + cobalt" },
    ],
  },
  {
    direction: "glaze",
    title: "Ceramic glaze",
    variants: [
      { id: "glaze-shino", title: "Shino" },
      { id: "glaze-tenmoku", title: "Tenmoku" },
      { id: "glaze-oribe", title: "Oribe" },
    ],
  },
] as const;

export const APP_ICON_VARIANTS = [
  "enamel-black-nickel",
  "enamel-gold",
  "enamel-silver-cobalt",
  "glaze-shino",
  "glaze-tenmoku",
  "glaze-oribe",
  "riso-teal-pink",
  "riso-blue-yellow",
  "riso-green-orange",
] as const;
export type AppIconVariant = (typeof APP_ICON_VARIANTS)[number];

/** "detailed" textures from 128px up; "simple" is the flat drawing at every size; "shape" is the pin alone (enamel only). */
export const APP_ICON_FORMS = ["detailed", "simple", "shape"] as const;
export type AppIconForm = (typeof APP_ICON_FORMS)[number];

export interface AppIcon {
  variant: AppIconVariant;
  form: AppIconForm;
}

/**
 * What a device shows until someone picks an icon. Only a pick is saved (settings.json
 * has no `appIcon` until then), so changing this moves everyone who never chose and
 * leaves every explicit choice alone. Was enamel-black-nickel until 2026-12.
 */
export const DEFAULT_APP_ICON: AppIcon = { variant: "riso-green-orange", form: "detailed" };

/** Whether a variant comes in `form` (only the enamel pins have a shape). */
export function appIconHasForm(variant: AppIconVariant, form: AppIconForm): boolean {
  return form !== "shape" || variant.startsWith("enamel-");
}

/** The asset name: `<variant>`, `<variant>-simple` or `<variant>-shape` (a form the variant lacks reads as detailed). */
export function appIconId(icon: AppIcon): string {
  return icon.form === "detailed" || !appIconHasForm(icon.variant, icon.form) ? icon.variant : `${icon.variant}-${icon.form}`;
}

/** Where the daemon serves an option's PNG; sizes 32, 128, 256 and 512. */
export function appIconUrl(icon: AppIcon, size: 32 | 128 | 256 | 512): string {
  return `/icons/app/${appIconId(icon)}-${size}.png`;
}
