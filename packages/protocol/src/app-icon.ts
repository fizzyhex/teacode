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
  {
    direction: "oil",
    title: "Oil painting",
    variants: [
      { id: "oil-green-orange", title: "Green + orange" },
      { id: "oil-prussian-ochre", title: "Prussian blue + ochre" },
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
  "oil-green-orange",
  "oil-prussian-ochre",
] as const;
export type AppIconVariant = (typeof APP_ICON_VARIANTS)[number];

/**
 * "detailed" textures from 128px up (the oil painting: on a canvas tile); "simple" is the
 * flat drawing at every size (not oil); "shape" is the art alone on transparency (enamel, oil).
 */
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

/** Whether a variant comes in `form`: only the enamel pins and the oil paintings have a shape, and oil has no simple form. */
export function appIconHasForm(variant: AppIconVariant, form: AppIconForm): boolean {
  if (form === "shape") return variant.startsWith("enamel-") || variant.startsWith("oil-");
  if (form === "simple") return !variant.startsWith("oil-");
  return true;
}

/** The asset name: `<variant>`, `<variant>-simple` or `<variant>-shape` (a form the variant lacks reads as detailed). */
export function appIconId(icon: AppIcon): string {
  return icon.form === "detailed" || !appIconHasForm(icon.variant, icon.form) ? icon.variant : `${icon.variant}-${icon.form}`;
}

/** Where the daemon serves an option's PNG; sizes 32, 128, 256 and 512. */
export function appIconUrl(icon: AppIcon, size: 32 | 128 | 256 | 512): string {
  return `/icons/app/${appIconId(icon)}-${size}.png`;
}

/** Whether the option is free-standing art on transparency (a "shape"), not a tile. */
export function appIconIsTransparent(id: string): boolean {
  return id.endsWith("-shape");
}

/**
 * The home-screen (apple-touch / maskable) PNG: a tile as it is, but a shape on an
 * opaque backing inside the maskable safe zone, since iOS fills transparency with
 * black and Android crops to its mask. Sizes 256 and 512.
 */
export function appIconHomeScreenUrl(icon: AppIcon, size: 256 | 512): string {
  const id = appIconId(icon);
  return appIconIsTransparent(id) ? `/icons/app/${id}-backed-${size}.png` : `/icons/app/${id}-${size}.png`;
}
