import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { recordUsage } from "@genesiscz/utils/ai/usage";
import { env } from "@genesiscz/utils/env";
import { SafeJSON } from "@genesiscz/utils/json";
import { withTimeZone } from "@genesiscz/utils/test/timezone";
import { guessTokens } from "./guess";
import { consentNotice } from "./notice";
import {
    ConsentUnreadable,
    consentPath,
    endOf,
    howLongOfYes,
    readConsent,
    saveAnswer,
    saveOpen,
    setPool,
    stateOf,
    stillHolds,
    takeBack,
    takeOnce,
} from "./store";
import { type AiUse, type ConsentAccount, type ConsentRequest, HOW_LONG } from "./types";

const use: AiUse = {
    tool: "clips",
    toolTitle: "Clips",
    use: "script",
    title: "Write and check a script",
    covers: "scripts of your videos",
    notCovered: [],
    offers: [],
};

beforeEach(() => {
    env.testing.set("GENESIS_TOOLS_HOME", mkdtempSync(join(tmpdir(), "gt-consent-")));
});
afterEach(() => env.testing.unset("GENESIS_TOOLS_HOME"));

const state = (now = new Date()) => stateOf(readConsent(), "clips", "script", now);
const yes = (howLong: (typeof HOW_LONG)[number], accounts = ["acc_work"]) =>
    saveAnswer(use, { yes: { accounts, howLong, capUsd: null, via: "dialog" } });

describe("how long a yes holds", () => {
    test("each length ends where it says, also at the end of a day", () => {
        withTimeZone("Europe/Prague", () => {
            const late = new Date(2026, 11, 29, 23, 59);
            const ends = Object.fromEntries(HOW_LONG.map((howLong) => [howLong, endOf(howLong, late)]));
            expect(ends).toEqual({
                once: new Date(2026, 11, 30, 23, 59).toISOString(),
                "1h": new Date(2026, 11, 30, 0, 59).toISOString(),
                "2h": new Date(2026, 11, 30, 1, 59).toISOString(),
                "4h": new Date(2026, 11, 30, 3, 59).toISOString(),
                "8h": new Date(2026, 11, 30, 7, 59).toISOString(),
                today: new Date(2026, 11, 30).toISOString(),
                "1d": new Date(2026, 11, 30, 23, 59).toISOString(),
                "3d": new Date(2027, 0, 1, 23, 59).toISOString(),
                "7d": new Date(2027, 0, 5, 23, 59).toISOString(),
                "30d": new Date(2027, 0, 28, 23, 59).toISOString(),
                always: null,
            });
        });
    });

    test("today ends at the next local midnight over a change of summer time", () => {
        withTimeZone("Europe/Prague", () => {
            expect(endOf("today", new Date("2027-03-27T22:30:00Z"))).toBe("2027-03-27T23:00:00.000Z");
            expect(endOf("today", new Date("2027-03-28T00:30:00Z"))).toBe("2027-03-28T22:00:00.000Z");
            expect(endOf("today", new Date("2027-10-30T22:30:00Z"))).toBe("2027-10-31T23:00:00.000Z");
        });
    });
});

