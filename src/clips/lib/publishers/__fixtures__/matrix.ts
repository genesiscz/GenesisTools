import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * What a kill, a 503, a lost network, a Cancel, a second click, a new text and "Stop all" do at each moment of a post, for
 * each site. matrixOf (matrix-tests.ts) plays every cell with the fake sites, and the table in the README is made from this file.
 */
export const MATRIX_SITES = {
    tiktok: "TikTok, a direct post that this Mac sends at its time",
    instagram: "Instagram, a reel that this Mac sends at its time",
    x: "X, a post that this Mac sends at its time",
    youtube: "YouTube, a click for now (YouTube keeps a time itself)",
    manual: "By hand",
} as const;
export type MatrixSite = keyof typeof MATRIX_SITES;

export const MOMENTS = {
    before: "before the upload",
    middle: "in the middle of the file",
    lost: "the last request went out and never arrived",
    last: "the last request arrived, its answer is lost",
    id: "the site gave its id",
    asking: "while the state is asked",
    end: "after the end",
} as const;
export type Moment = keyof typeof MOMENTS;

export const EVENTS = {
    kill: "The program is killed",
    fault: "The site answers 503",
    network: "The network goes away",
    cancel: "Cancel",
    second: "Killed, then a second click",
    text: "Killed, then a click with a new text",
    stop: "Stop all, then Go on",
} as const;
export type Event = keyof typeof EVENTS;

export interface Outcome {
    /** The cell of the README. */
    text: string;
    /** Posts that exist at the site in the end. Never two. */
    made: 0 | 1;
    state: string;
    /** What the person reads: the row, or the answer to his click. */
    says: RegExp;
}

const OUT = { made: 1, state: "published" } as const;
const OUTCOMES = {
    again: { text: "starts again by itself, one post", ...OUT, says: /^Out/ },
    goesOn: { text: "goes on where it was, one post", ...OUT, says: /^Out/ },
    asks: { text: "only asks the site, one post", ...OUT, says: /^Out/ },
    clicked: { text: "the click sends it, one post", ...OUT, says: /^Out/ },
    newText: { text: "starts anew with the new text, one post", ...OUT, says: /^Out/ },
    held: { text: 'stops, and goes on after "Go on", one post', ...OUT, says: /^Out/ },
    cannotStop: { text: "goes out, and it says that it cannot be stopped", ...OUT, says: /^Out/ },
    isOut: { text: "nothing happens, it is out", ...OUT, says: /^Out/ },
    cancelled: {
        text: '"Cancelled before it was sent.", nothing goes out',
        made: 0,
        state: "failed",
        says: /^Cancelled before it was sent\.$/,
    },
    cancelledOnTheWay: {
        text: '"Cancelled. The upload had begun, and it ends here.", nothing is public',
        made: 0,
        state: "failed",
        says: /^Cancelled\. The upload had begun, and it ends here\. Nothing is public/,
    },
    tooLate: { text: '"It is too late to cancel", one post', ...OUT, says: /^It is too late to cancel/ },
    refused: {
        text: "sends nothing, says that the first one is there with its text",
        ...OUT,
        says: /went through after all.*It has the text of your first click|already on .*with the text of an earlier click/,
    },
    already: { text: '"This clip is already there", sends nothing', ...OUT, says: /this clip is already on/ },
    lookThere: {
        text: '"The post may be out. Look there before you send it again.", sends nothing',
        made: 0,
        state: "unknown",
        says: /^The answer of the site got lost, so the post may be out\. Look there before you send it again\./,
    },
    lookAtYouTube: {
        text: '"The post may be out. Look there before you send it again.", sends nothing',
        made: 0,
        state: "uploading",
        says: /^The answer of the site got lost, so the post may be out\. Look there before you send it again\./,
    },
    clickLooks: {
        text: "only asks the site, says that it may be public",
        made: 0,
        state: "unknown",
        says: /may be public|not among the last posts of the account/,
    },
    tooLateUnclear: {
        text: '"It is too late to cancel", then "The post may be out. Look there"',
        made: 0,
        state: "unknown",
        says: /^It is too late to cancel/,
    },
    notAgain: {
        text: "sends nothing, says that the site does not know its end yet",
        made: 0,
        state: "uploading",
        says: /does not say yet what became of your first try, so nothing was sent again/,
    },
    notAskedAgain: {
        text: "sends nothing, says that the first one may be there",
        made: 0,
        state: "uploading",
        says: /An earlier try of this clip reached X|does not say yet what became of your first try/,
    },
    waitsForClick: {
        text: '"The upload stopped. Nothing is public", waits for a click',
        made: 0,
        state: "uploading",
        says: /^The upload stopped\. Nothing is public/,
    },
    notSent: { text: '"It was not sent", with "Try again"', made: 0, state: "failed", says: /^It was not sent\./ },
    opened: {
        text: "the page is open, the app sends nothing",
        made: 0,
        state: "needs-person",
        says: /^Post it on TikTok by hand/,
    },
    notOpened: { text: "nothing happened, a click opens the page", made: 0, state: "none", says: /^$/ },
    letGo: {
        text: '"Cancelled before it was sent."',
        made: 0,
        state: "failed",
        says: /^Cancelled before it was sent\.$/,
    },
    saidOut: {
        text: "nothing happens, he said that it is out",
        made: 0,
        state: "published",
        says: /^Out\. That was written/,
    },
    saidOutCancel: {
        text: '"It is too late to cancel"',
        made: 0,
        state: "published",
        says: /^It is too late to cancel/,
    },
    saidOutClick: {
        text: '"This clip is already there"',
        made: 0,
        state: "published",
        says: /this clip is already on/,
    },
} as const satisfies Record<string, Outcome>;

