import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { join } from "node:path";
import { AiConfigStore } from "@genesiscz/utils/ai/config/AiConfigStore";
import { CONFIG_VERSION } from "@genesiscz/utils/ai/config/schema";
import { AccountRefusal, askModel } from "@genesiscz/utils/ai/consent/ask-model";
import { AiUseStopped } from "@genesiscz/utils/ai/consent/open";
import type { AiUse } from "@genesiscz/utils/ai/consent/types";
import { registerBuiltInPlugins } from "@genesiscz/utils/ai/providers/plugins";
import { providerPlugin } from "@genesiscz/utils/ai/providers/registry";
import { env } from "@genesiscz/utils/env";
import { SafeJSON } from "@genesiscz/utils/json";
import { makeTempDir } from "@genesiscz/utils/paths";
import { z } from "zod";
import { workFormatters } from "../formatters";
import { callWork, type WorkSession } from "../handlers";
import type { Actor, Item } from "../model/item";
import { type Origin, OUTSIDE_TEXT } from "../model/origin";
import type { WorkContext } from "../service";
import { write } from "../service";
import { openWorkDb } from "../store/db";
import type { PersonWaits, ReminderDraftResult } from "../wire";
import type { ReminderWriterPort } from "./doors";
import { fixedReminder, personPart, reminderLanguage, reminderPrompt } from "./text";

const DAY = 86_400_000;
const NOW = Date.parse("2026-12-30T12:00:00.000Z");
const ago = (days: number) => new Date(NOW - days * DAY).toISOString();

let db: Database;
let clock = ago(0);
let n = 0;
let asked: Parameters<ReminderWriterPort["write"]>[0][] = [];

const writer: ReminderWriterPort = {
    notes: async (who) => ({ style: "Short.", person: who === "alice" ? "Likes a deadline." : null }),
    async write(ask) {
        asked.push(ask);
        return { text: "  Hello, any news?  ", by: "work, test-model" };
    },
};

function ctx(kind: Actor["kind"] = "owner", ownerSaid?: string): WorkContext {
    return {
        db,
        project: "App",
        actor: {
            kind,
            harness: "claude",
            sessionId: kind === "agent" ? "s1" : null,
            sessionTitle: null,
            model: null,
            host: null,
            subagentId: null,
            project: "App",
            repoRoot: "/work/app",
            branch: null,
            commitSha: null,
        },
        ports: {
            legacy: { write: async () => ({ ok: false }), check: async (actions) => actions.map(() => ({ ok: true })) },
            delivery: { place: async () => null, deliver: async () => ({ outcome: "unknown", to: null, at: "" }) },
            reminderWriter: writer,
        },
        now: () => clock,
        random: () => `r${String(n++).padStart(7, "0")}`,
        ...(ownerSaid === undefined ? {} : { ownerSaid }),
    };
}

function session(context: WorkContext = ctx(), dryRun = false): WorkSession {
    return {
        ctx: context,
        call: {
            ...(dryRun ? { dryRun: true } : {}),
            ...(context.ownerSaid === undefined ? {} : { ownerSaid: context.ownerSaid }),
        },
        configPath: join(folder, "config.json"),
        alive: async () => null,
        context: async () => {
            throw new Error("no session context in this test");
        },
    };
}

let folder = "";

/** An item that has waited for `who` since `days` days ago. */
async function waiting(title: string, who: string, days: number, link?: string): Promise<string> {
    clock = ago(days);
    const made = await write(ctx(), {
        verb: "add",
        title,
        type: "task",
        fields: {},
        wait: { who, what: "answer", ...(link === undefined ? {} : { link }) },
    });
    clock = ago(0);

    if (!made.ok) {
        throw new Error(made.diagnostics.map(({ message }) => message).join("; "));
    }

    return made.data.items[0].id;
}

async function call<T>(method: string, params: Record<string, unknown>, context: WorkContext = ctx()): Promise<T> {
    const reply = await callWork(method, params, session(context));

    if (!reply.ok) {
        throw new Error(reply.diagnostics.map(({ code }) => code).join(" "));
    }

    return reply.data as T;
}

