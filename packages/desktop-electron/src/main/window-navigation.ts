export type DshNavigationDecision = "same-window" | "external" | "deny"

// The URL is optional because the window now outlives the runtime: it opens on
// the local startup page before DSH has an origin, and goes back to that page
// when DSH dies. With no origin to belong to, nothing belongs to it.
export function decideDshNavigation(dshUrl: string | undefined, target: string): DshNavigationDecision {
  if (dshUrl === undefined) return "deny"
  try {
    const dsh = new URL(dshUrl)
    const destination = new URL(target)
    if (destination.origin === dsh.origin) return "same-window"
    if (destination.protocol === "http:" || destination.protocol === "https:") return "external"
    return "deny"
  } catch {
    return "deny"
  }
}

// Subframes are guarded separately: the login page embeds WeChat's official
// qrconnect page in an iframe, and scanning redirects that frame to our own
// auth callback to deliver the code. Only those two hosts may ever navigate a
// subframe — anything else still gets blocked like the main-frame guard.
export function isAllowedSubframeNavigation(allowedHosts: readonly string[] | undefined, target: string): boolean {
  if (!allowedHosts?.length) return false
  try {
    return allowedHosts.includes(new URL(target).host)
  } catch {
    return false
  }
}

type NavigationEvent = { preventDefault: () => void }
type OpenExternal = (target: string) => Promise<unknown>
type LoadUrl = (target: string) => unknown

import type { WebContents } from "electron"

// Pages that try to launch a mobile/desktop app via a custom scheme
// (snssdk1128://, bytedance://) do it three ways: a main-frame navigation, a
// popup, and — the one `will-navigate` alone misses — a hidden iframe or a
// redirect. A frame-level attempt slips past the main-frame guard and reaches
// the OS protocol handler, which on Windows pops "find an app for this link"
// mid-scrape. Deny non-http(s) in every frame, on redirects, and on popups.
export function guardExternalSchemes(contents: WebContents) {
  const denyNonHttp = (url: string, event: { preventDefault: () => void }) => {
    if (!/^https?:/i.test(url)) event.preventDefault()
  }
  contents.on("will-frame-navigate", (event) => denyNonHttp(event.url, event))
  contents.on("will-redirect", (event, url) => denyNonHttp(url, event))
  contents.setWindowOpenHandler(({ url }) => ({ action: /^https?:/i.test(url) ? "allow" : "deny" }))
}

export function guardDshNavigation(
  dshUrl: string | undefined,
  target: string,
  event: NavigationEvent,
  openExternal: OpenExternal,
) {
  const decision = decideDshNavigation(dshUrl, target)
  if (decision === "same-window") return

  event.preventDefault()
  if (decision === "external") void openExternal(target)
}

// DSH asks for a popup window; Shengxue has one window, so the popup is always
// denied and the destination is re-homed by the same decision the main frame
// uses. Kept here rather than inline in the window so the deny branch — a
// privileged scheme must reach neither the window nor the browser — is testable
// without an Electron window.
export function handleDshWindowOpen(
  dshUrl: string | undefined,
  target: string,
  loadInSameWindow: LoadUrl,
  openExternal: OpenExternal,
) {
  const decision = decideDshNavigation(dshUrl, target)
  if (decision === "same-window") void loadInSameWindow(target)
  if (decision === "external") void openExternal(target)
  return { action: "deny" as const }
}
