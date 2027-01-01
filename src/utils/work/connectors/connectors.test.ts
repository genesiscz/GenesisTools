import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { SafeJSON } from "@genesiscz/utils/json";
import { makeTempDir } from "@genesiscz/utils/paths";
import { z } from "zod";
import { callWork, type WorkSession } from "../handlers";
import type { Actor, ItemId } from "../model/item";
import { asItemId } from "../model/item";
import type { ItemState } from "../model/vocab";
import { connectorFace } from "../pairing-rows";
import { projectCounts } from "../read";
import { projectRuleLoader, setWorkConfigValue } from "../rules/load";
import { type WorkContext, write } from "../service";
import { applyChange } from "../store/apply";
import { openWorkDb } from "../store/db";
import { journalHead, selectItem, selectPairings } from "../store/rows";
import { sqlView } from "../store/view";
import { connectorConfigOf } from "./config";
import { parentsFirst } from "./order";
import { outOfScope, outsideRefs } from "./scope";
import {
    noteStandingDrift,
    previewSync,
    pullRemote,
    pushRefusal,
    releaseHeld,
    resolveDrift,
    runSyncOnce,
    type SyncDeps,
    waitingToSync,
} from "./sync";
import {
    type Connector,
    type ConnectorContext,
    originFor,
    type Pairing,
    type PushIntent,
    pairingLinkFor,
    type RemoteItem,
} from "./types";

let db: Database;
let configPath: string;
let n = 0;

function actor(sessionId: string, kind: Actor["kind"] = "agent"): Actor {
    return {
        kind,
        harness: "claude",
        sessionId,
        sessionTitle: null,
        model: null,
        host: null,
        subagentId: null,
        project: "App",
        repoRoot: null,
        branch: null,
        commitSha: null,
    };
}

function ctx(sessionId: string, kind: Actor["kind"] = "agent"): WorkContext {
    return {
        db,
        actor: actor(sessionId, kind),
        project: "App",
        ports: {
            legacy: { write: async () => ({ ok: false }), check: async (actions) => actions.map(() => ({ ok: true })) },
            delivery: { place: async () => null, deliver: async () => ({ outcome: "unknown", to: null, at: "" }) },
        },
        random: () => `f${String(n++).padStart(7, "0")}`,
    };
}

class FakeConnector implements Connector<unknown> {
    readonly id = "fake";
    readonly settings = z.unknown();
    readonly needs = [];
    can = { create: true, pull: true, labels: true, comments: false, parents: false, links: false };
    pushed: PushIntent[] = [];
    unavailable = false;
    /** Runs inside a push, for what another writer does while the outside call is in flight. */
    onPush?: () => Promise<void>;
    failure = "temporarily unavailable";
    batches: { context: ConnectorContext; titles: string[] }[] = [];
    keptAlive: (boolean | undefined)[] = [];
    /** Titles edited outside by key; a push leaves them unless forced, as the tracker does. */
    editedOutside = new Map<string, string>();
    pulls: ConnectorContext[] = [];
    asks: { remoteKeys: readonly string[]; tree?: boolean }[] = [];
    remote = new Map<string, RemoteItem>();

    async status() {
        return { ok: true, detail: "fake" };
    }

    async push(intents: readonly PushIntent[], context: ConnectorContext) {
        this.batches.push({ context, titles: intents.map(({ item }) => item.title) });
        this.keptAlive.push(context.keepAlive?.());
        this.pushed.push(...intents);
        const during = this.onPush;
        this.onPush = undefined;
        await during?.();

        if (this.unavailable) {
            return intents.map(() => ({ ok: false as const, error: this.failure }));
        }

        return intents.map((intent) => {
            const key = intent.pairing?.remoteKey || `R-${intent.item.id}`;
            const prior = this.remote.get(key);
            const outside = this.editedOutside.get(key);

            if (outside !== undefined && outside !== intent.item.title && !intent.force?.includes("title")) {
                return {
                    ok: true as const,
                    remoteKey: key,
                    sent: {},
                    changedOutside: [{ fact: "title" as const, outside, here: intent.item.title }],
                };
            }

            this.editedOutside.delete(key);
            this.remote.set(key, {
                remoteKey: key,
                title: intent.pairing?.origin.title === "remote" ? prior?.title : intent.item.title,
                state: intent.item.state,
                labels: intent.labels,
                ...(prior?.parentKey !== undefined ? { parentKey: prior.parentKey } : {}),
            });
            return { ok: true as const, remoteKey: key };
        });
    }

    /** With `tree`, the items below the asked ones follow them level by level, as the tracker reads them. */
    async pull(ask: { remoteKeys: readonly string[]; tree?: boolean }, context: ConnectorContext) {
        this.pulls.push(context);
        this.asks.push(ask);
        const found = ask.remoteKeys.map((key) => this.remote.get(key)).filter((r): r is RemoteItem => r !== undefined);
        let level = [...found];

        const seen = new Set(found.map((remote) => remote.remoteKey));

        while (ask.tree && level.length > 0) {
            const keys = new Set(level.map((remote) => remote.remoteKey));
            level = [...this.remote.values()].filter(
                (remote) => keys.has(remote.parentKey ?? "") && !seen.has(remote.remoteKey)
            );

            for (const remote of level) {
                seen.add(remote.remoteKey);
            }

            found.push(...level);
        }

        return found;
    }
}

let fake: FakeConnector;

function deps(): SyncDeps & { newId: () => ItemId; project: string } {
    return {
        db,
        connectors: { fake },
        loadRules: projectRuleLoader({ project: "App", configPath }),
        machinePrefix: "m-",
        now: () => new Date().toISOString(),
        owner: "test",
        newId: () => asItemId(`w_p${String(n++).padStart(7, "0")}`),
        project: "App",
    };
}

beforeEach(async () => {
    db = openWorkDb(":memory:");
    fake = new FakeConnector();
    configPath = join(makeTempDir("work-connectors-"), "config.json");
    const set = await setWorkConfigValue({
        configPath,
        path: "global.rules.connectors.fake",
        value: { enabled: true, createTypes: ["bug", "epic"] },
    });
    expect(set.ok).toBe(true);
});

afterEach(() => {
    db.close();
});

async function spot(sessionId: string, type: "bug" | "epic" | "task" | "idea", title = "x"): Promise<ItemId> {
    const reply = await write(ctx(sessionId), { verb: "spot", title, type, fields: {} });
    return reply.ok ? reply.data.items[0].id : asItemId("none");
}