describe("the saved answers", () => {
    test("a yes holds until its end, then it is over", async () => {
        const saved = await yes("1h");
        expect(state().kind).toBe("yes");
        const after = new Date(Date.parse(saved?.until ?? "") + 1);
        expect(state(after)).toEqual({ kind: "none", over: true });
        expect(state(new Date())).toMatchObject({ kind: "yes", yes: { id: saved?.id } });
    });

    test("a once is taken by one of two runs", async () => {
        const saved = await yes("once");
        expect(await takeOnce(saved?.id ?? "", "run-a")).toBe(true);
        expect(await takeOnce(saved?.id ?? "", "run-b")).toBe(false);
        expect(await takeOnce(saved?.id ?? "", "run-a")).toBe(true);
        expect(state()).toEqual({ kind: "none", over: true });
    });

    test("an open question, a no and a take back", async () => {
        await saveOpen(use, "ai-use:1");
        expect(state()).toMatchObject({ kind: "open", request: "ai-use:1" });
        const until = new Date(Date.now() + 3_600_000).toISOString();
        await saveAnswer(use, { no: { until } });
        expect(state()).toEqual({ kind: "no", until });
        await yes("always");
        expect(state().kind).toBe("yes");
        expect(await takeBack("clips")).toEqual([{ use: "script", accounts: ["acc_work"], howLong: "always" }]);
        expect(state()).toEqual({ kind: "none", over: false });
        expect(await takeBack("clips", "script")).toEqual([]);
    });

    test("the accounts chosen in the settings replace those of the live yes", async () => {
        await yes("always", ["acc_work"]);
        await setPool("clips", ["acc_personal", "acc_work"]);
        expect(state()).toMatchObject({ kind: "yes", yes: { accounts: ["acc_personal", "acc_work"] } });
        expect(readConsent().tools.clips.pool).toEqual(["acc_personal", "acc_work"]);
    });

    test("a length in days is saved so that an older program still reads the file", async () => {
        await yes("30d");
        const saved = Object.values(readConsent().tools.clips.uses)[0].yes;
        expect(saved).toMatchObject({ howLong: "today", span: "30d" });
        expect(saved && howLongOfYes(saved)).toBe("30d");
        expect(Date.parse(saved?.until ?? "") - Date.parse(saved?.givenAt ?? "")).toBe(30 * 24 * 3_600_000);
    });

    test("the picked models are saved beside the accounts, and a yes without them has no such field", async () => {
        await yes("1h");
        expect(Object.keys(readConsent().tools.clips.uses.script.yes ?? {})).not.toContain("models");
        await saveAnswer(use, {
            yes: { accounts: ["acc_work"], howLong: "1h", capUsd: null, via: "dialog", models: { acc_work: "opus" } },
        });
        expect(readConsent().tools.clips.uses.script.yes).toMatchObject({
            accounts: ["acc_work"],
            models: { acc_work: "opus" },
        });
    });

    test("a yes saved before the lengths in days is still read", () => {
        mkdirSync(dirname(consentPath()), { recursive: true });
        const old = {
            id: "yes_0000aaaa",
            accounts: ["acc_work"],
            howLong: "today",
            givenAt: "2027-01-01T10:00:00.000Z",
            until: "2027-01-01T23:00:00.000Z",
            capUsd: null,
            via: "dialog",
            takenBy: null,
        };
        const uses = { script: { title: "Write and check a script", yes: old, no: null, open: null } };
        writeFileSync(
            consentPath(),
            SafeJSON.stringify({
                version: 1,
                notice: { after: "each-run" },
                tools: { clips: { title: "Clips", pool: ["acc_work"], uses } },
            })
        );

        const saved = readConsent().tools.clips.uses.script.yes;
        expect(saved && howLongOfYes(saved)).toBe("today");
    });

    test("unknown keys stay after a write", async () => {
        await yes("1h");
        const file = readConsent();
        writeFileSync(consentPath(), SafeJSON.stringify({ ...file, extra: { kept: true } }));
        await setPool("clips", ["acc_work"]);
        expect(readFileSync(consentPath(), "utf8")).toContain('"kept": true');
    });

    test("a file that does not parse, or is newer, is kept and gives no yes", async () => {
        mkdirSync(dirname(consentPath()), { recursive: true });
        for (const text of ["{broken", '{"version":2,"notice":{"after":"off"},"tools":{}}']) {
            writeFileSync(consentPath(), text);
            expect(() => readConsent()).toThrow(ConsentUnreadable);
            await expect(yes("always")).rejects.toThrow(ConsentUnreadable);
            expect(readFileSync(consentPath(), "utf8")).toBe(text);
        }
    });
});

const account = (id: string, extra: Partial<ConsentAccount> = {}): ConsentAccount => ({
    id,
    name: id.replace("acc_", ""),
    provider: "anthropic-sub",
    costs: "plan",
    room: "5 h 34% used, week 61% used",
    stopped: null,
    usd: null,
    models: [{ id: "sonnet", title: "Claude Sonnet 5.6" }],
    ...extra,
});