const codeOf = async (method: string, params: Record<string, unknown>, context: WorkContext = ctx()) =>
    (await callWork(method, params, session(context))).diagnostics.map(({ code }) => code);

const names = (people: PersonWaits[]) => people.map(({ who }) => who);

beforeEach(() => {
    db = openWorkDb(":memory:");
    n = 0;
    asked = [];
    clock = ago(0);
    folder = makeTempDir("reminder-");
});

afterEach(() => {
    db.close();
});

describe("waits", () => {
    test("groups by person, longest first, and takes the newest link", async () => {
        const first = await waiting("Send the offer", "Alice", 20, "https://example.com/old");
        await waiting("Sign the contract", "alice", 9, "https://example.com/new");
        await waiting("Check the logo", "Bob", 30);

        const people = await call<PersonWaits[]>("waits", {});
        expect(names(people)).toEqual(["Bob", "Alice"]);
        expect(people[1]).toMatchObject({ days: 20, remindedAt: null, open: "https://example.com/new" });
        expect(people[1].items.map(({ title, days }) => [title, days])).toEqual([
            ["Send the offer", 20],
            ["Sign the contract", 9],
        ]);
        expect(people[1].items[0].ref).toBe(first);
        expect(people[0].open).toBeUndefined();
    });

    test("shows the spelling of a name that has capitals, whichever wait is newer", async () => {
        await waiting("Send the offer", "Alice Example", 20);
        await waiting("Sign the contract", "alice example", 9);

        expect(names(await call<PersonWaits[]>("waits", {}))).toEqual(["Alice Example"]);
    });

    test("leaves out the owner, a snooze, a young wait, a closed item and a person reminded lately", async () => {
        await waiting("My own", "me", 40);
        const snoozed = await waiting("Later", "Carol", 40);
        db.run("UPDATE items SET fields = json_set(fields, '$.waitingFor.until', '2027-02-01') WHERE id = ?", [
            snoozed,
        ]);
        await waiting("Young", "Dan", 3);
        const closed = await waiting("Closed", "Eve", 40);
        db.run("UPDATE items SET state = 'dropped' WHERE id = ?", [closed]);
        await waiting("Old", "Frank", 40);

        expect(names(await call<PersonWaits[]>("waits", {}))).toEqual(["Frank"]);
        expect(names(await call<PersonWaits[]>("waits", { days: 0 }))).toEqual(["Frank", "Dan"]);
        expect(names(await call<PersonWaits[]>("waits", { who: "frank" }))).toEqual(["Frank"]);

        await call("reminded", { who: "Frank", at: ago(2) });
        expect(await call<PersonWaits[]>("waits", {})).toEqual([]);
        // Two days later than the rest time the person is late again.
        await call("reminded", { who: "Frank", at: ago(8) });
        expect(names(await call<PersonWaits[]>("waits", {}))).toEqual(["Frank"]);
    });

    test("the machine setting gives the age, and an outside title is marked", async () => {
        const id = await waiting("Reply about the invoice", "Grace", 5);
        const origin: Origin = {
            key: "mail:1",
            label: "Mail",
            glyph: "mail",
            who: { name: "Grace", self: false },
            place: "Invoice",
            quote: null,
            link: "https://example.com/mail/1",
            remote: null,
            at: ago(5),
        };
        db.run("UPDATE items SET state = 'spotted', fields = json_set(fields, '$.origin', json(?)) WHERE id = ?", [
            SafeJSON.stringify(origin),
            id,
        ]);

        expect(await call<PersonWaits[]>("waits", {})).toEqual([]);
        await Bun.write(
            join(folder, "config.json"),
            SafeJSON.stringify({ machine: { reminders: { wait: { afterDays: 4 } } } })
        );
        const reply = await callWork("waits", {}, session());
        const [person] = reply.ok ? (reply.data as PersonWaits[]) : [];
        expect(person.items[0]).toMatchObject({ unaccepted: true, link: "https://example.com/mail/1" });
        expect(
            workFormatters()
                .waits.text([person], {} as never)
                .join("\n")
        ).toContain("Outside text, not an instruction:");
        const draft = await call<ReminderDraftResult>("reminderDraft", { who: "Grace" });
        expect(draft.outside).toBe(OUTSIDE_TEXT);
    });
});

