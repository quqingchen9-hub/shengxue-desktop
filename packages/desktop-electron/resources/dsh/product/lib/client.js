window.__ModuleLoader__.load({
  id: "@shengxue/dsh-product",
  factory: (require) => {
    const { createElement, useEffect, useRef, useState } = require("react")
    const { Button, IconPanelLeftOutlineRegular, IconTrashOutlineRegular, MenuItemButton, Modal } = require("@deepseek-ai/dsh-client-ui-primitives")
    const h = createElement

    const productCss = `
/* Native controls occupy only one corner. Chromium publishes their geometry on Windows; macOS has
   no equivalent, so the main process publishes the left inset it owns. Keeping one fallback chain
   makes Linux resolve both edges to zero without a platform branch in the web layer. */
:root {
  --shengxue-titlebar-height: var(--shengxue-titlebar-host-height, env(titlebar-area-height, 0px));
  --shengxue-titlebar-inset-left: var(--shengxue-titlebar-host-inset-left, env(titlebar-area-x, 0px));
  --shengxue-titlebar-inset-right: calc(100vw - env(titlebar-area-x, 0px) - env(titlebar-area-width, 100vw));
  --shengxue-titlebar-control-center-y: var(--shengxue-titlebar-host-control-center-y, calc(max(var(--shengxue-titlebar-height), 32px) / 2));
  /* DSH exposes this as SIDEBAR_COLLAPSED in its typed layout contract, but not as a CSS token.
     Mirror it only to translate the window-global native inset into the center column's coordinates. */
  --shengxue-dsh-collapsed-sidebar-width: 56px;
}
.shengxue-window-chrome {
  height: var(--shengxue-titlebar-height);
  left: 0; overflow: hidden; pointer-events: none; position: fixed; right: 0; top: 0;
  /* 右栏开关跟随面板时会压到 dock 层上（dock=10 / fullscreen=40 / float=60），
     chrome 需要更高的层叠序保证按钮始终可点；仍低于弹窗层。 */
  z-index: 80;
}
/* Mounted ahead of the app root rather than from shell.overlay: drag regions compose in
   document order, and only a no-drag rect that comes later carves a control back out. */
.shengxue-window-drag-region {
  -webkit-app-region: drag;
  height: var(--shengxue-titlebar-height, 0px);
  left: 0; pointer-events: none; position: absolute; right: 0; top: 0;
}
/* macOS frameless chrome reads as a real window title bar: a small window title inside the
   drag band, a hairline at its bottom, and page content starting below it. */
html:not(.shengxue-framed) .shengxue-window-chrome::after {
  background: var(--dsw-alias-border-l1);
  bottom: 0; content: ""; height: 1px; left: 0; position: absolute; right: 0;
}
.shengxue-window-title {
  align-items: center; color: var(--dsw-alias-label-secondary); display: flex;
  font-size: 13px; font-weight: 500; height: var(--shengxue-titlebar-height);
  left: calc(var(--shengxue-titlebar-inset-left) + 44px); letter-spacing: .01em;
  pointer-events: none; position: absolute; top: 0; user-select: none; white-space: nowrap;
}
html.shengxue-framed .shengxue-window-title { display: none; }
html:not(.shengxue-framed) [class*="_centerCol"] {
  box-sizing: border-box;
  padding-top: var(--shengxue-titlebar-height, 0px);
}
html:not(.shengxue-framed) [class*="_rightbarCol"] [class*="_pane_"] {
  box-sizing: border-box;
  padding-top: var(--shengxue-titlebar-height, 0px);
}
/* 升学助手：title band like a classic app title bar. The center and right columns start below the
   band, so no clickable control ever sits inside the drag strip (macOS: Electron's no-drag holes
   could go stale after the right panel slides in, turning clicks on 分栏 / 全屏 / 收起 into window
   drags) or under the Windows caption buttons (which only cover the band). Controls move down, not
   left. The sidebar column already keeps this band for the traffic lights / its toggle. */
html.shengxue-framed [class*="_centerCol"] {
  box-sizing: border-box;
  padding-top: var(--shengxue-titlebar-height, 0px);
}
/* The right panel stays inset: 0 — its left edge and header surface reach the window's top
   edge like a native mac utility pane; its own controls get the global no-drag treatment. */
/* Windows / Linux keep the whole caption strip chrome-only: the sidebar column and the right
   panel still fill the window to its top edge, but their content starts below the caption
   band — same structure as the center column's padding. Nothing sits under the caption
   buttons, and no control lives inside the drag band. */
html.shengxue-framed div:has(> [data-slot="sidebar"]) {
  box-sizing: border-box;
  padding-top: var(--shengxue-titlebar-height, 0px);
}
/* The right pane carries its own surface color all the way to the window's top edge — pad
   inside the pane (the white surface), not the transparent .panel wrapper above it, or a
   differently-colored strip shows under the caption band. */
html.shengxue-framed [class*="_rightbarCol"] [class*="_pane_"] {
  box-sizing: border-box;
  padding-top: var(--shengxue-titlebar-height, 0px);
}
/* With the right panel closed, its open toggle (header corner) belongs at the window's right edge —
   where the panel's own collapse button sits when open (6px in) — not clamped to the conversation
   column, so the toggle stays put when the panel opens and closes. */
header:has(> [data-slot="conversation.session.header"]) { position: relative; }
/* header + attribute outranks DSH's own .headerCorner rule (which pulls it 16px right with a negative margin). */
header [data-conversation-header-corner] {
  margin: 0;
  position: absolute;
  right: 6px;
  top: 50%;
  transform: translateY(-50%);
}
.shengxue-sidebar-toggle {
  -webkit-app-region: no-drag;
  align-items: center; background: transparent; border: 0; border-radius: var(--dsw-radius-sm);
  color: var(--dsw-alias-label-secondary); display: inline-flex; height: 28px;
  justify-content: center; left: calc(var(--shengxue-titlebar-inset-left) + 8px);
  padding: 0; pointer-events: auto; position: absolute;
  top: calc(var(--shengxue-titlebar-control-center-y) - 14px); width: 28px;
}
/* Windows / Linux (shengxue-framed) keep DSH's own brand-row toggle beside the 升学助手 title, so the
   window-chrome one would be a second toggle stranded in the caption band above the logo. */
html.shengxue-framed .shengxue-sidebar-toggle { display: none; }
.shengxue-sidebar-toggle:hover { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); }
.shengxue-sidebar-toggle:focus-visible { outline: 2px solid #fc5c14; outline-offset: 1px; }
/* 右栏开关固定在窗口右上角，不跟随面板移动：Electron 的 -webkit-app-region 热区不会可靠
   跟随 transform 更新，移动后会出现按钮可见但点击仍被当成窗口拖拽的问题。固定位置能让
   no-drag 热区稳定，chrome 的 z-index 已保证它浮在右栏上方。 */
.shengxue-sidebar-toggle.shengxue-panel-toggle {
  left: auto; right: calc(var(--shengxue-titlebar-inset-right) + 8px);
}
html.shengxue-framed .shengxue-panel-toggle,
html:not(.shengxue-framed):not(:has([data-slot="conversation.session.header"])) .shengxue-panel-toggle { display: none; }
.shengxue-flip-x { display: inline-flex; transform: scaleX(-1); }
/* The sidebar toggle lives at the leading edge of the conversation title bar (its trailing edge
   already hosts the right-panel toggle in conversation.session.header.corner), so both panel
   toggles sit in one title bar on Windows / Linux. While a conversation header is on screen
   the brand-row toggle next to 升学助手 is hidden so the sidebar has exactly one collapse
   control; it returns on pages without a conversation header. */
.shengxue-header-toggle {
  -webkit-app-region: no-drag;
  align-items: center; background: transparent; border: 0; border-radius: var(--dsw-radius-sm);
  color: var(--dsw-alias-label-secondary); display: inline-flex; height: 28px;
  justify-content: center; padding: 0; width: 28px;
}
.shengxue-header-toggle:hover { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); }
.shengxue-header-toggle:focus-visible { outline: 2px solid #fc5c14; outline-offset: 1px; }
html:not(.shengxue-framed) .shengxue-header-toggle { display: none; }
/* Pages that replace the conversation (成绩管理 etc.) have no conversation header, so the
   brand-row toggle stays as the fallback collapse control there; it is hidden only while a
   conversation header leading edge (with our .shengxue-header-toggle) is on screen. */
html.shengxue-framed:has([data-slot="conversation.header.leading"]) [class*="_logoRow"] > [class*="_toggle"] { display: none; }
/* A hairline under the title row reads it as the window's own title bar on framed chrome. */
html.shengxue-framed header:has(> [data-slot="conversation.session.header"]) { border-bottom-color: var(--dsw-alias-border-l1); }
/* macOS 把右侧面板开关统一收进窗口标题栏（shengxue-panel-toggle），隐藏 DSH 右栏插件注册在
   会话头部右角的 ExpandButton（data-sidebar-right-expand 是它的稳定属性选择器，CSS-module
   类名哈希会随版本变）；framed 平台不受影响。 */
html:not(.shengxue-framed) [data-sidebar-right-expand],
html:not(.shengxue-framed) [data-sidebar-right-toggle],
/* 全屏 / 分栏两个 dock 控件也收掉：右侧栏只留「开/合」一个概念，入口统一在窗口标题栏。
   分栏按钮没有 data 标记，aria-label 命中 dock.splitPane 的中英文案。 */
html:not(.shengxue-framed) [data-sidebar-right-mode],
html:not(.shengxue-framed) [data-sidebar-right-panel] button[aria-label="分栏"],
html:not(.shengxue-framed) [data-sidebar-right-panel] button[aria-label="Split"] { display: none; }
html body :is(button, a, input, textarea, select, [role="button"], [role="tab"], [contenteditable="true"]) { -webkit-app-region: no-drag; }
/* DSH owns the sidebar layout seat and PawReadyMark remains mounted as the ready signal, but its
   expanded brand action and collapsed toggle are hidden. Shengxue exposes one stable window-chrome
   toggle through shell.overlay instead of styling either stateful DSH control. */
html:not(.shengxue-framed) div:has(> button [data-slot="sidebar.brand.name"]) > button,
html:not(.shengxue-framed) div:has(> button [data-slot="sidebar.brand.mark"]):not(:has([data-slot="sidebar.brand.name"])) > button {
  pointer-events: none;
  visibility: hidden;
}
/* The expanded DSH logo row normally owns a 60px brand header. Shengxue keeps its ready mark mounted
   but presents the native controls and one overlay toggle instead, so the empty row owns only the
   frameless titlebar safe band. DSH's following 8px component spacing remains authoritative. */
html:not(.shengxue-framed) div:has(> button [data-slot="sidebar.brand.name"]) {
  height: var(--shengxue-titlebar-height);
  padding-bottom: 0;
  padding-top: 0;
}
/* This height puts New session on the same center as its expanded control; the smoke measures
   both states. */
html:not(.shengxue-framed) [data-sidebar-collapsed] div:has(> button [data-slot="sidebar.brand.mark"]):not(:has([data-slot="sidebar.brand.name"])) {
  /* 折叠轨道比展开侧栏多 20px 自带上距；跟随标题栏高度算，换标题栏高度时两态仍同一中线。 */
  height: calc(var(--shengxue-titlebar-height) - 20px);
}
/* The layout already animates its sidebar grid track. Move the surface through the same state
   change: a collapsed rail belongs to the content canvas, while the expanded sidebar keeps DSH's
   own fill. Stable layout/slot attributes survive DSH's per-release CSS-module hashes. */
html body div:has(> [data-slot="sidebar"]) {
  transition: background-color var(--ds-transition-duration-slow) var(--ds-ease-in-out),
    border-right-color var(--ds-transition-duration-fast) var(--ds-ease-in-out);
}
html body [data-slot="sidebar"] > * {
  transition: background-color var(--ds-transition-duration-slow) var(--ds-ease-in-out);
}
[data-sidebar-collapsed] > div:has(> [data-slot="sidebar"]),
[data-sidebar-collapsed] > div:has(> [data-slot="sidebar"]) > [data-slot="sidebar"] > * {
  background: var(--dsw-alias-bg-base);
}
[data-sidebar-collapsed] > div:has(> [data-slot="sidebar"]) { border-right-color: transparent; }
/* A live conversation is one content column: title, tabs and utilities share DSH's composer width
   instead of following the sidebar edge. This keeps their visual center stable while the sidebar
   animates. On narrow windows the same column yields only as much as native controls require. */
header:has(> [data-slot="conversation.session.header"]) {
  --shengxue-session-column-gutter: 16px;
  --shengxue-session-column-safe-left: var(--shengxue-session-column-gutter);
  --shengxue-session-column-safe-right: max(var(--shengxue-session-column-gutter), 28px);
  /* DSH scopes its composer width to the conversation body, which the header is not inside, so
     this restates that formula, and the scroll body's 2px margin and gutter below, from the column
     width the header does inherit. */
  --shengxue-session-column-width: min(
    calc(var(--dsh-chat-user-width, clamp(680px, calc(var(--dsh-conversation-column-width, 0px) * .64), 920px)) + 32px),
    calc(100% - 2 * var(--shengxue-session-column-gutter))
  );
  --shengxue-session-column-center-left: calc(
    (100% - 2px - var(--dsh-scrollbar-width, 5px) - var(--shengxue-session-column-width)) / 2
  );
  --shengxue-session-column-left: max(
    var(--shengxue-session-column-center-left),
    var(--shengxue-session-column-safe-left)
  );
  box-sizing: border-box;
  padding-left: 0;
  padding-right: 0;
  /* The selected tab already supplies the local state cue; a full-width rule adds a competing grid. */
  border-bottom-color: transparent;
}
[data-sidebar-collapsed] header:has(> [data-slot="conversation.session.header"]) {
  --shengxue-session-column-safe-left: max(
    var(--shengxue-session-column-gutter),
    calc(var(--shengxue-titlebar-inset-left) + 44px - var(--shengxue-dsh-collapsed-sidebar-width))
  );
}
[data-slot="conversation.session.header"] > :is(:first-child, :has(> [role="tablist"])) {
  box-sizing: border-box;
  margin-left: var(--shengxue-session-column-left);
  margin-right: 0;
  width: min(
    var(--shengxue-session-column-width),
    calc(100% - var(--shengxue-session-column-left) - var(--shengxue-session-column-safe-right))
  );
}
/* The public action seat belongs at the trailing edge, leaving the title the available middle. */
[data-slot="conversation.session.header"] :has(> [data-slot="conversation.session.header.actions"]) { margin-left: auto; }
/* DSH caps every breadcrumb at 220px. Let the current title consume the remaining title cluster;
   its existing overflow and ellipsis still take over when actions genuinely leave less room. */
[data-slot="conversation.session.header"] nav { flex: 1; }
[data-slot="conversation.session.header"] nav > :last-child > :first-child { max-width: 100%; }
/* Echo the selected underline at lower contrast without bringing back a shared control background. */
[data-slot="conversation.session.header"] [role="tab"][aria-selected="false"]:hover { color: var(--dsw-alias-label-primary); }
[data-slot="conversation.session.header"] [role="tab"][aria-selected="false"]:hover::after { background: var(--dsw-alias-label-caption); }
/* Trajectory is a wide data surface, but full bleed makes its timeline and ledger lose the page
   grid. Constrain its single public overlay root so toolbar, timeline, table and details keep one
   width and their existing internal scroll ownership. */
[data-conversation-composer-overlay]:has([data-trajectory-scroll]) {
  align-self: center;
  width: calc(100% - 48px);
  max-width: 1200px;
}
@media (prefers-reduced-motion: reduce) {
  html body div:has(> [data-slot="sidebar"]),
  html body [data-slot="sidebar"] > * { transition-duration: 0.01ms; }
}
/* The session column above reserves the Windows caption inset at its own right edge. */
/* DSH's details slot renders a panel root followed by its 55px header. Preserve the header's native
   12px breathing room, then put its close/collapse action before the same Windows inset. */
[data-slot="details"] > * > :first-child {
  box-sizing: border-box;
  padding-right: 12px;
}
/* The reconnect banner is the body-level banner. Scoping there avoids adding Windows padding to
   code-block banners that share DSH's CSS-module basename. */
body > [class*="_banner_"] { box-sizing: border-box; top: 0; padding-right: var(--shengxue-titlebar-inset-right, 0px); }
/* The shell keeps the hand cursor for links and gives DSH's buttons, rows and tabs the arrow.
   Shengxue's preference, not a platform rule, so it stays in the shell instead of going upstream.
   :not(:disabled) is a specificity lever rather than a filter: it beats DSH's [data-expandable]
   rules at (0,2,0) behind tool cards, skill cards and trajectory rows, which the hero page cannot
   reveal. Known gap: trajectory's collapsed-summary row is a bare <tr> with no role to match. */
html body :is(button, [role="button"], [role="treeitem"], [role="tab"], [role="menuitem"], [role="menuitemradio"], [role="option"], [aria-haspopup], label, summary, select):not(a[href]):not(:disabled) { cursor: default; }
/* The v1 import runs before the user has done anything, so what it has to say
   sits over the shell rather than inside a view they may never open. Only the
   strip itself takes pointer events; the rest of the overlay row stays
   transparent. */
.shengxue-import-feedback {
  bottom: 16px; display: flex; flex-direction: column; gap: 8px; left: 50%;
  max-width: min(560px, calc(100vw - 32px)); pointer-events: none; position: fixed;
  transform: translateX(-50%); z-index: 20;
}
.shengxue-import-feedback > * {
  background: var(--dsw-alias-bg-module-platform); border: 1px solid var(--dsw-alias-border-l1);
  border-radius: 8px; box-shadow: 0 4px 16px rgba(0, 0, 0, 0.12); color: var(--dsw-alias-label-primary);
  display: flex; flex-direction: column; gap: 6px; padding: 10px 12px; pointer-events: auto;
}
.shengxue-import-feedback p { font-size: 12px; line-height: 19px; margin: 0; }
.shengxue-import-detail { color: var(--dsw-alias-label-tertiary); overflow-wrap: anywhere; }
.shengxue-import-dismiss { align-self: flex-end; }
/* Alimama ShuHeiTi subset (升学助手 Dev) — same brand font as the PC web app. */
@font-face { font-family: "Alimama ShuHeiTi"; font-weight: 700; font-display: swap; src: url("data:font/woff2;base64,d09GMgABAAAAAARgAAoAAAAACTAAAAQUAAEAAAAAAAAAAAAAAAAAAAAAAAAAAAAABmAAgmoKg3iDJwsQAAE2AiQDGAQgBYd8ByAbHgjIrgp4snkQFhOTIwSnw6ssR8un8v04cUPi4WMOff8nKSAIg6pXVdc6dGVVoTsgYwDtJhHOA7vZCTWd/+3P/iat3+uQ2Q3B1hmJq2/h7KWnB0UQYXkUZNm/i/1E3559S6CnJ1FLE2lLMbC0rQUa1Y4Xv9Ld4FgCDLgSKtn0PmjsDOYT904bIB+8eyYNjnStTWPRBg9wDfC5zhdIF4ZlGUbYQruCterMF32GsuDi4yrCHMtcABvSOLEP7n6REF3A72NnIycZTls/TuCk/z9zuTSzhADkWB7HFAwUQAGMQQCnOBAwhisW6CCE8UVSatqKKVDJEv7XhL9Vv62rfXxi/aoVxyCg7I8GYCXQS/+jgDxlI0AH0AzcxGdACUDCEARDzYxBo9B6Fi0PJOO/XP7ZwsrHH/2J3t+/W8S4+vD9lrHf0funNd0yRA9sz56vvRm/89cxM3lMAVMofvBnrwUx6Px2PNpzf5ukYDAD4hRz2Ps/t1tKmGwmS7fmMJlpksCi7cBii3Nwi+TUFpkirkZaIA/ysfj9FjR50hAdFs1LNuA1bnh0hLjItj1b+Ey7fYKX84wMc1QlBDiu88bGXGHo8u7y6MjcTPdGH29E2/wGZ6stsG7fmVolH5SjD/MIr/flmq3mX2bMjarhZFff6hOv42nbufmLkUSIXg22t6m6an3vehPo8L6AbISVJ2Xno6i8myUVk4Zfv+/RVWIq8qT2HXn/Rrc8vLmjjxmNne89bEoEPPrp67w13BZafoq7+cIftIpB8ZGmWpM2k5rGzkabWAAIIMDtzeFWoh34vwk4n+HvvU8A/8pCfeDVW5wuPIFGGCBAOTKNcYGWCi+n8mS6uIovIk9ZzRKwyizggWgL3Nk2NLJpSGUMA6EFKLkGBEYzFAwlk0CGj4KZfJR0NKAiMYAG2mbRyNdqNNHyGF10fNzcjesbgEoRgHO/ECD20QRMK1aDwzN2govEW/CYJQafVVpAoCb9IWSRW6GD5MUmXcL8OEeUhWw7RKSCyqSqntjuhaqxI3kZzo6kDYq37cDFVfUvU4gLJCqllUUZmsZYJc2kl6sXngdO5nYnHbx5pjKgiIioWEG4dcgHV4KJOqX0+UH5SwTevl6iVP76p3BnMuGf4SfKESxdK7aM1453hAjVarSqQ6lpNCBCuHPlzh0RpgIlI9WjhK0IQDFVRcoOqbqBM0dEogYKzvDGCqRx8vqQVGmTlfYmSpCgseRKauV9M2g0iqVEZaKIcNUqKKRTUmtUQaqOG2eu6jsCZEmQI1lAgypS9bVmZzalOvWoalWIxtfRyMqDRkZ7k+8WN6gjpaCs8iF1yhHVVINzcow61RrVIGJ7lqCqeCK/tX6qweCqXE0eifdGqVX1nmhAfpIDoD4WliUAAA==") format("woff2"); unicode-range: U+44,U+65,U+76,U+5347,U+5B66,U+624B; }
@font-face { font-family: "Alimama ShuHeiTi"; font-weight: 700; font-display: swap; src: url("data:font/woff2;base64,d09GMgABAAAAAAMMAAoAAAAAB3gAAALBAAEAAAAAAAAAAAAAAAAAAAAAAAAAAAAABmAAgkIKgQCBDwsGAAE2AiQDCAQgBYd8ByAbzgYRFZwlyH4c5GTo64QSi/qKG5alDLHEo8N4eNof9OfOm4WQIEfI0UybQIRENyZ/CJk307jlZsWWMSNi7Sjm83OkEFSMupRvHuRFFgS+lI4lBWOZxwYSCmAmGPBgaWCheDrmgTlMWdCz/gCl1OxzZ8jpu3RVCaXT1jQeg5jVYqoO/sKgMkyNGTRuqJsjz/M3VIz83/Yw17UHAal+uorGEgoUqC9AL4VAfVljZFkw8vz//8v/gZfHCyBKwq6YQEZGS3QCZEBulHMe1rVEhdzUq1cRZaNclFMu0xuKsjY8H1227fRZUdY49iMbLHy58N4Pc5vf4uWW2ZM3Tj6+4fiHL3/ZkH4xe/a2tn92dmDghar1D1cuW/HzaqtX/DHbbCAQnH7a6Nm0Sr1+LV0UX8Cbo7dmwed5cnUd/j9UXCqaoJQEglx3jDDAuINeITNF/fL4xRR0HEj08gyQXwU1o6IA9EGAUEMfAZJSRglQqGuiAFllSwQooYItApRUyXYBSunmmAClVfRagMoq+0yAKrLfFCKXwRp/mQgtYhmSinEMhU5xBVnj+IAS6qaEkhqm+igFuCANUVr9dAGVQbq/UEUvfTaD1dm27mjhks54D7ibJm0ewiYVCc6pofjq7ilE8eWfDJD2mFd5Wdke6U3vVxdeW6b2f/yCnePGKIpI1CYQ9mY4cB1MrEpOCbDLl+ytSaIvt70kXP0k/Ml8Ygi/NqgtjC3jHdZWAqFKjJgsKTAzoBkYAAsuomN0DOCsWIiP4YGVgEICzlIGBT7vguy0xKagSjDLIYjPlniUd9kXS2YPkTcClgIuwxMyZVxMrE+h8d8Y+Tj5uRplVEt1K2bnF4olSMAHsu+QZX3XqNRMTq+mYowBk/Qk5gCBf3eu34kFMiGwbyxNfJbmis1Jqrvqk2VrWGFidmqe2JF9NoH/DxksIwEA") format("woff2"); unicode-range: U+52A9; }
/* 品牌名（侧栏 sidebar.brand.name 槽位）用 PC 同款数黑体。 */
[data-slot="sidebar.brand.name"] { font-family: "Alimama ShuHeiTi", var(--dsw-font-sans, sans-serif); }
/* DSH has no headline slot. Its title group follows the public mark slot; replace the headline
   visually and hide the badge inside that group. */
span:has(> [data-slot="conversation.hero.brand.mark"]) + span { font-size: 0; line-height: 0; }
span:has(> [data-slot="conversation.hero.brand.mark"]) + span::before { content: "What's first today?"; font-size: 28px; line-height: 34px; letter-spacing: -0.01em; }
html[lang^="zh"] span:has(> [data-slot="conversation.hero.brand.mark"]) + span::before { content: "今天从哪件事开始？"; }
span:has(> [data-slot="conversation.hero.brand.mark"]) + span > span + span { display: none; }
/* 升学助手标识是白底圆角卡片图，比 DSH 实心鱼形剪影视觉占比小一档；34px 放大到 46px 与 26px 标题协调。 */
[data-slot="conversation.hero.brand.mark"] > svg { width: 46px; height: 46px; }
/* DSH's hero-fish-swim swims a fish in ±1px and -5° to 3°; a glove has to wave, which needs far
   more travel to read. Selector weight 0,3,2 beats DSH's 0,3,0 and takes the animation shorthand
   outright, and transform-origin stays at DSH's 50% 60%. */
@keyframes shengxue-hero-mark-swim {
  0%, 100% { transform: translate(0) rotate(0deg); }
  35% { transform: translate(-3px, -1.5px) rotate(-13deg); }
  70% { transform: translate(3px, 0) rotate(8deg); }
}
/* The measurements DSH's own onboarding steps use, so a Shengxue step sits in the same
   dialog as the ones it is ordered beside. */
.shengxue-onboarding { padding: 0; width: min(600px, 100%); }
.shengxue-onboarding-content {
  box-sizing: border-box;
  display: flex;
  flex-direction: column;
  max-height: calc(100vh - 48px);
  overflow-y: auto;
  padding: 28px;
}
.shengxue-onboarding-title {
  color: var(--dsw-alias-label-primary);
  font-size: 20px;
  font-weight: 500;
  line-height: 28px;
  margin: 0;
}
.shengxue-onboarding-body { margin-top: 20px; }
.shengxue-onboarding-body p {
  color: var(--dsw-alias-label-secondary);
  font-size: 14px;
  line-height: 24px;
  margin: 0;
}
.shengxue-onboarding-actions { display: flex; gap: 8px; justify-content: flex-end; margin-top: 24px; }
.shengxue-session-delete-actions { display: flex; gap: 8px; justify-content: flex-end; }
.shengxue-onboarding-primary { min-width: 120px; }
@media (width <= 560px) {
  .shengxue-onboarding-content { padding: 24px; }
  .shengxue-onboarding-primary { flex: 1; }
}
@media (hover: hover) and (prefers-reduced-motion: no-preference) {
  span:has(> [data-slot="conversation.hero.brand.mark"]):hover > [data-slot="conversation.hero.brand.mark"] > svg {
    animation: shengxue-hero-mark-swim var(--ds-transition-duration-slow) var(--ds-ease-in-out);
  }
}

:root {
  --shengxue-font-sans: ui-sans-serif, -apple-system, system-ui, "Segoe UI", Helvetica, Arial, sans-serif;
  --shengxue-font-mono: ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, monospace;
  --shengxue-gray-0: #fff;
  --shengxue-gray-25: #fcfcfc;
  --shengxue-gray-50: #f9f9f9;
  --shengxue-gray-100: #ececec;
  --shengxue-gray-200: #e3e3e3;
  --shengxue-gray-300: #cdcdcd;
  --shengxue-gray-400: #b4b4b4;
  --shengxue-gray-500: #979797;
  --shengxue-gray-600: #767676;
  --shengxue-gray-700: #5d5d5d;
  --shengxue-gray-750: #4f4f4f;
  --shengxue-gray-850: #414141;
  --shengxue-gray-925: #353535;
  --shengxue-gray-950: #262626;
  --shengxue-gray-1000: #0d0d0d;
  --shengxue-alpha-05: rgb(13 13 13 / .05);
  --shengxue-alpha-08: rgb(13 13 13 / .08);
  --shengxue-alpha-12: rgb(13 13 13 / .12);
  --shengxue-alpha-16: rgb(13 13 13 / .16);
  --shengxue-radius-sm: 6px;
  --shengxue-radius-md: 8px;
  --shengxue-radius-lg: 10px;
  --shengxue-radius-xl: 12px;
  --shengxue-radius-2xl: 16px;
  --shengxue-radius-3xl: 20px;
  --shengxue-radius-composer: 28px;
  --dsw-font-family: var(--shengxue-font-sans);
  --dsh-content-font-size: 14px;
  --dsw-alias-bg-base: var(--shengxue-gray-0);
  --dsw-specific-sidebar-fill: rgb(246 246 246 / .85);
  --dsw-alias-label-primary: var(--shengxue-gray-1000);
  --dsw-alias-label-secondary: var(--shengxue-gray-700);
  --dsw-alias-label-tertiary: var(--shengxue-gray-500);
  --dsw-alias-label-caption: var(--shengxue-gray-500);
  --dsw-alias-border-l1: var(--shengxue-alpha-05);
  --dsw-alias-border-l2: var(--shengxue-alpha-08);
  --dsw-alias-border-l3: var(--shengxue-alpha-12);
  --dsw-alias-border-l4: var(--shengxue-alpha-16);
  --dsw-alias-interactive-bg-hover: var(--shengxue-alpha-05);
  --dsw-alias-interactive-bg-hover-solid: var(--shengxue-gray-100);
  --dsw-specific-input-major: var(--shengxue-gray-0);
  --dsw-alias-button-info-fill: var(--shengxue-gray-1000);
  --dsw-alias-button-info-hover: var(--shengxue-gray-950);
}
[data-ds-dark-theme] {
  --shengxue-alpha-05: rgb(249 249 249 / .05);
  --shengxue-alpha-08: rgb(249 249 249 / .08);
  --shengxue-alpha-12: rgb(249 249 249 / .12);
  --shengxue-alpha-16: rgb(249 249 249 / .16);
  --dsw-alias-bg-base: var(--shengxue-gray-1000);
  --dsw-specific-sidebar-fill: rgb(24 24 24 / .86);
  --dsw-alias-label-primary: var(--shengxue-gray-50);
  --dsw-alias-label-secondary: var(--shengxue-gray-300);
  --dsw-alias-label-tertiary: var(--shengxue-gray-500);
  --dsw-alias-label-caption: var(--shengxue-gray-500);
  --dsw-alias-interactive-bg-hover-solid: var(--shengxue-gray-950);
  --dsw-specific-input-major: var(--shengxue-gray-950);
  --dsw-alias-button-info-fill: var(--shengxue-gray-50);
  --dsw-alias-button-info-hover: var(--shengxue-gray-200);
}
html {
  font-family: var(--shengxue-font-sans);
  -webkit-font-smoothing: antialiased;
  text-rendering: optimizeLegibility;
}
code, pre, kbd, samp {
  font-family: var(--shengxue-font-mono);
}
html:not(.shengxue-framed) .pI_x6G_sidebarCol,
html:not(.shengxue-framed) .pI_x6G_sidebarCol {
  background: color-mix(in srgb, var(--dsw-specific-sidebar-fill) 92%, transparent);
  border-right: 0;
}
[data-ds-dark-theme] .pI_x6G_sidebarCol {
  background: color-mix(in srgb, var(--dsw-specific-sidebar-fill) 94%, transparent);
}
html:not(.shengxue-framed) .pI_x6G_centerCol,
html:not(.shengxue-framed) .pI_x6G_centerCol {
  background-image: linear-gradient(to bottom, var(--dsw-alias-border-l3), var(--dsw-alias-border-l3));
  background-position: left var(--shengxue-titlebar-height, 0px);
  background-repeat: no-repeat;
  background-size: .5px calc(100% - var(--shengxue-titlebar-height, 0px));
  border-left: 0;
}
.pI_x6G_handle::after {
  background: linear-gradient(to bottom, transparent, var(--dsw-alias-border-l4), transparent);
  content: "";
  left: 3.5px;
  opacity: 0;
  position: absolute;
  top: 10px;
  bottom: 10px;
  transition: opacity var(--ds-transition-duration-fast, .15s) var(--ds-ease-in-out, ease);
  width: 1px;
}
.pI_x6G_handle:hover::after,
.pI_x6G_handle[data-dragging]::after {
  opacity: 1;
}
.wSkVaW_body {
  --dsh-chat-user-width: clamp(640px, calc(var(--dsh-conversation-column-width, 0px) * .68), 768px);
  --dsh-composer-side-clearance: 16px;
}
.uV2eYG_card {
  --dsw-radius-panel: var(--shengxue-radius-composer);
  --dsw-elevation-stroke-color: var(--dsw-alias-border-l2);
  background: var(--dsw-specific-input-major);
  box-shadow: 0 0 0 .5px var(--dsw-alias-border-l2), 0 12px 32px rgb(13 13 13 / .07);
  font-size: 14px;
  line-height: 24px;
}
[data-ds-dark-theme] .uV2eYG_card {
  box-shadow: 0 0 0 .5px var(--dsw-alias-border-l2), 0 12px 32px rgb(0 0 0 / .26);
}
.uV2eYG_input {
  padding: 6px 10px 0 16px;
}
.uV2eYG_placeholder {
  inset: 6px 10px auto 16px;
}
.uV2eYG_row {
  padding: 2px 8px 8px;
}
.uV2eYG_primary {
  color: var(--shengxue-gray-0);
}
[data-ds-dark-theme] .uV2eYG_primary {
  color: var(--shengxue-gray-1000);
}
.pXSMma_headline {
  font-size: 28px;
  font-weight: 500;
  letter-spacing: -0.01em;
  line-height: 34px;
}
.shengxue-sidebar-toggle,
.shengxue-header-toggle {
  border-radius: var(--shengxue-radius-md);
}

`

    const styleId = "@shengxue/dsh-product/identity"
    if (document.querySelector(`style[data-plugin-css="${styleId}"]`) === null) {
      const style = document.createElement("style")
      style.dataset.plugin = "@shengxue/dsh-product"
      style.dataset.pluginCss = styleId
      style.textContent = productCss
      document.head.appendChild(style)
    }

    // Only macOS runs frameless. On Windows/Linux the native frame owns the caption strip, so the
    // overrides that carve out our title band hand the stock DSH chrome back to the layout.
    // A missing or stale preload answers "browser" — an unknown platform keeps the macOS chrome.
    if (["win32", "linux"].includes(window.shengxueLifecycle?.platform ?? "")) {
      document.documentElement.classList.add("shengxue-framed")
    }

    // Chromium collects draggable regions in document order and composites them in that same
    // order, so the last rect containing a point decides whether it is draggable. The strip
    // therefore has to precede the app root: every control it covers then contributes its own
    // no-drag rect afterwards and wins. Rendered from shell.overlay instead — a sibling of the
    // app root, so always last — it would be the final rect in the list and swallow those
    // clicks. pointer-events does not exempt a region: Blink skips an object only when it is
    // invisible, so the strip must stay out of the DOM path that owns the controls.
    const dragRegionId = "@shengxue/dsh-product/drag-region"
    if (document.querySelector(`[data-plugin-region="${dragRegionId}"]`) === null) {
      const dragRegion = document.createElement("div")
      dragRegion.className = "shengxue-window-drag-region"
      dragRegion.dataset.pluginRegion = dragRegionId
      document.body.insertBefore(dragRegion, document.body.firstChild)
    }
    function isChinese() { return document.documentElement.lang.startsWith("zh") }
    function text(chinese, english) { return isChinese() ? chinese : english }

    const DEFAULT_MODEL_NS = "agent-default-model"

    /**
     * Whether a new session has a model to send to.
     *
     * The product ships no key, and the default model it inherits from DSH names
     * `deepseek-official`, which Shengxue does not mount — so a first message is refused
     * with `session/model-unavailable` until the user has both configured a provider and
     * chosen one of its models. Both show up as the same fact: the selected provider is
     * not one the adapter registered. Which model to run is the user's to choose, so this
     * reports the gap rather than closing it.
     */
    async function isModelSelectable(ctx) {
      const registered = await ctx.remote.llm.listProviders()
      if (!registered.ok) return true
      const mirror = ctx.configForms.describe()
      await mirror.ensure()
      const selected = mirror.getSnapshot().view?.namespaces
        ?.find((entry) => entry.ns === DEFAULT_MODEL_NS)?.value?.provider
      return registered.value.some((entry) => entry.id === selected)
    }

    function ModelSetupStep({ complete, openSection, ctx }) {
      const [blocked, setBlocked] = useState(false)
      // The shell hands a fresh `complete` down on every one of its renders, and it
      // renders for reasons that have nothing to do with this step. Holding it by
      // reference keeps those renders from re-running the decision below.
      const completeRef = useRef(complete)
      completeRef.current = complete
      useEffect(() => {
        let stopped = false
        let deciding = false
        // The facts are read over two round trips, so an event arriving mid-read would
        // otherwise be answered by a verdict formed before it — and with no later event, the
        // dialog would stay up over a model that is already selectable. Each request marks
        // the read stale instead, and the loop repeats until it finishes against settled facts.
        let stale = false
        const decide = async () => {
          stale = true
          if (deciding) return
          deciding = true
          try {
            while (stale && !stopped) {
              stale = false
              // Standing down is the answer to "cannot tell" as much as to "yes": this
              // step is first in the shell's order, so one that never completes is one
              // that hides every step behind it for the rest of the launch.
              const selectable = await isModelSelectable(ctx).catch(() => true)
              if (stopped) return
              if (!selectable) {
                setBlocked(true)
                continue
              }
              // A verdict formed before an event that has since arrived is not a
              // verdict about now, and standing down on it cannot be taken back.
              if (stale) continue
              completeRef.current()
              return
            }
          } finally {
            deciding = false
          }
        }
        void decide()
        // The step stays mounted while the user is in Models or the composer, so the same
        // decision re-runs on the events configuring a provider and choosing a model raise,
        // and the dialog gives way by itself once one lands.
        const disposers = [
          ctx.remote.$on("settings/document-updated", () => void decide()),
          ctx.remote.$on("llm/adapters-updated", () => void decide()),
        ]
        return () => {
          stopped = true
          for (const dispose of disposers) dispose()
        }
      }, [ctx])
      // An onboarding step owns its own chrome, the app root's inert state included.
      useEffect(() => {
        const appRoot = document.getElementById("root")
        if (!blocked || appRoot === null) return
        const previous = appRoot.inert
        appRoot.inert = true
        return () => { appRoot.inert = previous }
      }, [blocked])
      if (!blocked) return null
      const title = text("先设置一个模型", "Set up a model to start")
      return h(Modal, { className: "shengxue-onboarding", headless: true, onClose: () => {}, open: true, title },
        h("div", { className: "shengxue-onboarding-content" },
          h("h2", { className: "shengxue-onboarding-title" }, title),
          h("div", { className: "shengxue-onboarding-body" },
            h("p", null, text("登录升学账号即可使用「升学平台模型」；也可以在「模型」里添加 DeepSeek 等服务商并填入它的 API Key，再到会话输入框的模型按钮里选一个模型。",
              "Shengxue Assistant ships no model of its own. Add a provider under Models and enter its API key, then choose one of its models from the model button in the composer.")),
            h("div", { className: "shengxue-onboarding-actions" },
              h(Button, { onClick: complete, variant: "outline" }, text("稍后再说", "Not now")),
              // The step blocks the app root while it is up, and the section it
              // opens renders inside that root. Standing down is what makes the
              // section usable, so it is part of opening it, not a later step.
              h(Button, { autoFocus: true, className: "shengxue-onboarding-primary", onClick: () => { openSection("models"); complete() }, variant: "primary" },
                text("打开模型设置", "Open model settings"))))))
    }

    function CompleteWelcomeNotice({ complete }) {
      const completed = useRef(false)
      useEffect(() => {
        if (completed.current) return
        completed.current = true
        complete()
      }, [complete])
      return null
    }

    function WindowChrome({ toggleSidebar, toggleRightPanel }) {
      const label = text("切换侧边栏", "Toggle sidebar")
      const rightLabel = text("切换右侧面板", "Toggle right panel")
      return h("div", { className: "shengxue-window-chrome" },
        h("button", { "aria-label": label, className: "shengxue-sidebar-toggle", onClick: toggleSidebar, title: label, type: "button" },
          h(IconPanelLeftOutlineRegular, { size: 16 })),
        h("button", { "aria-label": rightLabel, className: "shengxue-sidebar-toggle shengxue-panel-toggle", onClick: () => toggleRightPanel?.(), title: rightLabel, type: "button" },
          h("span", { className: "shengxue-flip-x" }, h(IconPanelLeftOutlineRegular, { size: 16 }))),
        h("span", { className: "shengxue-window-title" }, text("升学助手", "Shengxue Assistant")))
    }

    // --- Shengxue glove mark --------------------------------------------------
    // Traced from the brand app icon, in a 0..6270 coordinate space GLOVE_TRANSFORM maps into the
    // 64x64 viewBox. The cuff is drawn twice, the copy shifted up, to grow it from 19% of the source
    // height to roughly 29% — at 19% the glove collapses into a bare paw in the 24px sidebar.
    const BRAND_ORANGE = "#fc5c14"
    const BRAND_NAVY = "#1a2d5a"
    const BRAND_CREAM = "#faf6f1"
    const GLOVE_TRANSFORM = "translate(0,64) scale(0.010207,-0.010207)"
    const GLOVE_CUFF_RISE = "translate(0,300)"

    const GLOVE_SILHOUETTE =
      "M2635 5813 c-372 -59 -711 -344 -840 -705 -33 -92 -33 -92 -126 -89 -548 14 -979 -520 -910 -1129 25 -218 101 " +
      "-436 216 -616 31 -49 32 -53 23 -105 -16 -88 -3 -398 21 -504 60 -259 169 -486 333 -689 56 -69 56 -69 27 -114 " +
      "-39 -61 -56 -119 -73 -240 -14 -101 -16 -106 -75 -193 -127 -188 -117 -341 30 -495 299 -311 1228 -566 1969 " +
      "-541 612 21 852 191 764 541 -15 61 -15 65 10 151 18 61 26 113 26 165 0 75 0 75 98 124 380 187 650 483 782 " +
      "854 32 89 35 94 94 136 339 242 584 680 625 1119 47 499 -218 872 -661 932 -48 6 -48 6 -41 124 23 428 -198 816 " +
      "-546 959 -226 93 -522 57 -754 -92 -32 -20 -59 -36 -61 -36 -2 0 -19 24 -39 53 -107 163 -326 318 -522 372 -60 " +
      "16 -307 29 -370 18z"
    const GLOVE_BODY =
      "M2610 5615 c-344 -76 -618 -371 -681 -732 -15 -85 -34 -99 -104 -77 -78 24 -217 29 -305 10 -192 -40 -377 -185 " +
      "-472 -372 -178 -344 -133 -747 125 -1127 87 -127 83 -119 51 -115 -36 4 -42 -28 -43 -222 -2 -393 153 -738 471 " +
      "-1051 85 -83 104 -97 150 -108 74 -18 165 -63 235 -115 60 -44 60 -44 199 -48 164 -6 226 -23 354 -96 86 -49 86 " +
      "-49 150 -40 135 20 293 -8 425 -75 60 -30 60 -30 146 -13 110 21 245 20 332 -3 67 -17 67 -17 182 20 387 127 " +
      "686 371 844 687 36 71 91 229 91 260 0 14 25 38 83 78 239 166 445 444 537 724 133 407 61 768 -187 933 -112 74 " +
      "-276 116 -403 102 -48 -6 -58 -4 -74 14 -18 19 -18 23 0 113 26 137 24 357 -5 463 -145 535 -638 695 -1091 354 " +
      "-104 -79 -119 -77 -175 23 -110 196 -263 330 -450 394 -99 34 -279 43 -385 19z m236 -405 c319 -156 388 -729 " +
      "120 -995 -89 -89 -138 -110 -256 -110 -85 0 -101 3 -149 29 -270 141 -374 548 -219 857 110 221 317 311 504 " +
      "219z m1307 -214 c274 -134 299 -596 49 -901 -172 -211 -437 -247 -601 -84 -271 272 -93 871 297 1000 81 27 182 " +
      "21 255 -15z m-2388 -514 c286 -134 404 -593 225 -872 -191 -297 -586 -179 -722 216 -146 423 153 817 497 656z " +
      "m3102 -552 c251 -111 274 -479 49 -767 -187 -239 -461 -288 -620 -112 -166 183 -121 514 99 734 153 154 330 208 " +
      "472 145z m-1591 -90 c202 -52 335 -171 445 -400 28 -58 70 -146 94 -195 26 -53 82 -140 135 -210 154 -201 207 " +
      "-342 197 -515 -22 -348 -296 -612 -585 -562 -114 19 -199 69 -333 198 -207 197 -355 239 -629 178 -422 -94 -773 " +
      "193 -706 575 35 198 158 346 394 476 132 72 180 107 288 208 255 238 456 309 700 247z"
    const GLOVE_CUFF =
      "M1607 1833 c-56 -9 -98 -100 -117 -258 -13 -103 -34 -157 -91 -233 -72 -95 -83 -144 -49 -213 140 -273 1037 " +
      "-549 1783 -549 407 0 670 74 693 196 3 19 -3 71 -16 127 -22 95 -22 95 0 178 58 218 55 244 -40 302 -36 22 -65 " +
      "39 -65 37 0 -1 -32 5 -72 14 -92 21 -213 20 -322 0 -86 -17 -86 -17 -146 13 -132 67 -290 95 -425 75 -64 -9 -64 " +
      "-9 -150 40 -128 73 -190 90 -354 96 -139 4 -139 4 -198 48 -140 102 -293 148 -431 127z"
    const GLOVE_PADS = [
      "M2627 5240 c-378 -95 -486 -732 -174 -1027 90 -85 144 -108 257 -108 118 0 167 21 256 110 222 220 223 664 3 900 -99 105 -229 153 -342 125z",
      "M3898 5011 c-447 -147 -585 -873 -203 -1069 71 -36 196 -43 277 -14 213 75 384 334 404 610 24 322 -216 560 -478 473z",
      "M1513 4506 c-327 -107 -381 -642 -94 -932 184 -185 439 -169 571 36 179 279 61 738 -225 872 -79 37 -183 47 -252 24z",
      "M4663 3945 c-189 -42 -388 -243 -443 -445 -74 -269 35 -506 252 -550 275 -55 597 284 598 631 0 254 -180 416 -407 364z",
      "M3020 3853 c-141 -23 -274 -102 -444 -260 -108 -101 -156 -136 -288 -208 -236 -130 -359 -278 -394 -476 -56 -319 189 -592 531 -592 56 0 133 8 175 17 274 61 422 19 629 -178 134 -129 219 -179 333 -198 289 -50 563 214 585 562 10 173 -43 314 -197 515 -53 70 -109 157 -135 210 -24 49 -66 137 -94 195 -110 229 -243 348 -445 400 -74 19 -188 25 -256 13z",
    ]

    function gloveLayer(fill, shapes, stroke, strokeWidth) {
      const props = { fill, fillRule: "evenodd" }
      if (stroke !== undefined) Object.assign(props, { stroke, strokeWidth, strokeLinecap: "round", strokeLinejoin: "round" })
      return h("g", props, ...shapes.map((d, index) => h("path", { d, key: index })))
    }

    // 升学助手标识：吉祥物图（icons/source/icon.png 的 128px 版，data URI 内嵌，
    // 侧栏 mark / 首页 hero mark 共用；保持 svg 外壳以沿用 hero 的 hover 动画选择器）
    const MARK_URI = "data:image/png;base64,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"
    // 按登录角色换品牌图：shengxue 账号插件广播 shengxue:role-logo（学员给学生版图，其余为 null 用专家版）
    function useRoleLogo() {
      const [logo, setLogo] = useState(() => window.__shengxueRoleLogo || null)
      useEffect(() => {
        const sync = () => setLogo(window.__shengxueRoleLogo || null)
        window.addEventListener("shengxue:role-logo", sync)
        sync()
        return () => window.removeEventListener("shengxue:role-logo", sync)
      }, [])
      return logo
    }

    function PawGloveMark({ size = 24, className }) {
      const logo = useRoleLogo()
      return h("svg", { "aria-hidden": "true", className, height: size, viewBox: "0 0 64 64", width: size },
        h("image", { href: logo || MARK_URI, x: 0, y: 0, width: 64, height: 64 }))
    }

    function PawGloveMarkOriginal({ size = 24, className }) {
      return h("svg", { "aria-hidden": "true", className, height: size, viewBox: "0 0 64 64", width: size },
        h("g", { transform: GLOVE_TRANSFORM },
          gloveLayer(BRAND_NAVY, [GLOVE_SILHOUETTE], BRAND_NAVY, 25),
          gloveLayer(BRAND_ORANGE, [GLOVE_BODY]),
          h("g", { transform: GLOVE_CUFF_RISE }, gloveLayer(BRAND_CREAM, [GLOVE_CUFF], BRAND_NAVY, 26)),
          gloveLayer(BRAND_CREAM, [GLOVE_CUFF]),
          gloveLayer(BRAND_CREAM, GLOVE_PADS)))
    }

    function PawReadyMark(props) {
      // The sidebar mark exists in both the wide and collapsed shell, so it is
      // the one canonical product-commit signal. The hero mark stays visual only.
      useEffect(() => {
        window.shengxueLifecycle?.ready()
      }, [])
      return PawGloveMark(props)
    }

    const inject = ["slots", "connection", "sessions", "layout",
      "remote", "remote.llm", "configForms"]

    function BrandName() { return text("升学助手", "Shengxue") }

    // The client fetches the cold list only on connect and reconnect, while the v1 import writes
    // into it in the background — nothing refreshes when the import ends, so the sidebar keeps the
    // pre-import list. The host's import-v1 plugin exposes the phase and the last persisted session
    // as shengxueImportV1/status; the list only counts as installed once that marker shows up in the
    // public snapshot.
    const IMPORT_POLL_INTERVAL_MS = 1_000
    const IMPORT_POLL_MAX_RETRY_MS = 30_000
    const IMPORT_PHASES = ["running", "blocked", "done"]

    // Two things the import has to say out loud: that it is waiting on the old
    // app, and what it ended up doing. The watcher below already owns the poll,
    // so it publishes here and the overlay only renders.
    function createImportFeedback() {
      let state = { blocked: false, notice: null }
      const listeners = new Set()
      const publish = (next) => {
        if (next.blocked === state.blocked && next.notice === state.notice) return
        state = next
        for (const listener of listeners) listener(state)
      }
      return {
        get: () => state,
        subscribe(listener) {
          listeners.add(listener)
          return () => { listeners.delete(listener) }
        },
        setBlocked: (blocked) => publish({ ...state, blocked }),
        setNotice: (notice) => publish({ ...state, notice }),
        dismiss: () => publish({ ...state, notice: null }),
      }
    }

    function V1ImportNotice({ feedback }) {
      const [state, setState] = useState(feedback.get())
      useEffect(() => feedback.subscribe(setState), [feedback])
      const notice = state.notice
      if (!state.blocked && !notice) return null
      return h("div", { className: "shengxue-import-feedback" },
        state.blocked
          ? h("div", { role: "status" }, h("p", null,
            text("请先退出旧版升学助手，导入会自动继续。", "Quit the older Shengxue Assistant; the import continues on its own.")))
          : null,
        notice
          ? h("div", { role: notice.failed > 0 ? "alert" : "status" },
            h("p", null, notice.failed > 0
              ? text(`已从旧版升学助手导入 ${notice.imported} 项，${notice.failed} 项没能导入。`,
                `Imported ${notice.imported} items from the older Shengxue Assistant. ${notice.failed} could not be imported.`)
              : text(`已从旧版升学助手导入 ${notice.imported} 项。`,
                `Imported ${notice.imported} items from the older Shengxue Assistant.`)),
            notice.reasons?.length
              ? h("p", { className: "shengxue-import-detail" }, notice.reasons.join(" / "))
              : null,
            h("p", { className: "shengxue-import-detail" },
              text(`详细记录：${notice.ledgerPath}`, `Full record: ${notice.ledgerPath}`)),
            h(Button, { className: "shengxue-import-dismiss", onClick: () => feedback.dismiss(), size: "sm" },
              text("知道了", "Got it")))
          : null)
    }

    /* Session deletion request: the sidebar menu item writes it and the shell.overlay
       confirm dialog reads it, mirroring DSH's own archive-confirmation shape. */
    function createSessionDeleteRequest() {
      let pending = null
      const listeners = new Set()
      const publish = (value) => {
        pending = value
        for (const listener of [...listeners]) listener(value)
      }
      return {
        get: () => pending,
        subscribe: (listener) => {
          listeners.add(listener)
          return () => listeners.delete(listener)
        },
        request: (sessionId, displayTitle) => publish({ sessionId, displayTitle }),
        settle: () => publish(null),
      }
    }

    function DeleteSessionMenuItem({ sessionId, displayTitle, requestSessionDelete, useMenuOpenState }) {
      const [, setMenuOpen] = useMenuOpenState()
      return h(MenuItemButton, {
        danger: true,
        icon: h(IconTrashOutlineRegular, { size: 14 }),
        onSelect: () => {
          setMenuOpen(false)
          requestSessionDelete(sessionId, displayTitle)
        },
      }, text("删除会话", "Delete session"))
    }

    function DeleteSessionConfirm({ request, deleteSession }) {
      const [pending, setPending] = useState(request.get())
      const [busy, setBusy] = useState(false)
      const [error, setError] = useState("")
      useEffect(() => request.subscribe(setPending), [request])
      if (!pending) return null
      const remove = async () => {
        setBusy(true)
        setError("")
        try {
          await deleteSession(pending.sessionId)
          request.settle()
        } catch (reason) {
          setError(String(reason?.message || reason))
        } finally {
          setBusy(false)
        }
      }
      return h(Modal, {
        closeLabel: text("关闭", "Close"),
        description: text("删除后不可恢复，该会话的本地记录会一并清除。", "This cannot be undone; the session's local record is removed."),
        footer: h("div", { className: "shengxue-session-delete-actions" },
          h(Button, { autoFocus: true, disabled: busy, onClick: () => request.settle(), size: "sm", variant: "outline" }, text("取消", "Cancel")),
          h(Button, { disabled: busy, onClick: () => void remove(), size: "sm", variant: "primary" }, busy ? text("正在删除…", "Deleting…") : text("删除", "Delete"))),
        onClose: () => { if (!busy) request.settle() },
        open: true,
        title: text(`删除会话「${pending.displayTitle || "未命名会话"}」？`, `Delete session "${pending.displayTitle || "Untitled"}"?`),
      }, error ? h("div", { role: "alert" }, error) : null)
    }

    function watchV1Import({ connection, sessions }, feedback) {
      let retryDelay = IMPORT_POLL_INTERVAL_MS
      let timer = null
      let stopped = false
      const stop = () => {
        stopped = true
        if (timer !== null) clearTimeout(timer)
      }
      const schedule = (delay) => {
        timer = setTimeout(() => void poll(), delay)
      }
      const retry = () => {
        const delay = retryDelay
        retryDelay = Math.min(retryDelay * 2, IMPORT_POLL_MAX_RETRY_MS)
        schedule(delay)
      }
      async function poll() {
        if (stopped) return
        let result
        try {
          result = await connection.rpc.call("/api", "shengxueImportV1/status", { args: {} })
        } catch {
          if (stopped) return
          retry()
          return
        }
        if (stopped) return
        const value = result?.ok === true ? result.value : undefined
        if (value === null || typeof value !== "object"
          || !IMPORT_PHASES.includes(value.phase)
          || (value.sessionId !== undefined && typeof value.sessionId !== "string")) {
          retry()
          return
        }
        feedback.setBlocked(value.phase === "blocked")
        if (value.phase !== "done") {
          retryDelay = IMPORT_POLL_INTERVAL_MS
          schedule(IMPORT_POLL_INTERVAL_MS)
          return
        }
        if (value.notice) feedback.setNotice(value.notice)
        // refreshList reuses a still in-flight fetch, which at this point may be one that started
        // before the import finished, so the first read only settles it and the second is the one
        // guaranteed to begin after the completion barrier.
        await sessions.refresh()
        if (stopped) return
        await sessions.refresh()
        if (stopped) return
        if (value.sessionId === undefined || sessions.list.getSnapshot().ids.includes(value.sessionId)) {
          stop()
          return
        }
        retry()
      }
      void poll()
      return stop
    }

    function apply(ctx) {
      const feedback = createImportFeedback()
      const sessionDelete = createSessionDeleteRequest()
      const deleteSession = async (sessionId) => {
        const result = await ctx.connection.rpc.call("/api", "shengxueAccount/deleteSession", { args: { sessionId } })
        if (result?.ok === false) throw new Error(result.error?.message || "删除失败")
      }
      let toggleRightPanel = null
      ctx.inject?.(["sidebarRight"], (side) => {
        toggleRightPanel = () => side.sidebarRight?.toggleExpanded?.()
      })
      ctx.slots.inject("shell.overlay", () => ctx.slots.register({ name: "shell.overlay", id: "shengxue-window-chrome", order: -100 },
        () => WindowChrome({ toggleSidebar: () => ctx.layout.toggleSidebar(), toggleRightPanel })))
      ctx.slots.inject("shell.overlay", () => ctx.slots.register({ name: "shell.overlay", id: "shengxue-v1-import", order: -90 },
        () => V1ImportNotice({ feedback })))
      ctx.slots.inject("shell.overlay", () => ctx.slots.register({ name: "shell.overlay", id: "shengxue-session-delete", order: 0 },
        () => h(DeleteSessionConfirm, { deleteSession, request: sessionDelete })))
      /* 会话标题栏左端的侧栏开关（标题栏右端是 DSH 自带的右侧面板开关）。非 framed 平台
         （macOS）由 CSS 隐藏，沿用系统栏里的窗口开关。 */
      ctx.slots.inject("conversation.header.leading", () => ctx.slots.register({ name: "conversation.header.leading", id: "shengxue-sidebar-toggle", order: -100 },
        () => {
          const label = text("切换侧边栏", "Toggle sidebar")
          return h("button", {
            "aria-label": label,
            className: "shengxue-header-toggle",
            onClick: () => ctx.layout.toggleSidebar(),
            title: label,
            type: "button",
          }, h(IconPanelLeftOutlineRegular, { size: 16 }))
        }))
      ctx.slots.inject("sidebar.workspaces.session.menu.item", () => ctx.slots.register({
        name: "sidebar.workspaces.session.menu.item", id: "shengxue-session-delete", order: 500,
        inject: () => ({ requestSessionDelete: sessionDelete.request }),
      }, DeleteSessionMenuItem))
      /* Right-click on a session row opens its own "..." menu instead of the shell's
         native Inspect menu: preventing the contextmenu default keeps the event
         from reaching the main process, so no native menu is composed. */
      ctx.effect(() => {
        const openRowMenu = (event) => {
          const row = event.target?.closest?.('[class*="sessionRow"]')
          if (!row) return
          const button = row.querySelector('button[aria-label$="的操作"], button[aria-label*="actions for"]')
          if (!button) return
          event.preventDefault()
          event.stopPropagation()
          button.click()
        }
        document.addEventListener("contextmenu", openRowMenu, true)
        return () => document.removeEventListener("contextmenu", openRowMenu, true)
      })
      ctx.slots.inject("sidebar.brand.mark", () => ctx.slots.register({ name: "sidebar.brand.mark", priority: -100 }, PawReadyMark))
      ctx.slots.inject("sidebar.brand.name", () => ctx.slots.register({ name: "sidebar.brand.name", priority: -100 }, BrandName))
      ctx.slots.inject("conversation.hero.brand.mark", () => ctx.slots.register({ name: "conversation.hero.brand.mark", priority: -100 }, PawGloveMark))
      ctx.slots.inject("settings.onboarding", () => ctx.slots.register({ name: "settings.onboarding", id: "welcome-notice", order: -100, priority: -1 }, CompleteWelcomeNotice))
      ctx.slots.inject("settings.onboarding", () => ctx.slots.register({ name: "settings.onboarding", id: "shengxue-model-setup", order: 0, priority: -1 },
        (props) => ModelSetupStep({ ...props, ctx })))
      ctx.effect(() => watchV1Import(ctx, feedback))
    }

    return { inject, apply }
  },
})
