/** The people of a store behind the `PeoplePort`: the rows of `people/store.ts`, and the devices a revoke ends. */
import type { Database } from "bun:sqlite";
import type { DeviceStore } from "@genesiscz/utils/device-pairing/device-store";
import { addPerson, listPeople, setPerson } from "@genesiscz/utils/work/people/store";
import type { PeoplePort } from "@genesiscz/utils/work/ports";

export function peoplePort(
    db: Database,
    deps: { devices: Pick<DeviceStore, "revokeSubject">; now?: () => string }
): PeoplePort {
    const now = deps.now ?? (() => new Date().toISOString());

    return {
        list: () => listPeople(db),
        add: (input) => addPerson(db, { ...input, now: now() }),
        async set(id, patch) {
            const result = setPerson(db, id, { ...patch, now: now() });

            // A revoked person keeps no device: the next request of any of them is refused at the entry.
            if (result !== null && !("refused" in result) && result.revokedTs !== null) {
                await deps.devices.revokeSubject(id);
            }

            return result;
        },
    };
}
