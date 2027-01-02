---
paths:
  - "src/power/**"
  - "src/utils/power/**"
  - "src/utils/system/load.ts"
  - "src/*/power.ts"
---

# tools power

The decisions and what was rejected: `docs/adr/0188-a-power-fact-is-defined-once.md`. Use: `src/power/README.md`. Words:
`GLOSSARY.md`, "Power rules".

- **A fact about the Mac is one file** in `src/utils/power/detectors/` and one row in `DETECTORS` (`signals.ts`). The file
  says how to read it, how the status shows it, and the words of `--assume` that make it up. No other module reads the
  battery, the lid, the heat or the load to decide something: a tool with its own limit takes the number from the same reader
  (`readLoad`, `readBatterySignal`, `readThermalSignal`, `readDeskPresence`) and keeps its limit.
- **A condition is one file** in `conditions/` and one row in `CONDITIONS`. Its test row in `conditions.test.ts` does not
  compile until somebody writes when it holds and what it says.
- **The key of a condition is on disk** (`power.presets.*.holdWhen` in the config). Never rename one without a migration,
  and never change what an existing one compares.
- **Never add a built-in preset with a name that a person could have taken**: a built-in name cannot be redefined, so a
  config with a preset of that name would lose it.
- **Background work gets its name in `src/<tool>/power.ts`** with `definePowerGate`, and a row in
  `src/power/lib/gates.ts`. The title says what it is for a person ("Published notes", never "share sync"), the
  sentence what it does for them. That file imports nothing else: the daemon and every `tools power` load it.
- **`decide()` is pure.** What acts on an answer (`enforceGate`, `runGated`, the daemon's tick) writes the log through
  `noteAnswers` and `noteHold`; what only asks (`evaluateGate`, `check`, `explain`, the status) writes nothing.
- **"Waits" in the log and "would not start now" in `tools power` are two answers.** `tickAnswers` counts somebody at the Mac
  only for a task that is due or that the daemon holds, and for a job that waits. The status asks for every gate. Keep the
  two words apart in every text.
- **A Mac that does not answer holds nothing**, and that answer frees nobody in the log.
- **`tools macos battery gate` keeps its exit codes** (0, 75, 2): scripts outside this repository read them.
- The load is a 1, 5 or 15 minute mean for each core (`readLoad`). Name the window and the unit where you compare it.
- After a change of a detector, a condition or `decide`, compare all verdicts before and after on made-up Macs; the unit
  tests hold one Mac on each side of a limit.