const request: ConsentRequest = {
    id: "ai-use:clips:script:1",
    use: {
        tool: "clips",
        toolTitle: "Clips",
        use: "script",
        title: "Write and check a script",
        covers: "scripts of your videos",
        notCovered: ["reading streams", "notes on clips"],
    },
    purpose: 'It writes the script of "Why is a cloud so heavy?".',
    startedBy: { kind: "page", page: "the Clips window, page Studio" },
    sends: {
        sources: [
            { count: 3, one: "note", many: "notes" },
            { count: 1, one: "meeting", many: "meetings" },
        ],
        text: { file: "/invented/sends.txt", bytes: 3_800, words: 700 },
    },
    guess: { tokens: 26_412, from: "earlier-runs", runs: 5 },
    why: { kind: "first" },
    accounts: [account("acc_personal"), account("acc_work")],
    ticked: ["acc_work"],
};
const now = new Date(2026, 11, 29, 18, 0);

test("a take back ends an earlier yes and leaves a later one, also in one millisecond", async () => {
    setSystemTime(new Date("2026-03-02T10:00:00.000Z"));
    try {
        const give = () =>
            saveAnswer(use, { yes: { accounts: ["acc_work"], howLong: "1h", capUsd: null, via: "dialog" } });
        const earlier = await give();
        await takeBack("clips");
        const later = await give();
        const saved = readConsent().tools.clips.uses.script;
        expect([earlier, later].map((yes) => yes && stillHolds(saved, yes, new Date()))).toEqual([false, true]);
    } finally {
        setSystemTime();
    }
});