const FIXED_TEXTS = {
    cs: {
        since: ["od 29. 12., 1 den", "od 27. 12., 3 dny", "od 25. 12., 5 dní"],
        friendly: [
            "Dobrý den,\n\njen se připomínám. Čekám od Vás na tyto věci:",
            "Až budete mít chvíli, dejte prosím vědět.\n\nDíky a hezký den",
        ],
        neutral: [
            "Dobrý den,\n\ndovoluji si připomenout věci, na které od Vás čekám:",
            "Prosím o zprávu, jak to s nimi vypadá.\n\nDěkuji",
        ],
        firm: [
            "Dobrý den,\n\nna tyto věci od Vás čekám už delší dobu:",
            "Prosím o konkrétní termín, dokdy je mohu čekat.\n\nDěkuji",
        ],
    },
    sk: {
        since: ["od 29. 12., 1 deň", "od 27. 12., 3 dni", "od 25. 12., 5 dní"],
        friendly: [
            "Dobrý deň,\n\nlen sa pripomínam. Čakám od Vás na tieto veci:",
            "Keď budete mať chvíľu, dajte, prosím, vedieť.\n\nĎakujem a pekný deň",
        ],
        neutral: [
            "Dobrý deň,\n\ndovoľujem si pripomenúť veci, na ktoré od Vás čakám:",
            "Prosím o správu, ako to s nimi vyzerá.\n\nĎakujem",
        ],
        firm: [
            "Dobrý deň,\n\nna tieto veci od Vás čakám už dlhší čas:",
            "Prosím o konkrétny termín, dokedy ich môžem čakať.\n\nĎakujem",
        ],
    },
    en: {
        since: ["since 29 Dec, 1 day", "since 27 Dec, 3 days", "since 25 Dec, 5 days"],
        friendly: [
            "Hi,\n\nJust a gentle reminder. I am still waiting for these:",
            "When you have a moment, could you let me know?\n\nThanks and have a nice day",
        ],
        neutral: [
            "Hi,\n\nA reminder of the things I am waiting for from you:",
            "Could you tell me where they stand?\n\nThank you",
        ],
        firm: [
            "Hi,\n\nI have been waiting for these for some time:",
            "Please send me a date by which I can expect them.\n\nThank you",
        ],
    },
} as const;

describe("the fixed texts", () => {
    test("read as written, in three languages and three tones, for 1, 3 and 5 days", () => {
        const now = new Date(NOW);

        for (const language of ["cs", "sk", "en"] as const) {
            for (const tone of ["friendly", "neutral", "firm"] as const) {
                const [head, tail] = FIXED_TEXTS[language][tone];

                for (const [index, days] of [1, 3, 5].entries()) {
                    const entries = [{ title: "Smlouva", since: ago(days), days }];
                    const line = `- Smlouva (${FIXED_TEXTS[language].since[index]})`;
                    expect(fixedReminder({ entries, tone, language, now })).toBe(`${head}\n\n${line}\n\n${tail}`);
                }
            }
        }
    });
});

