// What each redraw of the mods reaches. A redraw of the rows runs this plugin's `ui.render` hooks for every tool row of
// the transcript, about 31 rows each time: 4 million row draws on 2026-12-29, and 84% of the redraws behind them were a
// time in the band or a sidebar that moved on ("42s"). So a reason reaches the rows only when a row can look different.

/** `band`: the band, the panes and the spinner. `rows`: the transcript's rows too, once it is at its foot. `rows-now`: at once. */
export type RedrawReach = "band" | "rows" | "rows-now";

export const REDRAWS = {
    /** A switch of the View sidebar: the person pressed it to see the rows change. */
    view: "rows-now",
    /** The `(4m ago)` of the tool rows. */
    live: "rows",
    /** The diffs a row holds changed. */
    "held-read": "rows",
    /** A time in the band or in a sidebar. */
    "live-band": "band",
    /** A part of the band changed. */
    "held-band": "band",
    "agents-band": "band",
    answers: "band",
    "cache-band": "band",
    /** The `repeated` chip. A row's own marks follow the script's revision in the session state. */
    codemode: "band",
    context: "band",
    decisions: "band",
    "git-band": "band",
    "hook-ledger": "band",
    inbox: "band",
    sidebar: "band",
    spinner: "band",
    stall: "band",
    "tmp-usage": "band",
} as const satisfies Record<string, RedrawReach>;

export type RedrawReason = keyof typeof REDRAWS;