describe("review regressions", () => {
    test("a scope includes a root more than 64 ancestors away", async () => {
        const root = await spot("s1", "bug", "root");
        let parent = root;
        for (let depth = 0; depth < 66; depth++) {
            const child = await spot("s1", "bug", `child ${depth}`);
            expect((await write(ctx("s1"), { verb: "edit", ref: child, parent })).ok).toBe(true);
            parent = child;
        }
        expect(
            outOfScope(sqlView(db), selectItem(db, parent)!, { handoffTasks: true, under: [root], tags: [] })
        ).toBeNull();
    });

    test("quiet --all updates existing pairings only on their own connector", async () => {
        const id = await spot("s1", "bug", "one connector");
        await runSyncOnce(deps());
        const other = new FakeConnector();
        await setWorkConfigValue({
            configPath,
            path: "global.rules.connectors.other",
            value: { enabled: true, createTypes: ["bug"] },
        });
        const both = { ...deps(), connectors: { fake, other } };
        const preview = await previewSync(both, { all: true });
        expect(preview.preview?.create).toEqual([]);
        expect(preview.preview?.update).toEqual([id]);
        await runSyncOnce(both, { all: true });
        expect(other.pushed).toEqual([]);
        expect(selectPairings(db, { item: id }).map((pairing) => pairing.connector)).toEqual(["fake"]);
    });

    test("--all makes nothing on a second connector for an item that was only reordered", async () => {
        const first = await spot("s1", "bug", "first");
        const second = await spot("s1", "bug", "second");
        await runSyncOnce(deps());
        const other = new FakeConnector();
        await setWorkConfigValue({
            configPath,
            path: "global.rules.connectors.other",
            value: { enabled: true, createTypes: ["bug"] },
        });
        expect((await write(ctx("s1"), { verb: "move", ref: second, before: first })).ok).toBe(true);
        const both = { ...deps(), connectors: { fake, other } };
        expect((await previewSync(both, { all: true })).preview?.create).toEqual([]);
        await runSyncOnce(both, { all: true });
        expect(other.pushed).toEqual([]);
    });

    test("a failed parent holds its child for retry", async () => {
        fake.can.parents = true;
        const parent = await spot("s1", "bug", "parent");
        const child = await spot("s1", "bug", "child");
        await write(ctx("s1"), { verb: "edit", ref: child, parent });
        const original = fake.push.bind(fake);
        fake.push = async (intents, context) =>
            intents.some((intent) => intent.item.id === parent)
                ? intents.map(() => ({ ok: false as const, error: "parent unavailable" }))
                : original(intents, context);
        await runSyncOnce(deps());
        expect(fake.pushed).toEqual([]);
        expect(selectPairings(db, { item: child })[0]).toMatchObject({ state: "failed", remoteKey: "" });
        fake.push = original;
        const future = { ...deps(), now: () => new Date(Date.now() + 31_000).toISOString() };
        await runSyncOnce(future);
        expect(fake.pushed.find((intent) => intent.item.id === child)?.parentKey).toBe(`R-${parent}`);
    });

    test("a parent and related-link cycle keeps parent creation before child creation", async () => {
        Object.assign(fake.can, { parents: true, links: true });
        const parent = await spot("s1", "bug", "parent");
        const child = await spot("s1", "bug", "child");
        await write(ctx("s1"), { verb: "edit", ref: child, parent });
        await write(ctx("s1"), { verb: "link", ref: parent, kind: "related", to: child });
        await runSyncOnce(deps());
        expect(fake.pushed.map((intent) => intent.item.id)).toEqual([parent, child]);
        expect(fake.pushed[1].parentKey).toBe(`R-${parent}`);
        expect(selectPairings(db, { item: parent })[0].state).toBe("failed");
        await runSyncOnce({ ...deps(), now: () => new Date(Date.now() + 31_000).toISOString() });
        expect(fake.pushed.at(-1)?.links).toEqual([{ kind: "related", remoteKey: `R-${child}` }]);
    });

    test("PR 890 review: a related link counts from both ends; a target with no outside key leaves the links incomplete", async () => {
        const a = await spot("s1", "bug", "a");
        const b = await spot("s1", "bug", "b");
        await write(ctx("s1"), { verb: "link", ref: b, kind: "related", to: a });

        expect(outsideRefs(db, a, "fake")).toEqual({ links: [], linksComplete: false });
        await runSyncOnce(deps());
        expect(outsideRefs(db, a, "fake")).toEqual({
            links: [{ kind: "related", remoteKey: `R-${b}` }],
            linksComplete: true,
        });
    });

    test("PR 890 review: a hand push to one connector answers only to that connector's push rule", async () => {
        const id = await spot("s1", "bug", "two connectors");
        const other = new FakeConnector();
        await setWorkConfigValue({
            configPath,
            path: "global.rules.connectors.other",
            value: { enabled: true, createTypes: ["bug"], push: { bug: ["owner"] } },
        });
        await runSyncOnce({ ...deps(), connectors: { fake, other } });
        const worker = { lineage: ["s1"], ownerKind: false, sessionId: "s1" };

        expect(
            selectPairings(db, { item: id })
                .map((pairing) => pairing.connector)
                .sort()
        ).toEqual(["fake", "other"]);
        expect(await pushRefusal(deps(), { item: id, ask: worker })).toContain("other needs");
        expect(await pushRefusal(deps(), { item: id, ask: worker, connector: "fake" })).toBeNull();
        expect(await pushRefusal(deps(), { item: id, ask: worker, connector: "other" })).toContain("needs");
    });

    test("outside drift survives a failed push and taking theirs clears local drift", async () => {
        const id = await spot("s1", "bug", "ours");
        await runSyncOnce(deps());
        const key = selectPairings(db, { item: id })[0].remoteKey;
        fake.editedOutside.set(key, "theirs");
        fake.remote.set(key, { remoteKey: key, title: "theirs" });
        await runSyncOnce(deps(), { all: true });
        fake.unavailable = true;
        await runSyncOnce(deps(), { all: true });
        expect(noteStandingDrift(db, { pushed: 0, failed: 0, held: 0, drift: 0, cursor: 0 }).notes?.join()).toContain(
            id
        );
        fake.unavailable = false;
        await resolveDrift(deps(), { item: id, take: "theirs" });
        expect(selectItem(db, id)?.title).toBe("theirs");
        expect(selectPairings(db, { item: id })[0].state).toBe("in-sync");

        fake.remote.set("R-remote", { remoteKey: "R-remote", title: "outside" });
        const made = await pullRemote(deps(), { connector: "fake", remoteKeys: ["R-remote"] });
        const remoteId = made.made[0];
        await write(ctx("s1"), { verb: "edit", ref: remoteId, title: "local edit" });
        await runSyncOnce(deps());
        expect(selectPairings(db, { item: remoteId })[0].state).toBe("drift");
        await resolveDrift(deps(), { item: remoteId, take: "theirs" });
        expect(selectItem(db, remoteId)?.title).toBe("outside");
        expect(selectPairings(db, { item: remoteId })[0].state).toBe("in-sync");
    });

    test("resolution refuses a newer local edit made while the pull is pending", async () => {
        const id = await spot("s1", "bug", "ours");
        await runSyncOnce(deps());
        const original = fake.pull.bind(fake);
        fake.pull = async (ask, context) => {
            await write(ctx("s1"), { verb: "edit", ref: id, title: "newer local edit" });
            return original(ask, context);
        };
        await expect(resolveDrift(deps(), { item: id, take: "theirs", facts: ["title"] })).rejects.toThrow(
            "changed during"
        );
        expect(selectItem(db, id)?.title).toBe("newer local edit");
    });

    test("a re-pair while pulling refuses facts from the earlier task", async () => {
        const id = await spot("s1", "bug", "ours");
        await runSyncOnce(deps());
        const pairing = selectPairings(db, { item: id })[0];
        const original = fake.pull.bind(fake);
        fake.pull = async (ask, context) => {
            applyChange(db, {
                v: 1,
                ts: new Date().toISOString(),
                item: id,
                actor: actor("s1"),
                kind: "paired",
                payload: { pairing: { ...pairing, remoteKey: "replacement" } },
                origin: { via: "connector", id: "fake" },
            });
            return original(ask, context);
        };
        await expect(resolveDrift(deps(), { item: id, take: "theirs", facts: ["title"] })).rejects.toThrow(
            "changed during"
        );
        expect(selectItem(db, id)?.title).toBe("ours");
        expect(selectPairings(db, { item: id })[0].remoteKey).toBe("replacement");
    });

    test("unsupported outside parent resolution is an explicit failure", async () => {
        const id = await spot("s1", "bug", "ours");
        await runSyncOnce(deps());
        const result = await resolveDrift(deps(), { item: id, take: "theirs", facts: ["parent"] });
        expect(result.failed).toBe(1);
        expect(result.problems?.[0].note).toContain("parent");
    });
});