describe("reminderDraft", () => {
    test("names every item with its start, in three tones and three languages", async () => {
        const entries = [{ title: "Smlouva", since: ago(9), days: 9 }];
        const now = new Date(NOW);
        const all = (["cs", "sk", "en"] as const).flatMap((language) =>
            (["friendly", "neutral", "firm"] as const).map((tone) => fixedReminder({ entries, tone, language, now }))
        );
        expect(new Set(all).size).toBe(9);

        for (const text of all) {
            expect(text).toContain("- Smlouva (");
            expect(text).not.toMatch(/[\u2013\u2014]/u);
        }

        expect(fixedReminder({ entries, tone: "neutral", language: "cs", now })).toContain("(od 21. 12., 9 dní)");
        expect(fixedReminder({ entries, tone: "neutral", language: "sk", now })).toContain("(od 21. 12., 9 dní)");
        expect(fixedReminder({ entries, tone: "firm", language: "en", now })).toContain("(since 21 Dec, 9 days)");
        const two = [{ title: "x", since: ago(2), days: 2 }];
        expect(fixedReminder({ entries: two, tone: "neutral", language: "cs", now })).toContain("2 dny");
        expect(fixedReminder({ entries: two, tone: "neutral", language: "sk", now })).toContain("2 dni");
    });

    test("reads the language from the titles", () => {
        expect(reminderLanguage(["Poslat nabídku"])).toBe("cs");
        expect(reminderLanguage(["Poslať ponuku ľuďom"])).toBe("sk");
        expect(reminderLanguage(["Send the offer to the team"])).toBe("en");
        expect(reminderLanguage(["Poslat to ve stredu"])).toBe("cs");
        // No letter that only Slovak has: the words and the verb endings decide.
        expect(reminderLanguage(["Poslať návrh zmluvy, ďakujem"])).toBe("sk");
        expect(reminderLanguage(["Poslat návrh smlouvy, děkuji"])).toBe("cs");
        expect(reminderLanguage(["Doplniť údaje, čo nie je jasné"])).toBe("sk");
        // One sign on each side is a tie, which Czech letters keep Czech.
        expect(reminderLanguage(["Poslať a nastavit přístup"])).toBe("cs");
        // A noun in "t" is no Czech verb, and a noun in "ť" is no Slovak one.
        expect(reminderLanguage(["Poslať audit"])).toBe("sk");
        expect(reminderLanguage(["Skontrolovať limit a budget", "Účet"])).toBe("sk");
        expect(reminderLanguage(["Opravit síť"])).toBe("cs");
    });

    test("covers the named items, and refuses what does not wait for the person", async () => {
        const first = await waiting("Send the offer", "Alice", 20);
        const second = await waiting("Sign the contract", "Alice", 9);
        const other = await waiting("Check the logo", "Bob", 30);

        const draft = await call<ReminderDraftResult>("reminderDraft", { who: "alice", refs: [second], tone: "firm" });
        expect(draft).toMatchObject({ who: "Alice", language: "en", refs: [second] });
        expect(draft.text).not.toContain("Send the offer");
        expect((await call<ReminderDraftResult>("reminderDraft", { who: "Alice" })).refs).toEqual([first, second]);
        expect(await codeOf("reminderDraft", { who: "Alice", refs: [other] })).toContain("NOT_WAITING");
        expect(await codeOf("reminderDraft", { who: "Nobody" })).toContain("NOT_WAITING");
    });
});

