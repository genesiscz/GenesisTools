import AppKit
import GenesisKit
import SwiftUI
import XCTest
@testable import GenesisToolsMeetings

/// The engine's jobs, settings and model calls. The JSON texts follow src/meetings/lib/engine-jobs/job.ts,
/// lib/models/report-schema.ts and lib/models/call-log.ts; every person and meeting is invented.
enum EngineJSON {
    static func job(_ id: String = "job-1", meeting: String = "weekly-planning", state: String, extra: String = "",
                    done: Int = 0, step: String = "Not started yet", queuedAt: String = "2026-01-12T10:00:00.000Z") -> String {
        """
        {"id":"\(id)","kind":"guess","meeting":"\(meeting)","project":"orchard","trigger":"recording-end","state":"\(state)",
         "progress":{"done":\(done),"total":5,"step":"\(step)"},"queuedAt":"\(queuedAt)"\(extra.isEmpty ? "" : ",\(extra)")}
        """
    }

    static let waitingPower = job(state: "waiting", extra: #""waitsFor":{"code":"battery","text":"It waits until the Mac is on power."}"#)
    static let waitingRecording = job(state: "waiting",
                                      extra: #""waitsFor":{"code":"recording","text":"It waits until the running recording ends."}"#)
    static let running = job(state: "running", extra: #""startedAt":"2026-01-12T10:01:00.000Z""#, done: 1,
                             step: "Measuring the sound of the recording")
    static let done = job(state: "done", extra: """
    "startedAt":"2026-01-12T10:01:00.000Z","endedAt":"2026-01-12T10:04:00.000Z","calls":["20260112T100300-a1b2c3"],
    "result":{"guesses":9,"questions":2,"mode":"auto","words":"model",
              "notes":["No people are seated, so the names come from who may be in the call."]}
    """, done: 5, step: "Finished")
    static let failed = job(state: "failed", extra: """
    "startedAt":"2026-01-12T10:01:00.000Z","endedAt":"2026-01-12T10:02:00.000Z","error":"The sound file of the recording is missing."
    """, done: 1, step: "Measuring the sound of the recording")
    static let cancelled = job(state: "cancelled", extra: #""endedAt":"2026-01-12T10:02:00.000Z","error":"Cancelled by a person.""#)

    static let lines = """
    [{"n":1,"at":"2026-01-12T10:01:00.000Z","text":"The engine starts."},
     {"n":2,"at":"2026-01-12T10:01:00.400Z","text":"Step 1 of 5: Reading the transcript and the facts of the call."},
     {"n":3,"at":"2026-01-12T10:01:06.000Z","text":"Step 2 of 5: Measuring the sound of the recording."}]
    """

    static let callFacts = """
    "id":"20260112T100300-a1b2c3","at":"2026-01-12T10:03:00.000Z","task":"name-voices","meeting":"weekly-planning",
    "project":"orchard","job":"job-1","runs":"here","access":"subscriptions","log":"full",
    "account":{"id":"work","provider":"anthropic-sub","billing":"subscription"},"model":"claude-sonnet-5-6","sent":true,
    "voices":3,"people":2,"tokens":{"input":1200,"output":85,"cacheRead":300,"cacheWrite":0},"costUsd":0.0049,"ms":4210,
    "outcome":{"state":"ok","named":2,"dropped":1}
    """
    static let refusedCall = """
    {"id":"20260112T090000-d4e5f6","at":"2026-01-12T09:00:00.000Z","task":"name-voices","meeting":"weekly-planning","runs":"server",
     "access":"off","log":"off","sent":false,"voices":3,"people":2,
     "outcome":{"state":"refused","code":"no-server","text":"No server exists yet."}}
    """
    static let calls = "{\"meeting\":\"weekly-planning\",\"calls\":[{\(callFacts)},\(refusedCall)],\"unreadable\":[]}"
    static let call = """
    {\(callFacts),"texts":{"system":"You name the voices of a meeting. Answer with one JSON object.",
     "prompt":"People: Alice, Bob\\n\\nVoice A: Good morning, let us start with the plan.\\nVoice B: Thanks Alice, the orchard page is ready.\\nVoice A: Then we look at the open questions.",
     "answer":"{\\"A\\":\\"Alice\\",\\"B\\":\\"Bob\\"}"}}
    """

    static func jobsSettings(project: Bool = false) -> String {
        """
        {\(project ? #""project":"orchard","# : "")"settings":[
          {"key":"engine.afterRecording","title":"After a recording","description":"What the engine does by itself when a recording ends.",
           "value":"\(project ? "off" : "guess")","from":"\(project ? "project" : "default")","saved":{\(project ? #""project":"off""# : "")},"fallback":"guess",
           "choices":[{"id":"guess","title":"Make guesses",
                       "description":"It writes suggestions for speakers and misheard terms. It applies none of them."},
                      {"id":"off","title":"Do nothing","description":"The engine works on a meeting only when you ask for it."}]},
          {"key":"engine.onBattery","title":"On battery",
           "description":"Whether that work waits for the power adapter. Work you start yourself never waits.",
           "value":"wait","from":"default","saved":{},"fallback":"wait",
           "choices":[{"id":"wait","title":"Wait for power","description":"The work starts when the Mac is on the power adapter."},
                      {"id":"run","title":"Work on battery too","description":"The work starts at once and uses the battery."}]}]}
        """
    }

    static func modelsSettings(project: Bool = false) -> String {
        """
        {\(project ? #""project":"orchard","# : "")"settings":[
          {"key":"words.witness","title":"Names from the words","description":"What reads the transcript to name voices, beside the sound.",
           "value":"model","from":"global","saved":{"global":"model"},"fallback":"rules",
           "choices":[{"id":"off","title":"Off","description":"Names come from the sound and your answers only."},
                      {"id":"rules","title":"Rules",
                       "description":"Local rules read who is called by name and who answers. No model, nothing leaves this Mac."},
                      {"id":"model","title":"Rules, then a model",
                       "description":"The rules run first, and a model reads the transcript only for the voices they leave open."}]},
          {"key":"models.access","title":"Accounts a model may use","description":"Which of your AI accounts meetings may spend.",
           "value":"subscriptions","from":"default","saved":{},"fallback":"subscriptions",
           "choices":[{"id":"off","title":"Off","description":"No model call, on any account."},
                      {"id":"subscriptions","title":"Subscriptions only",
                       "description":"Only accounts you pay a flat plan for. An API key is never used."},
                      {"id":"all","title":"Subscriptions and API accounts",
                       "description":"Also an API account, but only the one you name as the account. Each call can cost money."}]},
          {"key":"models.name","title":"Model",
           "description":"A model id, such as claude-sonnet-5-6. Unset, the account's default model answers.","from":"default","saved":{}},
          {"key":"models.runs","title":"Where the model call runs","description":"On this Mac with your account, or on a server.",
           "value":"server","from":"global","saved":{"global":"server"},"fallback":"here",
           "choices":[{"id":"here","title":"On this Mac","description":"The call goes from this Mac to the provider, on your account."},
                      {"id":"server","title":"On a server",
                       "description":"A server gets only the text of the task and answers with voice ids and names. None exists yet."}]}]}
        """
    }

    static func decode<T: Decodable>(_ type: T.Type, _ text: String) throws -> T {
        try JSONDecoder().decode(type, from: Data(text.utf8))
    }
}

@MainActor
final class MeetingsEngineJobsTests: XCTestCase {
    private func job(_ text: String) throws -> EngineJob { try EngineJSON.decode(EngineJob.self, text) }

    private func window() throws -> MeetingsWindowModel {
        let suite = "engine-jobs-\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        addTeardownBlock { defaults.removePersistentDomain(forName: suite) }
        return MeetingsWindowModel(defaults: defaults, loadDetail: { _ in })
    }

    // MARK: Decoding

    func testEachStateSaysWhereTheRunStands() throws {
        XCTAssertEqual(try job(EngineJSON.waitingPower).sentence, "It waits until the Mac is on power.")
        let running = try job(EngineJSON.running)
        XCTAssertEqual(running.sentence, "Step 2 of 5: Measuring the sound of the recording")
        XCTAssertEqual(running.fraction, 0.2, accuracy: 0.001)
        XCTAssertTrue(running.isActive)
        let done = try job(EngineJSON.done)
        XCTAssertEqual(done.sentence, "9 new guesses, 2 new questions")
        XCTAssertEqual(done.notes, ["No people are seated, so the names come from who may be in the call."])
        XCTAssertFalse(done.isActive)
        XCTAssertEqual(try job(EngineJSON.failed).sentence, "The sound file of the recording is missing.")
        XCTAssertEqual(try job(EngineJSON.cancelled).sentence, "Cancelled by a person.")
    }

    func testAStateAndAReasonOfANewerServiceShowTheirText() throws {
        let paused = try job(EngineJSON.job(state: "paused", extra: #""waitsFor":{"code":"thermal","text":"It waits until the Mac is cooler."}"#))
        XCTAssertEqual(paused.phase, .other)
        XCTAssertTrue(paused.isActive)
        XCTAssertEqual(paused.sentence, "It waits until the Mac is cooler.")
        XCTAssertEqual(paused.headline, "Engine: paused")
        let archived = try job(EngineJSON.job(state: "archived", extra: #""endedAt":"2026-01-12T10:02:00.000Z""#, step: "Moved away"))
        XCTAssertFalse(archived.isActive)
        XCTAssertEqual(archived.sentence, "Moved away")
    }

    func testTheEventAndTheLogDecode() throws {
        let decode = try XCTUnwrap(MeetingsAPI.eventDecoders["job.changed"])
        let event = try decode(JSONSerialization.jsonObject(with: Data(EngineJSON.running.utf8)))
        XCTAssertEqual(event, .engineJob(try job(EngineJSON.running)))
        XCTAssertEqual(event.meeting, "weekly-planning")
        XCTAssertFalse(MeetingsWindowModel.changesOverview(event))
        XCTAssertTrue(MeetingsAPI.windowEvents.contains("job.changed"))
        let lines = try EngineJSON.decode([EngineJobLine].self, EngineJSON.lines)
        XCTAssertEqual(lines.map(\.n), [1, 2, 3])
        XCTAssertEqual(EngineLogModel.text(lines).split(separator: "\n").count, 3)
        XCTAssertNil(try MeetingsService.decode(MeetingsAPI.JobsCancel.Result.self, NSNull()))
    }

    func testAModelCallDecodesWithItsPriceAndItsTexts() throws {
        let answer = try EngineJSON.decode(MeetingsAPI.ModelsCalls.Result.self, EngineJSON.calls)
        let call = try XCTUnwrap(answer.calls.first)
        XCTAssertEqual(call.outcomeText, "2 names, 1 dropped")
        XCTAssertEqual(call.costText, "$0.0049 list price, paid by the subscription")
        XCTAssertEqual(call.tokens?.read, 1500)
        XCTAssertNil(call.texts)
        let refused = answer.calls[1]
        XCTAssertTrue(refused.isRefused)
        XCTAssertEqual(refused.outcomeText, "No server exists yet.")
        XCTAssertNil(refused.costText)
        XCTAssertEqual(try EngineJSON.decode(EngineModelCall.self, EngineJSON.call).texts?.answer, #"{"A":"Alice","B":"Bob"}"#)
    }

    func testAnUnknownOutcomeAndPlaceOfACallKeepTheirText() throws {
        let text = """
        {"id":"x","at":"2026-01-12T10:03:00.000Z","task":"summarise","meeting":"weekly-planning","runs":"phone","access":"some","log":"part",
         "sent":true,"voices":0,"people":0,"outcome":{"state":"postponed","text":"It waits for a quiet hour."}}
        """
        let call = try EngineJSON.decode(EngineModelCall.self, text)
        XCTAssertEqual(call.outcomeText, "It waits for a quiet hour.")
        XCTAssertEqual(call.runsText, "phone")
        let summary = text.replacingOccurrences(of: #""postponed","text":"It waits for a quiet hour.""#, with: #""ok","points":4,"dropped":1"#)
        XCTAssertEqual(try EngineJSON.decode(EngineModelCall.self, summary).outcomeText, "4 points, 1 dropped")
    }

    func testASettingOfANewerServiceDecodesWithItsUnknownValue() throws {
        let text = """
        {"settings":[{"key":"models.mood","title":"Mood","description":"A setting of a newer version.","value":"calm","from":"team",
          "unknown":"wild","saved":{"global":"wild"},"fallback":"calm","choices":[{"id":"calm","title":"Calm","description":"Calm."}]}]}
        """
        let report = try EngineJSON.decode(EngineSettingsReport.self, text)
        let row = try XCTUnwrap(report.settings.first)
        let model = settings(project: nil, jobs: EngineJSON.jobsSettings(), models: text)
        XCTAssertEqual(model.source(row), "The saved value \u{201C}wild\u{201D} is unknown to this version, so Calm runs.")
    }

    // MARK: The window's jobs

    func testTheStripShowsAResultUntilItIsClosedAndRemembersIt() throws {
        let window = try window()
        let jobs = window.jobs
        let done = try job(EngineJSON.done)
        jobs.show([done])
        XCTAssertEqual(jobs.strip(of: "weekly-planning", showsResult: true), done)
        XCTAssertNil(jobs.strip(of: "weekly-planning", showsResult: false))
        XCTAssertNil(jobs.strip(of: "other", showsResult: true))
        jobs.close(done)
        XCTAssertNil(jobs.strip(of: "weekly-planning", showsResult: true))
        let again = MeetingsWindowModel(defaults: window.defaults, loadDetail: { _ in })
        again.jobs.show([done])
        XCTAssertNil(again.jobs.strip(of: "weekly-planning", showsResult: true), "a closed result stays closed")
        let failed = try job(EngineJSON.failed.replacingOccurrences(of: "job-1", with: "job-2"))
        jobs.show([failed])
        XCTAssertEqual(jobs.strip(of: "weekly-planning", showsResult: false), failed, "a failure always shows")
    }

    func testTheToolbarItemStandsForWorkAndForAFailureNobodySaw() throws {
        let jobs = try window().jobs
        XCTAssertFalse(jobs.showsToolbarItem)
        jobs.show([try job(EngineJSON.done)])
        XCTAssertFalse(jobs.showsToolbarItem)
        jobs.receive(try job(EngineJSON.running))
        XCTAssertTrue(jobs.showsToolbarItem)
        XCTAssertEqual(jobs.activeMeetings, ["weekly-planning"])
        XCTAssertEqual(jobs.summary.words, "Engine works")
        jobs.receive(try job(EngineJSON.failed))
        XCTAssertEqual(jobs.summary, .init(active: 0, failed: 1, running: false))
        XCTAssertEqual(jobs.activeMeetings, [])
        jobs.isListOpen = true
        XCTAssertTrue(jobs.showsToolbarItem)
        jobs.isListOpen = false
        XCTAssertFalse(jobs.showsToolbarItem, "the list was read, so the failure is seen")
    }

    func testALaterRunOfAMeetingReplacesItsFailure() throws {
        let jobs = try window().jobs
        jobs.show([try job(EngineJSON.failed),
                   try job(EngineJSON.job("job-2", state: "done", extra: #""endedAt":"2026-01-12T11:04:00.000Z""#, queuedAt: "2026-01-12T11:00:00.000Z"))])
        XCTAssertTrue(jobs.summary.isEmpty)
        XCTAssertEqual(jobs.recent.map(\.id), ["job-2", "job-1"])
    }

    func testOnlyARunThatWritesBlocksACommand() throws {
        let window = try window()
        let jobs = window.jobs
        jobs.show([try job(EngineJSON.waitingPower)])
        XCTAssertNil(jobs.blocking("weekly-planning"))
        jobs.receive(try job(EngineJSON.running))
        XCTAssertNotNil(jobs.blocking("weekly-planning"))
        let detail = MeetingDetailModel(id: "weekly-planning", window: window)
        XCTAssertTrue(detail.engineBlocks())
        let notice = try XCTUnwrap(window.notices.notices.last)
        XCTAssertEqual(notice.text, EngineJobsModel.gateText)
        XCTAssertEqual(notice.actions.map(\.label), ["Show Progress"])
    }

    func testARefusalForARunningJobReadsAsAReasonWithoutTheCommand() throws {
        let window = try window()
        let refusal = MeetingsCLI.Failure(
            sentence: "The engine still works on this meeting. Follow it: tools meetings jobs follow job-1 Nothing was changed.", detail: "",
            code: "job-running", data: Data(#"{"code":"job-running","job":\#(EngineJSON.running)}"#.utf8))
        let notice = try XCTUnwrap(window.jobs.gateNotice(refusal, meeting: "weekly-planning"))
        XCTAssertFalse(notice.text.contains("tools"))
        XCTAssertEqual(notice.detail, "Step 2 of 5: Measuring the sound of the recording")
        XCTAssertNotNil(window.jobs.blocking("weekly-planning"), "the refusal's job is known from now on")
        XCTAssertNil(window.jobs.gateNotice(MeetingsCLI.Failure(sentence: "No.", detail: ""), meeting: "weekly-planning"))
    }

    func testTheMenuOffersARunOnlyWithoutAnActiveOne() throws {
        func labels(_ jobs: EngineJobsModel) -> [String] {
            MeetingDetailView.engineItems(jobs: jobs, meeting: "weekly-planning").compactMap { item in
                if case .action(let title, _, _, _, _, _, _) = item { return title }
                return nil
            }
        }
        let jobs = try window().jobs
        XCTAssertEqual(labels(jobs), ["Let the engine guess", "Engine log…"])
        jobs.show([try job(EngineJSON.waitingPower)])
        XCTAssertEqual(labels(jobs), ["Engine log…"])
    }

    // MARK: Against a service

    private func object(_ text: String) -> Any {
        (try? JSONSerialization.jsonObject(with: Data(text.utf8))) ?? NSNull()
    }

    private static let methods: Set<String> = ["jobs.list", "jobs.log", "jobs.start", "jobs.cancel", "models.calls", "models.call"]

    func testAnEventMovesTheStripAndTheOpenLogReadsOnlyTheNewLines() async throws {
        let fake = try FakeMeetingsService()
        fake.fixtureMethods = Self.methods
        var hello = try XCTUnwrap(fake.helloAnswer["result"] as? [String: Any])
        hello["methods"] = Array(Self.methods.union(hello["methods"] as? [String] ?? []))
        fake.helloAnswer = ["result": hello]
        fake.answers["subscribe"] = ["result": ["events": MeetingsAPI.windowEvents]]
        let lines = object(EngineJSON.lines) as? [[String: Any]] ?? []
        let running = object(EngineJSON.running), cancelled = object(EngineJSON.cancelled), calls = object(EngineJSON.calls)
        fake.fixtureReply = { [weak fake] method, params in
            switch method {
            case "jobs.list": return [running]
            case "jobs.cancel": return cancelled
            case "jobs.log":
                let after = (params as? [String: Any])?["after"] as? Int ?? 0
                let known = (fake?.count("jobs.log") ?? 0) > 1 ? 3 : 2
                return lines.filter { ($0["n"] as? Int ?? 0) > after && ($0["n"] as? Int ?? 0) <= known }
            default: return calls
            }
        }
        try await fake.withVoiceWindow { window in
            window.jobs.load()
            let listed = await waitUntil(5) { window.jobs.blocking("weekly-planning") != nil }
            XCTAssertTrue(listed)
            window.jobs.showLog(meeting: "weekly-planning")
            let log = try XCTUnwrap(window.jobs.openLog)
            let first = await waitUntil(5) { log.lines.value?.count == 2 && log.calls.value?.calls.count == 2 }
            XCTAssertTrue(first)

            window.windowVisible = false
            window.jobs.receive(try self.job(EngineJSON.running))
            XCTAssertEqual(fake.count("jobs.log"), 1, "nothing reads while the window is hidden")
            window.windowVisible = true
            let caughtUp = await waitUntil(5) { log.lines.value?.map(\.n) == [1, 2, 3] }
            XCTAssertTrue(caughtUp)
            let asked = fake.received.filter { $0["method"] as? String == "jobs.log" }.compactMap { ($0["params"] as? [String: Any])?["after"] as? Int }
            XCTAssertEqual(asked, [0, 2])

            window.jobs.cancel(try XCTUnwrap(window.jobs.newest(of: "weekly-planning")))
            let stopped = await waitUntil(5) { window.jobs.newest(of: "weekly-planning")?.phase == .cancelled }
            XCTAssertTrue(stopped)
        }
    }

    func testAServiceWithoutJobsShowsNothingOfThem() async throws {
        let fake = try FakeMeetingsService()
        fake.fixtureMethods = ["voices.list"]
        // The greeting of the fixture is the service of today: an older one names none of the queue methods.
        var hello = try XCTUnwrap(fake.helloAnswer["result"] as? [String: Any])
        let methods = try XCTUnwrap(hello["methods"] as? [String])
        hello["methods"] = methods.filter { !$0.hasPrefix("jobs.") }
        fake.helloAnswer = ["result": hello]
        try await fake.withVoiceWindow { window in
            window.jobs.load()
            let settled = await waitUntil(5) { !window.jobs.isSupported }
            XCTAssertTrue(settled)
            XCTAssertEqual(MeetingDetailView.engineItems(jobs: window.jobs, meeting: "weekly-planning").count, 0)
            XCTAssertNil(window.jobs.failure)
        }
    }

    // MARK: Settings

    private func settings(project: String?, jobs: String, models: String,
                          write: @escaping EngineSettingsModel.Write = { _, _ in throw CancellationError() }) -> EngineSettingsModel {
        EngineSettingsModel(project: project, read: { source, _ in
            try EngineJSON.decode(EngineSettingsReport.self, source == .jobs ? jobs : models)
        }, write: write)
    }

    func testARowSaysItsLevelAndWhatClearingItMeans() async throws {
        let global = settings(project: nil, jobs: EngineJSON.jobsSettings(), models: EngineJSON.modelsSettings())
        await global.load()
        XCTAssertTrue(global.isSettled)
        let battery = global.rows(.jobs)[1]
        XCTAssertNil(global.saved(battery))
        XCTAssertEqual(global.inheritTitle(battery), "Default (Wait for power)")
        XCTAssertEqual(global.source(battery), "The default: Wait for power.")
        let name = global.rows(.models)[2]
        XCTAssertNil(name.choices)
        XCTAssertEqual(global.inheritTitle(name), "Default")

        let project = settings(project: "orchard", jobs: EngineJSON.jobsSettings(project: true), models: EngineJSON.modelsSettings(project: true))
        await project.load()
        XCTAssertEqual(project.saved(project.rows(.jobs)[0]), "off")
        XCTAssertEqual(project.source(project.rows(.jobs)[0]), "Saved on this project.")
        let witness = project.rows(.models)[0]
        XCTAssertNil(project.saved(witness))
        XCTAssertEqual(project.inheritTitle(witness), "Same as every project (Rules, then a model)")
        XCTAssertEqual(project.source(witness), "From the setting for every project: Rules, then a model.")
    }

    func testASaveNamesItsLevelAndARefusalKeepsTheSavedValue() async throws {
        var written: [(EngineSettingsModel.Source, EngineSettingChange)] = []
        let model = settings(project: "orchard", jobs: EngineJSON.jobsSettings(project: true), models: EngineJSON.modelsSettings(project: true)) { source, change in
            written.append((source, change))
            if source == .models { throw MeetingsCLI.Failure(sentence: "This account is an API account.", detail: "") }
            return try EngineJSON.decode(EngineSettingsReport.self, EngineJSON.jobsSettings())
        }
        await model.load()
        await model.save(model.rows(.jobs)[0], nil, in: .jobs)
        XCTAssertEqual(written.last?.1, EngineSettingChange(key: "engine.afterRecording", value: nil, clear: true, project: "orchard"))
        XCTAssertNil(model.saved(model.rows(.jobs)[0]))
        let name = model.rows(.models)[2]
        await model.save(name, "claude-sonnet-5-6", in: .models)
        XCTAssertEqual(model.failures["models.name"]?.sentence, "This account is an API account.")
        XCTAssertNil(model.saved(name))
        XCTAssertEqual(EngineSettingsModel.setArgs(.models, .init(key: "models.name", value: "x", project: "orchard")),
                       ["models", "set", "models.name", "x", "--project", "orchard", "--json"])
        XCTAssertEqual(EngineSettingsModel.setArgs(.jobs, .init(key: "engine.onBattery", clear: true)),
                       ["jobs", "set", "engine.onBattery", "--clear", "--json"])
    }

    func testOnlyTheSwitchToApiAccountsAsksAboutMoney() throws {
        let rows = try EngineJSON.decode(EngineSettingsReport.self, EngineJSON.modelsSettings()).settings
        XCTAssertTrue(EngineSettingsModel.costsMoney(rows[1], "all"))
        XCTAssertFalse(EngineSettingsModel.costsMoney(rows[1], "subscriptions"))
        XCTAssertFalse(EngineSettingsModel.costsMoney(rows[1], nil))
        XCTAssertFalse(EngineSettingsModel.costsMoney(rows[0], "all"))
    }

    // MARK: Names nobody checked

    func testANameFromTheCallLabelIsUncheckedUntilSomebodySavesOne() {
        XCTAssertTrue(MeetingsWords.isUnchecked(origin: "platform", rename: nil))
        XCTAssertFalse(MeetingsWords.isUnchecked(origin: "platform", rename: "Alice"))
        XCTAssertFalse(MeetingsWords.isUnchecked(origin: "self", rename: nil))
        XCTAssertFalse(MeetingsWords.isUnchecked(origin: "unknown", rename: nil))
    }
}

// MARK: - Pictures

/// Off-screen pictures of every engine surface, in light and dark: `MEETINGS_UI_SNAPSHOTS=<folder>` writes them, and
/// without it the tests are skipped. No window comes on screen.
@MainActor
final class MeetingsEnginePictures: XCTestCase {
    private func folder() throws -> URL {
        guard let path = ProcessInfo.processInfo.environment["MEETINGS_UI_SNAPSHOTS"], !path.isEmpty else {
            throw XCTSkip("set MEETINGS_UI_SNAPSHOTS to write the pictures")
        }
        let folder = URL(fileURLWithPath: path)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        return folder
    }

    private func write(_ window: NSWindow, _ view: NSView, to file: URL) throws {
        window.orderInForSnapshot()
        defer {
            window.orderOut(nil)
            window.close()
        }
        for _ in 0..<4 { RunLoop.main.run(until: Date().addingTimeInterval(0.15)) }
        view.layoutSubtreeIfNeeded()
        let bitmap = try XCTUnwrap(view.bitmapImageRepForCachingDisplay(in: view.bounds))
        view.cacheDisplay(in: view.bounds, to: bitmap)
        try XCTUnwrap(bitmap.representation(using: .png, properties: [:])).write(to: file)
    }

    private func picture<V: View>(_ name: String, width: CGFloat, height: CGFloat? = nil, _ view: () -> V) throws {
        let folder = try folder()
        for scheme in [ColorScheme.light, .dark] {
            let content = view().frame(width: width).frame(height: height)
                .background(Color(nsColor: .windowBackgroundColor)).environment(\.colorScheme, scheme).meetingsLook()
            let host = NSHostingView(rootView: content)
            let size = NSSize(width: width, height: height ?? host.fittingSize.height)
            let panel = NSWindow(contentRect: NSRect(origin: .zero, size: size), styleMask: [.borderless], backing: .buffered, defer: false)
            panel.isReleasedWhenClosed = false
            panel.appearance = NSAppearance(named: scheme == .dark ? .darkAqua : .aqua)
            panel.contentView = host
            try write(panel, host, to: folder.appendingPathComponent("\(name)-\(scheme == .dark ? "dark" : "light").png"))
        }
    }

    private func job(_ text: String) throws -> EngineJob { try EngineJSON.decode(EngineJob.self, text) }

    func testStrips() throws {
        let states = [("waiting-power", EngineJSON.waitingPower), ("waiting-recording", EngineJSON.waitingRecording),
                      ("running", EngineJSON.running), ("done", EngineJSON.done), ("failed", EngineJSON.failed), ("cancelled", EngineJSON.cancelled)]
        for (name, text) in states {
            let job = try job(text)
            try picture("strip-\(name)", width: 760) { EngineJobStrip(job: job, actions: .init()) }
        }
        let running = try job(EngineJSON.running), failed = try job(EngineJSON.failed)
        try picture("strip-narrow", width: 438) {
            VStack(spacing: 0) {
                EngineJobStrip(job: running, actions: .init())
                EngineJobStrip(job: failed, actions: .init())
            }
        }
    }

    func testTheListOfRuns() throws {
        let active = [try job(EngineJSON.running), try job(EngineJSON.waitingRecording.replacingOccurrences(of: "job-1", with: "job-2"))]
        let recent = [try job(EngineJSON.done.replacingOccurrences(of: "job-1", with: "job-3")),
                      try job(EngineJSON.failed.replacingOccurrences(of: "job-1", with: "job-4")),
                      try job(EngineJSON.cancelled.replacingOccurrences(of: "job-1", with: "job-5"))]
        let titles = ["job-1": "Weekly planning", "job-2": "Orchard page review", "job-3": "Design sync", "job-4": "Release check", "job-5": "Budget call"]
        try picture("jobs-list", width: 400) {
            EngineJobsList(active: active, recent: recent, title: { titles[$0.id] ?? "" }, open: { _ in }, cancel: { _ in })
        }
        try picture("toolbar-labels", width: 220) {
            VStack(alignment: .leading, spacing: 8) {
                EngineJobsLabel(summary: .init(active: 2, failed: 0, running: true))
                EngineJobsLabel(summary: .init(active: 1, failed: 0, running: false))
                EngineJobsLabel(summary: .init(active: 0, failed: 1, running: false))
            }
            .padding(10)
        }
    }

    func testTheLogWithAnOpenCall() throws {
        let log = EngineLogModel(meeting: "weekly-planning", job: "job-1", service: nil)
        log.show(lines: try EngineJSON.decode([EngineJobLine].self, EngineJSON.lines),
                 calls: try EngineJSON.decode(MeetingsAPI.ModelsCalls.Result.self, EngineJSON.calls),
                 open: try EngineJSON.decode(EngineModelCall.self, EngineJSON.call))
        let runs = [try job(EngineJSON.running), try job(EngineJSON.failed.replacingOccurrences(of: "job-1", with: "job-0"))]
        try picture("log-open-call", width: 680, height: 560) {
            EngineLogSheet(log: log, runs: runs, meetingTitle: "Weekly planning", close: {})
        }
    }

    func testAGatedAction() throws {
        try picture("gated-run-rules", width: 340) { RunRulesPopover(cancel: {}, showProgress: {}, run: {}) }
    }

    func testAnUncheckedName() throws {
        let named = SpeakerStat(label: "Alice", origin: "platform", turns: 12, lines: 40, words: 420, spokenSec: 310, firstSec: 2, lastSec: 900)
        let own = SpeakerStat(label: "Bob", origin: "self", turns: 9, lines: 31, words: 300, spokenSec: 240, firstSec: 8, lastSec: 880)
        try picture("speaker-unchecked", width: 760) {
            VStack(alignment: .leading, spacing: 8) {
                SpeakerRow(speaker: named, rename: nil, hints: [], play: {}, commit: { _ in })
                SpeakerRow(speaker: own, rename: nil, hints: [], play: {}, commit: { _ in })
            }
            .padding(16)
        }
    }

    func testTheSettings() async throws {
        _ = try folder()
        func model(_ project: String?) async -> EngineSettingsModel {
            let model = EngineSettingsModel(project: project, read: { source, project in
                try EngineJSON.decode(EngineSettingsReport.self, source == .jobs ? EngineJSON.jobsSettings(project: project != nil)
                    : EngineJSON.modelsSettings(project: project != nil))
            }, write: { _, _ in throw CancellationError() })
            await model.load()
            return model
        }
        // The other themes draw their cards on glass, which a cached picture leaves out with everything on it.
        let global = await model(nil), project = await model("orchard")
        try picture("settings-global", width: 700) { MeetingsEngineCards(settings: global).padding(20).environment(\.nativeSettingsTheme, .solid) }
        try picture("settings-project", width: 700) {
            NativeSettingsCard("orchard") { EngineProjectSettings(settings: project) }.padding(20).environment(\.nativeSettingsTheme, .solid)
        }
    }

    /// The whole window: the toolbar item, the mark on the row, the strip; and the same meeting without a run.
    func testTheWindow() throws {
        let folder = try folder()
        let overview = try JSONDecoder().decode(MeetingsOverview.self, from: MeetingsUXTests.overviewJSON())
        for (name, jobs) in [("window-running", [try job(EngineJSON.running.replacingOccurrences(of: "weekly-planning", with: "a"))]), ("window-no-job", [])] {
            for scheme in [ColorScheme.light, .dark] {
                let suite = "engine-pictures-\(UUID().uuidString)"
                let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
                defer { defaults.removePersistentDomain(forName: suite) }
                let model = MeetingsWindowModel(defaults: defaults, loadDetail: { _ in })
                model.place = .all
                model.receive(overview)
                model.jobs.show(jobs)
                model.select("a", tab: .items)
                let window = MeetingsWindow.makeWindow(model: model, size: NSSize(width: 1240, height: 720))
                window.appearance = NSAppearance(named: scheme == .dark ? .darkAqua : .aqua)
                window.alphaValue = 0
                window.ignoresMouseEvents = true
                let frame = try XCTUnwrap(window.contentView?.superview)
                try write(window, frame, to: folder.appendingPathComponent("\(name)-\(scheme == .dark ? "dark" : "light").png"))
            }
        }
    }
}