describe("the sync consumer", () => {
    test("a later pass retries only failed pairings after their cooldown", async () => {
        await spot("s1", "bug", "already synced");
        const start = deps();
        await runSyncOnce(start);

        const id = await spot("s1", "bug", "retry this");
        fake.unavailable = true;
        const now = Date.parse(start.now());
        expect((await runSyncOnce({ ...start, now: () => new Date(now).toISOString() })).failed).toBe(1);
        expect(selectPairings(db, { item: id })[0].state).toBe("failed");

        fake.unavailable = false;
        expect((await runSyncOnce({ ...start, now: () => new Date(now + 1).toISOString() })).pushed).toBe(0);
        expect((await runSyncOnce({ ...start, now: () => new Date(now + 31_000).toISOString() })).pushed).toBe(1);
        expect(fake.pushed.map(({ item }) => item.title)).toEqual(["already synced", "retry this", "retry this"]);
    });

    test("an edit made while a retry push is in flight is pushed too", async () => {
        const start = deps();
        const now = Date.parse(start.now());
        const id = await spot("s1", "bug", "before");
        fake.unavailable = true;
        await runSyncOnce({ ...start, now: () => new Date(now).toISOString() });
        fake.unavailable = false;
        fake.onPush = async () => {
            await write(ctx("s1"), { verb: "edit", ref: id, title: "after" });
        };

        await runSyncOnce({ ...start, now: () => new Date(now + 31_000).toISOString() });

        expect(fake.remote.get(`R-${id}`)?.title).toBe("after");
    });

    test("a pairing that drifts on two connectors is one item in the standing note", async () => {
        const id = await spot("s1", "bug", "first");
        const other = new FakeConnector();
        await setWorkConfigValue({
            configPath,
            path: "global.rules.connectors.other",
            value: { enabled: true, createTypes: ["bug"] },
        });
        const both = { ...deps(), connectors: { fake, other } };
        await runSyncOnce(both);
        fake.editedOutside.set(`R-${id}`, "outside");
        other.editedOutside.set(`R-${id}`, "outside");
        await write(ctx("s1"), { verb: "edit", ref: id, title: "here" });
        const report = noteStandingDrift(db, await runSyncOnce(both));

        expect(report.notes?.at(-1)).toContain(`1 item(s) differ outside and here (${id})`);
    });

    test("a pass from App loads each project once and pushes each batch with that project's settings", async () => {
        for (const [project, type] of [
            ["App", "bug"],
            ["Other", "task"],
        ]) {
            const set = await setWorkConfigValue({
                configPath,
                path: `projects.${project}.rules.connectors.fake`,
                value: { settings: { target: project }, createTypes: [type], labelTemplate: `${project}/{id}` },
            });
            expect(set.ok).toBe(true);
        }

        const app = ctx("s1");
        const other = { ...app, project: "Other" };
        await write(app, { verb: "spot", type: "bug", title: "app bug", fields: {} });
        await write(other, { verb: "spot", type: "bug", title: "local only", fields: {} });
        await write(other, { verb: "spot", type: "task", title: "first task", fields: {} });
        await write(other, { verb: "spot", type: "task", title: "second task", fields: {} });
        const sync = deps();
        const loads: string[] = [];
        const report = await runSyncOnce({
            ...sync,
            loadRules: (location) => {
                loads.push(location.project);
                return sync.loadRules(location);
            },
        });
        expect(report.pushed).toBe(3);
        expect(loads).toEqual(["App", "Other"]);
        expect(fake.batches).toEqual([
            {
                context: {
                    project: "App",
                    settings: { target: "App" },
                    machinePrefix: "m-",
                    keepAlive: expect.any(Function),
                },
                titles: ["app bug"],
            },
            {
                context: {
                    project: "Other",
                    settings: { target: "Other" },
                    machinePrefix: "m-",
                    keepAlive: expect.any(Function),
                },
                titles: ["first task", "second task"],
            },
        ]);
        // The lease is held during each push, so a connector that waits can renew it.
        expect(fake.keptAlive).toEqual([true, true]);
        for (const { item, labels } of fake.pushed) {
            expect(labels).toEqual([`${item.project}/${item.id}`]);
        }
    });

    test("a pull in Other can use the same outside key as App without updating App's item", async () => {
        const sync = deps();
        fake.remote.set("R-1", { remoteKey: "R-1", title: "app task" });
        const app = await pullRemote(sync, { connector: "fake", remoteKeys: ["R-1"] });
        const set = await setWorkConfigValue({
            configPath,
            path: "projects.Other.rules.connectors.fake.settings",
            value: { target: "Other" },
        });
        expect(set.ok).toBe(true);

        fake.remote.set("R-1", { remoteKey: "R-1", title: "other task" });
        const other = await pullRemote({ ...sync, project: "Other" }, { connector: "fake", remoteKeys: ["R-1"] });
        expect(other.made).toHaveLength(1);
        expect(selectItem(db, other.made[0])).toMatchObject({ title: "other task", project: "Other" });
        expect(selectItem(db, app.made[0])).toMatchObject({ title: "app task", project: "App" });
        expect(fake.pulls.at(-1)).toMatchObject({ project: "Other", settings: { target: "Other" } });
    });

    test("a new place in the order is not pushed", async () => {
        const first = await spot("s1", "bug", "first");
        const second = await spot("s1", "bug", "second");
        expect((await runSyncOnce(deps())).pushed).toBe(2);
        expect((await write(ctx("s1"), { verb: "move", ref: second, before: first })).ok).toBe(true);
        expect((await runSyncOnce(deps())).pushed).toBe(0);
        expect(fake.pushed).toHaveLength(2);
    });

    test("a write never calls the connector; the consumer pushes after it, with the label, and a repeat pushes nothing new", async () => {
        const id = await spot("s1", "bug");
        expect(fake.pushed).toHaveLength(0);

        const first = await runSyncOnce(deps());
        expect(first.pushed).toBe(1);
        expect(fake.pushed[0].labels).toEqual([`gt/pm/m-App/${id}`]);
        expect(selectPairings(db, { item: id })[0]).toMatchObject({
            remoteKey: `R-${id}`,
            state: "in-sync",
            born: "local",
        });

        const again = await runSyncOnce(deps());
        expect(again.pushed).toBe(0);
        expect(fake.pushed).toHaveLength(1);
    });

    test("an agent's own epic is made outside; a hold by another session comes back in every later pass", async () => {
        const epic = await write(ctx("maker"), { verb: "add", title: "agent epic", type: "epic" });
        const id = epic.ok ? epic.data.items[0].id : asItemId("none");
        expect((await runSyncOnce(deps())).held).toBe(0);
        expect(selectPairings(db, { item: id })[0].state).toBe("in-sync");

        await write(ctx("other"), { verb: "comment", ref: id, text: "a note" });
        expect((await runSyncOnce(deps())).held).toBe(1);
        const later = await runSyncOnce(deps());
        expect(later.held).toBe(1);
        expect(later.problems?.[0]).toMatchObject({ item: id, state: "held" });
        expect((await previewSync(deps())).preview?.hold).toEqual([id]);
    });

    test("a move under another parent by any session is pushed, not held", async () => {
        fake.can.parents = true;
        const top = await write(ctx("owner-s", "owner"), { verb: "add", title: "top", type: "epic" });
        const sub = await write(ctx("owner-s", "owner"), { verb: "add", title: "sub", type: "epic" });
        const topId = top.ok ? top.data.items[0].id : asItemId("none");
        const subId = sub.ok ? sub.data.items[0].id : asItemId("none");
        await runSyncOnce(deps());

        expect((await write(ctx("other"), { verb: "edit", ref: subId, parent: topId })).ok).toBe(true);
        const report = await runSyncOnce(deps());
        expect(report.held).toBe(0);
        expect(report.pushed).toBe(1);
        expect(fake.pushed.at(-1)).toMatchObject({ parentKey: `R-${topId}` });
    });

    test("a title edited outside is not overwritten: the pairing drifts, every pass names it, and resolve settles it", async () => {
        const made = await write(ctx("s1"), { verb: "add", title: "first", type: "bug" });
        const id = made.ok ? made.data.items[0].id : asItemId("none");
        await runSyncOnce(deps());
        fake.editedOutside.set(`R-${id}`, "renamed outside");
        fake.remote.set(`R-${id}`, { remoteKey: `R-${id}`, title: "renamed outside", state: "open" });

        await write(ctx("s1"), { verb: "edit", ref: id, title: "renamed here" });
        const pass = await runSyncOnce(deps());
        expect(pass.drift).toBe(1);
        expect(pass.problems?.[0]).toMatchObject({ item: id, state: "drift" });
        expect(pass.problems?.[0].note).toContain('title (outside "renamed outside", here "renamed here")');
        expect(selectPairings(db, { item: id })[0]).toMatchObject({
            state: "drift",
            note: "changed outside, owned here: title",
        });
        expect(noteStandingDrift(db, await runSyncOnce(deps())).notes?.at(-1)).toContain(
            `1 item(s) differ outside and here (${id})`
        );

        const theirs = await resolveDrift(deps(), { item: id, take: "theirs" });
        expect(theirs.drift).toBe(0);
        expect(selectItem(db, id)?.title).toBe("renamed outside");
        expect(selectPairings(db, { item: id })[0].state).toBe("in-sync");

        fake.editedOutside.set(`R-${id}`, "outside again");
        await write(ctx("s1"), { verb: "edit", ref: id, title: "mine" });
        await runSyncOnce(deps());
        expect(selectPairings(db, { item: id })[0].state).toBe("drift");
        const ours = await resolveDrift(deps(), { item: id, take: "ours" });
        expect(ours.pushed).toBe(1);
        expect(fake.pushed.at(-1)?.force).toEqual(["title"]);
        expect(selectPairings(db, { item: id })[0].state).toBe("in-sync");
    });

    test("a hand push (resolve, release) is refused to a caller the push rule does not allow", async () => {
        const epic = await write(ctx("owner-s", "owner"), { verb: "add", title: "big", type: "epic" });
        const id = epic.ok ? epic.data.items[0].id : asItemId("none");
        await runSyncOnce(deps());

        const stranger = await pushRefusal(deps(), {
            item: id,
            ask: { lineage: ["other"], ownerKind: false, sessionId: "other" },
        });
        const owner = await pushRefusal(deps(), {
            item: id,
            ask: { lineage: ["owner-s"], ownerKind: true, sessionId: "owner-s" },
        });

        expect(stranger).toContain("needs");
        expect(owner).toBeNull();
    });

    test("a change by a role that may not push is held, and a release pushes it", async () => {
        const epic = await write(ctx("owner-s", "owner"), { verb: "add", title: "big", type: "epic" });
        const id = epic.ok ? epic.data.items[0].id : asItemId("none");
        await runSyncOnce(deps());
        expect(selectPairings(db, { item: id })[0].state).toBe("in-sync");

        await write(ctx("other"), { verb: "comment", ref: id, text: "a note" });
        await write(ctx("owner-s", "owner"), { verb: "comment", ref: id, text: "another note" });
        const report = await runSyncOnce(deps());
        expect(report.held).toBe(1);
        expect(selectPairings(db, { item: id })[0].state).toBe("held");

        const released = await releaseHeld(deps(), id);
        expect(released.pushed).toBe(1);
        expect(selectPairings(db, { item: id })[0].state).toBe("in-sync");
    });

    test("a held item that a new item names twice is counted once", async () => {
        fake.can = { ...fake.can, parents: true, links: true };
        const made = await write(ctx("owner-s", "owner"), { verb: "add", title: "big", type: "epic" });
        const held = made.ok ? made.data.items[0].id : asItemId("none");
        await runSyncOnce(deps());
        await write(ctx("other"), { verb: "comment", ref: held, text: "a note" });
        expect((await runSyncOnce(deps())).held).toBe(1);

        const parent = await write(ctx("owner-s", "owner"), { verb: "add", title: "above", type: "epic" });
        const above = parent.ok ? parent.data.items[0].id : asItemId("none");
        expect((await write(ctx("owner-s", "owner"), { verb: "move", ref: held, parent: above })).ok).toBe(true);
        await write(ctx("owner-s", "owner"), { verb: "link", ref: held, kind: "related", to: above });
        const report = await runSyncOnce(deps());
        expect(report.held).toBe(1);
        expect(report.problems?.filter(({ item }) => item === held)).toHaveLength(1);
    });

    test("a pull makes an unknown outside item a local one born outside; a change of a local fact is drift, never applied", async () => {
        fake.remote.set("R-9", { remoteKey: "R-9", title: "from outside", state: "open" });
        const made = await pullRemote(deps(), { connector: "fake", remoteKeys: ["R-9"] });
        const local = made.made[0];
        expect(selectItem(db, local)?.title).toBe("from outside");
        expect(selectPairings(db, { item: local })[0]).toMatchObject({ born: "remote", remoteKey: "R-9" });

        fake.remote.set("R-9", { remoteKey: "R-9", title: "renamed outside", state: "done" });
        const second = await pullRemote(deps(), { connector: "fake", remoteKeys: ["R-9"] });
        expect(second.updated).toEqual([local]);
        expect(second.drift).toEqual([local]);
        expect(selectItem(db, local)?.title).toBe("renamed outside");
        expect(selectItem(db, local)?.state).toBe("open");
        expect(selectPairings(db, { item: local })[0]).toMatchObject({ state: "drift" });
    });
});