describe("the dialog", () => {
    test("the first time", () => {
        const notice = consentNotice(request, now);
        expect(notice.title).toBe("Clips wants to use your Claude account");
        expect(notice.reason).toBe('It writes the script of "Why is a cloud so heavy?".');
        expect(notice.fields).toEqual([
            { label: "Asked by", value: "You, in the Clips window, page Studio" },
            { label: "Yes is for", value: "Clips: scripts of your videos" },
            { label: "Not for", value: "reading streams, notes on clips" },
            { label: "Sends", value: "3 notes, 1 meeting, about 26,000 tokens (as its last 5 runs)" },
            { label: "Model", value: "Claude Sonnet 5.6" },
            { label: "Cost", value: "In your plan, no money" },
        ]);
        expect(notice.textFile).toEqual({
            title: "The text that is sent",
            file: "/invented/sends.txt",
            bytes: 3_800,
            words: 700,
        });
        expect(notice.buttons).toEqual({ confirm: "Use it", decline: "Not now" });
        expect(notice.rows).toEqual([
            {
                id: "acc_work",
                title: "work",
                detail: "Claude Sonnet 5.6. 5 h 34% used, week 61% used",
                ticked: true,
                available: true,
            },
            {
                id: "acc_personal",
                title: "personal",
                detail: "Claude Sonnet 5.6. 5 h 34% used, week 61% used",
                ticked: false,
                available: true,
            },
        ]);
        expect(notice.remember?.map((choice) => choice.title)).toEqual([
            "Just this once",
            "For 1 hour",
            "For 2 hours",
            "For 4 hours",
            "For 8 hours",
            "Today until midnight",
            "For 1 day",
            "For 3 days",
            "For 7 days",
            "For 30 days",
            "Always",
        ]);
    });

    test("says what the ticks mean only with several accounts, and brings the picture of an account", () => {
        const several = consentNotice(request, now);
        const takeBackWords =
            "You take a yes back in Settings, AI usage, AI accounts, or with tools ai consent revoke.";
        expect(several.footnote).toBe(
            `The ticked accounts are used in turn: the first until its limit, then the next. ${takeBackWords}`
        );
        expect(several).toMatchObject({ picture: "person.crop.circle", pictureAccent: "sparkles" });
        expect(consentNotice({ ...request, accounts: [account("acc_work")] }, now).footnote).toBe(takeBackWords);
    });

    test("a text that does not exist yet is a sentence, and nothing opens", () => {
        const later = "The script is written in steps.";
        const notice = consentNotice(
            {
                ...request,
                use: { ...request.use, notCovered: [] },
                sends: { ...request.sends, text: { later } },
            },
            now
        );
        expect(notice.textFile).toBeUndefined();
        expect(notice.fields).toContainEqual({ label: "The text", value: later });
        expect(notice.fields?.map((field) => field.label)).not.toContain("Not for");
    });

    const codex = { id: "astra", title: "GPT-6.3 Astra" };

    test("each row says its own model, and the shared field goes when the rows differ", () => {
        const notice = consentNotice(
            { ...request, accounts: [account("acc_work"), account("acc_codex", { models: [codex] })] },
            now
        );
        expect(notice.fields?.map((field) => field.label)).not.toContain("Model");
        expect(notice.rows?.map((row) => row.detail?.split(". ")[0])).toEqual(["Claude Sonnet 5.6", "GPT-6.3 Astra"]);
    });

    test("one account, or one model for all, keeps the shared field", () => {
        const one = consentNotice({ ...request, accounts: [account("acc_work")] }, now);
        const model = { label: "Model", value: "Claude Sonnet 5.6" };
        expect(one.fields).toContainEqual(model);
        expect(consentNotice(request, now).fields).toContainEqual(model);
    });

    test("an account with several models gets a menu, today's choice first, and no shared field", () => {
        const models = [{ id: "sonnet", title: "Claude Sonnet 5.6" }, codex];
        const notice = consentNotice({ ...request, accounts: [account("acc_work", { models })] }, now);
        expect(notice.rows?.[0].choice).toEqual({ label: "Model", options: models });
        expect(notice.rows?.[0].detail).toBe("5 h 34% used, week 61% used");
        expect(notice.fields?.map((field) => field.label)).not.toContain("Model");
    });

    test("an account that cannot work has no model and no menu", () => {
        const models = [{ id: "sonnet", title: "Claude Sonnet 5.6" }, codex];
        const stopped = { id: "acc_work", why: "plan" as const, until: null };
        const row = consentNotice({ ...request, accounts: [account("acc_work", { models, stopped })] }, now).rows?.[0];
        expect(row?.detail).toBe("Its plan is expired");
        expect(row?.choice).toBeUndefined();
    });

    test("a text that comes later with nothing counted names the kind only, without a count", () => {
        const sends = {
            sources: [{ count: 0, one: "new mail", many: "new mails" }],
            text: { later: "The mail is read when the run starts." },
        };
        const line = (guess: ConsentRequest["guess"]) =>
            consentNotice({ ...request, guess, sends }, now).fields?.find((field) => field.label === "Sends")?.value;

        expect(line(null)).toBe("New mails");
        expect(line({ tokens: 900, from: "earlier-runs", runs: 1 })).toBe(
            "New mails, about 900 tokens (as its last run)"
        );
    });

    test("the tokens say where they come from", () => {
        const line = (guess: ConsentRequest["guess"]) =>
            consentNotice({ ...request, guess, sends: { ...request.sends, sources: [] } }, now).fields?.find(
                (field) => field.label === "Sends"
            )?.value;
        expect(line(null)).toBe("Tokens not known yet");
        expect(line({ tokens: 26_412, from: "counted" })).toBe("About 26,000 tokens");
        expect(line({ tokens: 900, from: "earlier-runs", runs: 1 })).toBe("About 900 tokens (as its last run)");
    });

    test("after a stop", () => {
        const until = new Date(2026, 11, 29, 22, 10).toISOString();
        const stopped = { id: "acc_work", why: "limit" as const, until };
        const notice = consentNotice(
            {
                ...request,
                why: { kind: "stopped", accounts: [stopped] },
                accounts: [account("acc_work", { stopped }), account("acc_personal")],
                ticked: ["acc_work", "acc_personal"],
            },
            now
        );
        expect(notice.title).toBe("Your Claude account is at its limit");
        expect(notice.reason).toBe(
            '"work" is at its limit until 22:10.\nNot finished yet: It writes the script of "Why is a cloud so heavy?".'
        );
        expect(notice.rows).toEqual([
            {
                id: "acc_personal",
                title: "personal",
                detail: "Claude Sonnet 5.6. 5 h 34% used, week 61% used",
                ticked: true,
                available: true,
            },
            {
                id: "acc_work",
                title: "work",
                detail: "Claude Sonnet 5.6. At its limit until 22:10",
                ticked: false,
                available: false,
            },
        ]);
        const unknown = consentNotice(
            { ...request, why: { kind: "stopped", accounts: [{ ...stopped, until: null }] } },
            now
        );
        expect(unknown.reason).toContain('"work" is at its limit, when it ends is not known.');
    });

    test("more than three expired plans are one row at the end", () => {
        const lapsed = (name: string) =>
            account(`acc_${name}`, { stopped: { id: `acc_${name}`, why: "plan", until: null } });
        const rowsOf = (names: string[]) =>
            consentNotice({ ...request, accounts: [account("acc_work"), ...names.map(lapsed)] }, now).rows ?? [];
        expect(rowsOf(["a", "b", "c"]).map((row) => row.title)).toEqual(["work", "a", "b", "c"]);
        const many = rowsOf(["a", "b", "c", "d", "e"]);
        expect(many).toHaveLength(2);
        expect(many[1]).toEqual({
            id: "expired-plans",
            title: "5 accounts with an expired plan",
            detail: "a, b, c, d, e",
            ticked: false,
            available: false,
            selectable: false,
        });
    });

    test("money is never ticked at first, says its price and has no Always", () => {
        const notice = consentNotice(
            {
                ...request,
                accounts: [
                    account("acc_work"),
                    account("acc_api", {
                        costs: "money",
                        room: null,
                        usd: { about: 0.04, cap: 1 },
                        provider: "anthropic",
                    }),
                ],
                ticked: ["acc_work", "acc_api"],
            },
            now
        );
        expect(notice.rows?.[1]).toEqual({
            id: "acc_api",
            title: "api",
            detail: "Claude Sonnet 5.6. Costs real money: about $0.04, and it stops near $1.00 for this yes",
            ticked: false,
            available: true,
        });
        expect(notice.remember?.at(-1)).toEqual({ id: "always", title: "Always, up to about $1.00" });
        expect(notice.remember?.[0].title).toBe("Just this once, up to about $1.00");
        expect(notice.fields?.at(-1)?.value).toBe("Your plans cost no money. Some accounts below cost real money");
    });
});

