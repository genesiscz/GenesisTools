import { falls } from "./falls";
import { heads } from "./heads";
import { larynxSet } from "./larynx";
import { laughSet } from "./laughs";
import { sentenceSet } from "./sentences";
import type { ProofSet } from "./types";
import { voices } from "./voices";

/** From the quickest to the slowest. */
export const PROOF_SETS: readonly ProofSet[] = [sentenceSet, laughSet, falls, heads, larynxSet, voices];