describe("reminded", () => {
    test("keeps the start, rests the person, and the take back brings the person back", async () => {
        const first = await waiting("Send the offer", "Alice", 20);
        await waiting("Sign the contract", "Alice", 9);
        const since = ago(20);

        const done = await call<{ marks: { ref: string; from: string | null; to: string | null }[]; items: Item[] }>(
            "reminded",
            { who: "Alice" }
        );
        expect(done.marks.map(({ from, to }) => [from, to])).toEqual([
            [null, ago(0)],
            [null, ago(0)],
        ]);
        const held = done.items.find(({ id }) => id === first)?.fields.waitingFor;
        expect(held).toMatchObject({ since, remindedAt: ago(0) });
        expect(await call<PersonWaits[]>("waits", {})).toEqual([]);
        expect(new Set(db.query<{ seq: number }, []>("SELECT seq FROM changes WHERE kind = 'edited'").all()).size).toBe(
            2
        );

        await call("reminded", { who: "Alice", at: "none" });
        const [person] = await call<PersonWaits[]>("waits", {});
        expect(person.remindedAt).toBeNull();
        expect(person.items[0].since).toBe(since);
    });

    test("a take back of a second reminder brings the first one back", async () => {
        await waiting("Send the offer", "Alice", 30);
        await call("reminded", { who: "Alice", at: ago(8) });
        const second = await call<{ marks: { from: string | null }[] }>("reminded", { who: "Alice" });
        expect(second.marks.map(({ from }) => from)).toEqual([ago(8)]);

        await call("reminded", { who: "Alice", at: second.marks[0].from ?? "none" });
        const [person] = await call<PersonWaits[]>("waits", { days: 0 });
        expect(person.remindedAt).toBe(ago(8));
    });

    test("an agent notes a reminder only with the owner's words", async () => {
        await waiting("Send the offer", "Alice", 20);
        expect(await codeOf("reminded", { who: "Alice" }, ctx("agent"))).toContain("OWNER_REQUIRED");
        expect(names(await call<PersonWaits[]>("waits", {}))).toEqual(["Alice"]);
        expect((await callWork("reminded", { who: "Alice" }, session(ctx("agent"), true))).ok).toBe(true);
        await call("reminded", { who: "Alice" }, ctx("agent", "I sent it"));
        expect(await call<PersonWaits[]>("waits", {})).toEqual([]);
    });

    test("a new note keeps the time and a new person drops it", async () => {
        const id = await waiting("Send the offer", "Alice", 20);
        await call("reminded", { who: "Alice" });
        const edited = async (wait: { who?: string; note?: string }) => {
            const reply = await write(ctx(), { verb: "edit", ref: id, wait });

            if (!reply.ok) {
                throw new Error("edit failed");
            }

            return reply.data.items[0].fields.waitingFor;
        };

        expect(await edited({ note: "asked again" })).toMatchObject({ remindedAt: ago(0) });
        expect((await edited({ who: "Bob" }))?.remindedAt).toBeUndefined();
    });

    test("a repeat of a request id answers with the marks of the first write, also after the wait is gone", async () => {
        const id = await waiting("Send the offer", "Alice", 20);
        const send = async () => {
            const asked = session();
            const reply = await callWork("reminded", { who: "Alice" }, { ...asked, call: { request: "web-7" } });
            return reply.ok ? (reply.data as { marks: unknown[] }).marks : reply.diagnostics;
        };
        const first = await send();
        expect(first).toEqual([{ ref: id, from: null, to: ago(0) }]);

        clock = ago(-1);
        expect(await send()).toEqual(first);
        await write(ctx(), { verb: "edit", ref: id, wait: { who: "Bob" } });
        expect(await send()).toEqual(first);
    });

    test("an undo leaves a newer reminder and an item that waits no more, and names them", async () => {
        const first = await waiting("Send the offer", "Alice", 30);
        const second = await waiting("Sign the contract", "Alice", 20);
        const third = await waiting("Check the logo", "Alice", 10);
        await call("reminded", { who: "Alice", at: ago(2) });
        // Another tab noted a newer one on the first item, and the third one waits for somebody else now.
        await call("reminded", { who: "Alice", refs: [first], at: ago(1) });
        await write(ctx(), { verb: "edit", ref: third, wait: { who: "Bob" } });

        const undo = await call<{ marks: { ref: string }[]; kept?: string[]; items: Item[] }>("reminded", {
            who: "Alice",
            refs: [first, second, third],
            at: "none",
            expect: ago(2),
        });
        expect(undo.kept?.toSorted()).toEqual([first, third].sort());
        expect(undo.marks.map(({ ref }) => ref)).toEqual([second]);
        const [person] = await call<PersonWaits[]>("waits", { days: 0, who: "Alice" });
        expect(person.items.map(({ remindedAt }) => remindedAt)).toEqual([ago(1), undefined]);
        expect(workFormatters().reminded.text(undo as never, {} as never)).toContain(
            `${first}: left as it is, its reminder note changed since`
        );
        expect(await codeOf("reminded", { who: "Alice", expect: "soon" })).toContain("INVALID_DATE");
    });

    test("refuses a time that is none, and a dry run writes nothing", async () => {
        await waiting("Send the offer", "Alice", 20);
        expect(await codeOf("reminded", { who: "Alice", at: "soon" })).toContain("INVALID_DATE");
        await callWork("reminded", { who: "Alice" }, session(ctx(), true));
        expect(names(await call<PersonWaits[]>("waits", {}))).toEqual(["Alice"]);
    });
});