/** An item that an integration filed: take-in writes this change, as a connector. */
function filed(title: string, key: string): ItemId {
    const id = asItemId(`w_o${String(n++).padStart(7, "0")}`);
    applyChange(db, {
        v: 1,
        ts: new Date().toISOString(),
        item: id,
        actor: { ...actor("", "connector"), harness: "intake:meetings", sessionId: null },
        kind: "created",
        origin: { via: "connector", id: "intake:meetings" },
        payload: {
            type: "bug",
            state: "spotted",
            project: "App",
            title,
            tags: [],
            fields: {
                origin: {
                    key,
                    label: "Meetings",
                    glyph: "meeting",
                    who: null,
                    place: "Standup",
                    quote: null,
                    link: null,
                    remote: null,
                    at: "2026-12-31T09:00:00.000Z",
                },
            },
        },
    });
    return id;
}

describe("what never leaves this Mac", () => {
    type Step = "accept" | "unaccept" | "finish" | "drop" | "reopen" | "evidence" | "waits for the owner" | "sync";
    const owner = () => ctx("owner-s", "owner");

    async function take(id: ItemId, step: Step): Promise<void> {
        const moved = (to: "done" | "fixed") =>
            applyChange(db, {
                v: 1,
                ts: new Date().toISOString(),
                item: id,
                actor: { ...actor("", "connector"), harness: "work-triggers", sessionId: null },
                kind: "moved",
                origin: { via: "local" },
                payload: { from: selectItem(db, id)!.state, to, proof: { text: "auto: merged" } },
            });

        switch (step) {
            case "sync":
                await runSyncOnce(deps());
                return;
            case "evidence":
                moved("done");
                return;
            case "waits for the owner":
                moved("fixed");
                return;
            case "accept":
                expect((await write(owner(), { verb: "accept", refs: [id] })).ok).toBe(true);
                return;
            case "unaccept":
                expect((await write(owner(), { verb: "unaccept", refs: [id] })).ok).toBe(true);
                return;
            case "finish":
                expect((await write(owner(), { verb: "finish", ref: id, proof: "seen" })).ok).toBe(true);
                return;
            case "drop":
                expect((await write(owner(), { verb: "drop", refs: [id], why: "no" })).ok).toBe(true);
                return;
            case "reopen":
                expect((await write(owner(), { verb: "reopen", ref: id, why: "not yet" })).ok).toBe(true);
                return;
        }
    }

    const cases: [name: string, from: "integration" | "session", steps: Step[], outside: ItemState[]][] = [
        ["untouched", "integration", [], []],
        ["finished with no accept", "integration", ["finish"], []],
        ["closed by evidence with no accept", "integration", ["evidence"], []],
        ["finished, and it waits for the owner", "integration", ["waits for the owner"], []],
        ["dropped", "integration", ["drop"], []],
        ["closed by evidence, then reopened", "integration", ["evidence", "reopen"], ["reopened"]],
        ["accepted after a sync that held it", "integration", ["sync", "accept"], ["open"]],
        ["accepted, and the accept taken back", "integration", ["accept", "unaccept"], []],
        ["the accept taken back, then finished", "integration", ["accept", "unaccept", "finish"], []],
        ["accepted and done before the first sync", "integration", ["accept", "finish"], ["done"]],
        ["accepted and dropped before the first sync", "integration", ["accept", "drop"], []],
        ["accepted, outside, then dropped", "integration", ["accept", "sync", "drop"], ["open", "dropped"]],
        ["spotted by a session", "session", [], ["spotted"]],
        ["spotted by a session, finished with no accept", "session", ["finish"], ["done"]],
        ["spotted by a session, dropped", "session", ["drop"], []],
        ["spotted by a session, outside, then dropped", "session", ["sync", "drop"], ["spotted", "dropped"]],
    ];

    test.each(cases)("%s (found by an %s)", async (name, from, steps, outside) => {
        const id = from === "integration" ? filed(name, `meetings:app/r1#${n}`) : await spot("s1", "bug", name);

        for (const step of steps) {
            await take(id, step);
        }

        await runSyncOnce(deps());
        await runSyncOnce(deps(), { all: true });
        expect(fake.pushed.map(({ item }) => item.state).filter((state, at, all) => state !== all[at - 1])).toEqual(
            outside
        );
    });

    test("an accept that is taken back while an earlier wave is sent keeps the item here", async () => {
        const parent = filed("the parent", "meetings:app/r1#p");
        const child = filed("the child", "meetings:app/r1#c");
        expect((await write(owner(), { verb: "move", ref: child, parent })).ok).toBe(true);
        await take(parent, "accept");
        await take(child, "accept");
        fake.onPush = () => take(child, "unaccept");
        const report = await runSyncOnce(deps());
        expect(fake.pushed.map(({ item }) => item.title)).toEqual(["the parent"]);
        expect(selectPairings(db, { item: child })).toEqual([]);
        expect(report.notes?.join()).toContain("stay here until somebody accepts them");
    });

    test("a session cannot accept a found item by a finish and a reopen", async () => {
        const id = filed("found", "meetings:app/r1#9");
        expect((await write(ctx("s1"), { verb: "finish", ref: id, proof: "done" })).ok).toBe(true);
        const reply = await write(ctx("s1"), { verb: "reopen", ref: id, why: "not yet" });
        expect(reply).toMatchObject({ ok: false, diagnostics: [{ code: "ROLE_REFUSED" }] });
        expect(selectItem(db, id)?.state).toBe("done");

        const own = await spot("s1", "bug", "its own find");
        await write(ctx("s1"), { verb: "finish", ref: own, proof: "done" });
        expect((await write(ctx("s1"), { verb: "reopen", ref: own, why: "not yet" })).ok).toBe(true);
    });

    test("a session is no lead of a found item through a place that it gave the item", async () => {
        const add = async (session: string, title: string) => {
            const reply = await write(ctx(session), { verb: "add", type: "epic", title });
            return reply.ok ? reply.data.items[0].id : expect.unreachable("no item");
        };
        const mine = await add("s1", "the session's own");
        const places: [string, (id: ItemId) => Parameters<typeof write>[1]][] = [
            ["edit", (id) => ({ verb: "edit", ref: id, parent: mine })],
            ["move", (id) => ({ verb: "move", ref: id, parent: mine })],
        ];

        for (const [name, command] of places) {
            const id = filed(name, `meetings:app/r2#${name}`);
            await write(ctx("s1"), command(id));
            const accept = await write(ctx("s1"), { verb: "accept", refs: [id] });
            expect(accept).toMatchObject({ ok: false, diagnostics: [{ code: "ROLE_REFUSED" }] });
            expect(selectItem(db, id)?.state).toBe("spotted");
        }

        // A place that another session gave, or one with no id, is no word of the owner either.
        for (const session of ["s2", null]) {
            const id = filed(`placed by ${session}`, `meetings:app/r2#by-${session}`);
            const by = { ...ctx("s2"), actor: { ...actor("s2"), sessionId: session } };
            expect((await write(by, { verb: "edit", ref: id, parent: mine })).ok).toBe(true);
            const accept = await write(ctx("s1"), { verb: "accept", refs: [id] });
            expect(accept).toMatchObject({ ok: false, diagnostics: [{ code: "ROLE_REFUSED" }] });
        }

        // The place that the owner gave it does count.
        const placed = filed("placed", "meetings:app/r2#placed");
        expect((await write(owner(), { verb: "edit", ref: placed, parent: mine })).ok).toBe(true);
        expect((await write(ctx("s1"), { verb: "accept", refs: [placed] })).ok).toBe(true);
        // And its own find is still its own to place and accept.
        const own = await spot("s2", "bug", "a find of another session");
        await write(ctx("s1"), { verb: "edit", ref: own, parent: mine });
        expect((await write(ctx("s1"), { verb: "accept", refs: [own] })).ok).toBe(true);
    });

    test("a state that a connector wrote is nobody's accept", async () => {
        const id = filed("moved outside", "meetings:app/r3#1");
        applyChange(db, {
            v: 1,
            ts: new Date().toISOString(),
            item: id,
            actor: actor("s1"),
            kind: "moved",
            origin: { via: "connector", id: "fake" },
            payload: { from: "spotted", to: "open" },
        });
        // An edit makes the next pass look at it, and only the missing accept keeps it here.
        await write(owner(), { verb: "edit", ref: id, title: "moved outside" });
        await runSyncOnce(deps(), { all: true });
        expect(fake.pushed).toEqual([]);

        // To claim it would be the accept, which a session with no role may not give.
        const claim = await write(ctx("s1"), { verb: "claim", ref: id });
        expect(claim).toMatchObject({ ok: false, diagnostics: [{ code: "ROLE_REFUSED" }] });
        await runSyncOnce(deps());
        expect(fake.pushed).toEqual([]);
        await take(id, "unaccept");
        await take(id, "accept");
        await runSyncOnce(deps());
        expect(fake.pushed.map(({ item }) => item.title)).toEqual(["moved outside"]);
    });

    test("a child goes out without a parent that stays here, and gets it when the parent goes out", async () => {
        fake.can = { ...fake.can, parents: true };
        const parent = filed("found parent", "meetings:app/r4#1");
        const dropped = await spot("s1", "bug", "dropped parent");
        const child = await spot("s1", "bug", "child");
        const orphan = await spot("s1", "bug", "orphan");
        await write(owner(), { verb: "edit", ref: child, parent });
        await write(owner(), { verb: "edit", ref: orphan, parent: dropped });
        await take(dropped, "drop");

        const first = await runSyncOnce(deps());
        expect(first.failed).toBe(0);
        expect(fake.pushed.map(({ item, parentKey }) => [item.title, parentKey ?? null]).sort()).toEqual([
            ["child", null],
            ["orphan", null],
        ]);

        fake.pushed = [];
        await take(parent, "accept");
        await runSyncOnce(deps());
        expect(fake.pushed.map(({ item, parentKey }) => [item.title, parentKey ?? null])).toEqual([
            ["found parent", null],
            ["child", `R-${parent}`],
        ]);
    });

    test("a link to an item that stays here holds nothing up, and goes out when its target does", async () => {
        fake.can = { ...fake.can, links: true };
        const target = filed("found target", "meetings:app/r5#1");
        const dropped = await spot("s1", "bug", "dropped target");
        const from = await spot("s1", "bug", "links to both");
        await write(owner(), { verb: "link", ref: from, kind: "blocks", to: target });
        await write(owner(), { verb: "link", ref: from, kind: "blocks", to: dropped });
        await take(dropped, "drop");
        const later = (seconds: number) => ({
            ...deps(),
            now: () => new Date(Date.now() + seconds * 1000).toISOString(),
        });

        for (const seconds of [0, 31, 62]) {
            expect((await runSyncOnce(later(seconds))).failed).toBe(0);
        }

        expect(fake.pushed.map(({ item, linksComplete }) => [item.title, linksComplete])).toEqual([
            ["links to both", true],
        ]);
        expect(selectPairings(db, { item: from })[0].state).toBe("in-sync");

        fake.pushed = [];
        await take(target, "accept");
        await runSyncOnce(later(93));
        expect(fake.pushed.map(({ item, links }) => [item.title, links])).toEqual([
            ["found target", []],
            ["links to both", [{ kind: "blocks", remoteKey: `R-${target}` }]],
        ]);
    });

    test("a parent that goes out by hand brings its child, but not one with a change that nobody judged", async () => {
        fake.can = { ...fake.can, parents: true };
        const release = async (name: string, change: boolean) => {
            const parent = filed(`parent ${name}`, `meetings:app/r6#${name}`);
            const child = await spot("s1", "bug", `child ${name}`);
            await write(owner(), { verb: "edit", ref: child, parent });
            await runSyncOnce(deps());
            await take(parent, "accept");

            if (change) {
                await write(ctx("s1"), { verb: "edit", ref: child, title: `child ${name}, changed` });
            }

            const held: Pairing = {
                item: parent,
                connector: "fake",
                remoteKey: "",
                born: "local",
                origin: originFor("local"),
                state: "held",
                updatedTs: new Date().toISOString(),
            };
            applyChange(db, {
                v: 1,
                ts: held.updatedTs,
                item: parent,
                actor: actor("s1"),
                kind: "paired",
                origin: { via: "connector", id: "fake" },
                payload: { pairing: held },
            });
            fake.pushed = [];
            await releaseHeld(deps(), parent);
            return fake.pushed.map(({ item, parentKey }) => [item.title, parentKey === `R-${parent}`]);
        };

        expect(await release("a", false)).toEqual([
            ["parent a", false],
            ["child a", true],
        ]);
        expect(await release("b", true)).toEqual([["parent b", false]]);
    });

    test("a parent of a type that is not made outside holds no child up", async () => {
        fake.can = { ...fake.can, parents: true };
        const parent = await spot("s1", "idea", "an idea");
        const child = await spot("s1", "bug", "child of an idea");
        await write(owner(), { verb: "edit", ref: child, parent });
        expect((await runSyncOnce(deps())).failed).toBe(0);
        expect(fake.pushed.map(({ item, parentKey }) => [item.title, parentKey ?? null])).toEqual([
            ["child of an idea", null],
        ]);
    });

    test("a paired item that nobody accepted keeps its ticket as it is", async () => {
        const id = filed("paired by hand", "meetings:app/r1#1");
        applyChange(db, {
            v: 1,
            ts: new Date().toISOString(),
            item: id,
            actor: actor("s1"),
            kind: "paired",
            origin: { via: "connector", id: "fake" },
            payload: {
                pairing: {
                    item: id,
                    connector: "fake",
                    remoteKey: "R-9",
                    born: "local",
                    origin: {},
                    state: "in-sync",
                    updatedTs: new Date().toISOString(),
                },
            },
        });
        await take(id, "drop");
        const report = await runSyncOnce(deps());
        expect(fake.pushed).toHaveLength(0);
        expect(report.notes?.join(" ")).toContain("1 item(s) from an integration stay here");
    });

    test("a first push that failed is forgotten when the item is dropped", async () => {
        const id = await spot("s1", "bug");
        fake.unavailable = true;
        await runSyncOnce(deps());
        expect(selectPairings(db, { item: id })[0].state).toBe("failed");

        await take(id, "drop");
        const report = await runSyncOnce(deps());
        expect(report.notes?.join(" ")).toContain("1 dropped item(s) not made outside");
        expect(selectPairings(db, { item: id })).toHaveLength(0);
        expect(waitingToSync(db, "fake", "App")).toBe(0);
    });
});

