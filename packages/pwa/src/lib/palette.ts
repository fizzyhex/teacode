// The app's colours, the desktop's (crates/teacode-ui/src/palette.rs): two schemes, both following
// the landscape of the hour. Lamplight keeps warm near-black surfaces and cream text all day, and
// only the highlight takes the scene's light; Adaptive tints the surfaces and the text as well.
// Status colours never move. test/palette.test.ts holds these to the desktop's values.

export type Scheme = "lamplight" | "adaptive";
export const SCHEMES: ReadonlyArray<{ id: Scheme; name: string }> = [
  { id: "lamplight", name: "Lamplight" },
  { id: "adaptive", name: "Adaptive" },
];

export type SceneName = "dawn" | "forest" | "coast" | "evening" | "dusk" | "night";
export const SCENES: readonly SceneName[] = ["dawn", "forest", "coast", "evening", "dusk", "night"];

/** The scene for an hour of the local day (0..=23). */
export function sceneAt(hour: number): SceneName {
  if (hour >= 5 && hour <= 7) return "dawn";
  if (hour >= 8 && hour <= 11) return "forest";
  if (hour >= 12 && hour <= 16) return "coast";
  if (hour >= 17 && hour <= 19) return "evening";
  if (hour >= 20 && hour <= 22) return "dusk";
  return "night";
}

/** The page, in every scheme at every hour: a scene's ground runs out into it. */
export const VOID = "#050505";

export interface Look {
  surface: string;
  elevated: string;
  popover: string;
  hover: string;
  active: string;
  muted: string;
  secondary: string;
  code: string;
  primary: string;
  /** The highlight: the light of the hour's landscape. */
  light: string;
}

type Neutrals = Omit<Look, "light">;

const LAMPLIGHT: Neutrals = {
  surface: "#0b0a09",
  elevated: "#13110f",
  popover: "#171412",
  hover: "#1b1816",
  active: "#23201d",
  muted: "#7a7166",
  secondary: "#aea599",
  code: "#ddd4c5",
  primary: "#f3ebdd",
};

const ADAPTIVE: Record<SceneName, Neutrals> = {
  dawn: {
    surface: "#0e0a0a",
    elevated: "#171011",
    popover: "#1b1314",
    hover: "#201718",
    active: "#2a1f20",
    muted: "#83716f",
    secondary: "#bba5a1",
    code: "#e3d2cc",
    primary: "#f8ece7",
  },
  forest: {
    surface: "#090c0a",
    elevated: "#0f1512",
    popover: "#131a16",
    hover: "#161e19",
    active: "#1d2821",
    muted: "#6e7e70",
    secondary: "#a4b2a4",
    code: "#d9dccb",
    primary: "#f3f3e4",
  },
  coast: {
    surface: "#080c0e",
    elevated: "#0d1417",
    popover: "#11191c",
    hover: "#131d21",
    active: "#19272c",
    muted: "#657c83",
    secondary: "#9db2b7",
    code: "#d3dcd9",
    primary: "#eef3ee",
  },
  evening: {
    surface: "#0e0a09",
    elevated: "#17100e",
    popover: "#1b1411",
    hover: "#201714",
    active: "#2a1e1a",
    muted: "#84705f",
    secondary: "#b8a398",
    code: "#e3d3c5",
    primary: "#f8eee3",
  },
  dusk: {
    surface: "#0a0b11",
    elevated: "#10121b",
    popover: "#141722",
    hover: "#191b27",
    active: "#212434",
    muted: "#70769a",
    secondary: "#a6abc4",
    code: "#d5d7e4",
    primary: "#eff0f8",
  },
  night: {
    surface: "#0c0a11",
    elevated: "#141019",
    popover: "#18141f",
    hover: "#1c1724",
    active: "#251e30",
    muted: "#7b7090",
    secondary: "#ada2bc",
    code: "#dbd1e0",
    primary: "#f3ecf4",
  },
};

const LIGHT: Record<SceneName, string> = {
  dawn: "#ffb5a3",
  forest: "#c4d884",
  coast: "#74cdbd",
  evening: "#ff9456",
  dusk: "#b6bff7",
  night: "#f0a3b9",
};

export function lookOf(scheme: Scheme, scene: SceneName): Look {
  return { ...(scheme === "adaptive" ? ADAPTIVE[scene] : LAMPLIGHT), light: LIGHT[scene] };
}

/** The style properties a look sets (styles.css declares them, so a change of look eases over). */
export const LOOK_VARS: Readonly<Record<keyof Look, string>> = {
  surface: "--bg-surface",
  elevated: "--bg-elevated",
  popover: "--bg-popover",
  hover: "--bg-hover",
  active: "--bg-active",
  muted: "--text-muted",
  secondary: "--text-secondary",
  code: "--text-code",
  primary: "--text-primary",
  light: "--accent-leaf",
};

/** Colours with a meaning of their own: the same in both schemes at every hour. */
export const PIGMENT = {
  green: "#86ba78",
  amber: "#ecc152",
  blue: "#7fabd6",
  red: "#e8655f",
  purple: "#b995d2",
  teal: "#6fd0c2",
  periwinkle: "#b3aff7",
  rose: "#e79ab4",
  peach: "#eba684",
} as const;

/** Warm greys that hold in either scheme, for pictures that are drawn once and kept. */
export const PAPER = {
  text: "#e8dfd0",
  textSoft: "#aea599",
  line: "#7a7166",
  edge: "#5b534a",
  fillHigh: "#201c19",
  fill: "#171412",
  ground: "#0b0a09",
} as const;
