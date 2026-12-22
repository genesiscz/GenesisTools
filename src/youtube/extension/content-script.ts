import { mountSidePanel, unmountSidePanel } from "@ext/content-script-mount";
import {
    type BoxSnapshot,
    DEFAULT_PLACEMENT_PREFERENCES,
    type Decision,
    decidePlacement,
    insertHarmedPage,
    type PageLayout,
    type PlacementKind,
    type PlacementPreferences,
    rectsOverlapSubstantially,
} from "@ext/placement";
import { setPageNotice, setPanelPlacement } from "@ext/placement-store";
import { type ChapterTicksHandle, mountChapterTicks } from "@ext/player-chapters";
import { findPlayerVideo, seekPlayerTo } from "@ext/player-control";
import type { PlayerChaptersMessage, PlayerTimeMessage } from "@ext/shared/messages";
import { getPlacementPreferences, PLACEMENT_STORAGE_KEY } from "@ext/shared/storage";
import { type PanelTarget, pageKindFor, resolvePanelTarget } from "@ext/side-panel/target";
import { logger } from "@genesiscz/utils/logger/client";

declare global {
    interface Window {
        // Set by whichever content-script version is currently mounted so a
        // re-inject via chrome.scripting.executeScript can wipe the old
        // instance before the new one mounts. No page reload, video keeps
        // playing.
        __genesisYtCleanup?: () => void;
    }
}

// Wipe any previous instance's DOM + listeners before we set up.
if (typeof window !== "undefined" && window.__genesisYtCleanup) {
    try {
        window.__genesisYtCleanup();
    } catch (error) {
        logger.debug({ error }, "content-script: previous instance cleanup threw");
    }
}

const hostId = "genesis-yt-side-panel";

function getPanelTarget(): PanelTarget | null {
    const canonical = document.querySelector('link[rel="canonical"]')?.getAttribute("href") ?? null;
    return resolvePanelTarget(location.href, canonical);
}

// --- Measuring the page ---

function watchElement<T extends Element = HTMLElement>(selector: string): T | null {
    return document.querySelector<T>(`ytd-watch-flexy ${selector}`);
}

function snapshot(el: Element | null): BoxSnapshot | null {
    if (!el) {
        return null;
    }

    const rect = el.getBoundingClientRect();
    const style = getComputedStyle(el);

    return {
        left: rect.left,
        right: rect.right,
        top: rect.top,
        bottom: rect.bottom,
        width: rect.width,
        height: rect.height,
        position: style.position,
        visible: style.display !== "none" && style.visibility !== "hidden",
    };
}

/** The ONE place that reads the page for the placement engine; `decidePlacement` gets nothing else. */
function measurePageLayout(): PageLayout {
    const flexy = document.querySelector("ytd-watch-flexy");
    const secondary = watchElement("#secondary");
    const chat = watchElement("ytd-live-chat-frame");
    const chatContainer = watchElement("#chat-container");
    const chatBox = snapshot(chat);
    const liveBadge = document.querySelector("#movie_player .ytp-time-display.ytp-live") !== null;
    const chatPresent = flexy?.getAttributeNames().some((name) => name.startsWith("live-chat-present")) ?? false;

    return {
        page: pageKindFor(location.pathname),
        fullscreen: document.fullscreenElement !== null || (flexy?.hasAttribute("fullscreen") ?? false),
        theater: flexy?.hasAttribute("theater") ?? false,
        miniplayer:
            document.querySelector("ytd-app")?.hasAttribute("miniplayer-is-active") === true ||
            document.querySelector("ytd-miniplayer[active]") !== null,
        live: liveBadge || chatPresent || Boolean(chatBox?.visible && chatBox.height >= 80),
        viewport: { width: window.innerWidth, height: window.innerHeight },
        player: snapshot(document.querySelector("#movie_player") ?? document.querySelector("ytd-player")),
        primary: snapshot(watchElement("#primary")),
        secondary: snapshot(secondary),
        related: snapshot(watchElement("#related")),
        chat: chatBox,
        chatContainer: snapshot(chatContainer),
        playlist: snapshot(watchElement("ytd-playlist-panel-renderer#playlist")),
        chatInRail: chatContainer !== null && (secondary?.contains(chatContainer) ?? false),
    };
}

function lockedVideoNotice(): string | null {
    const paywall = document.querySelector<HTMLElement>("#movie_player .html5-ypc-module");

    if (paywall && paywall.getBoundingClientRect().width > 0) {
        return "YouTube locks this video (members only or paid), so there may be no captions, summary or answers.";
    }

    const blocked = watchElement("yt-playability-error-supported-renderers:not([hidden])");

    return blocked && blocked.getBoundingClientRect().width > 0
        ? "YouTube does not play this video here (sign-in or age check), so there may be no captions or summary."
        : null;
}