describe("the guess", () => {
    const row = (run: string, tokens: number, at: string, extra: Record<string, unknown> = {}) =>
        recordUsage({
            at,
            app: "clips",
            accountId: "acc_work",
            provider: "anthropic-sub",
            modelId: "claude-sonnet-5-6",
            inputTokens: 1,
            outputTokens: 0,
            meta: { use: "script", run, cacheReadTokens: tokens - 1, ...extra },
        });

    test("the median of the last five runs counts cached tokens", async () => {
        const at = (day: number) => new Date(2026, 11, day, 12).toISOString();
        await row("old", 9_000_000, at(1));
        for (const [index, tokens] of [100, 200, 300, 400, 500].entries()) {
            await row(`r${index}`, tokens, at(10 + index));
        }

        await row("r4", 100, at(15), { cacheWriteTokens: 50 });
        await row("other", 5_000, at(16), { use: "titles" });
        const guess = guessTokens({ counted: null, tool: "clips", use: "script", now: new Date(at(20)) });
        expect(guess).toEqual({ tokens: 300, from: "earlier-runs", runs: 5 });
        expect(guessTokens({ counted: 12, tool: "clips", use: "script", now })).toEqual({
            tokens: 12,
            from: "counted",
        });
        expect(guessTokens({ counted: null, tool: "clips", use: "read", now })).toBeNull();
    });
});