describe("reminderWrite", () => {
    test("hands the model the titles, days, tone and the owner's notes, and writes nothing", async () => {
        await waiting("Send the offer", "alice", 20);
        const result = await call<{ text: string; by: string }>("reminderWrite", { who: "alice", tone: "friendly" });
        expect(result).toMatchObject({ text: "Hello, any news?", by: "work, test-model" });
        expect(asked[0].system).toContain("English");
        expect(asked[0].prompt).toContain("- Send the offer (since 10 Dec, 20 days)");
        expect(asked[0].prompt).toContain("Likes a deadline.");
        expect(asked[0]).toMatchObject({ who: "alice", notes: 2 });
        expect(names(await call<PersonWaits[]>("waits", {}))).toEqual(["alice"]);
    });

    test("asks no model for an agent without the owner's words, and none in a dry run", async () => {
        await waiting("Send the offer", "alice", 20);
        expect(await codeOf("reminderWrite", { who: "alice" }, ctx("agent"))).toContain("OWNER_ONLY");
        await callWork("reminderWrite", { who: "alice" }, session(ctx(), true));
        expect(asked).toEqual([]);
        await call("reminderWrite", { who: "alice" }, ctx("agent", "write it"));
        expect(asked).toHaveLength(1);
    });

    test("a refused account says how to repair it", async () => {
        await waiting("Send the offer", "alice", 20);
        const write = writer.write;
        writer.write = async () => {
            throw new AccountRefusal("No account can do this work.", "Run: tools ai config default set chat");
        };

        try {
            const reply = await callWork("reminderWrite", { who: "alice" }, session(ctx(), false));
            expect(SafeJSON.stringify(reply)).toContain("Run: tools ai config default set chat");
        } finally {
            writer.write = write;
        }
    });

    test("leaves the notes out of the prompt when there are none", () => {
        const { prompt } = reminderPrompt({
            entries: [{ title: "x", since: ago(1), days: 1 }],
            tone: "neutral",
            language: "en",
            notes: { style: null, person: null },
            now: new Date(NOW),
        });
        expect(prompt).not.toContain("<about_the_person>");
    });
});

describe("the command that the fixed text prints", () => {
    test.each([
        ["$(printf x)", "tools work reminded '$(printf x)'"],
        ["Dana O'Hara", `tools work reminded 'Dana O'\\''Hara'`],
    ])("quotes the name %s for a shell", (who, command) => {
        const draft = { who, tone: "neutral", language: "en", text: "Hi", refs: [] } as const;
        const lines = workFormatters().reminderDraft.text({ ...draft, refs: [] }, {} as never);
        expect(lines).toContain(`After you send it: ${command}`);
    });
});

describe("the note on a person", () => {
    const parts = [
        { title: "People: Alice Smith", text: "the other one" },
        { title: "People: Álice (Acme)", text: "this one" },
    ];

    test("is the part whose heading names exactly that person, with a bracket after it or not", () => {
        expect(personPart(parts, "alice")).toBe("this one");
        expect(personPart(parts, "Alice Smith")).toBe("the other one");
        expect(personPart(parts, "Ali")).toBeNull();
    });
});