// --- Placing the panel ---

function shieldKeyboardEvents(host: HTMLElement): void {
    // YouTube's document-level hotkeys (space = pause, m = mute, …) fire even
    // while the user types in the panel's inputs — key events bubble out of
    // the shadow root, retargeted to the host. Stop them at the host so YT
    // never sees them; React handlers inside the shadow already ran. Escape
    // is let through only for Radix's document-level dismiss listeners.
    for (const type of ["keydown", "keyup", "keypress"] as const) {
        host.addEventListener(type, (event) => {
            if ((event as KeyboardEvent).key !== "Escape") {
                event.stopPropagation();
            }
        });
    }
}

const HEIGHT_ANIMATION = [
    "interpolate-size: allow-keywords",
    "transition: height 400ms cubic-bezier(0.4, 0, 0.2, 1)",
].join("; ");

function inlineStyles(width: number): string {
    return [
        "display: block",
        // The panel never widens its column: no min-content of its own reaches the column, and it is capped
        // at the width the column had before the panel went in.
        "width: 100%",
        "min-width: 0",
        `max-width: ${Math.round(width)}px`,
        "contain: inline-size",
        "position: relative",
        "margin-bottom: 16px",
        // In a flex column the host would inherit flex-shrink:1 and clip its own content.
        "flex: 0 0 auto",
        "height: auto",
        // Cap well below the viewport so recommendations stay visible; the panel body scrolls inside.
        "max-height: min(60vh, 640px)",
        "overflow: hidden",
        // Above the covered rail content — YouTube's chip-scroller arrows and video-item menus
        // create positioned boxes that otherwise paint through the panel.
        "z-index: 2000",
        HEIGHT_ANIMATION,
    ].join("; ");
}

// The docked tab and drawer are fixed boxes inside the shadow root; the host itself takes no room.
const DOCKED_STYLES = "display: block; position: fixed; top: 0; right: 0; width: 0; height: 0; z-index: 2147483647";
const HIDDEN_STYLES = "display: none";

/** Set by the cleanup: a storage read that ends after it must not bring this instance back over its successor. */
let disposed = false;
let host: HTMLElement | null = null;
let target: PanelTarget | null = null;
let preferences: PlacementPreferences = DEFAULT_PLACEMENT_PREFERENCES;
/** Layouts where an inline insert harmed the page: those stay docked until the next navigation. */
const rejected = new Map<string, string>();
let frame: number | null = null;
let resizeObserver: ResizeObserver | null = null;
let attributeObserver: MutationObserver | null = null;
let treeObserver: MutationObserver | null = null;
let observed: Element[] = [];

function createHost(): HTMLElement {
    document.getElementById(hostId)?.remove();
    const created = document.createElement("div");
    created.id = hostId;
    created.style.cssText = HIDDEN_STYLES;
    shieldKeyboardEvents(created);
    document.body.appendChild(created);
    return created;
}

function setStyles(element: HTMLElement, styles: string): void {
    // Writing an unchanged style still counts as a mutation, which would schedule another evaluation forever.
    if (element.dataset.styles !== styles) {
        element.dataset.styles = styles;
        element.style.cssText = styles;
    }
}

/** Moving or hiding a node resets the scroll places inside it, so they are kept across it. */
function keepingScroll(element: HTMLElement, change: () => void): void {
    const scrolled = [...(element.shadowRoot?.querySelectorAll<HTMLElement>("*") ?? [])]
        .filter((node) => node.scrollTop > 0)
        .map((node) => ({ node, top: node.scrollTop }));
    change();

    for (const { node, top } of scrolled) {
        node.scrollTop = top;
    }
}

