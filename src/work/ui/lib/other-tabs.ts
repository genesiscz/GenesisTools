/**
 * What another tab of this browser saved under a key of the local storage, handed to the one taker of that key in this
 * tab: the settings, the label looks, the saved views, the pins, the recent places and searches, the widget inbox
 * switches. One `storage` listener serves every key, added with the first taker, so no render and no second store adds
 * another (findings 2026-12-15: a listener per render hung every open tab). A hidden tab keeps only the newest text of
 * each key and hands it over when it shows again: a taken change can start reads (a pinned item, the digest of the
 * last look), and a tab nobody looks at reads only what its title shows.
 */

/** Takes the text another tab saved; equal text must tell nobody and nothing is written back. */
export type OtherTabTaker = (text: string) => void;

/** What a storage event says: the key another tab wrote, and its new text (null when it was removed). */
export interface StoredText {
    key: string | null;
    newValue: string | null;
}

/** The parts of the window and the document the listener needs; a test passes its own. */
export interface TabHost {
    addEventListener(type: "storage", listener: (event: StoredText) => void): void;
    hidden(): boolean;
    onShown(listener: () => void): void;
}

export interface OtherTabs {
    /** Names the one taker of a key; a second call for the key replaces the first, and adds no listener. */
    take(key: string, taker: OtherTabTaker): void;
    /** One storage event: handed over now, or kept until the tab shows when it is hidden. */
    heard(change: StoredText): void;
    /** The tab shows again: what arrived while it was hidden is handed over, the newest text of each key once. */
    shown(): void;
}

export function createOtherTabs(host: () => TabHost | undefined): OtherTabs {
    const takers = new Map<string, OtherTabTaker>();
    const waiting = new Map<string, string>();
    let listening = false;

    const tabs: OtherTabs = {
        take(key, taker) {
            takers.set(key, taker);

            if (listening) {
                return;
            }

            const found = host();

            if (found === undefined) {
                return;
            }

            listening = true;
            found.addEventListener("storage", (event) => tabs.heard(event));
            found.onShown(() => tabs.shown());
        },
        heard(change) {
            if (change.key === null || change.newValue === null || !takers.has(change.key)) {
                return;
            }

            if (host()?.hidden() === true) {
                waiting.set(change.key, change.newValue);
                return;
            }

            takers.get(change.key)?.(change.newValue);
        },
        shown() {
            if (host()?.hidden() === true) {
                return;
            }

            const arrived = [...waiting];
            waiting.clear();

            for (const [key, text] of arrived) {
                takers.get(key)?.(text);
            }
        },
    };

    return tabs;
}

function browserHost(): TabHost | undefined {
    if (typeof window === "undefined") {
        return undefined;
    }

    return {
        addEventListener: (type, listener) => window.addEventListener(type, listener),
        hidden: () => typeof document !== "undefined" && document.visibilityState === "hidden",
        onShown: (listener) => {
            if (typeof document !== "undefined") {
                document.addEventListener("visibilitychange", listener);
            }
        },
    };
}

/** The tab's one follower of other tabs. */
export const otherTabs = createOtherTabs(browserHost);

/** Hands what another tab saves under `key` to `taker`; see `otherTabs`. */
export function followOtherTabs(key: string, taker: OtherTabTaker): void {
    otherTabs.take(key, taker);
}