describe("drift in the other direction", () => {
    test("a local edit of a fact the outside owns is not pushed and marks the pairing drift", async () => {
        fake.remote.set("R-5", { remoteKey: "R-5", title: "made outside", state: "open" });
        const made = await pullRemote(deps(), { connector: "fake", remoteKeys: ["R-5"] });
        const id = made.made[0];
        await runSyncOnce(deps());
        await write(ctx("s1"), { verb: "edit", ref: id, title: "renamed here" });
        const report = await runSyncOnce(deps());
        expect(report.drift).toBe(1);
        expect(selectPairings(db, { item: id })[0]).toMatchObject({ state: "drift" });
        expect(selectPairings(db, { item: id })[0].note).toContain("title");
        expect(fake.remote.get("R-5")?.title).toBe("made outside");

        const local = await spot("s1", "bug");
        await runSyncOnce(deps());
        const key = selectPairings(db, { item: local })[0].remoteKey;
        await write(ctx("s1"), { verb: "edit", ref: local, title: "locally owned edit" });
        await runSyncOnce(deps());
        expect(fake.remote.get(key)?.title).toBe("locally owned edit");
    });

    test("a later successful push keeps the drift of a fact the outside owns, also through a failed push", async () => {
        fake.remote.set("R-6", { remoteKey: "R-6", title: "made outside", state: "open" });
        const id = (await pullRemote(deps(), { connector: "fake", remoteKeys: ["R-6"] })).made[0];
        await runSyncOnce(deps());
        await write(ctx("s1"), { verb: "edit", ref: id, title: "renamed here" });
        await runSyncOnce(deps());
        expect(selectPairings(db, { item: id })[0]).toMatchObject({ state: "drift" });

        fake.unavailable = true;
        await write(ctx("s1"), { verb: "comment", ref: id, text: "a later change" });
        await runSyncOnce(deps());
        const failed = selectPairings(db, { item: id })[0];
        expect(failed.state).toBe("failed");
        expect(failed.note).toBe("temporarily unavailable\nchanged here, owned outside: title");

        fake.unavailable = false;
        await write(ctx("s1"), { verb: "comment", ref: id, text: "one more change" });
        const report = await runSyncOnce(deps());
        expect(report.pushed).toBe(1);
        const pairing = selectPairings(db, { item: id })[0];
        expect(pairing.state).toBe("drift");
        expect(pairing.note).toStartWith("changed here, owned outside: title");
        expect(fake.remote.get("R-6")?.title).toBe("made outside");
    });

    test("a pull that restores the remote title clears its local drift, so a later push reads in-sync", async () => {
        fake.remote.set("R-7", { remoteKey: "R-7", title: "made outside", state: "open" });
        const id = (await pullRemote(deps(), { connector: "fake", remoteKeys: ["R-7"] })).made[0];
        await runSyncOnce(deps());
        await write(ctx("s1"), { verb: "edit", ref: id, title: "renamed here" });
        await runSyncOnce(deps());
        expect(selectPairings(db, { item: id })[0]).toMatchObject({ state: "drift" });

        await pullRemote(deps(), { connector: "fake", remoteKeys: ["R-7"] });
        expect(selectPairings(db, { item: id })[0]).toMatchObject({ state: "in-sync" });

        await write(ctx("s1"), { verb: "comment", ref: id, text: "a later change" });
        expect((await runSyncOnce(deps())).pushed).toBe(1);
        const pairing = selectPairings(db, { item: id })[0];
        expect(pairing.state).toBe("in-sync");
        expect(pairing.note).toBeUndefined();
    });

    test("a connector error that starts like a drift line is never kept as drift after a successful push", async () => {
        fake.remote.set("R-8", { remoteKey: "R-8", title: "made outside", state: "open" });
        const id = (await pullRemote(deps(), { connector: "fake", remoteKeys: ["R-8"] })).made[0];
        await runSyncOnce(deps());

        fake.unavailable = true;
        fake.failure = "changed here, owned outside: title\nand a second line";
        await write(ctx("s1"), { verb: "comment", ref: id, text: "a change" });
        await runSyncOnce(deps());
        const failed = selectPairings(db, { item: id })[0];
        expect(failed.state).toBe("failed");
        expect(failed.note).toBe("changed here, owned outside: title and a second line");

        fake.unavailable = false;
        fake.failure = "temporarily unavailable";
        await write(ctx("s1"), { verb: "comment", ref: id, text: "one more change" });
        expect((await runSyncOnce(deps())).pushed).toBe(1);
        expect(selectPairings(db, { item: id })[0]).toMatchObject({ state: "in-sync" });
    });
});