function slotFor(kind: PlacementKind): { parent: Element; before: Node | null; placed: boolean } | null {
    if (!host) {
        return null;
    }

    if (kind === "rail") {
        const rail = watchElement("#secondary");
        return rail ? { parent: rail, before: rail.firstChild, placed: host.parentElement === rail } : null;
    }

    const chatContainer = watchElement("#chat-container");
    const parent = chatContainer?.parentElement;

    if (!chatContainer || !parent) {
        return null;
    }

    const placed =
        host.parentElement === parent &&
        (host.compareDocumentPosition(chatContainer) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
    return { parent, before: chatContainer, placed };
}

function layoutKey(kind: PlacementKind, layout: PageLayout): string {
    const rail = layout.secondary;
    return [kind, layout.viewport.width, layout.viewport.height, layout.theater, rail?.left, rail?.width].join("|");
}

function dock(element: HTMLElement): void {
    element.dataset.placement = "docked";
    // In fullscreen too: YouTube makes the whole document fullscreen, not the player, so the body stays visible.
    if (element.parentElement !== document.body) {
        keepingScroll(element, () => document.body.appendChild(element));
    }

    setStyles(element, DOCKED_STYLES);
    setPanelPlacement("docked");
}

function apply(decision: Decision, before: PageLayout): void {
    const element = host;

    if (!element) {
        return;
    }

    element.dataset.reason = decision.reason;
    element.dataset.placement = decision.kind;

    if (decision.kind === "hidden") {
        // Hidden, never unmounted: a half-written question, the tab and the scroll place are still there after.
        keepingScroll(element, () => setStyles(element, HIDDEN_STYLES));
        setPanelPlacement("hidden");
        return;
    }

    const key = layoutKey(decision.kind, before);
    const slot = decision.kind === "docked" || rejected.has(key) ? null : slotFor(decision.kind);

    if (!slot) {
        element.dataset.reason = rejected.get(key) ?? decision.reason;
        dock(element);
        return;
    }

    keepingScroll(element, () => {
        if (!slot.placed) {
            slot.parent.insertBefore(element, slot.before);
        }

        setStyles(element, inlineStyles(decision.width ?? before.secondary?.width ?? 0));
    });
    setPanelPlacement(decision.kind);

    const after = measurePageLayout();
    const harm = slot.placed
        ? after.related && after.primary && rectsOverlapSubstantially(after.related, after.primary)
            ? "the related videos ended up on the video column"
            : null
        : insertHarmedPage(before, after);

    if (harm) {
        logger.debug({ harm, key }, "panel placement taken back");
        rejected.set(key, harm);
        element.dataset.reason = harm;
        dock(element);
    }
}

function evaluate(): void {
    frame = null;

    if (!host || !target) {
        return;
    }

    watchPage();
    setPageNotice(lockedVideoNotice());
    const layout = measurePageLayout();
    apply(decidePlacement(layout, preferences), layout);
}

/** Once per frame at most, however many observers fire. */
function scheduleEvaluate(): void {
    if (frame === null) {
        frame = window.requestAnimationFrame(evaluate);
    }
}

function observedElements(): Element[] {
    return [
        document.querySelector("ytd-app"),
        document.querySelector("ytd-watch-flexy"),
        document.querySelector("#movie_player"),
        watchElement("#primary"),
        watchElement("#secondary"),
        watchElement("#chat-container"),
        watchElement("ytd-live-chat-frame"),
    ].filter((element): element is Element => element !== null);
}

/** Observes what exists now; called again on each evaluation because YouTube builds its page late. */
function watchPage(): void {
    const elements = observedElements();

    if (elements.length === observed.length && elements.every((element, index) => element === observed[index])) {
        return;
    }

    stopWatchingPage();
    observed = elements;
    resizeObserver = new ResizeObserver(scheduleEvaluate);
    attributeObserver = new MutationObserver(scheduleEvaluate);
    treeObserver = new MutationObserver(scheduleEvaluate);
    const flexy = document.querySelector("ytd-watch-flexy");

    for (const element of elements) {
        resizeObserver.observe(element);
        attributeObserver.observe(element, { attributes: true });
    }

    // Before the watch page exists, the whole body is watched for it; after that only its own subtree.
    treeObserver.observe(flexy ?? document.body, { childList: true, subtree: true });
}

function stopWatchingPage(): void {
    resizeObserver?.disconnect();
    attributeObserver?.disconnect();
    treeObserver?.disconnect();
    resizeObserver = null;
    attributeObserver = null;
    treeObserver = null;
    observed = [];
}

/** A new page or video: the panel stays mounted and only its target changes. */
function ensureSidePanel(): void {
    target = getPanelTarget();
    rejected.clear();

    if (!target) {
        removeSidePanel();
        return;
    }

    host ??= createHost();

    if (!host.isConnected) {
        document.body.appendChild(host);
    }

    mountSidePanel(host.shadowRoot ?? host.attachShadow({ mode: "open" }), target);
    scheduleEvaluate();
}

function removeSidePanel(): void {
    stopWatchingPage();

    if (frame !== null) {
        window.cancelAnimationFrame(frame);
        frame = null;
    }

    if (!host) {
        return;
    }

    unmountSidePanel(host.shadowRoot);
    host.remove();
    host = null;
}

function onNavigate(): void {
    if (disposed) {
        return;
    }

    ensureSidePanel();
    ensureChapterTicks();
}

async function loadPreferences(): Promise<void> {
    preferences = await getPlacementPreferences();
    scheduleEvaluate();
}

function onStorageChange(changes: Record<string, chrome.storage.StorageChange>): void {
    if (PLACEMENT_STORAGE_KEY in changes) {
        rejected.clear();
        void loadPreferences();
    }
}

// --- Chapter ticks on the player progress bar (page DOM, gt-chapter- styles) ---

let chapterData: PlayerChaptersMessage | null = null;
/** The payload the currently-mounted ticks were built from. */
let ticksData: PlayerChaptersMessage | null = null;
let ticks: ChapterTicksHandle | null = null;
let ticksBar: HTMLElement | null = null;
let observedPlayer: HTMLElement | null = null;
let playerObserver: MutationObserver | null = null;
let remountTimer: number | null = null;
let lastPlayerTime = 0;

function currentVideoId(): string | null {
    const target = getPanelTarget();
    return target?.kind === "video" ? target.videoId : null;
}

function seekPlayer(seconds: number): void {
    // Same path the panel's timestamp pills use.
    if (!seekPlayerTo(seconds)) {
        logger.debug({ seconds }, "chapter seek ignored — no <video> on the page yet");
    }
}

function unmountTicks(): void {
    ticks?.unmount();
    ticks = null;
    ticksBar = null;
    ticksData = null;
}

function ensureChapterTicks(): void {
    const videoId = currentVideoId();

    if (!chapterData || chapterData.chapters.length === 0 || !videoId || chapterData.videoId !== videoId) {
        unmountTicks();
        return;
    }

    const bar = document.querySelector<HTMLElement>(".ytp-progress-bar");
    const duration = findPlayerVideo()?.duration;

    if (!bar || duration === undefined || !Number.isFinite(duration) || duration <= 0) {
        // Bar or duration not ready yet — the 1 Hz tick retries.
        unmountTicks();
        return;
    }

    // Keyed on the chapter payload too — same bar element with NEW chapter
    // data (fresh player:chapters message) must remount, not stay stale.
    if (ticks && ticksBar === bar && bar.isConnected && ticksData === chapterData) {
        return;
    }

    unmountTicks();
    ticks = mountChapterTicks({ chapters: chapterData.chapters, duration, container: bar, onSeek: seekPlayer });
    ticksBar = bar;
    ticksData = chapterData;
    ticks.setCurrentTime(lastPlayerTime);
}

function ensurePlayerObserver(): void {
    const player = document.getElementById("movie_player");

    if (!player || player === observedPlayer) {
        return;
    }

    playerObserver?.disconnect();
    observedPlayer = player;
    playerObserver = new MutationObserver(() => {
        // Fullscreen/theater swap the progress-bar nodes; debounce the re-find.
        if (remountTimer !== null) {
            return;
        }

        remountTimer = window.setTimeout(() => {
            remountTimer = null;
            ensureChapterTicks();
        }, 100);
    });
    playerObserver.observe(player, { childList: true, subtree: true });
}

function onChaptersMessage(event: MessageEvent): void {
    if (event.source !== window) {
        return;
    }

    const data = event.data as { type?: unknown; videoId?: unknown; chapters?: unknown } | null;

    if (data?.type !== "player:chapters" || typeof data.videoId !== "string" || !Array.isArray(data.chapters)) {
        return;
    }

    const chapters: PlayerChaptersMessage["chapters"] = [];

    for (const chapter of data.chapters) {
        const raw = chapter as { title?: unknown; startSec?: unknown } | null;

        if (raw && typeof raw.title === "string" && typeof raw.startSec === "number") {
            chapters.push({ title: raw.title, startSec: raw.startSec });
        }
    }

    chapterData = { type: "player:chapters", videoId: data.videoId, chapters };
    ensureChapterTicks();
}

window.addEventListener("message", onChaptersMessage);

const playerTimeInterval = window.setInterval(() => {
    if (currentVideoId() === null) {
        return;
    }

    ensurePlayerObserver();
    ensureChapterTicks();
    const video = findPlayerVideo();

    if (!video) {
        return;
    }

    lastPlayerTime = video.currentTime;
    ticks?.setCurrentTime(lastPlayerTime);
    const message: PlayerTimeMessage = { type: "player:time", t: lastPlayerTime };
    window.postMessage(message, "https://www.youtube.com");
}, 1000);

chrome.storage.onChanged.addListener(onStorageChange);
window.addEventListener("yt-navigate-finish", onNavigate);
window.addEventListener("popstate", onNavigate);
window.addEventListener("resize", scheduleEvaluate);
document.addEventListener("fullscreenchange", scheduleEvaluate);
void loadPreferences().finally(onNavigate);

window.__genesisYtCleanup = () => {
    disposed = true;
    removeSidePanel();
    chrome.storage.onChanged.removeListener(onStorageChange);
    window.removeEventListener("yt-navigate-finish", onNavigate);
    window.removeEventListener("popstate", onNavigate);
    window.removeEventListener("resize", scheduleEvaluate);
    document.removeEventListener("fullscreenchange", scheduleEvaluate);
    window.removeEventListener("message", onChaptersMessage);
    window.clearInterval(playerTimeInterval);

    if (remountTimer !== null) {
        window.clearTimeout(remountTimer);
        remountTimer = null;
    }

    playerObserver?.disconnect();
    playerObserver = null;
    observedPlayer = null;
    unmountTicks();
};
