import { SafeJSON } from "@genesiscz/utils/json";
import type { ChangeRow } from "./changes";
import { connectorConfigOf } from "./connectors/config";
import { DRIFT_NOTE_PREFIX, type PairingState, pairingLinkFor } from "./connectors/types";
import { loadWorkRules } from "./rules/load";
import type { RuleLayerInput } from "./rules/resolve";
import type { WorkContext } from "./service";
import type { PairingFace, PairingRow } from "./wire";

export interface RowPairings {
    pairings?: PairingRow[];
}

interface StoredRow {
    item: string;
    project: string;
    connector: string;
    remoteKey: string;
    state: PairingState;
    note: string | null;
}

/** What the config of one project says about the outside items of one connector: the tracker's name, and where one item is. */
interface ConnectorFace {
    enabled: boolean;
    displayName?: string;
    /** The web address of the outside item with this key; undefined when the config gives no `linkTemplate` for it. */
    urlOf(remoteKey: string): string | undefined;
}

/**
 * The name of the MCP server in a connector's settings: `mcp.server`, or the flat `server` of an older section. None
 * while the HTTP API is the way in use: the server's name would name a way the connector does not take.
 */
function serverNameOf(settings: unknown): string | undefined {
    if (settings === null || typeof settings !== "object") {
        return undefined;
    }

    if ("transport" in settings && settings.transport === "api") {
        return undefined;
    }

    if ("mcp" in settings && settings.mcp !== null && typeof settings.mcp === "object") {
        const { mcp } = settings;

        if ("server" in mcp && typeof mcp.server === "string") {
            return mcp.server;
        }
    }

    return "server" in settings && typeof settings.server === "string" ? settings.server : undefined;
}

export function connectorFace(layers: readonly RuleLayerInput[], connector: string): ConnectorFace {
    const config = connectorConfigOf(layers, connector).config;
    const settings = config?.settings;
    const template = config?.linkTemplate;
    const face: ConnectorFace = {
        enabled: config?.enabled === true,
        urlOf: (remoteKey) =>
            template === undefined ? undefined : (pairingLinkFor(template, { key: remoteKey, settings }) ?? undefined),
    };

    // The section's own name wins: the name of an MCP server is only a stand-in, and the API way has none.
    const displayName = config?.name ?? serverNameOf(settings);

    if (displayName !== undefined) {
        face.displayName = displayName;
    }

    return face;
}

/**
 * The face of a connector in a project. One call can name several projects with different names for the same
 * connector (an unfiltered triage, the changes feed), so the rules of each project are read once per call.
 */
function faceReader(ctx: WorkContext): (project: string, connector: string) => Promise<ConnectorFace> {
    const layersOf = new Map<string, Promise<readonly RuleLayerInput[]>>();
    const faces = new Map<string, ConnectorFace>();

    return async (project, connector) => {
        const key = `${project}\u0000${connector}`;
        const known = faces.get(key);
        if (known !== undefined) {
            return known;
        }

        let layers = layersOf.get(project);
        if (layers === undefined) {
            const current = project === ctx.project;
            layers =
                current && ctx.rules !== undefined
                    ? Promise.resolve(ctx.rules.layers)
                    : loadWorkRules({ project, repoRoot: current ? ctx.actor.repoRoot : null }).then(
                          (loaded) => loaded.rules.layers
                      );
            layersOf.set(project, layers);
        }

        const face = connectorFace(await layers, connector);
        faces.set(key, face);
        return face;
    };
}

function pairingRow({ connector, remoteKey, state, note }: StoredRow, face: ConnectorFace): PairingRow {
    const url = face.urlOf(remoteKey);
    const row: PairingRow = {
        connector,
        enabled: face.enabled,
        ...(face.displayName !== undefined ? { displayName: face.displayName } : {}),
        remoteKey,
        state,
        ...(url !== undefined ? { url } : {}),
    };

    if (note) {
        row.note = note;
    }

    if (state === "drift" && note?.startsWith(DRIFT_NOTE_PREFIX.local)) {
        row.driftDirection = "local";
    } else if (state === "drift" && note?.startsWith(DRIFT_NOTE_PREFIX.remote)) {
        row.driftDirection = "remote";
    }

    return row;
}

/** A tree may repeat a member. Read its pairings once, even when several containers hold it. */
export async function pairingsForRows(ctx: WorkContext, refs: string[]) {
    const byItem = new Map<string, PairingRow[]>();
    const rows = refs.length
        ? ctx.db
              .query<StoredRow, [string]>(
                  `SELECT p.item, i.project, p.connector, p.remote_key AS remoteKey, p.state,
                          json_extract(p.origin, '$.note') AS note
                   FROM pairings p JOIN items i ON i.id = p.item
                   WHERE p.item IN (SELECT value FROM json_each(?)) ORDER BY p.connector, p.item`
              )
              .all(SafeJSON.stringify([...new Set(refs)], { strict: true }))
        : [];
    const faceOf = faceReader(ctx);

    for (const row of rows) {
        const pairings = byItem.get(row.item) ?? [];
        pairings.push(pairingRow(row, await faceOf(row.project, row.connector)));
        byItem.set(row.item, pairings);
    }

    return <T extends { ref: string }>(row: T): T & RowPairings => {
        const pairings = byItem.get(row.ref);
        return { ...row, ...(pairings ? { pairings } : {}) };
    };
}

/** The connector and the key a `paired` change holds in its stored pairing. */
function pairedOf(data: unknown): Pick<PairingFace, "connector" | "remoteKey"> | null {
    if (data === null || typeof data !== "object" || !("pairing" in data)) {
        return null;
    }

    const pairing = data.pairing;
    if (pairing === null || typeof pairing !== "object" || !("connector" in pairing) || !("remoteKey" in pairing)) {
        return null;
    }

    return typeof pairing.connector === "string" && typeof pairing.remoteKey === "string"
        ? { connector: pairing.connector, remoteKey: pairing.remoteKey }
        : null;
}

/**
 * A `paired` change names an outside item by its connector and key only. Each such row of the feed gets the tracker's
 * name and the item's address as `pairing`, by the config of the change's project, so a feed line names and links the
 * item as the read of one item does.
 */
export async function pairingsForChanges(ctx: WorkContext, rows: readonly ChangeRow[]): Promise<ChangeRow[]> {
    const faceOf = faceReader(ctx);
    const out: ChangeRow[] = [];

    for (const row of rows) {
        const named = row.kind === "paired" ? pairedOf(row.data) : null;
        if (named === null) {
            out.push(row);
            continue;
        }

        const face = await faceOf(row.project, named.connector);
        const url = face.urlOf(named.remoteKey);
        out.push({
            ...row,
            pairing: {
                connector: named.connector,
                ...(face.displayName !== undefined ? { displayName: face.displayName } : {}),
                remoteKey: named.remoteKey,
                ...(url !== undefined ? { url } : {}),
            },
        });
    }

    return out;
}