describe("the tree on a pull (P4)", () => {
    /** An outside epic E, its feature F, and two tasks T1 and T2 under F. */
    function outsideTree(): void {
        fake.remote.set("E", { remoteKey: "E", title: "epic", type: "epic", state: "open", parentKey: null });
        fake.remote.set("F", { remoteKey: "F", title: "feature", type: "feature", state: "open", parentKey: "E" });
        fake.remote.set("T1", { remoteKey: "T1", title: "task one", state: "open", parentKey: "F" });
        fake.remote.set("T2", { remoteKey: "T2", title: "task two", state: "open", parentKey: "F" });
    }

    /** The item of this project paired with an outside key. */
    function itemOf(key: string): ItemId {
        const pairing = selectPairings(db, { project: "App", connector: "fake", remoteKey: key })[0];
        expect(pairing).toBeDefined();
        return pairing.item;
    }

    test("a pull of a child puts it under the item paired with its outside parent, also one in another project", async () => {
        outsideTree();
        const epic = (await pullRemote({ ...deps(), project: "Other" }, { connector: "fake", remoteKeys: ["E"] }))
            .made[0];
        const lone = await pullRemote(deps(), { connector: "fake", remoteKeys: ["T1"] });
        expect(lone.notes).toEqual(["T1: its outside parent F is not paired here; pull F to place it"]);
        expect(sqlView(db).parentOf(lone.made[0])).toBeNull();

        const feature = (await pullRemote(deps(), { connector: "fake", remoteKeys: ["F"] })).made[0];
        expect(selectItem(db, feature)?.project).toBe("App");
        expect(sqlView(db).parentOf(feature)).toBe(epic);

        // The task pulled before its parent was paired goes under it with the next pull.
        const again = await pullRemote(deps(), { connector: "fake", remoteKeys: ["T1"] });
        expect(again).toMatchObject({ made: [], updated: [lone.made[0]], drift: [] });
        expect(sqlView(db).parentOf(lone.made[0])).toBe(feature);
    });

    test("--tree imports three levels, parents first and each under its parent; a second pull changes nothing", async () => {
        outsideTree();
        fake.remote.set("X", { remoteKey: "X", title: "not below E", state: "open", parentKey: null });
        const first = await pullRemote(deps(), { connector: "fake", remoteKeys: ["E"], tree: true });
        expect(fake.asks).toEqual([{ remoteKeys: ["E"], tree: true }]);
        expect(first.made.map((id) => selectPairings(db, { item: id })[0].remoteKey)).toEqual(["E", "F", "T1", "T2"]);
        expect(first.notes).toBeUndefined();
        const view = sqlView(db);
        expect(view.parentOf(itemOf("E"))).toBeNull();
        expect(view.parentOf(itemOf("F"))).toBe(itemOf("E"));
        expect(view.parentOf(itemOf("T1"))).toBe(itemOf("F"));
        expect(view.parentOf(itemOf("T2"))).toBe(itemOf("F"));
        expect(selectPairings(db, { connector: "fake", remoteKey: "X" })).toEqual([]);

        const head = journalHead(db);
        expect(await pullRemote(deps(), { connector: "fake", remoteKeys: ["E"], tree: true })).toEqual({
            made: [],
            updated: [],
            drift: [],
        });
        expect(journalHead(db)).toBe(head);
    });

    test("a node below that is paired in another project stays there, and its children go under it", async () => {
        outsideTree();
        const feature = (await pullRemote({ ...deps(), project: "Other" }, { connector: "fake", remoteKeys: ["F"] }))
            .made[0];
        const pulled = await pullRemote(deps(), { connector: "fake", remoteKeys: ["E"], tree: true });
        expect(pulled.made).toHaveLength(3);
        expect(pulled.notes).toEqual([`F is paired with ${feature} in another project; it stays there`]);
        expect(sqlView(db).parentOf(itemOf("T1"))).toBe(feature);
        expect(sqlView(db).parentOf(feature)).toBeNull();
    });

    test("a local re-parent of an item born outside turns the pairing to drift; a pull keeps it, taking theirs puts it back", async () => {
        outsideTree();
        await pullRemote(deps(), { connector: "fake", remoteKeys: ["E"], tree: true });
        const [epic, feature, task] = [itemOf("E"), itemOf("F"), itemOf("T1")];
        const moved = await write(ctx("s1"), { verb: "move", ref: task, parent: epic });
        expect(moved.ok).toBe(true);
        expect((await runSyncOnce(deps())).drift).toBe(1);
        expect(selectPairings(db, { item: task })[0]).toMatchObject({
            state: "drift",
            note: "changed here, owned outside: parent",
        });

        const head = journalHead(db);
        const pulled = await pullRemote(deps(), { connector: "fake", remoteKeys: ["T1"] });
        expect(pulled).toMatchObject({ made: [], updated: [], drift: [task] });
        expect(pulled.notes?.[0]).toContain("moved here");
        expect(sqlView(db).parentOf(task)).toBe(epic);
        expect(journalHead(db)).toBe(head);

        await resolveDrift(deps(), { item: task, take: "theirs" });
        expect(sqlView(db).parentOf(task)).toBe(feature);
        expect(selectPairings(db, { item: task })[0].state).toBe("in-sync");
        expect(await pullRemote(deps(), { connector: "fake", remoteKeys: ["T1"] })).toEqual({
            made: [],
            updated: [],
            drift: [],
        });
    });

    test("a pull right after a local move, before a sync pass reads it, keeps the move and drifts", async () => {
        outsideTree();
        await pullRemote(deps(), { connector: "fake", remoteKeys: ["E"], tree: true });
        const task = itemOf("T2");
        expect((await write(ctx("s1"), { verb: "move", ref: task, parent: null })).ok).toBe(true);
        const pulled = await pullRemote(deps(), { connector: "fake", remoteKeys: ["E"], tree: true });
        expect(pulled).toMatchObject({ made: [], updated: [], drift: [task] });
        expect(sqlView(db).parentOf(task)).toBeNull();
        expect(selectPairings(db, { item: task })[0]).toMatchObject({
            state: "drift",
            note: "changed here, owned outside: parent",
        });
    });
});

describe("the connector config", () => {
    test("a later layer wins key by key; settings and push merge; an unnamed connector is null", () => {
        const { config } = connectorConfigOf(
            [
                { layer: "config.global", rules: { connectors: { fake: { enabled: true, settings: { a: 1 } } } } },
                {
                    layer: "config.project",
                    rules: {
                        connectors: { fake: { settings: { b: 2 }, createTypes: ["bug"], push: { bug: ["owner"] } } },
                    },
                },
            ],
            "fake"
        );
        expect(config?.enabled).toBe(true);
        expect(config?.settings).toEqual({ a: 1, b: 2 });
        expect(config?.createTypes).toEqual(["bug"]);
        expect(config?.push("bug")).toEqual(["owner"]);
        expect(config?.push("task")).toBeUndefined();
        expect(connectorConfigOf([], "fake").config).toBeNull();
    });

    test("a pairing shows the name its section gives, else the MCP server's name in either spelling", () => {
        const nameOf = (section: Record<string, unknown>) =>
            connectorFace([{ layer: "config.global", rules: { connectors: { tracker: section } } }], "tracker")
                .displayName;

        expect(nameOf({ name: "Issue desk", settings: { server: "desk-mcp", project: "a" } })).toBe("Issue desk");
        expect(nameOf({ settings: { mcp: { server: "desk-mcp" }, project: "a" } })).toBe("desk-mcp");
        expect(nameOf({ settings: { server: "desk-mcp", project: "a" } })).toBe("desk-mcp");
        expect(nameOf({ settings: { api: { baseUrl: "https://tracker.example" }, project: "a" } })).toBeUndefined();
        // The HTTP API in use: the MCP server's name would name a way the connector does not take.
        expect(nameOf({ settings: { transport: "api", mcp: { server: "desk-mcp" }, project: "a" } })).toBeUndefined();
    });

    test("linkTemplate fills the key and the connector's settings into one web address, or gives none", () => {
        const { config } = connectorConfigOf(
            [
                {
                    layer: "config.global",
                    rules: {
                        connectors: {
                            fake: {
                                enabled: true,
                                settings: { project: "a b", workspace: "w" },
                                linkTemplate: "https://tracker.example/w/{workspace}/p/{project}/t/{key}",
                            },
                        },
                    },
                },
            ],
            "fake"
        );
        const template = config?.linkTemplate ?? "";
        const settings = config?.settings;
        expect(pairingLinkFor(template, { key: "41/7", settings })).toBe(
            "https://tracker.example/w/w/p/a%20b/t/41%2F7"
        );
        // No key yet, a value the settings lack, and an address that is no web address: each gives no link.
        expect(pairingLinkFor(template, { key: "", settings })).toBeNull();
        expect(pairingLinkFor(template, { key: "41", settings: { project: "a" } })).toBeNull();
        expect(pairingLinkFor("javascript:alert({key})", { key: "41", settings: {} })).toBeNull();
        expect(pairingLinkFor("/t/{key}", { key: "41", settings: {} })).toBeNull();
        // A lone half of a surrogate pair cannot be percent-encoded: no link, and no throw.
        const own = "https://tracker.example/{project}/{key}";
        expect(pairingLinkFor(own, { key: "41", settings: { project: "a" } })).toBe("https://tracker.example/a/41");
        expect(pairingLinkFor(own, { key: "41", settings: { project: "\uD800" } })).toBeNull();
        expect(pairingLinkFor(own, { key: "\uD800", settings: { project: "a" } })).toBeNull();
        expect(
            connectorConfigOf([{ layer: "config.global", rules: { connectors: { fake: {} } } }], "fake").config
        ).not.toHaveProperty("linkTemplate");
    });
});

