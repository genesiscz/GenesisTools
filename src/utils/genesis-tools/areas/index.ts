import type { Area, GenesisToolsAreas } from "@genesiscz/utils/genesis-tools/actions/registry";
import { aiUse } from "./ai-use";
import { app } from "./app";
import { brain } from "./brain";
import { permissions } from "./permissions";
import { person } from "./person";
import { terminal } from "./terminal";
import { voices } from "./voices";
import { windows } from "./windows";
import { work } from "./work";

/** Every area, the one list. A new area is its file plus one entry here. */
export const AREAS = { app, windows, person, terminal, permissions, work, brain, aiUse, voices } satisfies Record<
    keyof GenesisToolsAreas,
    Area
>;
