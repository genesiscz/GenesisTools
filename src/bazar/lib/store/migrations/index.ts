import { migration001 } from "@app/bazar/lib/store/migrations/001-initial";
import { migration002 } from "@app/bazar/lib/store/migrations/002-requests";
import type { Migration } from "@genesiscz/utils/database/migrations";

export const BAZAR_MIGRATIONS: Migration[] = [migration001, migration002];
