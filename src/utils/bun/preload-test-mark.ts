/**
 * Says that the test preload ran in this process. It has no import, and it is the first entry of `[test].preload`: the
 * env facade, which every later preload loads, ends a test process that does not carry this mark
 * (`src/utils/env/unprotected-test-run.ts`).
 */
Reflect.set(globalThis, Symbol.for("genesis-tools.test-preload"), true);
