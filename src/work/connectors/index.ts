/**
 * The connector table. A new connector is one folder beside these and one row here; the library reaches the table
 * through the `ConnectorPort`, and each project turns a connector on in its `connectors.<id>` config section.
 */

import type { Database } from "bun:sqlite";
import { hostname } from "node:os";
import { secrets } from "@genesiscz/utils/security";
import { isSecureRef } from "@genesiscz/utils/security/SecureRef";
import { connectorConfigOf } from "@genesiscz/utils/work/connectors/config";
import type { SyncDeps } from "@genesiscz/utils/work/connectors/sync";
import {
    type Connector,
    type ConnectorContext,
    type ConnectorShown,
    type ConnectorWay,
    type OutsideFacts,
    pairingLinkFor,
} from "@genesiscz/utils/work/connectors/types";
import { CANNOT, type Capability, MAC_HOST_FACTS } from "@genesiscz/utils/work/hosting/needs";
import { type ConnectorAsk, type ConnectorPort, PortRefusal } from "@genesiscz/utils/work/ports";
import {
    type LoadProjectRules,
    loadRulesForItems,
    type ProjectLocation,
    readWorkConfig,
    setWorkConfigValue,
    workConfigPath,
} from "@genesiscz/utils/work/rules/load";
import { type RuleLayerInput, resolveWorkRules } from "@genesiscz/utils/work/rules/resolve";
import { itemsChangedAfter, selectItem, selectPairings } from "@genesiscz/utils/work/store/rows";
import { remindersConnector } from "./reminders";
import { trackerConnector } from "./tracker";

export const CONNECTORS: Readonly<Record<string, Connector<unknown>>> = {
    reminders: remindersConnector,
    tracker: trackerConnector,
};

/** The connectors a host can run: each one whose needs the host has. */
export function connectorsFor(has: ReadonlySet<Capability>): Readonly<Record<string, Connector<unknown>>> {
    return Object.fromEntries(
        Object.entries(CONNECTORS).filter(([, connector]) => connector.needs.every((need) => has.has(need)))
    );
}

function refuse(code: string, message: string, field?: string): never {
    throw new PortRefusal({ code, message, ...(field !== undefined ? { field } : {}) });
}

/** The capability of the list that the host lacks, with the refusal a caller sees. */
function lacking(needs: readonly Capability[], has: ReadonlySet<Capability>, what: string): void {
    const missing = needs.find((need) => !has.has(need));

    if (missing !== undefined) {
        refuse("NO_CAPABILITY", `${what} needs ${missing}. ${CANNOT[missing]}`);
    }
}

/** Every vault path the settings point at, at any depth. */
function securePaths(value: unknown, into: Set<string> = new Set()): Set<string> {
    if (isSecureRef(value)) {
        into.add(value.path);
    } else if (Array.isArray(value)) {
        for (const entry of value) {
            securePaths(entry, into);
        }
    } else if (value !== null && typeof value === "object") {
        for (const entry of Object.values(value)) {
            securePaths(entry, into);
        }
    }

    return into;
}

/** The settings as a client may see them: a secure reference says only whether the vault holds it. */
function masked(value: unknown, saved: ReadonlySet<string>): unknown {
    if (isSecureRef(value)) {
        return { type: "secure", saved: saved.has(value.path) };
    }

    if (Array.isArray(value)) {
        return value.map((entry) => masked(entry, saved));
    }

    if (value !== null && typeof value === "object") {
        return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, masked(entry, saved)]));
    }

    return value;
}

/** The paths the vault holds, asked with `has` (no key, no value). A section without a reference opens no vault. */
async function savedOf(settings: unknown): Promise<Set<string>> {
    const paths = [...securePaths(settings)];

    if (paths.length === 0) {
        return new Set();
    }

    const vault = await secrets();
    const held = await Promise.all(paths.map(async (path) => ((await vault.has(path)) ? [path] : [])));
    return new Set(held.flat());
}

