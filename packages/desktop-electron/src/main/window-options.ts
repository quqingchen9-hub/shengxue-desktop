import { TITLEBAR_HEIGHT } from "./window-chrome.ts"

export type WindowColorScheme = "light" | "dark"

// Every surface the window shows before the web app's own stylesheet applies —
// the native window background and the startup page — is painted from here.
// New values come from DSH's `--dsw-alias-bg-base`, in both of its themes.
export const SURFACE_COLOR = { light: "#fff", dark: "#151517" } as const satisfies Record<WindowColorScheme, string>

// Caption glyphs sit on the same surface the overlay paints, so they invert
// with it.
const CAPTION_SYMBOL_COLOR = { light: "#1a1a1a", dark: "#e8e8e8" } as const satisfies Record<WindowColorScheme, string>

// The overlay's caption buttons are OS-drawn above all web content, so a modal's
// backdrop can never paint over them. While a modal is open the renderer asks
// for this dimmed variant instead: the strip takes the backdrop's rendered
// grey (sampled #bdbdbf–#c2c2c2 under the light scheme) and the glyphs mute to
// match, so the controls read as behind the dim rather than floating above it.
const DIMMED_SURFACE_COLOR = { light: "#c1c1c2", dark: "#0e0e10" } as const satisfies Record<WindowColorScheme, string>
const DIMMED_CAPTION_SYMBOL_COLOR = { light: "#555555", dark: "#777778" } as const satisfies Record<WindowColorScheme, string>

export function dshWebPreferences(preload: string) {
  return {
    sandbox: true,
    contextIsolation: true,
    nodeIntegration: false,
    // A window another window fully covers is reported as occluded, and Chromium then
    // throttles its timers to once a second and can stop them outright. The window
    // still renders a running agent's stream, so the throttle shows up as output that
    // stalls while the user works elsewhere and jumps when they come back.
    backgroundThrottling: false,
    preload,
  }
}

// The caption strip the overlay paints on Windows: same surface colour as the
// window background, so the bar follows the app's own scheme instead of only
// the OS-level app mode. The renderer reserves the band itself through
// env(titlebar-area-*).
export function titleBarOverlayOptions(colorScheme: WindowColorScheme, dimmed = false) {
  return {
    color: dimmed ? DIMMED_SURFACE_COLOR[colorScheme] : SURFACE_COLOR[colorScheme],
    symbolColor: dimmed ? DIMMED_CAPTION_SYMBOL_COLOR[colorScheme] : CAPTION_SYMBOL_COLOR[colorScheme],
    height: TITLEBAR_HEIGHT,
  }
}

// macOS goes frameless: the hidden title bar plus our own traffic-light geometry is a
// macOS convention. Windows uses the same hidden title bar with an overlay painted to
// match — its native frame would only follow the OS theme, leaving a mismatched strip
// whenever the in-app scheme disagrees with it.
export function dshTitleBarOptions(platform: NodeJS.Platform, colorScheme: WindowColorScheme) {
  if (platform === "darwin") return { titleBarStyle: "hidden" as const }
  if (platform === "win32") {
    return { titleBarStyle: "hidden" as const, titleBarOverlay: titleBarOverlayOptions(colorScheme) }
  }
  return {}
}
