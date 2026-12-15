/**
 * The building blocks a screen puts together (round 4): lists of items, places and searches, by id, each with the
 * heading it shows. The overview, a project page and the search page each show the blocks their setting names, in
 * the setting's order.
 */
export const BLOCK_IDS = [
    "needs-attention",
    "since-last-look",
    "recent-searches",
    "last-opened",
    "pinned",
    "my-active",
    "waits-for-me",
    "newly-added",
    "changed-lately",
    "saved-views",
] as const;

export type BlockId = (typeof BLOCK_IDS)[number];

export const BLOCK_LABEL: Record<BlockId, string> = {
    "needs-attention": "Late, due soon, critical or blocked",
    "since-last-look": "Since you last looked",
    "recent-searches": "Recent searches",
    "last-opened": "Last opened",
    pinned: "Pinned",
    "my-active": "My active items",
    "waits-for-me": "Waits for me",
    "newly-added": "Newly added",
    "changed-lately": "Changed lately",
    "saved-views": "Saved views",
};

/** The blocks of long rows that take the whole width of a screen's grid. */
export const BLOCK_WIDE: ReadonlySet<BlockId> = new Set<BlockId>(["needs-attention", "since-last-look"]);

/** The screens made of blocks, each with the setting that names its blocks. */
export const BLOCK_SCREENS = ["overview", "project", "search"] as const;
export type BlockScreen = (typeof BLOCK_SCREENS)[number];

/** The blocks each screen shows until the settings say otherwise, in this order. */
export const BLOCKS_DEFAULT: Record<BlockScreen, readonly BlockId[]> = {
    overview: ["needs-attention", "since-last-look", "waits-for-me", "last-opened"],
    project: ["needs-attention", "since-last-look", "my-active", "changed-lately"],
    search: [
        "recent-searches",
        "last-opened",
        "pinned",
        "my-active",
        "waits-for-me",
        "newly-added",
        "changed-lately",
        "saved-views",
    ],
};

/** The rows a block shows before "Show all" when neither the screen nor the setting says. */
export const BLOCK_ROWS_DEFAULT = 5;
