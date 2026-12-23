/**
 * The one placement decision of the watch-page panel: a plain snapshot of the page goes in, a decision comes out.
 * Nothing here touches the DOM, so every page layout YouTube produces can be a test fixture.
 */

export interface RectLike {
    left: number;
    right: number;
    top: number;
    bottom: number;
    width: number;
    height: number;
}

export interface BoxSnapshot extends RectLike {
    position: string;
    /** false for `display: none` and `visibility: hidden` */
    visible: boolean;
}

export type PageKind = "watch" | "shorts" | "playlist" | "channel" | "other";

export interface PageLayout {
    page: PageKind;
    fullscreen: boolean;
    theater: boolean;
    miniplayer: boolean;
    /** a stream that is live now, or one that shows its chat replay */
    live: boolean;
    viewport: { width: number; height: number };
    player: BoxSnapshot | null;
    primary: BoxSnapshot | null;
    secondary: BoxSnapshot | null;
    related: BoxSnapshot | null;
    chat: BoxSnapshot | null;
    chatContainer: BoxSnapshot | null;
    playlist: BoxSnapshot | null;
    /** the chat's container sits inside `#secondary` */
    chatInRail: boolean;
}

export const PLACEMENT_WHERE = ["auto", "docked", "off-on-live"] as const;
export type PlacementWhere = (typeof PLACEMENT_WHERE)[number];

export interface PlacementPreferences {
    where: PlacementWhere;
    showInFullscreen: boolean;
}

export const DEFAULT_PLACEMENT_PREFERENCES: PlacementPreferences = { where: "auto", showInFullscreen: false };

/**
 * Whether the panel starts folded, or null when nothing says so. "Do not open by itself" wins over everything. Then comes
 * the last fold in this browser, unless the account turned remembering off, and last the fold saved in the account.
 */
export function initialCollapse(options: {
    account: { autoOpen?: boolean; collapsed?: boolean; rememberCollapse?: boolean };
    stored: boolean | null;
}): boolean | null {
    const { account, stored } = options;

    if (account.autoOpen === false) {
        return true;
    }

    if (account.rememberCollapse === false) {
        // Open is an answer too: it replaces a fold of this browser that was applied before the account answered.
        return account.collapsed ?? false;
    }

    return stored ?? account.collapsed ?? null;
}

export type PlacementKind = "rail" | "above-chat" | "docked" | "hidden";

export interface Decision {
    kind: PlacementKind;
    reason: string;
    /** the width of the column the panel goes into (rail and above-chat) */
    width?: number;
}

export const RAIL_MIN_WIDTH = 300;
export const RAIL_MAX_WIDTH = 560;
/** YouTube's gaps and rounding: a column that starts this close to the edge of `#primary` is beside it. */
const EDGE_SLACK_PX = 8;

export function isInFlowPosition(position: string): boolean {
    return position === "static" || position === "relative";
}

/** True when `a` substantially overlaps `b`. */
export function rectsOverlapSubstantially(a: RectLike, b: RectLike, minPx = 40): boolean {
    if (a.width === 0 || b.width === 0) {
        return false;
    }

    const horizontal = Math.min(a.right, b.right) - Math.max(a.left, b.left);
    const vertical = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
    return horizontal > minPx && vertical > minPx;
}

function isPainted(box: BoxSnapshot | null): box is BoxSnapshot {
    return box?.visible === true && box.width > 0;
}

/** Why `#secondary` cannot take the panel, or null when it can. */
export function railProblem(layout: PageLayout): string | null {
    const { secondary, primary, player } = layout;

    if (!isPainted(secondary)) {
        return "the side column is not on screen";
    }

    if (!isInFlowPosition(secondary.position)) {
        return "the side column is pinned, not part of the page flow";
    }

    if (secondary.width < RAIL_MIN_WIDTH || secondary.width > RAIL_MAX_WIDTH) {
        return `the side column is ${Math.round(secondary.width)}px wide`;
    }

    if (isPainted(player) && rectsOverlapSubstantially(secondary, player)) {
        return "the side column covers the player";
    }

    if (isPainted(primary)) {
        const beside = secondary.left >= primary.right - EDGE_SLACK_PX;
        const under = secondary.top >= primary.bottom - EDGE_SLACK_PX;

        if (rectsOverlapSubstantially(secondary, primary) || (!beside && !under)) {
            return "the side column is not beside or under the video column";
        }
    }

    return null;
}

function isUsableChat(layout: PageLayout): boolean {
    const { chat } = layout;

    // Ghost frames of an ended stream stay in the DOM at about zero height, and theater mode pins the chat.
    return isPainted(chat) && isInFlowPosition(chat.position) && chat.height >= 80 && chat.width >= 120;
}

export function decidePlacement(
    layout: PageLayout,
    preferences: PlacementPreferences = DEFAULT_PLACEMENT_PREFERENCES
): Decision {
    if (layout.fullscreen) {
        return preferences.showInFullscreen
            ? { kind: "docked", reason: "fullscreen, shown because of the setting" }
            : { kind: "hidden", reason: "fullscreen" };
    }

    if (layout.miniplayer && layout.page !== "watch" && layout.page !== "shorts") {
        return { kind: "hidden", reason: "miniplayer on a page without a video" };
    }

    if (preferences.where === "off-on-live" && layout.live) {
        return { kind: "hidden", reason: "off on live streams" };
    }

    if (preferences.where === "docked") {
        return { kind: "docked", reason: "set to always docked" };
    }

    if (layout.page !== "watch") {
        return { kind: "docked", reason: `a ${layout.page} page has no side column` };
    }

    if (!isPainted(layout.primary)) {
        return { kind: "hidden", reason: "the page is not laid out yet" };
    }

    const problem = railProblem(layout);

    if (problem) {
        return { kind: "docked", reason: problem };
    }

    if (layout.chatInRail && isUsableChat(layout) && layout.chatContainer) {
        return { kind: "above-chat", reason: "the chat is in the side column", width: layout.chatContainer.width };
    }

    return { kind: "rail", reason: "the side column is free", width: layout.secondary?.width };
}

/**
 * Whether an inline insert harmed the page: the video column or the player moved, or the related videos now lie
 * on the video column. Then the panel has to come out again.
 */
export function insertHarmedPage(before: PageLayout, after: PageLayout, tolerancePx = 2): string | null {
    for (const name of ["primary", "player"] as const) {
        const a = before[name];
        const b = after[name];

        if (!a || !b) {
            continue;
        }

        if (
            Math.abs(a.left - b.left) > tolerancePx ||
            Math.abs(a.top - b.top) > tolerancePx ||
            Math.abs(a.width - b.width) > tolerancePx
        ) {
            return `the panel moved #${name}`;
        }
    }

    const overlapped = (layout: PageLayout): boolean =>
        layout.related !== null && layout.primary !== null && rectsOverlapSubstantially(layout.related, layout.primary);

    if (!overlapped(before) && overlapped(after)) {
        return "the related videos ended up on the video column";
    }

    return null;
}
