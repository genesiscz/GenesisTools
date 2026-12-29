import { chmodSync, closeSync, existsSync, mkdirSync, openSync } from "node:fs";
import { dirname } from "node:path";
import { BaseDatabase, type Migration, runMigrations } from "@genesiscz/utils/database";
import { withDatabaseReadSnapshot } from "@genesiscz/utils/database/read-snapshot";
import { SafeJSON } from "@genesiscz/utils/json";
import { toolDataDir } from "@genesiscz/utils/storage/root";
import type { XLimit } from "./drivers/define";
import { type XConversation, xConversationSchema } from "./types";

/** The first cooldown after a refusal that named no end; each further refusal doubles it. */
const FIRST_COOLDOWN_MS = 60_000;
const LONGEST_COOLDOWN_MS = 15 * 60_000;
/** A source may name a later end itself. Past a day it is a broken header, not a rule. */
const LONGEST_NAMED_REST_MS = 24 * 60 * 60_000;
/** Failures in a row (not refusals) after which a driver rests too. */
const STUMBLES_BEFORE_REST = 3;
const KEEP_POSTS_MS = 24 * 60 * 60_000;

const MIGRATIONS: Migration[] = [
    {
        id: "2026-12-29-x-store",
        description: "budgets of the drivers, answers of the last day, small shared values",
        apply(db) {
            db.run(`CREATE TABLE budget (
                driver TEXT PRIMARY KEY,
                window_start INTEGER NOT NULL DEFAULT 0,
                used INTEGER NOT NULL DEFAULT 0,
                cool_until INTEGER NOT NULL DEFAULT 0,
                strikes INTEGER NOT NULL DEFAULT 0,
                last_error TEXT
            )`);
            db.run(`CREATE TABLE answer (
                id TEXT PRIMARY KEY,
                asked_replies INTEGER NOT NULL,
                read_at INTEGER NOT NULL,
                body TEXT NOT NULL
            )`);
            db.run("CREATE TABLE memo (key TEXT PRIMARY KEY, value TEXT NOT NULL, until INTEGER NOT NULL)");
        },
    },
];

interface BudgetRow {
    driver: string;
    window_start: number;
    used: number;
    cool_until: number;
    strikes: number;
    last_error: string | null;
}

interface AnswerRow {
    id: string;
    asked_replies: number;
    read_at: number;
    body: string;
}

interface MemoRow {
    key: string;
    value: string;
    until: number;
}

/** What is left of a driver's budget now. */
export interface XBudget {
    used: number;
    /** When it takes requests again after a refusal, or null. */
    coolUntil: number | null;
    windowEnds: number | null;
    lastError: string | null;
}

export type XSlot = { ok: true } | { ok: false; until: number; why: string };

export function xStorePath(): string {
    return toolDataDir("x", "x.db");
}

/**
 * Makes the file readable by its owner only, before SQLite opens it: posts read with an account can be private ones, and
 * SQLite gives its two side files the mode that the main file has at that moment.
 */
function privateFile(path: string): string {
    if (path === ":memory:") {
        return path;
    }

    mkdirSync(dirname(path), { recursive: true });
    closeSync(openSync(path, "a", 0o600));

    for (const file of [path, `${path}-wal`, `${path}-shm`]) {
        if (existsSync(file)) {
            chmodSync(file, 0o600);
        }
    }

    return path;
}

/**
 * One SQLite file for every process on this Mac, so ten agents share one budget per source, one cooldown after a
 * refusal and one copy of a post that was read a moment ago.
 */
export class XStore extends BaseDatabase {
    constructor(path = xStorePath()) {
        super(privateFile(path));
    }

    /**
     * A copy in memory of what the file holds now, for a caller that must change nothing: it knows the budgets, the
     * cooldowns and the last answers, and what it writes is gone when it closes.
     */
    static snapshot(path = xStorePath()): XStore {
        const copy = new XStore(":memory:");

        if (existsSync(path)) {
            withDatabaseReadSnapshot({
                path,
                initialize: (db) => runMigrations(db, MIGRATIONS, { tableName: "x" }),
                read: (db) => {
                    for (const row of db.query<BudgetRow, []>("SELECT * FROM budget").all()) {
                        copy.save(row);
                    }

                    for (const row of db.query<AnswerRow, []>("SELECT * FROM answer").all()) {
                        copy.saveAnswer(row);
                    }

                    for (const row of db.query<MemoRow, []>("SELECT * FROM memo").all()) {
                        copy.setMemo(row.key, row.value, row.until);
                    }
                },
            });
        }

        return copy;
    }

    protected initSchema(): void {
        runMigrations(this.db, MIGRATIONS, { tableName: "x" });
    }

    private row(driver: string): BudgetRow {
        const row = this.db.query<BudgetRow, [string]>("SELECT * FROM budget WHERE driver = ?").get(driver);
        return row ?? { driver, window_start: 0, used: 0, cool_until: 0, strikes: 0, last_error: null };
    }

