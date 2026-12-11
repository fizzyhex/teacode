import type { JSX } from "preact";

export type IconName =
  | "arrow-bend-down-right"
  | "at"
  | "book-open"
  | "file-text"
  | "arrow-left"
  | "arrows-in-simple"
  | "eraser"
  | "arrow-down"
  | "arrow-clockwise"
  | "battery-charging"
  | "bell"
  | "bell-slash"
  | "bell-ringing"
  | "broadcast"
  | "calendar-blank"
  | "caret-down"
  | "caret-up"
  | "chat-circle"
  | "check"
  | "clock"
  | "copy"
  | "device-mobile"
  | "envelope-simple"
  | "folder"
  | "magnifying-glass"
  | "paper-plane-right-fill"
  | "paperclip"
  | "pause"
  | "question"
  | "pencil-simple"
  | "play-fill"
  | "minus"
  | "plus"
  | "push-pin-fill"
  | "shield-check"
  | "shield-fill"
  | "shield-star"
  | "hand-palm"
  | "lock-simple-open"
  | "sign-in"
  | "sparkle"
  | "stack"
  | "stop-fill"
  | "teacup-fill"
  | "terminal"
  | "timer"
  | "gauge"
  | "trash"
  | "dots-three"
  | "warning"
  | "x"
  | "arrow-bend-up-left"
  | "download-simple"
  | "file"
  | "globe"
  | "image"
  | "laptop"
  | "link"
  | "arrow-square-out"
  | "checks"
  | "caret-right"
  | "desktop"
  | "windows-logo"
  | "apple-logo"
  | "linux-logo"
  | "android-logo";

/** The OS mark for a device (`os` as the daemon reports it: win32, darwin, linux, android). */
export function osIconName(os?: string | null): IconName {
  switch (os?.toLowerCase()) {
    case "win32":
    case "windows":
      return "windows-logo";
    case "darwin":
    case "macos":
    case "ios":
      return "apple-logo";
    case "linux":
      return "linux-logo";
    case "android":
      return "android-logo";
    default:
      return "desktop";
  }
}

interface IconProps {
  name: IconName;
  class?: string;
}

/**
 * Phosphor icons matching `crates/teacode-ui/assets/icons/*.svg`.
 * Rendered as pure SVG elements so they inherit `currentColor` and require no inline styles.
 */
