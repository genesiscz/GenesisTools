/** The owner's side of the integrations: which are on, what each may read, and where its items go. */
import { formatLocalDate } from "@genesiscz/utils/date";
import { SafeJSON } from "@genesiscz/utils/json";
import { type JsonDocument, jsonDocument } from "@genesiscz/utils/storage/locked-document";
import { genesisToolsDir } from "@genesiscz/utils/storage/root";
import { z } from "zod";

/** How far back a new scope is read. */
export const BACKFILL_DAYS = 14;

/** One section. Off until a person turns it on and names a project. */
export const integrationConfigSchema = z.strictObject({
    enabled: z.boolean().default(false),
    /** The local project for everything that has no better one. */
    project: z.string().min(1),
    /** The first day that is read. */
    from: z.iso.date(),
    /** Scope of the source to work project: `{ "shop-web": { "project": "Shop", "from": "2027-01-02" } }`. */
    scopes: z.record(z.string(), z.strictObject({ project: z.string().min(1), from: z.iso.date() })).default({}),
    settings: z.record(z.string(), z.unknown()).default({}),
    /** One level for each outside action. An action with no key asks. */
    approvals: z.record(z.string(), z.enum(["allow", "ask", "off"])).default({}),
});
export type IntegrationConfig = z.output<typeof integrationConfigSchema>;

/**
 * The part of a section that decides what a read finds. The state row keeps it beside the cursor. When it differs, the
 * next run starts without a cursor, so nothing that an older setting passed over stays out, also after an edit of the
 * file by hand. The origin keys make the second read harmless.
 */
export function readWith({ scopes, settings, from }: IntegrationConfig): string {
    const sorted = (value: object) => Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1));
    const text = SafeJSON.stringify([sorted(scopes), sorted(settings), from], { strict: true });
    return new Bun.CryptoHasher("sha256").update(text).digest("hex").slice(0, 16);
}

/**
 * ~/.genesis-tools/work/integrations.json, a file of its own: the next config write of an older build (a worktree)
 * deletes a key of work/config.json that it does not know. Loose, so this build keeps what a newer one wrote. A section
 * is parsed alone, so one mistake turns off one integration.
 */
const integrationsFileSchema = z.looseObject({
    version: z.literal(1),
    integrations: z.record(z.string(), z.unknown()).default({}),
});
export type IntegrationsFile = z.output<typeof integrationsFileSchema>;

export function integrationsPath(): string {
    return genesisToolsDir("work", "integrations.json");
}

export function integrationsDocument(path = integrationsPath()): JsonDocument<IntegrationsFile> {
    return jsonDocument<IntegrationsFile>({
        path,
        empty: () => ({ version: 1, integrations: {} }),
        decode: (raw) => integrationsFileSchema.parse(raw),
        onUnreadable: "refuse",
        strictJson: true,
    });
}

export interface ReadConfig {
    config: IntegrationConfig | null;
    /** The section does not parse, in words. It then reads as off. */
    problem: string | null;
}

/** config is null when nobody set it up, or when the problem says what does not fit. */
export function configOf(file: IntegrationsFile, id: string): ReadConfig {
    const section = Object.hasOwn(file.integrations, id) ? file.integrations[id] : undefined;

    if (section === undefined) {
        return { config: null, problem: null };
    }

    const parsed = integrationConfigSchema.safeParse(section);
    return parsed.success
        ? { config: parsed.data, problem: null }
        : { config: null, problem: z.prettifyError(parsed.error) };
}

export interface IntegrationChange {
    enabled?: boolean;
    project?: string;
    /** The whole map from a scope to a work project; a scope that is not in it is not read any more. */
    scopes?: Readonly<Record<string, string>>;
    /** Laid over the settings that are there. */
    settings?: Readonly<Record<string, unknown>>;
}

/**
 * A section after the owner changed it; null when no project is named. A new scope starts `BACKFILL_DAYS` back, and it keeps
 * that day, so a Mac that was off for three weeks loses nothing. When the integration is turned on again, no first day is
 * older than that either, or the whole pause would be filed at once.
 */
export function withChange(
    current: IntegrationConfig | null,
    change: IntegrationChange,
    now: Date
): IntegrationConfig | null {
    const project = change.project ?? current?.project;

    if (project === undefined) {
        return null;
    }

    const day = formatLocalDate(new Date(now.getFullYear(), now.getMonth(), now.getDate() - BACKFILL_DAYS));
    const enabled = change.enabled ?? current?.enabled ?? false;
    const turnedOn = enabled && current?.enabled !== true;
    const firstDay = (held: string | undefined) => (held === undefined || (turnedOn && held < day) ? day : held);
    const kept = current?.scopes ?? {};
    const named =
        change.scopes ?? Object.fromEntries(Object.entries(kept).map(([scope, held]) => [scope, held.project]));

    return {
        enabled,
        project,
        from: firstDay(current?.from),
        scopes: Object.fromEntries(
            Object.entries(named).map(([scope, target]) => [
                scope,
                { project: target, from: firstDay(Object.hasOwn(kept, scope) ? kept[scope].from : undefined) },
            ])
        ),
        settings: { ...current?.settings, ...change.settings },
        approvals: current?.approvals ?? {},
    };
}
