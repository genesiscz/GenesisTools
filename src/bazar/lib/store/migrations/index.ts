import { migration001 } from "@app/bazar/lib/store/migrations/001-initial";
import { migration002 } from "@app/bazar/lib/store/migrations/002-requests";
import { migration003 } from "@app/bazar/lib/store/migrations/003-notification-digests";
import { migration004 } from "@app/bazar/lib/store/migrations/004-listing-title-folded";
import type { Migration } from "@genesiscz/utils/database/migrations";

export const BAZAR_MIGRATIONS: Migration[] = [migration001, migration002, migration003, migration004];
