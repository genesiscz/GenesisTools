import type { Database } from "bun:sqlite";
import { beforeEach, describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { SafeJSON } from "@genesiscz/utils/json";
import type { Reply } from "@genesiscz/utils/output/reply";
import { makeTempDir } from "@genesiscz/utils/paths";
import { z } from "zod";
import type { Origin } from "../model/origin";
import { type WorkContext, write } from "../service";
import { openWorkDb } from "../store/db";
import { selectItem } from "../store/rows";
import { commentAction, NotSent, type OutsideComment } from "./comment";
import { defineIntegration } from "./define";
import { type IntegrationPort, integrationUse, outbox, outboxRun, replyOutside } from "./doors";
import { ASK_DAYS, type OutboxAsk, type OutboxPerson } from "./outbox";
import { intakeActor } from "./run";
import { integrationsDocument } from "./settings";
import type { IntegrationConfig, OutboxResult } from "./shapes";

const NOW = new Date("2026-12-31T12:00:00.000Z");
const PAGE = "https://desk.example.com/t/7";

/** What arrived, and what the server does with the next one. */
let arrived: OutsideComment[];
let server: () => void;
let asked: OutboxAsk[];
let answers: Map<string, "yes" | "no" | "closed">;
let takenBack: string[];
let at: Date;
let db: Database;
let path: string;

const desk = defineIntegration({
    id: "desk",
    label: "Desk",
    glyph: "tracker",
    privacy: "work",
    settings: z.object({ signature: z.string().default("") }),
    actions: {
        comment: commentAction<{ signature: string }>(async (comment, { settings }) => {
            server();
            arrived.push({ ...comment, text: `${comment.text}${settings.signature}` });
            return `${comment.page}#${arrived.length}`;
        }),
    },
});

const person: OutboxPerson = {
    async ask(request) {
        asked.push(request);
    },
    answer: async ({ id }) => answers.get(id) ?? "waits",
    async takeBack(id) {
        takenBack.push(id);
    },
};

const port = (extra: Partial<IntegrationPort> = {}): IntegrationPort => ({
    table: () => [desk],
    document: () => integrationsDocument(path),
    person: () => person,
    readers: () => null,
    isLocal: () => true,
    scheduled: async () => true,
    install: () => Promise.reject(new Error("not used")),
    uninstall: () => Promise.reject(new Error("not used")),
    ...extra,
});

const by = (kind: "agent" | "owner", integrations = port(), dryRun = false) => {
    const actor = { ...intakeActor("desk"), kind, harness: "claude", sessionId: kind === "agent" ? "s1" : null };
    const delivery = {
        place: async () => null,
        deliver: async () => ({ outcome: "unknown" as const, to: null, at: "" }),
    };
    const ctx: WorkContext = {
        db,
        actor,
        project: "Home",
        ports: { delivery, integrations },
        now: () => at.toISOString(),
    };
    return { ctx, dryRun };
};
const agent = (...rest: [IntegrationPort?, boolean?]) => by("agent", ...rest);
const owner = (...rest: [IntegrationPort?, boolean?]) => by("owner", ...rest);

const setUp = (config: Partial<IntegrationConfig> = {}) => {
    const section = { enabled: true, project: "Home", from: "2026-12-17", scopes: {}, settings: {}, approvals: {} };
    const file = { version: 1, integrations: { desk: { ...section, ...config } } };
    return Bun.write(path, SafeJSON.stringify(file, { strict: true }));
};

/** An item that the desk filed. */
async function filed(key = "desk:7", link: string | null = PAGE): Promise<string> {
    const origin: Origin = {
        key,
        label: "Desk",
        glyph: "tracker",
        who: null,
        place: "desk#7",
        quote: null,
        link,
        remote: null,
        at: NOW.toISOString(),
    };
    const { ctx } = owner();
    const reply = await write(
        { ...ctx, actor: intakeActor("desk") },
        {
            verb: "take-in",
            integration: "desk",
            entries: [{ title: "Answer Petr", type: "task", project: "Home", formerly: [], origin }],
        }
    );

    if (!reply.ok) {
        throw new Error(reply.diagnostics.map(({ message }) => message).join("; "));
    }

    return reply.data.items[0].id;
}

/** The rows of a reply, or a failure that shows why there are none. */
function rowsOf(reply: Reply<OutboxResult>): OutboxResult["rows"] {
    if (!reply.ok) {
        throw new Error(reply.diagnostics.map(({ message }) => message).join("; "));
    }

    return reply.data.rows;
}

const payloads = () => db.query<{ payload: string | null }, []>("SELECT payload FROM outbox").all();

beforeEach(async () => {
    db = openWorkDb(":memory:");
    path = join(makeTempDir("work-outbox"), "integrations.json");
    arrived = [];
    asked = [];
    takenBack = [];
    answers = new Map();
    server = () => {};
    at = NOW;
    await setUp();
});

describe("an agent", () => {
    test("asks the owner with the exact text, and only his yes sends it, one time", async () => {
        const ref = await filed();
        const first = await replyOutside({ ref, text: "Done in 2.4." }, agent());
        expect(first).toMatchObject({ ok: true, data: { out: { state: "asked", place: "desk#7" } } });
        expect(asked).toEqual([
            {
                id: expect.stringMatching(/^work-out:[0-9a-f]{24}:1$/),
                title: "Send this comment to desk#7?",
                text: `Done in 2.4.\n\nIt goes to ${PAGE}`,
            },
        ]);
        expect(rowsOf(await outboxRun(agent()))).toEqual([]);
        expect(arrived).toEqual([]);

        answers.set(asked[0].id, "yes");
        expect(rowsOf(await outboxRun(agent()))).toMatchObject([{ state: "sent", note: `${PAGE}#1` }]);
        await outboxRun(agent());
        const again = await replyOutside({ ref, text: "Done in 2.4." }, agent());
        expect(again).toMatchObject({ ok: true, data: { out: { state: "sent" } } });
        expect(arrived).toEqual([{ page: PAGE, text: "Done in 2.4." }]);
        expect(asked).toHaveLength(1);
        expect(payloads()).toEqual([{ payload: null }]);
    });

    test("cannot send a text that he refused, and a question that he closed is asked again as a new one", async () => {
        const ref = await filed();
        await replyOutside({ ref, text: "no" }, agent());
        await replyOutside({ ref, text: "later" }, agent());
        answers.set(asked[0].id, "no").set(asked[1].id, "closed");
        await outboxRun(agent());
        expect(
            rowsOf(await outbox({ ref }, agent()))
                .map(({ state }) => state)
                .sort()
        ).toEqual(["declined", "lapsed"]);

        expect(await replyOutside({ ref, text: "no" }, agent())).toMatchObject({
            data: { out: { state: "declined" } },
        });
        expect(await replyOutside({ ref, text: "later" }, agent())).toMatchObject({
            data: { out: { state: "asked" } },
        });
        expect(asked.map(({ id }) => id.slice(-2))).toEqual([":1", ":1", ":2"]);
        expect(arrived).toEqual([]);
    });

    test("a text that he refused stays back when he allows the action later, and he can still send it himself", async () => {
        const ref = await filed();
        await replyOutside({ ref, text: "We are late." }, agent());
        answers.set(asked[0].id, "no");
        await setUp({ approvals: { comment: "allow" } });
        expect(rowsOf(await outboxRun(agent()))).toMatchObject([{ state: "declined" }]);
        expect(await replyOutside({ ref, text: "We are late." }, agent())).toMatchObject({
            data: { out: { state: "declined" } },
        });
        expect(arrived).toEqual([]);

        expect(await replyOutside({ ref, text: "We are late." }, owner())).toMatchObject({
            data: { out: { state: "sent" } },
        });
        expect(arrived).toHaveLength(1);
    });

    test("a question with no answer for a week is taken back, and a late yes sends nothing", async () => {
        const ref = await filed();
        await replyOutside({ ref, text: "hello" }, agent());
        at = new Date(NOW.getTime() + ASK_DAYS * 86_400_000 + 1);
        answers.set(asked[0].id, "yes");
        expect(rowsOf(await outboxRun(agent()))).toMatchObject([{ state: "lapsed" }]);
        expect(takenBack).toEqual([asked[0].id]);
        expect(arrived).toEqual([]);
    });

    test("what is turned off after the yes sends nothing", async () => {
        const ref = await filed();
        await replyOutside({ ref, text: "hello" }, agent());
        answers.set(asked[0].id, "yes");

        for (const off of [{ enabled: false }, { approvals: { comment: "off" } }] as const) {
            await setUp(off);
            expect(rowsOf(await outboxRun(agent()))).toEqual([]);
        }

        expect(arrived).toEqual([]);
    });

    test.each(["no", "yes"] as const)(
        "a late %s to an earlier question settles nothing of the new one",
        async (late) => {
            const ref = await filed();
            await replyOutside({ ref, text: "hello" }, agent());
            const slow = port({
                person: () => ({
                    ...person,
                    async answer() {
                        db.run("UPDATE outbox SET state = 'lapsed'");
                        await replyOutside({ ref, text: "hello" }, agent());
                        return late;
                    },
                }),
            });
            await outboxRun(agent(slow));
            expect(asked.map(({ id }) => id.slice(-2))).toEqual([":1", ":2"]);
            expect(rowsOf(await outbox({ ref }, agent()))).toMatchObject([{ state: "asked" }]);
            expect(arrived).toEqual([]);
        }
    );

    test.each([
        [{ enabled: false }, "not sent: the integration is off"],
        [{ approvals: { comment: "off" as const } }, "not sent: this action is turned off"],
    ])("%o, set while his answer was awaited, sends nothing and the row says why", async (off, note) => {
        const ref = await filed();
        await replyOutside({ ref, text: "hello" }, agent());
        const slow = port({
            person: () => ({
                ...person,
                async answer() {
                    await setUp(off);
                    return "yes";
                },
            }),
        });
        await outboxRun(agent(slow));
        expect(rowsOf(await outbox({ ref }, agent()))).toMatchObject([{ state: "asked", note }]);
        expect(arrived).toEqual([]);
    });

    test("with the level allow it is not asked", async () => {
        await setUp({ approvals: { comment: "allow" }, settings: { signature: " (bot)" } });
        const reply = await replyOutside({ ref: await filed(), text: "hello" }, agent());
        expect(reply).toMatchObject({ ok: true, data: { out: { state: "sent" } } });
        expect(arrived).toEqual([{ page: PAGE, text: "hello (bot)" }]);
        expect(asked).toEqual([]);
    });

    test("sets a level only with the owner's words, and only for what there is", async () => {
        const wish = { integration: "desk", approvals: { comment: "allow" } } as const;
        expect(await integrationUse(wish, agent())).toMatchObject({ diagnostics: [{ code: "OWNER_REQUIRED" }] });
        expect(await integrationUse(wish, owner())).toMatchObject({
            data: { integration: { actions: [{ id: "comment", level: "allow" }] } },
        });
        const strange = { integration: "desk", approvals: { delete: "allow" } } as const;
        expect(await integrationUse(strange, owner())).toMatchObject({ diagnostics: [{ code: "NO_SUCH_ACTION" }] });
    });
});

describe("the owner", () => {
    test("sends his own text at once, with no window", async () => {
        const reply = await replyOutside({ ref: await filed(), text: "On it." }, owner());
        expect(reply).toMatchObject({ ok: true, data: { out: { state: "sent", note: `${PAGE}#1` } } });
        expect(asked).toEqual([]);
    });

    test("his own text closes the window that an agent opened for the same words", async () => {
        const ref = await filed();
        await setUp({ approvals: { comment: "ask" } });
        await replyOutside({ ref, text: "Done." }, agent());
        expect(takenBack).toEqual([]);
        await replyOutside({ ref, text: "Done." }, owner());
        expect(arrived).toHaveLength(1);
        expect(takenBack).toEqual(asked.map(({ id }) => id));
        expect(rowsOf(await outboxRun(agent()))).toEqual([]);
        expect(arrived).toHaveLength(1);
    });

    test('his send leaves the row "asked" before the window is withdrawn, and a failed withdraw stops nothing', async () => {
        const ref = await filed();
        await replyOutside({ ref, text: "Done." }, agent());
        const states: string[] = [];
        const failing: OutboxPerson = {
            ...person,
            async takeBack() {
                states.push(
                    ...db
                        .query<{ state: string }, []>("SELECT state FROM outbox")
                        .all()
                        .map((r) => r.state)
                );
                throw new Error("the widget is gone");
            },
        };

        const reply = await replyOutside({ ref, text: "Done." }, owner(port({ person: () => failing })));

        expect(states).toEqual(["sending"]);
        expect(reply).toMatchObject({ ok: true, data: { out: { state: "sent" } } });
        expect(arrived).toHaveLength(1);
    });

    test("a dry run shows the text and writes nothing", async () => {
        const reply = await replyOutside({ ref: await filed(), text: "On it." }, owner(port(), true));
        expect(reply).toMatchObject({ ok: true, data: { out: null, text: "On it.", place: "desk#7" } });
        expect(payloads()).toEqual([]);
        expect(arrived).toEqual([]);
    });
});

describe("what does not go out", () => {
    test("a refusal of the server can be tried again; an answer that never came cannot", async () => {
        const ref = await filed();
        server = () => {
            throw new NotSent("not signed in");
        };
        expect(await replyOutside({ ref, text: "a" }, owner())).toMatchObject({
            ok: false,
            diagnostics: [{ code: "NOT_SENT", message: "desk#7 did not take it: not signed in" }],
        });
        server = () => {
            throw new Error("the connection was lost");
        };
        expect(await replyOutside({ ref, text: "b" }, owner())).toMatchObject({
            data: { out: { state: "sending", note: "the connection was lost" } },
        });
        server = () => {};
        expect(await replyOutside({ ref, text: "a" }, owner())).toMatchObject({ data: { out: { state: "sent" } } });
        expect(await replyOutside({ ref, text: "b" }, owner())).toMatchObject({ data: { out: { state: "sending" } } });
        await outboxRun(owner());
        expect(arrived.map(({ text }) => text)).toEqual(["a"]);
        expect(payloads()).toEqual([{ payload: null }, { payload: null }]);
    });

    test.each([
        [400, "failed"],
        [404, "failed"],
        [429, "failed"],
        [408, "sending"],
        [500, "sending"],
        [502, "sending"],
    ])("an answer %d leaves it %s", async (status, state) => {
        server = () => {
            throw Object.assign(new Error(`HTTP ${status}`), { status });
        };
        const ref = await filed();
        await replyOutside({ ref, text: "a" }, owner());
        expect(rowsOf(await outbox({ ref }, owner()))).toMatchObject([{ state }]);
    });

    test("an item with no page, an empty text, a tool that is off, and a sandbox home", async () => {
        const page = await filed();
        const none = await filed("desk:8", null);
        const code = async (ref: string, text: string, ask = agent()) =>
            (await replyOutside({ ref, text }, ask)).diagnostics.map((one) => one.code);
        expect(await code("w_none", "a")).toEqual(["NOT_FOUND"]);
        expect(await code(none, "a")).toEqual(["NO_PAGE"]);
        expect(await code(page, "  ")).toEqual(["BAD_TEXT"]);
        expect(await code(page, "a", agent(port({ person: () => null })))).toEqual(["SANDBOX"]);
        expect(await code(page, "a", owner(port({ person: () => null })))).toEqual(["SANDBOX"]);
        expect(await code(page, "a", agent(port({ table: () => [] })))).toEqual(["NO_SUCH_ACTION"]);
        await setUp({ approvals: { comment: "off" } });
        expect(await code(page, "a", owner())).toEqual(["ACTION_OFF"]);
        await setUp({ enabled: false });
        expect(await code(page, "a", owner())).toEqual(["INTEGRATION_OFF"]);
        expect(payloads()).toEqual([]);
    });

    test("settings that do not parse send nothing, and the same text goes once they are right", async () => {
        const ref = await filed();
        await setUp({ settings: { signature: 5 } });
        expect(await replyOutside({ ref, text: "a" }, owner())).toMatchObject({
            ok: false,
            diagnostics: [{ code: "NOT_SENT" }],
        });
        await setUp();
        expect(await replyOutside({ ref, text: "a" }, owner())).toMatchObject({ data: { out: { state: "sent" } } });
        expect(arrived).toHaveLength(1);
    });

    test("what is turned off while a run sends stops the sends after it", async () => {
        const ref = await filed();
        await replyOutside({ ref, text: "one" }, agent());
        await replyOutside({ ref, text: "two" }, agent());

        for (const { id } of asked) {
            answers.set(id, "yes");
        }

        server = () => {
            const off = {
                enabled: false,
                project: "Home",
                from: "2026-12-17",
                scopes: {},
                settings: {},
                approvals: {},
            };
            writeFileSync(path, SafeJSON.stringify({ version: 1, integrations: { desk: off } }, { strict: true }));
        };
        await outboxRun(agent());
        expect(arrived).toHaveLength(1);
        expect(
            rowsOf(await outbox({ ref }, agent()))
                .map(({ state }) => state)
                .sort()
        ).toEqual(["asked", "sent"]);
    });

    test("rows that still wait, or that cannot be read, hide no row behind them", async () => {
        const ref = await filed();

        for (let i = 0; i < 25; i++) {
            at = new Date(NOW.getTime() + i * 1000);
            await replyOutside({ ref, text: `n${i}` }, agent());
        }

        answers.set(asked[24].id, "yes");
        const answer = person.answer;
        const broken = port({
            person: () => ({
                ...person,
                answer: (request) =>
                    request.id === asked[0].id ? Promise.reject(new Error("unreadable")) : answer(request),
            }),
        });
        expect(rowsOf(await outboxRun(agent(broken)))).toMatchObject([{ state: "sent" }]);
        expect(arrived.map(({ text }) => text)).toEqual(["n24"]);
    });

    test("a dry run of the outbox shows a row that waits, however many newer ones are closed", async () => {
        const ref = await filed();
        await replyOutside({ ref, text: "old" }, agent());
        at = new Date(NOW.getTime() + 60_000);

        for (let i = 0; i < 50; i++) {
            await replyOutside({ ref, text: `n${i}` }, owner());
        }

        expect(rowsOf(await outboxRun(agent(port(), true)))).toMatchObject([{ state: "asked" }]);
    });

    test("two runs at the same moment send it once", async () => {
        const ref = await filed();
        await replyOutside({ ref, text: "hello" }, agent());
        answers.set(asked[0].id, "yes");
        await Promise.all([outboxRun(agent()), outboxRun(agent()), outboxRun(agent())]);
        expect(arrived).toHaveLength(1);
        expect(selectItem(db, rowsOf(await outbox({}, agent()))[0].item)?.title).toBe("Answer Petr");
    });
});
