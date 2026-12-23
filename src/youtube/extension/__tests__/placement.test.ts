import { describe, expect, it } from "bun:test";
import {
    type BoxSnapshot,
    decidePlacement,
    initialCollapse,
    insertHarmedPage,
    type PageLayout,
    rectsOverlapSubstantially,
} from "@ext/placement";
import { parsePlacementPreferences } from "@ext/shared/storage";
import { pageKindFor, resolvePanelTarget } from "@ext/side-panel/target";
import fixtures from "./fixtures/page-layouts.json";

// Each fixture is a measured YouTube page: rectangles, computed positions and flags only.
const pages = fixtures as Record<keyof typeof fixtures, PageLayout>;

describe("decidePlacement on measured pages", () => {
    it.each([
        ["watch-1370", "rail", 385],
        ["watch-theater-1370", "rail", 385],
        ["live-1826", "rail", 510],
        ["playlist-1370", "rail", 385],
        ["members-1370", "rail", 385],
        ["replay-1370", "above-chat", 369],
        ["replay-theater-1826", "rail", 418],
    ] as const)("%s goes to %s", (name, kind, width) => {
        expect(decidePlacement(pages[name])).toMatchObject({ kind, width });
    });

    it.each([
        "watch-900",
        "replay-900",
        "replay-theater-1370",
        "shorts-1370",
        "playlist-page-1100",
        "channel-1100",
    ] as const)("%s has no usable side column, so the panel docks", (name) => {
        expect(decidePlacement(pages[name]).kind).toBe("docked");
    });

    it("never goes above a chat that theater mode pinned to the window", () => {
        expect(pages["replay-theater-1826"].chat?.position).toBe("fixed");
        expect(decidePlacement(pages["replay-theater-1826"]).kind).toBe("rail");
    });

    it("goes above the chat only when the chat is part of the side column", () => {
        const base = pages["replay-1370"];
        const pinned = { ...base, chat: { ...(base.chat as BoxSnapshot), position: "fixed" } };

        expect(decidePlacement(pinned).kind).toBe("rail");
        expect(decidePlacement({ ...base, chatInRail: false }).kind).toBe("rail");
    });

    it("hides in fullscreen unless the setting asks for the docked tab", () => {
        const fullscreen = { ...pages["watch-1370"], fullscreen: true };

        expect(decidePlacement(fullscreen).kind).toBe("hidden");
        expect(decidePlacement(fullscreen, { where: "auto", showInFullscreen: true }).kind).toBe("docked");
    });

    it("hides for the miniplayer only where the page has no video", () => {
        const channel = { ...pages["channel-1100"], miniplayer: true };

        expect(decidePlacement(channel).kind).toBe("hidden");
        expect(decidePlacement({ ...pages["watch-1370"], miniplayer: true }).kind).toBe("rail");
    });

    it("follows the setting for where to show", () => {
        expect(decidePlacement(pages["watch-1370"], { where: "docked", showInFullscreen: false }).kind).toBe("docked");
        const offOnLive = { where: "off-on-live", showInFullscreen: false } as const;
        expect(decidePlacement(pages["replay-1370"], offOnLive).kind).toBe("hidden");
        expect(decidePlacement(pages["watch-1370"], offOnLive).kind).toBe("rail");
    });

    it("waits, hidden, until the video column has a size", () => {
        const empty = { ...pages["watch-1370"], primary: null };
        expect(decidePlacement(empty).kind).toBe("hidden");
    });

    it("rejects a side column that is too wide, pinned, or over the player", () => {
        const base = pages["watch-1370"];
        const secondary = base.secondary as BoxSnapshot;

        for (const changed of [
            { ...secondary, width: 912, right: secondary.left + 912 },
            { ...secondary, position: "fixed" },
            { ...secondary, left: 16, right: 401, top: 56 },
        ]) {
            expect(decidePlacement({ ...base, secondary: changed }).kind).toBe("docked");
        }
    });
});

describe("insertHarmedPage", () => {
    it("notices the video column being squeezed by the panel", () => {
        const before = pages["replay-theater-1826"];
        const primary = before.primary as BoxSnapshot;
        // Measured with the panel inside the chat's container in theater mode: the video column shrank to 16px.
        const after = { ...before, primary: { ...primary, width: 16, right: primary.left + 16 } };

        expect(insertHarmedPage(before, after)).toBe("the panel moved #primary");
        expect(insertHarmedPage(before, before)).toBeNull();
    });

    it("notices related videos pushed onto the video column", () => {
        const before = pages["watch-1370"];
        const related = before.related as BoxSnapshot;
        const after = { ...before, related: { ...related, left: 16, right: 385 } };

        expect(insertHarmedPage(before, after)).toBe("the related videos ended up on the video column");
    });

    it("does not count touching edges as overlap", () => {
        const a = { left: 0, right: 100, top: 0, bottom: 100, width: 100, height: 100 };
        expect(rectsOverlapSubstantially(a, { ...a, left: 100, right: 200 })).toBe(false);
    });
});

describe("panel target", () => {
    it("treats /live/<id> as a watch page", () => {
        expect(pageKindFor("/live/abc123")).toBe("watch");
        expect(resolvePanelTarget("https://www.youtube.com/live/abc123?feature=share", null)).toEqual({
            kind: "video",
            videoId: "abc123",
        });
    });

    it("leaves embeds and the home page alone", () => {
        expect(resolvePanelTarget("https://www.youtube.com/embed/abc123", null)).toBeNull();
        expect(resolvePanelTarget("https://www.youtube.com/", null)).toBeNull();
    });
});

describe("initialCollapse", () => {
    it("follows one order: never open by itself, this browser's fold, the account's fold", () => {
        expect(initialCollapse({ account: { autoOpen: false, collapsed: false }, stored: false })).toBe(true);
        expect(initialCollapse({ account: { collapsed: true }, stored: false })).toBe(false);
        expect(initialCollapse({ account: { collapsed: true }, stored: null })).toBe(true);
        expect(initialCollapse({ account: {}, stored: null })).toBeNull();
    });

    it("opens the panel over this browser's fold when the account turned remembering off", () => {
        expect(initialCollapse({ account: { rememberCollapse: false }, stored: true })).toBe(false);
        expect(initialCollapse({ account: { rememberCollapse: false, collapsed: false }, stored: true })).toBe(false);
    });
});
describe("parsePlacementPreferences", () => {
    it("falls back to the defaults for anything unknown", () => {
        expect(parsePlacementPreferences({ where: "nonsense" })).toEqual({ where: "auto", showInFullscreen: false });
        expect(parsePlacementPreferences({ where: "docked", showInFullscreen: true })).toEqual({
            where: "docked",
            showInFullscreen: true,
        });
    });
});
