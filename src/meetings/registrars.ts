import type { LazyRegistrar } from "@genesiscz/utils/cli/lazy-registrars";
import { gatedPaths } from "./lib/engine-jobs/gate-table";

/**
 * One entry per `tools meetings` command file, in the order `--help` lists them. Registering all of them eagerly cost every
 * call about 320 ms of CPU, as much as `--help` (2026-11-06): `config show --json` loaded the recorder, the screen
 * boxes and the watcher too. A name missing here only falls back to loading every tree, never to a missing command.
 */
const TREES: LazyRegistrar[] = [
    { names: ["diff"], load: async () => (await import("./commands/compare")).registerComparisonCommands },
    { names: ["audio"], load: async () => (await import("./commands/audio")).registerAudioCommands },
    { names: ["acoustic"], load: async () => (await import("./commands/acoustic")).registerAcousticCommands },
    { names: ["seats"], load: async () => (await import("./commands/seats")).registerSeatsCommand },
    { names: ["voices", "voice"], load: async () => (await import("./commands/voices")).registerVoicesCommand },
    {
        names: [
            "new",
            "list",
            "ls",
            "show",
            "locate",
            "revisions",
            "set",
            "link",
            "merge",
            "join",
            "duplicate",
            "context",
        ],
        load: async () => (await import("./commands/meeting")).registerMeetingCommands,
    },
    {
        names: ["decide", "suggest", "rows", "items", "confirm", "reject", "reopen", "speakers", "transcript"],
        load: async () => (await import("./commands/items")).registerItemCommands,
    },
    { names: ["search"], load: async () => (await import("./commands/search")).registerSearchCommand },
    { names: ["mode"], load: async () => (await import("./commands/mode")).registerModeCommand },
    { names: ["models"], load: async () => (await import("./commands/models")).registerModelsCommand },
    { names: ["thresholds"], load: async () => (await import("./commands/thresholds")).registerThresholdsCommand },
    { names: ["journal"], load: async () => (await import("./commands/journal")).registerJournalCommand },
    { names: ["levels", "evidence"], load: async () => (await import("./commands/evidence")).registerEvidenceCommand },
    { names: ["pack"], load: async () => (await import("./commands/pack")).registerPackCommand },
    { names: ["schema"], load: async () => (await import("./commands/schema")).registerSchemaCommand },
    { names: ["look"], load: async () => (await import("./commands/look")).registerLookCommand },
    { names: ["attendance"], load: async () => (await import("./commands/attendance")).registerAttendanceCommand },
    { names: ["record", "screen"], load: async () => (await import("./commands/record")).registerRecordCommands },
    { names: ["call-window"], load: async () => (await import("./commands/call-window")).registerCallWindowCommand },
    { names: ["sources"], load: async () => (await import("./commands/sources")).registerSourcesCommand },
    { names: ["transcribe"], load: async () => (await import("./commands/transcribe")).registerTranscribeCommand },
    { names: ["screen-note"], load: async () => (await import("./commands/screen-note")).registerScreenNoteCommand },
    { names: ["ocr"], load: async () => (await import("./commands/ocr")).registerOcrCommand },
    { names: ["frames"], load: async () => (await import("./commands/frames")).registerFramesCommand },
    { names: ["play"], load: async () => (await import("./commands/play")).registerPlayCommand },
    { names: ["comments"], load: async () => (await import("./commands/comments")).registerCommentsCommand },
    { names: ["queue"], load: async () => (await import("./commands/queue")).registerQueueCommand },
    { names: ["listen"], load: async () => (await import("./commands/listen")).registerListenCommand },
    { names: ["watch", "autostart"], load: async () => (await import("./commands/watch")).registerWatchCommands },
    { names: ["projects"], load: async () => (await import("./commands/projects")).registerProjectsCommand },
    { names: ["people"], load: async () => (await import("./commands/people")).registerPeopleCommand },
    { names: ["assign"], load: async () => (await import("./commands/assign")).registerAssignCommands },
    { names: ["dictionary"], load: async () => (await import("./commands/dictionary")).registerDictionaryCommand },
    { names: ["summary"], load: async () => (await import("./commands/summary")).registerSummaryCommand },
    { names: ["finish", "polish"], load: async () => (await import("./commands/polish")).registerPolishCommands },
    {
        names: ["window", "overview", "export"],
        load: async () => (await import("./commands/views")).registerViewCommands,
    },
    { names: ["config"], load: async () => (await import("./commands/config")).registerConfigCommand },
    { names: ["word-timings"], load: async () => (await import("./commands/word-timings")).registerWordTimingCommands },
    { names: ["jobs"], load: async () => (await import("./commands/jobs")).registerJobsCommand },
    { names: ["serve"], load: async () => (await import("./commands/serve")).registerServeCommand },
];

/** Every tree with the engine's gate in front of its commands (`JOB_GATES`): the one place that wires it. */
export const MEETINGS_REGISTRARS: LazyRegistrar[] = TREES.map((tree) =>
    gatedPaths(tree.names).length === 0
        ? tree
        : {
              names: tree.names,
              load: async () => {
                  const [register, { gateCommands }] = await Promise.all([
                      tree.load(),
                      import("./lib/engine-jobs/gate"),
                  ]);
                  return (program) => {
                      register(program);
                      gateCommands(program, tree.names);
                  };
              },
          }
);
