import { boxOfLies } from "./box-of-lies";
import { ownAnswers } from "./own";
import type { TruthSet } from "./types";

export const TRUTH_SETS: readonly TruthSet[] = [ownAnswers, boxOfLies];
