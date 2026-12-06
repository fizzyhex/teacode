# Provider logos

These SVGs identify the agent CLIs and model vendors that TeaCode can drive.
Every logo is a trademark of its owner. TeaCode uses them only to name the
vendor (nominative use), not to suggest endorsement.

## Sources

- **LobeHub Icons** (`@lobehub/icons-static-svg` 1.107.0, MIT licence,
  https://github.com/lobehub/lobe-icons). Every file not listed below comes
  from here. The `width`, `height`, `style` and `<title>` attributes were
  stripped so the renderer can size the logos itself.
- **Orca** (`stablyai/orca`, MIT licence, Copyright (c) 2026 Lovecast Inc.):
  - `droid.svg` (Factory Droid), from `provider-icons.tsx`.
  - `omp.svg` (Oh My Pi), from `agent-icon-glyphs.tsx`. Its `oklch` gradient
    stops are approximated as sRGB hex.

Augment (Auggie) has no vector mark in either source, so the UI draws a
monogram badge for it instead.

Monochrome logos use `fill="currentColor"`. The UI replaces that colour with
the theme's text colour when it rasterises them.