export function Icon({ name, class: className }: IconProps): JSX.Element {
  const cls = className ? `icon ${className}` : "icon";

  switch (name) {
    case "arrow-bend-down-right":
      return (
        <svg class={cls} viewBox="0 0 256 256" aria-hidden="true">
          <polyline points="176 104 224 152 176 200" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="18" />
          <path d="M32,56a96,96,0,0,0,96,96h96" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="18" />
        </svg>
      );
    case "arrow-left":
      return (
        <svg class={cls} viewBox="0 0 256 256" aria-hidden="true">
          <line x1="216" y1="128" x2="40" y2="128" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="18" />
          <polyline points="112 56 40 128 112 200" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="18" />
        </svg>
      );
    case "arrow-down":
      return (
        <svg class={cls} viewBox="0 0 256 256" fill="currentColor" aria-hidden="true">
          <path d="M205.66,149.66l-72,72a8,8,0,0,1-11.32,0l-72-72a8,8,0,0,1,11.32-11.32L120,196.69V40a8,8,0,0,1,16,0V196.69l58.34-58.35a8,8,0,0,1,11.32,11.32Z" />
        </svg>
      );
    case "arrow-clockwise":
      return (
        <svg class={cls} viewBox="0 0 256 256" aria-hidden="true">
          <polyline points="176 96 224 96 224 48" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="18" />
          <path d="M190.23,190.23a88,88,0,1,1,0-124.46L224,96" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="18" />
        </svg>
      );
    case "battery-charging":
      return (
        <svg class={cls} viewBox="0 0 256 256" aria-hidden="true">
          <line x1="248" y1="96" x2="248" y2="160" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="18" />
          <rect x="16" y="64" width="200" height="128" rx="16" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="18" />
          <polyline points="116 160 132 128 100 128 116 96" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="18" />
        </svg>
      );
    case "bell":
      return (
        <svg class={cls} viewBox="0 0 256 256" fill="currentColor" aria-hidden="true">
          <path d="M221.8,175.94C216.25,166.38,208,139.33,208,104a80,80,0,1,0-160,0c0,35.34-8.26,62.38-13.81,71.94A16,16,0,0,0,48,200H88.81a40,40,0,0,0,78.38,0H208a16,16,0,0,0,13.8-24.06ZM128,216a24,24,0,0,1-22.62-16h45.24A24,24,0,0,1,128,216ZM48,184c7.7-13.24,16-43.92,16-80a64,64,0,1,1,128,0c0,36.05,8.28,66.73,16,80Z" />
        </svg>
      );
    case "bell-slash":
      return (
        <svg class={cls} viewBox="0 0 256 256" fill="currentColor" aria-hidden="true">
          <path d="M53.92,34.62A8,8,0,1,0,42.08,45.38L58.82,63.8A79.59,79.59,0,0,0,48,104c0,35.34-8.26,62.38-13.81,71.94A16,16,0,0,0,48,200H88.8a40,40,0,0,0,78.4,0h15.44l19.44,21.38a8,8,0,1,0,11.84-10.76ZM128,216a24,24,0,0,1-22.62-16h45.24A24,24,0,0,1,128,216ZM48,184c7.7-13.24,16-43.92,16-80a63.65,63.65,0,0,1,6.26-27.62L168.09,184Zm166-4.73a8.13,8.13,0,0,1-2.93.55,8,8,0,0,1-7.44-5.08C196.35,156.19,192,129.75,192,104A64,64,0,0,0,96.43,48.31a8,8,0,0,1-7.9-13.91A80,80,0,0,1,208,104c0,35.35,8.05,58.59,10.52,64.88A8,8,0,0,1,214,179.25Z" />
        </svg>
      );
    case "bell-ringing":
      return (
        <svg class={cls} viewBox="0 0 256 256" aria-hidden="true">
          <path d="M56,104a72,72,0,0,1,144,0c0,35.82,8.3,64.6,14.9,76A8,8,0,0,1,208,192H48a8,8,0,0,1-6.88-12C47.71,168.6,56,139.81,56,104Z" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="18" />
          <path d="M96,192a32,32,0,0,0,64,0" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="18" />
          <path d="M183.25,24a104.58,104.58,0,0,1,40.75,40" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="18" />
          <path d="M32,64A104.58,104.58,0,0,1,72.75,24" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="18" />
        </svg>
      );
    case "broadcast":
      return (
        <svg class={cls} viewBox="0 0 256 256" aria-hidden="true">
          <circle cx="128" cy="128" r="24" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="18" />
          <path d="M181.67,80a71.94,71.94,0,0,1,0,96" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="18" />
          <path d="M74.33,176a71.94,71.94,0,0,1,0-96" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="18" />
          <path d="M208,49.62a111.88,111.88,0,0,1,0,156.76" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="18" />
          <path d="M48,206.38A111.88,111.88,0,0,1,48,49.62" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="18" />
        </svg>
      );
    case "calendar-blank":
      return (
        <svg class={cls} viewBox="0 0 256 256" aria-hidden="true">
          <rect x="40" y="40" width="176" height="176" rx="8" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="18" />
          <line x1="176" y1="24" x2="176" y2="56" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="18" />
          <line x1="80" y1="24" x2="80" y2="56" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="18" />
          <line x1="40" y1="88" x2="216" y2="88" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="18" />
        </svg>
      );
    case "caret-right":
      return (
        <svg class={cls} viewBox="0 0 256 256" fill="currentColor" aria-hidden="true">
          <path d="M181.66,133.66l-80,80a8,8,0,0,1-11.32-11.32L164.69,128,90.34,53.66a8,8,0,0,1,11.32-11.32l80,80A8,8,0,0,1,181.66,133.66Z" />
        </svg>
      );
    case "desktop":
      return (
        <svg class={cls} viewBox="0 0 256 256" aria-hidden="true">
          <rect x="32" y="48" width="192" height="144" rx="16" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="18" />
          <line x1="160" y1="224" x2="96" y2="224" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="18" />
          <line x1="32" y1="152" x2="224" y2="152" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="18" />
          <line x1="128" y1="192" x2="128" y2="224" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="18" />
        </svg>
      );
    // The flat four-pane Windows mark (same path as crates/teacode-ui/assets/icons/windows-logo.svg).
    case "windows-logo":
      return (
        <svg class={cls} viewBox="0 0 256 256" fill="currentColor" aria-hidden="true">
          <rect x="32" y="32" width="86" height="86" rx="6" />
          <rect x="138" y="32" width="86" height="86" rx="6" />
          <rect x="32" y="138" width="86" height="86" rx="6" />
          <rect x="138" y="138" width="86" height="86" rx="6" />
        </svg>
      );
    case "apple-logo":
      return (
        <svg class={cls} viewBox="0 0 256 256" fill="currentColor" aria-hidden="true">
          <path d="M223.3,169.59a8.07,8.07,0,0,0-2.8-3.4C203.53,154.53,200,134.64,200,120c0-17.67,13.47-33.06,21.5-40.67a8,8,0,0,0,0-11.62C208.82,55.74,187.82,48,168,48a72.2,72.2,0,0,0-40,12.13,71.56,71.56,0,0,0-90.71,9.09A74.63,74.63,0,0,0,16,123.4a127.06,127.06,0,0,0,40.14,89.73A39.8,39.8,0,0,0,83.59,224h87.68a39.84,39.84,0,0,0,29.12-12.57,125,125,0,0,0,17.82-24.6C225.23,174,224.33,172,223.3,169.59Zm-34.63,30.94a23.76,23.76,0,0,1-17.4,7.47H83.59a23.82,23.82,0,0,1-16.44-6.51A111.14,111.14,0,0,1,32,123,58.5,58.5,0,0,1,48.65,80.47,54.81,54.81,0,0,1,88,64h.78A55.45,55.45,0,0,1,123,76.28a8,8,0,0,0,10,0A55.44,55.44,0,0,1,168,64a70.64,70.64,0,0,1,36,10.35c-13,14.52-20,30.47-20,45.65,0,23.77,7.64,42.73,22.18,55.3A105.82,105.82,0,0,1,188.67,200.53ZM128.23,30A40,40,0,0,1,167,0h1a8,8,0,0,1,0,16h-1a24,24,0,0,0-23.24,18,8,8,0,1,1-15.5-4Z" />
        </svg>
      );
    case "linux-logo":
      return (
        <svg class={cls} viewBox="0 0 256 256" fill="currentColor" aria-hidden="true">
          <path d="M229,214.25A8,8,0,0,1,217.76,213C216.39,211.27,184,169.86,184,88A56,56,0,0,0,72,88c0,81.86-32.37,123.27-33.75,125a8,8,0,0,1-12.51-10c.15-.2,7.69-9.9,15.13-28.74C47.77,156.8,56,127.64,56,88a72,72,0,0,1,144,0c0,39.64,8.23,68.8,15.13,86.28,7.48,18.94,15.06,28.64,15.14,28.74A8,8,0,0,1,229,214.25ZM100,88a12,12,0,1,0,12,12A12,12,0,0,0,100,88Zm68,12a12,12,0,1,0-12,12A12,12,0,0,0,168,100ZM99.58,128.84a8,8,0,0,0-7.15,14.31l32,16a7.94,7.94,0,0,0,7.15,0l32-16a8,8,0,0,0-7.16-14.31L128,143.05ZM128,176a54.07,54.07,0,0,0-47,28.11,8,8,0,1,0,14,7.78,37.35,37.35,0,0,1,66,0,8,8,0,0,0,14-7.78A54.07,54.07,0,0,0,128,176Z" />
        </svg>
      );
    case "android-logo":
      return (
        <svg class={cls} viewBox="0 0 256 256" fill="currentColor" aria-hidden="true">
          <path d="M176,148a12,12,0,1,1-12-12A12,12,0,0,1,176,148ZM92,136a12,12,0,1,0,12,12A12,12,0,0,0,92,136Zm148,24v24a16,16,0,0,1-16,16H32a16,16,0,0,1-16-16V161.13A113.38,113.38,0,0,1,51.4,78.72L26.34,53.66A8,8,0,0,1,37.66,42.34L63.82,68.5a111.43,111.43,0,0,1,128.55-.19l26-26a8,8,0,0,1,11.32,11.32L204.82,78.5c.75.71,1.5,1.43,2.24,2.17A111.25,111.25,0,0,1,240,160Zm-16,0a96,96,0,0,0-96-96h-.34C74.91,64.18,32,107.75,32,161.13V184H224Z" />
        </svg>
      );
    case "caret-down":
      return (
        <svg class={cls} viewBox="0 0 256 256" fill="currentColor" aria-hidden="true">
          <path d="M213.66,101.66l-80,80a8,8,0,0,1-11.32,0l-80-80A8,8,0,0,1,53.66,90.34L128,164.69l74.34-74.35a8,8,0,0,1,11.32,11.32Z" />
        </svg>
      );
    case "caret-up":
      return (
        <svg class={cls} viewBox="0 0 256 256" fill="currentColor" aria-hidden="true">
          <path d="M213.66,165.66a8,8,0,0,1-11.32,0L128,91.31,53.66,165.66a8,8,0,0,1-11.32-11.32l80-80a8,8,0,0,1,11.32,0l80,80A8,8,0,0,1,213.66,165.66Z" />
        </svg>
      );
    case "chat-circle":
      return (
        <svg class={cls} viewBox="0 0 256 256" fill="currentColor" aria-hidden="true">
          <path d="M128,24A104,104,0,0,0,36.18,176.88L24.83,210.93a16,16,0,0,0,20.24,20.24l34.05-11.35A104,104,0,1,0,128,24Zm0,192a87.87,87.87,0,0,1-44.06-11.81,8,8,0,0,0-6.54-.67L40,216,52.47,178.6a8,8,0,0,0-.66-6.54A88,88,0,1,1,128,216Z" />
        </svg>
      );
    case "question":
      return (
        <svg class={cls} viewBox="0 0 256 256" fill="currentColor" aria-hidden="true">
          <path d="M140,180a12,12,0,1,1-12-12A12,12,0,0,1,140,180ZM128,72c-22.06,0-40,16.15-40,36v4a8,8,0,0,0,16,0v-4c0-11,10.77-20,24-20s24,9,24,20-10.77,20-24,20a8,8,0,0,0-8,8v8a8,8,0,0,0,16,0v-.72c18.24-3.35,32-17.9,32-35.28C168,88.15,150.06,72,128,72Zm104,56A104,104,0,1,1,128,24,104.11,104.11,0,0,1,232,128Zm-16,0a88,88,0,1,0-88,88A88.1,88.1,0,0,0,216,128Z" />
        </svg>
      );
    case "check":
      return (
        <svg class={cls} viewBox="0 0 256 256" fill="currentColor" aria-hidden="true">
          <path d="M229.66,77.66l-128,128a8,8,0,0,1-11.32,0l-56-56a8,8,0,0,1,11.32-11.32L96,188.69,218.34,66.34a8,8,0,0,1,11.32,11.32Z" />
        </svg>
      );
    case "copy":
      return (
        <svg class={cls} viewBox="0 0 256 256" fill="currentColor" aria-hidden="true">
          <path d="M216,32H88a8,8,0,0,0-8,8V80H40a8,8,0,0,0-8,8V216a8,8,0,0,0,8,8H168a8,8,0,0,0,8-8V176h40a8,8,0,0,0,8-8V40A8,8,0,0,0,216,32ZM160,208H48V96H160Zm48-48H176V88a8,8,0,0,0-8-8H96V48H208Z" />
        </svg>
      );
    case "device-mobile":
      return (
        <svg class={cls} viewBox="0 0 256 256" aria-hidden="true">
          <rect x="64" y="24" width="128" height="208" rx="16" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="18" />
          <line x1="64" y1="56" x2="192" y2="56" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="18" />
          <line x1="64" y1="200" x2="192" y2="200" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="18" />
        </svg>
      );
    case "envelope-simple":
      return (
        <svg class={cls} viewBox="0 0 256 256" aria-hidden="true">
          <path d="M32,56H224V192a8,8,0,0,1-8,8H40a8,8,0,0,1-8-8V56Z" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="18" />
          <polyline points="224 56 128 144 32 56" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="18" />
        </svg>
      );
    case "folder":
      return (
        <svg class={cls} viewBox="0 0 256 256" fill="currentColor" aria-hidden="true">
          <path d="M216,72H131.31L104,44.69A15.86,15.86,0,0,0,92.69,40H40A16,16,0,0,0,24,56V200.62A15.4,15.4,0,0,0,39.38,216H216.89A15.13,15.13,0,0,0,232,200.89V88A16,16,0,0,0,216,72ZM40,56H92.69l16,16H40ZM216,200H40V88H216Z" />
        </svg>
      );
    case "magnifying-glass":
      return (
        <svg class={cls} viewBox="0 0 256 256" fill="currentColor" aria-hidden="true">
          <path d="M229.66,218.34l-50.07-50.06a88.11,88.11,0,1,0-11.31,11.31l50.06,50.07a8,8,0,0,0,11.32-11.32ZM40,112a72,72,0,1,1,72,72A72.08,72.08,0,0,1,40,112Z" />
        </svg>
      );
    case "paper-plane-right-fill":
      return (
        <svg class={cls} viewBox="0 0 256 256" fill="currentColor" aria-hidden="true">
          <path d="M240,127.89a16,16,0,0,1-8.18,14L63.9,237.9A16.15,16.15,0,0,1,56,240a16,16,0,0,1-15-21.33l27-79.95A4,4,0,0,1,71.72,136H144a8,8,0,0,0,8-8.53,8.19,8.19,0,0,0-8.26-7.47h-72a4,4,0,0,1-3.79-2.72l-27-79.94A16,16,0,0,1,63.84,18.07l168,95.89A16,16,0,0,1,240,127.89Z" />
        </svg>
      );
    case "paperclip":
      return (
        <svg class={cls} viewBox="0 0 256 256" aria-hidden="true">
          <path d="M160,80,76.69,164.69a16,16,0,0,0,22.62,22.62L198.63,86.63a32,32,0,0,0-45.26-45.26L54.06,142.06a48,48,0,0,0,67.88,67.88L204,128" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="18" />
        </svg>
      );
    case "pause":
      return (
        <svg class={cls} viewBox="0 0 256 256" aria-hidden="true">
          <rect x="152" y="40" width="56" height="176" rx="8" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="18" />
          <rect x="48" y="40" width="56" height="176" rx="8" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="18" />
        </svg>
      );
    case "pencil-simple":
      return (
        <svg class={cls} viewBox="0 0 256 256" fill="currentColor" aria-hidden="true">
          <path d="M227.31,73.37,182.63,28.68a16,16,0,0,0-22.63,0L36.69,152A15.86,15.86,0,0,0,32,163.31V208a16,16,0,0,0,16,16H92.69A15.86,15.86,0,0,0,104,219.31L227.31,96a16,16,0,0,0,0-22.63ZM92.69,208H48V163.31l88-88L180.69,120ZM192,108.68,147.31,64l24-24L216,84.68Z" />
        </svg>
      );
    case "play-fill":
      return (
        <svg class={cls} viewBox="0 0 256 256" fill="currentColor" aria-hidden="true">
          <path d="M240,128a15.74,15.74,0,0,1-7.6,13.51L88.32,229.65a16,16,0,0,1-16.2.3A15.86,15.86,0,0,1,64,216.13V39.87a15.86,15.86,0,0,1,8.12-13.82,16,16,0,0,1,16.2.3L232.4,114.49A15.74,15.74,0,0,1,240,128Z" />
        </svg>
      );
    case "minus":
      return (
        <svg class={cls} viewBox="0 0 256 256" fill="currentColor" aria-hidden="true">
          <path d="M224,128a8,8,0,0,1-8,8H40a8,8,0,0,1,0-16H216A8,8,0,0,1,224,128Z" />
        </svg>
      );
    case "plus":
      return (
        <svg class={cls} viewBox="0 0 256 256" fill="currentColor" aria-hidden="true">
          <path d="M224,128a8,8,0,0,1-8,8H136v80a8,8,0,0,1-16,0V136H40a8,8,0,0,1,0-16h80V40a8,8,0,0,1,16,0v80h80A8,8,0,0,1,224,128Z" />
        </svg>
      );
    case "push-pin-fill":
      return (
        <svg class={cls} viewBox="0 0 256 256" fill="currentColor" aria-hidden="true">
          <path d="M235.33,104l-53.47,53.65c4.56,12.67,6.45,33.89-13.19,60A15.93,15.93,0,0,1,157,224c-.38,0-.75,0-1.13,0a16,16,0,0,1-11.32-4.69L96.29,171,53.66,213.66a8,8,0,0,1-11.32-11.32L85,159.71l-48.3-48.3A16,16,0,0,1,38,87.63c25.42-20.51,49.75-16.48,60.4-13.14L152,20.7a16,16,0,0,1,22.63,0l60.69,60.68A16,16,0,0,1,235.33,104Z" />
        </svg>
      );
    case "shield-check":
      return (
        <svg class={cls} viewBox="0 0 256 256" aria-hidden="true">
          <path d="M40,114.79V56a8,8,0,0,1,8-8H208a8,8,0,0,1,8,8v58.77c0,84.18-71.31,112.07-85.54,116.8a7.54,7.54,0,0,1-4.92,0C111.31,226.86,40,199,40,114.79Z" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="18" />
          <polyline points="88 136 112 160 168 104" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="18" />
        </svg>
      );
    case "shield-fill":
      return (
        <svg class={cls} viewBox="0 0 256 256" fill="currentColor" aria-hidden="true">
          <path d="M216,56v58.77c0,84.18-71.31,112.07-85.54,116.8a7.54,7.54,0,0,1-4.92,0C111.31,226.86,40,199,40,114.79V56a8,8,0,0,1,8-8H208A8,8,0,0,1,216,56Z" />
        </svg>
      );
    // The approval modes' glyphs (Phosphor regular), as on the desktop.
    case "shield-star":
      return (
        <svg class={cls} viewBox="0 0 256 256" fill="currentColor" aria-hidden="true">
          <path d="M80.57,117A8,8,0,0,1,91,112.57l29,11.61V96a8,8,0,0,1,16,0v28.18l29-11.61A8,8,0,1,1,171,127.43l-30.31,12.12L158.4,163.2a8,8,0,1,1-12.8,9.6L128,149.33,110.4,172.8a8,8,0,1,1-12.8-9.6l17.74-23.65L85,127.43A8,8,0,0,1,80.57,117ZM224,56v56c0,52.72-25.52,84.67-46.93,102.19-23.06,18.86-46,25.27-47,25.53a8,8,0,0,1-4.2,0c-1-.26-23.91-6.67-47-25.53C57.52,196.67,32,164.72,32,112V56A16,16,0,0,1,48,40H208A16,16,0,0,1,224,56Zm-16,0L48,56l0,56c0,37.3,13.82,67.51,41.07,89.81A128.25,128.25,0,0,0,128,223.62a129.3,129.3,0,0,0,39.41-22.2C194.34,179.16,208,149.07,208,112Z" />
        </svg>
      );
    case "hand-palm":
      return (
        <svg class={cls} viewBox="0 0 256 256" fill="currentColor" aria-hidden="true">
          <path d="M188,88a27.75,27.75,0,0,0-12,2.71V60a28,28,0,0,0-41.36-24.6A28,28,0,0,0,80,44v6.71A27.75,27.75,0,0,0,68,48,28,28,0,0,0,40,76v76a88,88,0,0,0,176,0V116A28,28,0,0,0,188,88Zm12,64a72,72,0,0,1-144,0V76a12,12,0,0,1,24,0v44a8,8,0,0,0,16,0V44a12,12,0,0,1,24,0v68a8,8,0,0,0,16,0V60a12,12,0,0,1,24,0v68.67A48.08,48.08,0,0,0,120,176a8,8,0,0,0,16,0,32,32,0,0,1,32-32,8,8,0,0,0,8-8V116a12,12,0,0,1,24,0Z" />
        </svg>
      );
    case "lock-simple-open":
      return (
        <svg class={cls} viewBox="0 0 256 256" fill="currentColor" aria-hidden="true">
          <path d="M208,80H96V56a32,32,0,0,1,32-32c15.37,0,29.2,11,32.16,25.59a8,8,0,0,0,15.68-3.18C171.32,24.15,151.2,8,128,8A48.05,48.05,0,0,0,80,56V80H48A16,16,0,0,0,32,96V208a16,16,0,0,0,16,16H208a16,16,0,0,0,16-16V96A16,16,0,0,0,208,80Zm0,128H48V96H208V208Z" />
        </svg>
      );
    case "sign-in":
      return (
        <svg class={cls} viewBox="0 0 256 256" aria-hidden="true">
          <polyline points="94 170 136 128 94 86" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="18" />
          <line x1="24" y1="128" x2="136" y2="128" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="18" />
          <path d="M136,40h56a8,8,0,0,1,8,8V208a8,8,0,0,1-8,8H136" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="18" />
        </svg>
      );
    case "sparkle":
      return (
        <svg class={cls} viewBox="0 0 256 256" fill="currentColor" aria-hidden="true">
          <path d="M197.58,129.06,146,110l-19-51.62a15.92,15.92,0,0,0-29.88,0L78,110l-51.62,19a15.92,15.92,0,0,0,0,29.88L78,178l19,51.62a15.92,15.92,0,0,0,29.88,0L146,178l51.62-19a15.92,15.92,0,0,0,0-29.88ZM137,164.22a8,8,0,0,0-4.74,4.74L112,223.85,91.78,169A8,8,0,0,0,87,164.22L32.15,144,87,123.78A8,8,0,0,0,91.78,119L112,64.15,132.22,119a8,8,0,0,0,4.74,4.74L191.85,144ZM144,40a8,8,0,0,1,8-8h16V16a8,8,0,0,1,16,0V32h16a8,8,0,0,1,0,16H184V64a8,8,0,0,1-16,0V48H152A8,8,0,0,1,144,40ZM248,88a8,8,0,0,1-8,8h-8v8a8,8,0,0,1-16,0V96h-8a8,8,0,0,1,0-16h8V72a8,8,0,0,1,16,0v8h8A8,8,0,0,1,248,88Z" />
        </svg>
      );
    case "eraser":
      return (
        <svg class={cls} viewBox="0 0 256 256" fill="currentColor" aria-hidden="true">
          <path d="M225,80.4,183.6,39a24,24,0,0,0-33.94,0L31,157.66a24,24,0,0,0,0,33.94l30.06,30.06A8,8,0,0,0,66.74,224H216a8,8,0,0,0,0-16h-84.7L225,114.34A24,24,0,0,0,225,80.4ZM108.68,208H70.05L42.33,180.28a8,8,0,0,1,0-11.31L96,115.31,148.69,168Zm105-105L160,156.69,107.31,104,161,50.34a8,8,0,0,1,11.32,0l41.38,41.38a8,8,0,0,1,0,11.31Z" />
        </svg>
      );
    case "arrows-in-simple":
      return (
        <svg class={cls} viewBox="0 0 256 256" aria-hidden="true">
          <polyline points="144 64 144 112 192 112" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="18" />
          <line x1="208" y1="48" x2="144" y2="112" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="18" />
          <polyline points="64 144 112 144 112 192" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="18" />
          <line x1="48" y1="208" x2="112" y2="144" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="18" />
        </svg>
      );
    case "stack":
      return (
        <svg class={cls} viewBox="0 0 256 256" aria-hidden="true">
          <polyline points="32 176 128 232 224 176" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="18" />
          <polyline points="32 128 128 184 224 128" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="18" />
          <polygon points="32 80 128 136 224 80 128 24 32 80" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="18" />
        </svg>
      );
    case "stop-fill":
      return (
        <svg class={cls} viewBox="0 0 256 256" fill="currentColor" aria-hidden="true">
          <path d="M216,56V200a16,16,0,0,1-16,16H56a16,16,0,0,1-16-16V56A16,16,0,0,1,56,40H200A16,16,0,0,1,216,56Z" />
        </svg>
      );
    case "teacup-fill":
      return (
        <svg class={cls} viewBox="0 0 256 256" fill="currentColor" aria-hidden="true">
          <path fill-rule="evenodd" d="M46,68C48,114,56,154,64,180c4,34,32,48,64,48s60-14,64-48c8-26,16-66,18-112A82,38,0,0,0,46,68ZM68,70a60,20,0,1,1,120,0,60,20,0,1,1-120,0Z" />
        </svg>
      );
    case "terminal":
      return (
        <svg class={cls} viewBox="0 0 256 256" fill="currentColor" aria-hidden="true">
          <path d="M117.31,134l-72,64a8,8,0,1,1-10.63-12L100,128,34.69,70A8,8,0,1,1,45.32,58l72,64a8,8,0,0,1,0,12ZM216,184H120a8,8,0,0,0,0,16h96a8,8,0,0,0,0-16Z" />
        </svg>
      );
    case "gauge":
      // Same drawing as crates/teacode-ui/assets/icons/gauge.svg.
      return (
        <svg class={cls} viewBox="0 0 256 256" aria-hidden="true">
          <path d="M40,184A96,96,0,1,1,216,184" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="18" />
          <line x1="128" y1="146" x2="178" y2="96" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="18" />
          <line x1="128" y1="66" x2="128" y2="82" fill="none" stroke="currentColor" stroke-linecap="round" stroke-width="18" />
          <line x1="71" y1="89" x2="82" y2="100" fill="none" stroke="currentColor" stroke-linecap="round" stroke-width="18" />
          <circle cx="128" cy="146" r="12" fill="currentColor" />
        </svg>
      );
    case "timer":
      return (
        <svg class={cls} viewBox="0 0 256 256" aria-hidden="true">
          <circle cx="128" cy="136" r="88" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="18" />
          <line x1="128" y1="136" x2="168" y2="96" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="18" />
          <line x1="104" y1="16" x2="152" y2="16" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="18" />
        </svg>
      );
    case "dots-three":
      return (
        <svg class={cls} viewBox="0 0 256 256" fill="currentColor" aria-hidden="true">
          <circle cx="60" cy="128" r="16" />
          <circle cx="128" cy="128" r="16" />
          <circle cx="196" cy="128" r="16" />
        </svg>
      );
    case "trash":
      return (
        <svg class={cls} viewBox="0 0 256 256" fill="currentColor" aria-hidden="true">
          <path d="M216,48H176V40a24,24,0,0,0-24-24H104A24,24,0,0,0,80,40v8H40a8,8,0,0,0,0,16h8V208a16,16,0,0,0,16,16H192a16,16,0,0,0,16-16V64h8a8,8,0,0,0,0-16ZM96,40a8,8,0,0,1,8-8h48a8,8,0,0,1,8,8v8H96Zm96,168H64V64H192ZM112,104v64a8,8,0,0,1-16,0V104a8,8,0,0,1,16,0Zm48,0v64a8,8,0,0,1-16,0V104a8,8,0,0,1,16,0Z" />
        </svg>
      );
    case "warning":
      return (
        <svg class={cls} viewBox="0 0 256 256" aria-hidden="true">
          <path d="M142.41,40.22l87.46,151.87C236,202.79,228.08,216,215.46,216H40.54C27.92,216,20,202.79,26.13,192.09L113.59,40.22C119.89,29.26,136.11,29.26,142.41,40.22Z" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="18" />
          <line x1="128" y1="144" x2="128" y2="104" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="18" />
          <circle cx="128" cy="180" r="12" fill="currentColor" />
        </svg>
      );
    case "at":
      return (
        <svg class={cls} viewBox="0 0 256 256" fill="currentColor" aria-hidden="true">
          <path d="M128,24a104,104,0,0,0,0,208c21.51,0,44.1-6.48,60.43-17.33a8,8,0,0,0-8.86-13.33C166,210.38,146.21,216,128,216a88,88,0,1,1,88-88c0,26.45-10.88,32-20,32s-20-5.55-20-32V88a8,8,0,0,0-16,0v4.26a48,48,0,1,0,5.93,65.1c6,12,16.35,18.64,30.07,18.64,22.54,0,36-17.94,36-48A104.11,104.11,0,0,0,128,24Zm0,136a32,32,0,1,1,32-32A32,32,0,0,1,128,160Z" />
        </svg>
      );
    case "book-open":
      return (
        <svg class={cls} viewBox="0 0 256 256" aria-hidden="true">
          <path d="M128,88a32,32,0,0,0-32-32H32a8,8,0,0,0-8,8V192a8,8,0,0,0,8,8H96a32,32,0,0,1,32,32" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="18" />
          <path d="M128,88a32,32,0,0,1,32-32h64a8,8,0,0,1,8,8V192a8,8,0,0,1-8,8H160a32,32,0,0,0-32,32" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="18" />
          <line x1="128" y1="88" x2="128" y2="232" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="18" />
        </svg>
      );
    case "file-text":
      return (
        <svg class={cls} viewBox="0 0 256 256" fill="currentColor" aria-hidden="true">
          <path d="M213.66,82.34l-56-56A8,8,0,0,0,152,24H56A16,16,0,0,0,40,40V216a16,16,0,0,0,16,16H200a16,16,0,0,0,16-16V88A8,8,0,0,0,213.66,82.34ZM160,51.31,188.69,80H160ZM200,216H56V40h88V88a8,8,0,0,0,8,8h48V216Zm-32-80a8,8,0,0,1-8,8H96a8,8,0,0,1,0-16h64A8,8,0,0,1,168,136Zm0,32a8,8,0,0,1-8,8H96a8,8,0,0,1,0-16h64A8,8,0,0,1,168,168Z" />
        </svg>
      );
    case "clock":
      return (
        <svg class={cls} viewBox="0 0 256 256" aria-hidden="true">
          <circle cx="128" cy="128" r="96" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="18" />
          <polyline points="128 72 128 128 184 128" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="18" />
        </svg>
      );
    case "x":
      return (
        <svg class={cls} viewBox="0 0 256 256" fill="currentColor" aria-hidden="true">
          <path d="M205.66,194.34a8,8,0,0,1-11.32,11.32L128,139.31,61.66,205.66a8,8,0,0,1-11.32-11.32L116.69,128,50.34,61.66A8,8,0,0,1,61.66,50.34L128,116.69l66.34-66.35a8,8,0,0,1,11.32,11.32L139.31,128Z" />
        </svg>
      );
    case "arrow-bend-up-left":
      return (
        <svg class={cls} viewBox="0 0 256 256" aria-hidden="true">
          <polyline points="80 136 32 88 80 40" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="18" />
          <path d="M224,200A112,112,0,0,0,112,88H32" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="18" />
        </svg>
      );
    case "download-simple":
      return (
        <svg class={cls} viewBox="0 0 256 256" aria-hidden="true">
          <line x1="128" y1="144" x2="128" y2="32" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="18" />
          <polyline points="216 144 216 208 40 208 40 144" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="18" />
          <polyline points="168 104 128 144 88 104" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="18" />
        </svg>
      );
    case "file":
      return (
        <svg class={cls} viewBox="0 0 256 256" aria-hidden="true">
          <path d="M200,224H56a8,8,0,0,1-8-8V40a8,8,0,0,1,8-8h96l56,56V216A8,8,0,0,1,200,224Z" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="18" />
          <polyline points="152 32 152 88 208 88" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="18" />
        </svg>
      );
    case "globe":
      return (
        <svg class={cls} viewBox="0 0 256 256" aria-hidden="true">
          <circle cx="128" cy="128" r="96" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="18" />
          <path d="M168,128c0,64-40,96-40,96s-40-32-40-96,40-96,40-96S168,64,168,128Z" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="18" />
          <line x1="37.46" y1="96" x2="218.54" y2="96" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="18" />
          <line x1="37.46" y1="160" x2="218.54" y2="160" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="18" />
        </svg>
      );
    case "image":
      return (
        <svg class={cls} viewBox="0 0 256 256" aria-hidden="true">
          <rect x="32" y="48" width="192" height="160" rx="8" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="18" />
          <circle cx="96" cy="100" r="14" fill="currentColor" />
          <path d="M32,168l50.34-50.34a8,8,0,0,1,11.32,0L139.31,163.31a8,8,0,0,0,11.32,0l20.68-20.68a8,8,0,0,1,11.32,0L224,184" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="18" />
        </svg>
      );
    case "laptop":
      return (
        <svg class={cls} viewBox="0 0 256 256" aria-hidden="true">
          <path d="M40,176V72A16,16,0,0,1,56,56H200a16,16,0,0,1,16,16V176" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="18" />
          <path d="M24,176H232v16a16,16,0,0,1-16,16H40a16,16,0,0,1-16-16Z" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="18" />
          <line x1="144" y1="88" x2="112" y2="88" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="18" />
        </svg>
      );
    case "arrow-square-out":
      return (
        <svg class={cls} viewBox="0 0 256 256" aria-hidden="true">
          <polyline points="216 104 216 40 152 40" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="18" />
          <line x1="144" y1="112" x2="216" y2="40" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="18" />
          <path d="M184,144v64a8,8,0,0,1-8,8H48a8,8,0,0,1-8-8V80a8,8,0,0,1,8-8h64" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="18" />
        </svg>
      );
    case "link":
      return (
        <svg class={cls} viewBox="0 0 256 256" aria-hidden="true">
          <path d="M141.38,64.68l11-11a46.62,46.62,0,0,1,65.94,0h0a46.62,46.62,0,0,1,0,65.94L193.94,144,183.6,154.34a46.63,46.63,0,0,1-66-.05h0A46.48,46.48,0,0,1,104,120.06" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="18" />
          <path d="M114.62,191.32l-11,11a46.63,46.63,0,0,1-66-.05h0a46.63,46.63,0,0,1,.06-65.89L72.4,101.66a46.62,46.62,0,0,1,65.94,0h0A46.45,46.45,0,0,1,152,135.94" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="18" />
        </svg>
      );
    case "checks":
      return (
        <svg class={cls} viewBox="0 0 256 256" fill="currentColor" aria-hidden="true">
          <path d="M157.66,85.66l-88,88a8,8,0,0,1-11.32,0l-40-40a8,8,0,0,1,11.32-11.32L64,156.69,146.34,74.34a8,8,0,0,1,11.32,11.32Zm88-11.32a8,8,0,0,0-11.32,0L152,156.69,138.34,143a8,8,0,0,0-11.32,11.32l19.32,19.32a8,8,0,0,0,11.32,0l88-88A8,8,0,0,0,245.66,74.34Z" />
        </svg>
      );
  }
}
