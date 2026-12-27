/**
 * Names this process for a later crash report (process-mark.ts). In bunfig.toml's `preload` for a script that runs from
 * the checkout, and in `[test] preload`, where it runs once per test file, so a crashed worker names its file.
 * A tool that starts outside the checkout is marked by `watchToolRun`.
 */
import { markProcess } from "./process-mark";

markProcess();