    private save(row: BudgetRow): void {
        this.db
            .query(
                `INSERT OR REPLACE INTO budget (driver, window_start, used, cool_until, strikes, last_error)
                 VALUES (?, ?, ?, ?, ?, ?)`
            )
            .run(row.driver, row.window_start, row.used, row.cool_until, row.strikes, row.last_error);
    }

    private change<T>(driver: string, update: (row: BudgetRow) => T): T {
        return this.db.transaction(() => update(this.row(driver))).immediate();
    }

    /** Takes one request out of the budget, or says until when there is none. */
    spend(driver: string, limit: XLimit, now: number): XSlot {
        return this.change(driver, (row): XSlot => {
            if (row.cool_until > now) {
                return { ok: false, until: row.cool_until, why: row.last_error ?? "it refused a moment ago" };
            }

            const open = now - row.window_start < limit.windowMs && row.window_start <= now;
            const used = open ? row.used : 0;
            const start = open ? row.window_start : now;

            if (used >= limit.requests) {
                return { ok: false, until: start + limit.windowMs, why: `its budget of ${limit.requests} is used up` };
            }

            this.save({ ...row, window_start: start, used: used + 1 });
            return { ok: true };
        });
    }

    /** The source refused: rest until it said, else one minute that doubles with each refusal. Returns the end. */
    refused(driver: string, error: { message: string; until: number | null }, now: number): number {
        return this.change(driver, (row) => {
            const own = Math.min(LONGEST_COOLDOWN_MS, FIRST_COOLDOWN_MS * 2 ** row.strikes);
            const until = Math.min(error.until ?? now + own, now + LONGEST_NAMED_REST_MS);
            const later = Math.max(until, row.cool_until);
            this.save({ ...row, cool_until: later, strikes: Math.min(row.strikes + 1, 8), last_error: error.message });
            return later;
        });
    }

    /** The driver failed without a refusal; it rests only after several failures in a row. */
    stumbled(driver: string, message: string, now: number): void {
        this.change(driver, (row) => {
            const strikes = row.strikes + 1;
            const rest = Math.max(row.cool_until, strikes >= STUMBLES_BEFORE_REST ? now + FIRST_COOLDOWN_MS : 0);
            this.save({ ...row, strikes, cool_until: rest, last_error: message });
        });
    }

    answered(driver: string): void {
        this.change(driver, (row) => {
            if (row.strikes > 0) {
                this.save({ ...row, strikes: 0, last_error: null });
            }
        });
    }

    budget(driver: string, limit: XLimit, now: number): XBudget {
        const row = this.row(driver);
        const open = now - row.window_start < limit.windowMs && row.used > 0;
        return {
            used: open ? row.used : 0,
            coolUntil: row.cool_until > now ? row.cool_until : null,
            windowEnds: open ? row.window_start + limit.windowMs : null,
            lastError: row.last_error,
        };
    }

    /** An answer that is new enough and was read with at least as many replies in mind. */
    recall({ id, replies, since }: { id: string; replies: number; since: number }): XConversation | null {
        const row = this.db
            .query<{ asked_replies: number; body: string }, [string, number]>(
                "SELECT asked_replies, body FROM answer WHERE id = ? AND read_at >= ?"
            )
            .get(id, since);

        if (!row) {
            return null;
        }

        const parsed = xConversationSchema.safeParse(SafeJSON.parse(row.body, { strict: true }));

        if (!parsed.success || (row.asked_replies < replies && !parsed.data.coverage.replies)) {
            return null;
        }

        return { ...parsed.data, cached: true };
    }

    remember(conversation: XConversation, replies: number, now: number): void {
        this.db.transaction(() => {
            this.db.query("DELETE FROM answer WHERE read_at < ?").run(now - KEEP_POSTS_MS);
            this.saveAnswer({
                id: conversation.post.id,
                asked_replies: replies,
                read_at: now,
                body: SafeJSON.stringify(conversation),
            });
        })();
    }

    private saveAnswer(row: AnswerRow): void {
        this.db
            .query("INSERT OR REPLACE INTO answer (id, asked_replies, read_at, body) VALUES (?, ?, ?, ?)")
            .run(row.id, row.asked_replies, row.read_at, row.body);
    }

    memo(key: string, now: number): string | null {
        const row = this.db
            .query<{ value: string }, [string, number]>("SELECT value FROM memo WHERE key = ? AND until > ?")
            .get(key, now);
        return row?.value ?? null;
    }

    setMemo(key: string, value: string, until: number): void {
        this.db.query("INSERT OR REPLACE INTO memo (key, value, until) VALUES (?, ?, ?)").run(key, value, until);
    }

    dropMemo(key: string): void {
        this.db.query("DELETE FROM memo WHERE key = ?").run(key);
    }
}

/** The store for a command that only looks: null when no read ever made one, so looking creates no file. */
export function existingXStore(path = xStorePath()): XStore | null {
    return existsSync(path) ? new XStore(path) : null;
}