type Row = Record<Event, keyof typeof OUTCOMES>;
type Table = Record<Moment, Row>;

const there = (cells: Partial<Row> = {}): Row => ({
    kill: "asks",
    fault: "asks",
    network: "asks",
    cancel: "tooLate",
    second: "asks",
    text: "refused",
    stop: "cannotStop",
    ...cells,
});
const ended: Row = {
    kill: "isOut",
    fault: "isOut",
    network: "isOut",
    cancel: "tooLate",
    second: "already",
    text: "already",
    stop: "isOut",
};

/** This Mac sends it at its time, so the clock goes on by itself for half an hour. */
const byThisMac: Table = {
    before: {
        kill: "again",
        fault: "again",
        network: "again",
        cancel: "cancelled",
        second: "clicked",
        text: "newText",
        stop: "held",
    },
    middle: {
        kill: "goesOn",
        fault: "goesOn",
        network: "goesOn",
        cancel: "cancelledOnTheWay",
        second: "goesOn",
        text: "newText",
        stop: "held",
    },
    // TikTok and YouTube say which part is missing, and only that part goes to the same place again.
    lost: {
        kill: "goesOn",
        fault: "goesOn",
        network: "goesOn",
        cancel: "tooLate",
        second: "goesOn",
        text: "notAgain",
        stop: "cannotStop",
    },
    last: there(),
    id: there(),
    asking: there(),
    end: ended,
};

/** Instagram and X cannot say that a request never came, so only a person can send it again. */
const withoutProof: Table = {
    ...byThisMac,
    lost: {
        kill: "lookThere",
        fault: "lookThere",
        network: "lookThere",
        cancel: "tooLateUnclear",
        second: "clickLooks",
        text: "notAskedAgain",
        stop: "lookThere",
    },
};

const openPage: Row = {
    kill: "opened",
    fault: "opened",
    network: "opened",
    cancel: "letGo",
    second: "opened",
    text: "opened",
    stop: "opened",
};

export const MATRIX: Record<MatrixSite, Table> = {
    tiktok: byThisMac,
    instagram: withoutProof,
    x: withoutProof,
    youtube: {
        ...byThisMac,
        before: {
            ...byThisMac.before,
            kill: "waitsForClick",
            fault: "notSent",
            network: "notSent",
            stop: "waitsForClick",
        },
        middle: { ...byThisMac.middle, kill: "waitsForClick", network: "waitsForClick", stop: "waitsForClick" },
        // The clock never sends a part of a post that has no time. It only asks.
        lost: { ...byThisMac.lost, kill: "lookAtYouTube", network: "lookAtYouTube" },
    },
    manual: {
        before: {
            ...openPage,
            kill: "notOpened",
            cancel: "notOpened",
        },
        middle: openPage,
        lost: openPage,
        last: openPage,
        id: openPage,
        asking: openPage,
        end: {
            kill: "saidOut",
            fault: "saidOut",
            network: "saidOut",
            cancel: "saidOutCancel",
            second: "saidOutClick",
            text: "saidOutClick",
            stop: "saidOut",
        },
    },
};

export const outcomeOf = (site: MatrixSite, moment: Moment, event: Event): Outcome =>
    OUTCOMES[MATRIX[site][moment][event]];

/** The tables of the README. */
export function matrixMarkdown(): string {
    const events = Object.keys(EVENTS) as Event[];
    return Object.entries(MATRIX_SITES)
        .map(([site, title]) => {
            const head = `| Moment | ${events.map((event) => EVENTS[event]).join(" | ")} |`;
            const line = `|---|${events.map(() => "---").join("|")}|`;
            const rows = Object.entries(MOMENTS).map(([moment, words]) => {
                const cells = events.map((event) => outcomeOf(site as MatrixSite, moment as Moment, event).text);
                return `| ${words} | ${cells.join(" | ")} |`;
            });
            return [`### ${title}`, "", head, line, ...rows].join("\n");
        })
        .join("\n\n");
}

const README = join(import.meta.dir, "..", "README.md");
const MARKS = ["<!-- matrix: made by __fixtures__/matrix.ts -->", "<!-- /matrix -->"] as const;

/** What the README holds between its marks, and what it should hold. */
export function readmeTables(): { is: string; should: string } {
    const text = readFileSync(README, "utf8");
    const [start, end] = MARKS.map((mark) => text.indexOf(mark));
    return { is: text.slice((start ?? 0) + MARKS[0].length, end).trim(), should: matrixMarkdown() };
}