describe("the connector methods", () => {
    test("pull, sync and release previews do not change the store; only the pull reads the outside", async () => {
        const id = await spot("s1", "bug");
        fake.remote.set("R-1", { remoteKey: "R-1", title: "outside" });
        const preview = { ...session(true), call: { dryRun: true } };
        const changes = db.query("SELECT * FROM changes ORDER BY seq").all();
        const cursors = db.query("SELECT * FROM cursors").all();

        expect(await callWork("pull", { connector: "fake", keys: ["R-1"] }, preview)).toMatchObject({
            ok: true,
            dryRun: true,
        });
        expect(await callWork("sync", {}, preview)).toMatchObject({
            ok: true,
            dryRun: true,
            data: { preview: { create: [id], update: [], hold: [] } },
        });
        expect(await callWork("sync", { release: id }, preview)).toMatchObject({ ok: true, dryRun: true });
        expect(fake.pulls).toHaveLength(1);
        expect(fake.pushed).toEqual([]);
        expect(db.query("SELECT * FROM changes ORDER BY seq").all()).toEqual(changes);
        expect(db.query("SELECT * FROM cursors").all()).toEqual(cursors);
        expect(selectPairings(db, { item: id })).toEqual([]);
    });

    const notUsed = async (): Promise<never> => {
        throw new Error("not used");
    };
    const setupNotUsed = { show: notUsed, check: notUsed, use: notUsed, outside: notUsed };

    function session(withPort: boolean): WorkSession {
        const base = ctx("s1");
        return {
            ctx: withPort
                ? { ...base, ports: { ...base.ports, connectors: { syncDeps: () => deps(), ...setupNotUsed } } }
                : base,
            call: {},
            alive: async () => null,
            context: async () => {
                throw new Error("not used");
            },
        };
    }

    test("an item that an integration filed is not paired before the accept", async () => {
        const id = filed("found", "meetings:app/r5#1");
        const pair = () => callWork("pair", { ref: id, connector: "fake", key: "R-1" }, session(true));
        expect(await pair()).toMatchObject({ ok: false, diagnostics: [{ code: "NOT_ACCEPTED" }] });
        expect(selectPairings(db, { item: id })).toEqual([]);
        await write(ctx("owner-s", "owner"), { verb: "accept", refs: [id] });
        expect((await pair()).ok).toBe(true);
    });

    test("a pull dry run reads the tree and lists the items it would make, under their outside parents, writing nothing", async () => {
        fake.remote.set("E", { remoteKey: "E", title: "epic", state: "open", parentKey: null });
        fake.remote.set("F", { remoteKey: "F", title: "feature", state: "open", parentKey: "E" });
        const head = journalHead(db);
        const reply = await callWork(
            "pull",
            { connector: "fake", keys: ["E"], tree: true },
            { ...session(true), call: { dryRun: true } }
        );
        expect(reply).toMatchObject({
            ok: true,
            dryRun: true,
            data: {
                made: [],
                updated: [],
                drift: [],
                preview: {
                    make: [
                        { key: "E", title: "epic", parentKey: null },
                        { key: "F", title: "feature", parentKey: "E" },
                    ],
                    update: [],
                    drift: [],
                },
            },
        });
        expect(fake.asks).toEqual([{ remoteKeys: ["E"], tree: true }]);
        expect(journalHead(db)).toBe(head);
        expect(selectPairings(db, { connector: "fake" })).toEqual([]);
    });

    test("a resolve that names a connector settles that pairing, not the first one that differs", async () => {
        const id = await spot("s1", "bug", "ours");
        await runSyncOnce(deps());
        const pairing = selectPairings(db, { item: id })[0];
        for (const connector of ["fake", "missing"]) {
            applyChange(db, {
                v: 1,
                ts: new Date().toISOString(),
                item: id,
                actor: actor("s1"),
                kind: "paired",
                payload: { pairing: { ...pairing, connector, state: "drift" } },
                origin: { via: "connector", id: connector },
            });
        }

        const reply = await callWork("sync", { resolve: id, take: "theirs", connector: "missing" }, session(true));

        expect(reply.ok).toBe(false);
        expect(reply.diagnostics[0]?.message).toContain("missing");
    });

    test("bulk resolution attempts every pairing and reports every thrown connector error", async () => {
        const id = await spot("s1", "bug", "ours");
        await runSyncOnce(deps());
        const pairing = selectPairings(db, { item: id })[0];
        for (const connector of ["fake", "missing"]) {
            applyChange(db, {
                v: 1,
                ts: new Date().toISOString(),
                item: id,
                actor: actor("s1"),
                kind: "paired",
                payload: {
                    pairing: { ...pairing, connector, state: "drift", note: "changed outside, owned here: title" },
                },
                origin: { via: "connector", id: connector },
            });
        }
        fake.pull = async () => {
            throw new Error("read failed");
        };
        const planned = session(true);
        const dry = await callWork(
            "sync",
            { resolve: "all", take: "theirs" },
            { ...planned, call: { ...planned.call, dryRun: true } }
        );
        expect(SafeJSON.stringify(dry)).toContain("for 1 item(s)");
        const reply = await callWork("sync", { resolve: "all", take: "theirs" }, session(true));
        expect(reply.ok && reply.data).toMatchObject({ failed: 2 });
        expect(reply.ok && reply.data).toMatchObject({
            problems: expect.arrayContaining([
                expect.objectContaining({ connector: "fake", state: "failed" }),
                expect.objectContaining({ connector: "missing", state: "failed" }),
            ]),
        });
    });

    test("pair records the pairing and pushes the label at once; unpair removes it; sync runs one pass", async () => {
        const id = await spot("s1", "task");
        const paired = await callWork("pair", { ref: id, connector: "fake", key: "R-77" }, session(true));
        expect(paired.ok).toBe(true);
        expect(fake.pushed.map((p) => p.labels)).toEqual([[`gt/pm/m-App/${id}`]]);
        expect(selectPairings(db, { item: id })[0]).toMatchObject({ remoteKey: "R-77", state: "in-sync" });

        const sync = await callWork("sync", {}, session(true));
        expect(sync.ok && sync.data).toMatchObject({ failed: 0 });

        const removed = await callWork("unpair", { ref: id, connector: "fake" }, session(true));
        expect(removed.ok && removed.data).toEqual({ removed: true });
        expect(selectPairings(db, { item: id })).toHaveLength(0);
    });

    test("a door with no connectors, an unknown connector and an unknown item are refused", async () => {
        const id = await spot("s1", "task");
        const none = await callWork("sync", {}, session(false));
        expect(none.ok ? "" : none.diagnostics[0].code).toBe("CONNECTORS_MISSING");
        const unknown = await callWork("pull", { connector: "nope", keys: ["1"] }, session(true));
        expect(unknown.ok ? "" : unknown.diagnostics[0].code).toBe("UNKNOWN_CONNECTOR");
        const missing = await callWork("pair", { ref: "w_missing0", connector: "fake", key: "1" }, session(true));
        expect(missing.ok ? "" : missing.diagnostics[0].code).toBe("NOT_FOUND");
        expect(id).toMatch(/^w_/);
    });

    test("a drift resolve through the door settles the pairing: theirs takes the outside title, ours pushes this one", async () => {
        const made = await write(ctx("s1"), { verb: "add", title: "first", type: "bug" });
        const id = made.ok ? made.data.items[0].id : asItemId("none");
        await runSyncOnce(deps());
        fake.editedOutside.set(`R-${id}`, "renamed outside");
        fake.remote.set(`R-${id}`, { remoteKey: `R-${id}`, title: "renamed outside", state: "open" });
        await write(ctx("s1"), { verb: "edit", ref: id, title: "renamed here" });
        await runSyncOnce(deps());
        expect(selectPairings(db, { item: id })[0].state).toBe("drift");

        const theirs = await callWork("sync", { resolve: id, take: "theirs" }, session(true));
        expect(theirs.ok && theirs.data).toMatchObject({ drift: 0 });
        expect(selectItem(db, id)?.title).toBe("renamed outside");
        // The panel reads the pairing back through show after the write, so the state it draws is this one.
        const shown = await callWork("show", { ref: id }, session(true));
        expect(shown).toMatchObject({
            ok: true,
            data: { pairings: [expect.objectContaining({ connector: "fake", state: "in-sync" })] },
        });

        fake.editedOutside.set(`R-${id}`, "outside again");
        await write(ctx("s1"), { verb: "edit", ref: id, title: "mine" });
        await runSyncOnce(deps());
        expect(selectPairings(db, { item: id })[0].state).toBe("drift");
        const ours = await callWork("sync", { resolve: id, take: "ours" }, session(true));
        expect(ours.ok && ours.data).toMatchObject({ pushed: 1, drift: 0 });
        expect(fake.pushed.at(-1)?.force).toEqual(["title"]);
        expect(selectItem(db, id)?.title).toBe("mine");
        expect(selectPairings(db, { item: id })[0].state).toBe("in-sync");
    });

    test("a refused drift resolve names the reason without the class name of the error", async () => {
        const id = await spot("s1", "bug", "ours");
        await runSyncOnce(deps());
        const pairing = selectPairings(db, { item: id })[0];
        applyChange(db, {
            v: 1,
            ts: new Date().toISOString(),
            item: id,
            actor: actor("s1"),
            kind: "paired",
            payload: {
                pairing: {
                    ...pairing,
                    connector: "missing",
                    state: "drift",
                    note: "changed outside, owned here: title",
                },
            },
            origin: { via: "connector", id: "missing" },
        });

        const reply = await callWork("sync", { resolve: id, take: "theirs" }, session(true));
        const diagnostic = reply.ok ? undefined : reply.diagnostics[0];
        expect(diagnostic?.code).toBe("RESOLVE_FAILED");
        expect(diagnostic?.message).toContain("missing");
        expect(diagnostic?.message.startsWith("Error")).toBe(false);
    });
});