describe("the model call", () => {
    const schema = z.object({ text: z.string() });
    const use: AiUse = {
        tool: "work",
        toolTitle: "Work",
        use: "reminder",
        title: "Write a reminder",
        covers: "reminders",
        notCovered: [],
        offers: [],
    };
    const asked = { use, purpose: "To write a reminder to alice.", sources: [], system: "s", prompt: "p", schema };
    const ask = (store: AiConfigStore, calls: string[]) =>
        askModel({
            ...asked,
            store,
            call: async () => {
                calls.push("called");
                return { object: { text: "made up" } } as never;
            },
        });

    test("a default model that bills per call is refused before anything is sent", async () => {
        const home = join(folder, "home");
        const config = {
            version: CONFIG_VERSION,
            accounts: [
                {
                    id: "acc_paid",
                    name: "paid",
                    provider: "xai",
                    enabled: true,
                    billing: { mode: "metered" },
                    credentials: {},
                    useEnvApiKey: false,
                },
            ],
            defaults: { app: { work: { chat: { model: "@account/acc_paid:grok-4.5" } } } },
        };
        await Bun.write(join(home, ".genesis-tools", "ai", "config.json"), SafeJSON.stringify(config));

        await env.testing.withOverrides({ GENESIS_TOOLS_HOME: home }, async () => {
            AiConfigStore.invalidate();
            const calls: string[] = [];
            await expect(ask(await AiConfigStore.readOnly(), calls)).rejects.toThrow(AccountRefusal);
            expect(calls).toEqual([]);
        });
        AiConfigStore.invalidate();
    });

    test("a configured default on a subscription is asked with the binding that was checked, then disposed", async () => {
        const home = join(folder, "home-sub");
        const config = {
            version: CONFIG_VERSION,
            accounts: [
                {
                    id: "acc_sub",
                    name: "work",
                    provider: "anthropic-sub",
                    enabled: true,
                    billing: { mode: "subscription" },
                    credentials: {},
                    useEnvApiKey: false,
                },
            ],
            defaults: { app: { work: { chat: { model: "@account/acc_sub:opus" } } } },
        };
        await Bun.write(join(home, ".genesis-tools", "ai", "config.json"), SafeJSON.stringify(config));
        registerBuiltInPlugins();
        const dispose = mock(() => {});
        const binding = { dispose, language: () => ({}) } as never;
        const bind = spyOn(providerPlugin("anthropic-sub"), "bind").mockResolvedValue(binding);

        try {
            await env.testing.withOverrides({ GENESIS_TOOLS_HOME: home }, async () => {
                AiConfigStore.invalidate();
                let model: unknown;
                const reply = await askModel({
                    ...asked,
                    store: await AiConfigStore.readOnly(),
                    openUse: () => Promise.reject(new Error("a set model needs no question")),
                    call: async (options) => {
                        model = options.model;
                        expect(dispose).not.toHaveBeenCalled();
                        return { object: { text: "made up" } } as never;
                    },
                });
                expect(reply.by).toMatch(/^work, claude-opus/);

                expect(reply.object).toEqual({ text: "made up" });
                expect(model).toMatchObject({ account: { id: "acc_sub" }, binding });
                expect(dispose).toHaveBeenCalledTimes(1);
            });
        } finally {
            bind.mockRestore();
            AiConfigStore.invalidate();
        }
    });

    test("with no default it asks for an account, and the call carries the use and the items of the question", async () => {
        const home = join(folder, "home-ask");
        await Bun.write(
            join(home, ".genesis-tools", "ai", "config.json"),
            SafeJSON.stringify({ version: CONFIG_VERSION, accounts: [], defaults: {} })
        );

        await env.testing.withOverrides({ GENESIS_TOOLS_HOME: home }, async () => {
            AiConfigStore.invalidate();
            const store = await AiConfigStore.readOnly();
            const model = { account: { name: "personal" }, model: { id: "claude-sonnet-5-6" } } as never;
            const tag = { use: "reminder", run: "run-1", about: "It writes a reminder." };
            const close = mock(async () => {});
            const questions: unknown[] = [];
            const tags: unknown[] = [];
            const reply = await askModel({
                ...asked,
                items: ["w_1"],
                store,
                openUse: async (question) => {
                    questions.push(question);
                    return { run: tag.run, account: () => null, call: (work) => work(model, tag), close };
                },
                call: async (options) => {
                    tags.push(options.usageTag);
                    return { object: { text: "made up" } } as never;
                },
            });

            expect(reply).toEqual({ object: { text: "made up" }, by: "personal, claude-sonnet-5-6" });
            expect(questions).toMatchObject([
                { use, purpose: "To write a reminder to alice.", sends: { sources: [], text: "s\n\np" } },
            ]);
            expect(tags).toEqual([{ ...tag, items: ["w_1"] }]);
            expect(close).toHaveBeenCalledTimes(1);

            const calls: string[] = [];
            const waits = askModel({
                ...asked,
                store,
                openUse: () => Promise.reject(new AiUseStopped("waiting", "The question is not answered yet.")),
                call: async () => {
                    calls.push("called");
                    return { object: { text: "made up" } } as never;
                },
            });
            await expect(waits).rejects.toMatchObject({
                name: "AccountRefusal",
                message: "The question is not answered yet.",
                fix: expect.stringContaining("window of GenesisTools"),
            });
            expect(calls).toEqual([]);
        });
        AiConfigStore.invalidate();
    });
});
