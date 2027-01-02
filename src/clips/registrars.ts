import type { LazyRegistrar } from "@genesiscz/utils/cli/lazy-registrars";

/** One entry per `tools clips` command, in the order of the work: find, cut, scan, propose, check, publish. */
export const CLIPS_REGISTRARS: LazyRegistrar[] = [
    {
        names: ["find", "cut", "add", "keep", "skip"],
        load: async () => (await import("./commands/moments")).registerMomentCommands,
    },
    {
        names: ["prepare", "drafts", "pick", "prepare-daily", "prepare-load"],
        load: async () => (await import("./commands/prepare")).registerPrepareCommands,
    },
    {
        names: ["watch", "tick"],
        load: async () => (await import("./commands/watch")).registerWatchCommands,
    },
    {
        names: ["work", "stop", "stop-all", "go-on"],
        load: async () => (await import("./commands/work")).registerWorkCommands,
    },
    {
        names: ["chat"],
        load: async () => (await import("./commands/chat")).registerChatCommand,
    },
    {
        names: ["scan"],
        load: async () => (await import("./commands/scan")).registerScanCommand,
    },
    {
        names: ["point"],
        load: async () => (await import("./commands/point")).registerPointCommand,
    },
    {
        names: ["propose", "accept", "drop"],
        load: async () => (await import("./commands/proposals")).registerProposalCommands,
    },
    {
        names: ["captions", "styles"],
        load: async () => (await import("./commands/captions")).registerCaptionCommands,
    },
    {
        names: ["audience", "mixes", "rude", "export-for", "watched-by"],
        load: async () => (await import("./commands/audience")).registerAudienceCommands,
    },
    {
        names: ["export"],
        load: async () => (await import("./commands/export")).registerExportCommand,
    },
    {
        names: ["layout", "scenes"],
        load: async () => (await import("./commands/layout")).registerLayoutCommands,
    },
    {
        names: ["titles", "caption"],
        load: async () => (await import("./commands/titles")).registerTitleCommands,
    },
    {
        names: ["pair"],
        load: async () => (await import("./commands/pair")).registerPairCommand,
    },
    {
        names: ["effects"],
        load: async () => (await import("./commands/effects")).registerEffectsCommand,
    },
    {
        names: ["channels", "check", "publish", "views", "config"],
        load: async () => (await import("./commands/publishing")).registerPublishingCommands,
    },
    {
        names: ["post", "posts"],
        load: async () => (await import("./commands/post")).registerPostCommands,
    },
    {
        names: ["publishers"],
        load: async () => (await import("./commands/publishers")).registerPublisherCommands,
    },
    {
        names: ["studio"],
        load: async () => (await import("./commands/studio")).registerStudioCommand,
    },
    {
        names: ["compilation"],
        load: async () => (await import("./commands/compilation")).registerCompilationCommand,
    },
    {
        names: ["archive"],
        load: async () => (await import("./commands/archive")).registerArchiveCommand,
    },
    {
        names: ["open", "serve"],
        load: async () => (await import("./commands/open")).registerOpenCommands,
    },
    {
        names: ["activity"],
        load: async () => (await import("./commands/activity")).registerActivityCommand,
    },
    {
        names: ["words", "read"],
        load: async () => (await import("./commands/words")).registerWordCommands,
    },
    {
        names: ["measure"],
        load: async () => (await import("./commands/measure")).registerMeasureCommand,
    },
    {
        names: ["notes", "factcheck", "before"],
        load: async () => (await import("./commands/notes")).registerNoteCommands,
    },
    {
        names: ["browse"],
        load: async () => (await import("./commands/browse")).registerBrowseCommand,
    },
    {
        names: ["list"],
        load: async () => (await import("./commands/list")).registerListCommand,
    },
];