describe("what a push makes outside", () => {
    async function useConfig(value: Record<string, unknown>): Promise<void> {
        const set = await setWorkConfigValue({ configPath, path: "global.rules.connectors.fake", value });
        expect(set.ok).toBe(true);
    }

    async function add(
        type: "epic" | "task" | "bug",
        title: string,
        parent?: ItemId,
        tags?: string[]
    ): Promise<ItemId> {
        const made = await write(ctx("owner-s", "owner"), {
            verb: "add",
            title,
            type,
            ...(parent !== undefined ? { parent } : {}),
            ...(tags !== undefined ? { tags } : {}),
        });
        return made.ok ? made.data.items[0].id : asItemId("none");
    }

    function memberOf(handoff: string, item: ItemId, slot: string): void {
        applyChange(db, {
            v: 1,
            ts: new Date().toISOString(),
            item: asItemId(handoff),
            actor: actor("s1"),
            kind: "linked",
            payload: { kind: "member", to: item, slot },
            origin: { via: "local" },
        });
    }

    test("a child made in the same pass carries its parent's outside key, and its links carry theirs", async () => {
        Object.assign(fake.can, { parents: true, links: true });
        await useConfig({ enabled: true, createTypes: ["epic", "task", "bug"] });
        const epic = await add("epic", "the epic");
        const child = await add("task", "a child", epic);
        const other = await add("bug", "a related bug");
        await write(ctx("owner-s", "owner"), { verb: "link", ref: other, kind: "related", to: epic });

        const report = await runSyncOnce(deps());
        expect(report).toMatchObject({ pushed: 3, failed: 0 });
        const intents = new Map(fake.pushed.map((intent) => [intent.item.id, intent]));
        expect(intents.get(epic)?.parentKey).toBeNull();
        expect(intents.get(child)?.parentKey).toBe(`R-${epic}`);
        expect(intents.get(other)?.links).toEqual([{ kind: "related", remoteKey: `R-${epic}` }]);
        expect(fake.batches.map((batch) => batch.titles)).toEqual([["the epic"], ["a child", "a related bug"]]);

        fake.pushed = [];
        const again = await runSyncOnce(deps(), { all: true });
        expect(again.pushed).toBe(3);
        expect(new Map(fake.pushed.map((intent) => [intent.item.id, intent.parentKey])).get(child)).toBe(`R-${epic}`);
    });

    test("a connector without parents gets no parent key", async () => {
        await useConfig({ enabled: true, createTypes: ["epic", "task"] });
        const epic = await add("epic", "the epic");
        await add("task", "a child", epic);
        await runSyncOnce(deps());
        expect(fake.pushed.map((intent) => intent.parentKey)).toEqual([undefined, undefined]);
    });

    test("a handoff's tasks are not made outside unless the scope says so; the report says why", async () => {
        await useConfig({ enabled: true, createTypes: ["task", "bug"] });
        const task = await add("task", "a session's step");
        memberOf("h_fixture1", task, "t1");
        const bug = await add("bug", "a team bug");

        const report = await runSyncOnce(deps());
        expect(fake.pushed.map((intent) => intent.item.id)).toEqual([bug]);
        expect(report.notes).toEqual([
            "fake in App: 1 handoff task(s) not made outside, because scope.handoffTasks is off",
        ]);
        expect(selectPairings(db, { item: task })).toEqual([]);

        await useConfig({ enabled: true, createTypes: ["task", "bug"], scope: { handoffTasks: true } });
        // A write on a handoff task goes through its handoff; the journal entry alone is what the sync reads.
        applyChange(db, {
            v: 1,
            ts: new Date().toISOString(),
            item: task,
            actor: actor("s1"),
            kind: "edited",
            payload: { set: { title: "a step, renamed" } },
            origin: { via: "local" },
        });
        await runSyncOnce(deps());
        expect(selectPairings(db, { item: task })[0].state).toBe("in-sync");
    });

    test("scope.under and scope.tags take an item under a listed one or with a listed tag, and nothing else", async () => {
        const epic = await add("epic", "the epic");
        await useConfig({
            enabled: true,
            createTypes: ["epic", "task", "bug"],
            scope: { under: [epic], tags: ["team"] },
        });
        const child = await add("task", "under it", epic);
        const loose = await add("bug", "elsewhere");
        const tagged = await add("bug", "tagged", undefined, ["team"]);

        const report = await runSyncOnce(deps());
        expect(new Set(fake.pushed.map((intent) => intent.item.id))).toEqual(new Set([epic, child, tagged]));
        expect(selectPairings(db, { item: loose })).toEqual([]);
        expect(report.notes).toEqual([
            "fake in App: 1 new item(s) not made outside, outside scope.under and scope.tags",
        ]);
    });

    test("an empty createTypes says so; a held item and a failed item come back with their reasons", async () => {
        await useConfig({ enabled: true, createTypes: [] });
        await add("bug", "nothing makes me");
        const empty = await runSyncOnce(deps());
        expect(empty.notes).toEqual(["fake in App: 1 new item(s) not made outside, because createTypes is empty"]);

        await useConfig({ enabled: true, createTypes: ["bug", "epic"] });
        const epic = await write(ctx("agent-s"), { verb: "spot", title: "an epic", type: "epic", fields: {} });
        const epicId = epic.ok ? epic.data.items[0].id : asItemId("none");
        await write(ctx("other-s"), { verb: "comment", ref: epicId, text: "not the poster" });
        fake.unavailable = true;
        const bug = await spot("s1", "bug", "fails");
        const report = await runSyncOnce(deps());
        expect(report.problems).toEqual([
            {
                item: epicId,
                connector: "fake",
                state: "held",
                note: `a change needs a lead or the owner to release it; release it with \`sync --release ${epicId}\``,
            },
            { item: bug, connector: "fake", state: "failed", note: "temporarily unavailable" },
        ]);
    });

    test("a preview lists what a pass would make, update and hold, and changes nothing", async () => {
        const first = await spot("s1", "bug", "already out");
        await runSyncOnce(deps());
        await write(ctx("s1"), { verb: "comment", ref: first, text: "changed" });
        const fresh = await spot("s1", "bug", "new");
        const cursors = db.query("SELECT * FROM cursors").all();
        fake.pushed = [];

        const preview = await previewSync(deps());
        expect(preview.preview).toEqual({ create: [fresh], update: [first], hold: [] });
        expect(fake.pushed).toEqual([]);
        expect(db.query("SELECT * FROM cursors").all()).toEqual(cursors);
        expect(selectPairings(db, { item: fresh })).toEqual([]);
    });
});

describe("what waits to be sent (the status bar)", () => {
    test("counts a paired item changed here since the last pass, and nothing once the pass ran", async () => {
        const id = await spot("s1", "epic");
        await runSyncOnce(deps());
        expect(waitingToSync(db, "fake", "App")).toBe(0);
        await write(ctx("s1"), { verb: "comment", ref: id, text: "a note" });
        expect(waitingToSync(db, "fake", "App")).toBe(1);
        expect(waitingToSync(db, "other", "App")).toBe(0);
        await runSyncOnce(deps());
        expect(waitingToSync(db, "fake", "App")).toBe(0);
    });

    test("counts a held and a failed pairing, which a pass alone does not clear", async () => {
        const held = await spot("s1", "epic", "held one");
        const failed = await spot("s1", "epic", "failed one");
        await runSyncOnce(deps());
        await write(ctx("other"), { verb: "comment", ref: held, text: "not the poster" });
        expect((await runSyncOnce(deps())).held).toBe(1);
        expect(waitingToSync(db, "fake", "App")).toBe(1);

        fake.unavailable = true;
        await write(ctx("s1"), { verb: "comment", ref: failed, text: "a note" });
        expect((await runSyncOnce(deps())).failed).toBe(1);
        expect(waitingToSync(db, "fake", "App")).toBe(2);
    });

    test("leaves out a change a connector made and a new manual place", async () => {
        const id = await spot("s1", "epic");
        await runSyncOnce(deps());
        const base = { v: 1 as const, item: id, actor: actor("s1") };
        applyChange(db, {
            ...base,
            ts: new Date().toISOString(),
            kind: "paired",
            payload: { pairing: selectPairings(db, { item: id })[0] },
            origin: { via: "connector", id: "fake" },
        });
        applyChange(db, {
            ...base,
            ts: new Date().toISOString(),
            kind: "ranked",
            payload: { rank: "00000001" },
            origin: { via: "local" },
        });
        expect(waitingToSync(db, "fake", "App")).toBe(0);
    });
});

describe("the counts per project (P8)", () => {
    test("spotted, reopened and held count per project; a project with nothing is left out", async () => {
        await spot("s1", "bug");
        await spot("s1", "bug");
        const epic = await write(ctx("owner-s", "owner"), { verb: "add", title: "big", type: "epic" });
        const id = epic.ok ? epic.data.items[0].id : asItemId("none");
        await runSyncOnce(deps());
        await write(ctx("other"), { verb: "comment", ref: id, text: "a note" });
        await runSyncOnce(deps());
        expect(projectCounts(db)).toEqual([{ project: "App", spotted: 2, reopened: 0, fixed: 0, held: 1 }]);
    });
});

describe("parentsFirst", () => {
    test("a chain read child first is ordered without recursion, and a loop of parent keys ends", () => {
        const chain = Array.from({ length: 100_000 }, (_, index) => ({
            remoteKey: String(index),
            parentKey: index === 99_999 ? null : String(index + 1),
        }));
        const ordered = parentsFirst(chain);
        expect([ordered[0].remoteKey, ordered.at(-1)?.remoteKey, ordered.length]).toEqual(["99999", "0", 100_000]);
        const loop = [
            { remoteKey: "a", parentKey: "b" },
            { remoteKey: "b", parentKey: "a" },
        ];
        expect(parentsFirst(loop)).toHaveLength(2);
    });
});