function settingsPath(project: string, connector: string, key: string): string {
    return `projects.${project}.rules.connectors.${connector}.${key}`;
}

interface Loaded {
    connector: Connector<unknown>;
    enabled: boolean;
    /** False when no layer names the connector, or a section does not fit; problem says which. */
    configured: boolean;
    problem: string;
    ctx: ConnectorContext;
    saved: Set<string>;
    layers: readonly RuleLayerInput[];
}

export interface ConnectorPortOptions {
    /** The capabilities of the host that runs the store. Default: a Mac. */
    has?: ReadonlySet<Capability>;
    /** The machine file; tests give a temporary one. */
    configPath?: string;
    now?: () => string;
}

export function connectorPort(
    db: Database,
    loadRules: LoadProjectRules,
    options: ConnectorPortOptions = {}
): ConnectorPort {
    const has = options.has ?? MAC_HOST_FACTS.has;
    const configPath = options.configPath ?? workConfigPath();
    const now = options.now ?? (() => new Date().toISOString());
    const table = connectorsFor(has);

    const connectorOf = (id: string): Connector<unknown> => {
        if (Object.hasOwn(table, id)) {
            return table[id];
        }

        if (Object.hasOwn(CONNECTORS, id)) {
            lacking(CONNECTORS[id].needs, has, `The connector ${id}`);
        }

        return refuse(
            "NO_CONNECTOR",
            `No connector is named ${id}. The connectors: ${Object.keys(table).join(", ")}.`,
            "connector"
        );
    };

    /**
     * The layers of a project with the machine file read now: the session's loader keeps what it read first, and a
     * `use` or a deposit of this process changes the machine file after that.
     */
    const layersOf = async (location: ProjectLocation): Promise<RuleLayerInput[]> => {
        const loaded = await loadRules(location);
        const machine = readWorkConfig(configPath).value;
        const global = machine.global?.rules;
        const own = machine.projects?.[location.project]?.rules;
        return [
            ...(global !== undefined ? [{ layer: "config.global" as const, rules: global }] : []),
            ...loaded.rules.layers.filter(({ layer }) => layer === "config.repo"),
            ...(own !== undefined ? [{ layer: "config.project" as const, rules: own }] : []),
        ];
    };

    /** `planned` are layers read after the saved ones: what a write of this call would add, checked before it runs. */
    const load = async (
        { connector: id, project }: ConnectorAsk,
        planned: readonly RuleLayerInput[] = []
    ): Promise<Loaded> => {
        const connector = connectorOf(id);
        const layers = [...(await layersOf({ project })), ...planned];
        const { config, problems } = connectorConfigOf(layers, id);
        const settings = config?.settings ?? {};
        return {
            connector,
            enabled: config?.enabled ?? false,
            configured: config !== null,
            problem:
                problems.length > 0 ? problems.join(" ") : `The project ${project} has no connectors.${id} section.`,
            ctx: { settings, project, machinePrefix: readWorkConfig(configPath).value.machine?.prefix ?? "" },
            saved: await savedOf(settings),
            layers,
        };
    };

    const waysOf = (loaded: Loaded): ConnectorWay[] =>
        loaded.connector.ways?.({ ...loaded.ctx, has, saved: (path) => loaded.saved.has(path) }) ?? [];

    /** Refuses as `use` does when the host lacks what the way in use needs, before anything opens that way. */
    const wayRunsHere = (connector: Connector<unknown>, ways: readonly ConnectorWay[]): void => {
        const way = ways.find(({ inUse }) => inUse);

        if (way !== undefined) {
            lacking(way.needs, has, `The way ${way.id} of ${connector.id}`);
        }
    };

    const show = async (ask: ConnectorAsk): Promise<ConnectorShown> => {
        const loaded = await load(ask);
        const status = loaded.configured ? (await loaded.connector.status(loaded.ctx)).detail : loaded.problem;
        const settings = masked(loaded.ctx.settings, loaded.saved);
        return {
            enabled: loaded.enabled,
            status,
            ways: waysOf(loaded),
            settings:
                settings !== null && typeof settings === "object" ? Object.fromEntries(Object.entries(settings)) : {},
        };
    };

    let wroteMachineFile = false;

    const write = async (key: string, value: unknown): Promise<void> => {
        const result = await setWorkConfigValue({ path: key, value, configPath });

        if (!result.ok) {
            refuse("CONFIG_REFUSED", result.problem);
        }

        wroteMachineFile = true;
    };

    return {
        syncDeps(): SyncDeps {
            const machine = readWorkConfig(configPath).value.machine?.prefix ?? "";
            return {
                db,
                connectors: table,
                // A sync after a `use` of this session must see it, and the session's loader keeps what it read first.
                loadRules: async (location) => {
                    const loaded = await loadRules(location);
                    return wroteMachineFile ? { ...loaded, rules: resolveWorkRules(await layersOf(location)) } : loaded;
                },
                machinePrefix: machine,
                now,
                owner: `${hostname()}:${process.pid}`,
            };
        },

        show,

        async check(ask) {
            const loaded = await load(ask);

            if (!loaded.configured) {
                return refuse("NOT_CONFIGURED", loaded.problem, "project");
            }

            wayRunsHere(loaded.connector, waysOf(loaded));
            const status = await loaded.connector.status(loaded.ctx);

            if (!status.ok) {
                return refuse("BAD_SETTINGS", status.detail);
            }

            const reached = await loaded.connector.reach?.(loaded.ctx);

            if (reached !== undefined && !reached.ok) {
                return refuse("NOT_REACHED", `${status.detail}: ${reached.detail}`);
            }

            return {
                way: waysOf(loaded).find((way) => way.inUse)?.id ?? loaded.connector.id,
                enabled: loaded.enabled,
                status: status.detail,
                ...(reached !== undefined ? { reached: reached.detail } : {}),
            };
        },

        async use(ask) {
            // The machine file is addressed by a dotted path, so a project with a dot in its name has no path there.
            if (ask.project.includes(".")) {
                return refuse(
                    "BAD_PROJECT",
                    `The project name ${ask.project} has a dot; write its connector section by hand.`,
                    "project"
                );
            }

            const loaded = await load(ask);
            let transport: string | undefined;

            if (ask.way !== undefined) {
                const ways = waysOf(loaded);
                const way = ways.find(({ id }) => id === ask.way);

                if (way === undefined) {
                    return refuse(
                        "NO_WAY",
                        ways.length === 0
                            ? `The connector ${ask.connector} has one way only.`
                            : `The connector ${ask.connector} has no way ${ask.way}. Its ways: ${ways.map(({ id }) => id).join(", ")}.`,
                        "way"
                    );
                }

                lacking(way.needs, has, `The way ${way.id} of ${ask.connector}`);

                if (!way.ready) {
                    // A way that keeps a secret in the vault and is not ready lacks its token: it enters by a deposit.
                    return way.needs.includes("vault")
                        ? refuse(
                              "NO_TOKEN",
                              `The way ${way.id} of ${ask.connector} has no saved token for ${ask.project}; deposit one first.`,
                              "way"
                          )
                        : refuse(
                              "NOT_READY",
                              `The way ${way.id} of ${ask.connector} is not ready: ${way.detail ?? "its settings are missing"}.`,
                              "way"
                          );
                }

                transport = way.id;
            }

            if (ask.enabled === true) {
                // A connector turned on with settings that do not fit fails every sync pass, so it stays off. The
                // check reads the settings as the transport write would leave them, so a refusal writes nothing.
                const settled =
                    transport === undefined
                        ? loaded
                        : await load(ask, [
                              {
                                  layer: "config.project",
                                  rules: { connectors: { [ask.connector]: { settings: { transport } } } },
                              },
                          ]);
                const status = settled.configured ? await settled.connector.status(settled.ctx) : null;

                if (status === null || !status.ok) {
                    return refuse("BAD_SETTINGS", status?.detail ?? settled.problem, "enabled");
                }

                // Settings that fit are not enough: a way this host cannot run fails every pass too.
                wayRunsHere(settled.connector, waysOf(settled));
            }

            if (transport !== undefined) {
                await write(settingsPath(ask.project, ask.connector, "settings.transport"), transport);
            }

            if (ask.enabled !== undefined) {
                await write(settingsPath(ask.project, ask.connector, "enabled"), ask.enabled);
            }

            return show(ask);
        },

        async outside(ref) {
            const item = selectItem(db, ref);

            if (item === null) {
                return refuse("NOT_FOUND", `No item ${ref}.`, "ref");
            }

            const layers = await layersOf({ project: item.project });
            const facts: OutsideFacts[] = [];

            for (const pairing of selectPairings(db, { item: item.id })) {
                const base = { connector: pairing.connector, remoteKey: pairing.remoteKey };
                const found = Object.hasOwn(table, pairing.connector) ? table[pairing.connector] : undefined;
                const { config, problems } = connectorConfigOf(layers, pairing.connector);
                const url =
                    config?.linkTemplate !== undefined
                        ? (pairingLinkFor(config.linkTemplate, { key: pairing.remoteKey, settings: config.settings }) ??
                          undefined)
                        : undefined;
                const row = { ...base, ...(url !== undefined ? { url } : {}), fetchedTs: now() };

                if (found === undefined) {
                    facts.push({
                        ...row,
                        remote: null,
                        problem: `This store cannot run the connector ${pairing.connector}.`,
                    });
                    continue;
                }

                if (config === null) {
                    facts.push({
                        ...row,
                        remote: null,
                        problem:
                            problems.join(" ") ||
                            `The project ${item.project} has no connectors.${pairing.connector} section.`,
                    });
                    continue;
                }

                if (!found.can.pull) {
                    facts.push({ ...row, remote: null, problem: `The connector ${found.id} reads nothing back.` });
                    continue;
                }

                const ctx: ConnectorContext = {
                    settings: config.settings,
                    project: item.project,
                    machinePrefix: readWorkConfig(configPath).value.machine?.prefix ?? "",
                };

                try {
                    // Only the way's needs are read here, so no vault path counts as saved.
                    wayRunsHere(found, found.ways?.({ ...ctx, has, saved: () => false }) ?? []);
                    const remotes = await found.pull({ remoteKeys: [pairing.remoteKey] }, ctx);
                    facts.push({
                        ...row,
                        remote: remotes.find(({ remoteKey }) => remoteKey === pairing.remoteKey) ?? remotes[0] ?? null,
                    });
                } catch (error) {
                    facts.push({
                        ...row,
                        remote: null,
                        problem: error instanceof Error ? error.message : String(error),
                    });
                }
            }

            return facts;
        },
    };
}

/** True when a project's layers turn on at least one connector of the table: then a write starts a detached sync. */
export function connectorsEnabled(layers: readonly RuleLayerInput[]): boolean {
    return Object.keys(CONNECTORS).some((id) => connectorConfigOf(layers, id).config?.enabled === true);
}

/** A write to another project's item can start a sync even when the caller has every connector turned off. */
export async function syncNeededAfter({
    db,
    seq,
    loadRules,
}: {
    db: Database;
    seq: number;
    loadRules: LoadProjectRules;
}): Promise<boolean> {
    const changed = itemsChangedAfter(db, seq).map((item) => ({ item }));
    const projects = await loadRulesForItems(changed, loadRules);
    return Array.from(projects.values()).some(({ loaded }) => connectorsEnabled(loaded.rules.layers));
}
