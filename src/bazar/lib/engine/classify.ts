import type { AnyProfile, Classifier, ReclassifyCause } from "@app/bazar/lib/engine/types";
import type { ClassifierInput } from "@app/bazar/lib/profiles/types";
import { getClassification, getEffectiveClass, upsertClassification } from "@app/bazar/lib/store/classifications";
import { immediate, type Sql } from "@app/bazar/lib/store/db";
import { insertEvent } from "@app/bazar/lib/store/events";
import { getListingsByIds, rowAttributes, rowPrice } from "@app/bazar/lib/store/listings";
import type { ListingRow } from "@app/bazar/lib/store/schema";

export function classifierInput(row: ListingRow): ClassifierInput {
    return {
        title: row.title,
        description: row.description,
        descriptionComplete: row.description_complete === 1,
        attributes: rowAttributes(row),
        price: rowPrice(row),
    };
}

/** The profile with the config's bands over its own defaults. */
export function profileWithBands(
    profile: AnyProfile,
    bands: Record<string, { minCzk: number; maxCzk: number }> | undefined
): AnyProfile {
    if (!bands) {
        return profile;
    }

    return { ...profile, bands: { ...profile.bands, ...bands } };
}

export interface ClassifyStats {
    classified: number;
    reclassified: number;
}

/**
 * Runs the ladder on each listing and stores its answer. When the effective class (verdict first) of a listing that
 * already had one changes, a reclassified event is written with its cause and the class at that time.
 */
export function classifyListings(input: {
    sql: Sql;
    profileId: string;
    profile: AnyProfile;
    classify: Classifier;
    listingIds: readonly number[];
    causeOf: (listingId: number) => ReclassifyCause;
    runId: number;
    at: string;
}): ClassifyStats {
    const { sql, profileId } = input;
    const stats: ClassifyStats = { classified: 0, reclassified: 0 };
    const rows = getListingsByIds(sql, [...new Set(input.listingIds)]);

    immediate(sql, () => {
        for (const row of rows) {
            const before = getClassification(sql, row.id, profileId) ? getEffectiveClass(sql, row.id, profileId) : null;
            const result = input.classify(input.profile, classifierInput(row));
            upsertClassification(sql, { listingId: row.id, profile: profileId, result, at: input.at });
            stats.classified++;
            const after = getEffectiveClass(sql, row.id, profileId);

            if (before && after && before.class !== after.class) {
                const id = insertEvent(sql, {
                    runId: input.runId,
                    at: input.at,
                    listingId: row.id,
                    kind: "reclassified",
                    profile: profileId,
                    old: { class: before.class, decidedBy: before.decided_by },
                    new: { class: after.class, decidedBy: after.decided_by, cause: input.causeOf(row.id) },
                    classAtEvent: after.class,
                });
                stats.reclassified += id === null ? 0 : 1;
            }
        }
    });

    return stats;
}
