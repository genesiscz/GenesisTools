import AppKit
import GenesisKit
import GenesisKitTestSupport
import SwiftUI
import Vision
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
                      {"id":"run","title":"Work on battery too","description":"The work starts at once and uses the battery."}]},
          {"key":"engine.afterFinish","title":"After an automatic finish",
           "description":"What happens by itself when a meeting is finished in automatic mode.",
           "value":"off","from":"default","saved":{},"fallback":"off",
           "choices":[{"id":"off","title":"Do nothing","description":"A summary is made only when you ask for it."},
                      {"id":"summary","title":"Make a summary",
                       "description":"It sends the transcript to the model your model settings allow, and saves decisions, asks and open questions."}]}\(project ? "" : ",\(ownWords)")]}
        """
    }

    /// One value for every meeting, so a project's page has no row for it.
    static let ownWords = """
    {"key":"sources.recorder.words.afterRecording","title":"A meeting that no other app wrote down",
     "description":"What happens when only your own recording has the meeting.",
     "value":"when-missing","from":"default","saved":{},"fallback":"when-missing",
     "choices":[{"id":"when-missing","title":"Write it down from my own recording",
                 "description":"It waits 30 minutes for another app first. The model runs on this Mac: it is free, and no sound leaves the Mac."},
                {"id":"off","title":"Do nothing","description":"The recording has no words and no guesses until you ask for them."}]}
    """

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
        let refused = try answer.calls.required(1)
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

    /// A failure that came while the window was covered is seen when the window is on screen with the meeting's strip.
    func testAFailureOnTheStripIsSeenWhenTheWindowComesBack() throws {
        let window = try window()
        window.windowVisible = false
        window.jobs.receive(try job(EngineJSON.failed))
        window.windowVisible = true
        XCTAssertEqual(window.jobs.summary.failed, 1, "no strip shows it: another meeting is open, or none")
        window.windowVisible = false
        window.select("weekly-planning")
        XCTAssertEqual(window.jobs.summary.failed, 1, "nobody can see a covered strip")
        window.windowVisible = true
        XCTAssertEqual(window.jobs.summary.failed, 0)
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

    /// A run that ends between the first list and the subscription sends no event to this window.
    func testARunThatEndedBeforeTheSubscriptionDoesNotStayActive() async throws {
        let fake = try FakeMeetingsService()
        fake.fixtureMethods = Self.methods
        var hello = try XCTUnwrap(fake.helloAnswer["result"] as? [String: Any])
        hello["methods"] = Array(Self.methods.union(hello["methods"] as? [String] ?? []))
        fake.helloAnswer = ["result": hello]
        fake.answers["subscribe"] = ["result": ["events": MeetingsAPI.windowEvents]]
        let running = object(EngineJSON.running), done = object(EngineJSON.done)
        fake.fixtureReply = { [weak fake] method, _ in
            guard method == "jobs.list" else { return NSNull() }
            return [(fake?.count("subscribe") ?? 0) > 0 ? done : running]
        }
        try await fake.withVoiceWindow { window in
            window.jobs.load()
            let listed = await waitUntil(5) { window.jobs.blocking("weekly-planning") != nil }
            XCTAssertTrue(listed)
            window.startLiveUpdates()
            let ended = await waitUntil(5) { window.jobs.newest(of: "weekly-planning")?.phase == .done }
            XCTAssertTrue(ended, "the list is read again once the events arrive")
            XCTAssertNil(window.jobs.blocking("weekly-planning"))
        }
    }

    /// The texts of a call that still ran have no answer: the end of the call brings it, and so does opening it again.
    func testAnOpenCallGetsItsAnswerWhenItEnds() async throws {
        let started = EngineJSON.call.replacingOccurrences(of: #""outcome":{"state":"ok","named":2,"dropped":1}"#, with: #""outcome":{"state":"started"}"#)
        XCTAssertTrue(try EngineJSON.decode(EngineModelCall.self, started).isStarted)
        let startedCall = object(started), endedCall = object(EngineJSON.call)
        var hasEnded = false
        let fake = try FakeMeetingsService()
        fake.fixtureMethods = Self.methods
        var hello = try XCTUnwrap(fake.helloAnswer["result"] as? [String: Any])
        hello["methods"] = Array(Self.methods.union(hello["methods"] as? [String] ?? []))
        fake.helloAnswer = ["result": hello]
        fake.fixtureReply = { method, _ in
            let call = hasEnded ? endedCall : startedCall
            switch method {
            case "models.calls": return ["meeting": "weekly-planning", "calls": [call], "unreadable": []] as [String: Any]
            case "models.call": return call
            default: return [Any]()
            }
        }
        try await fake.withVoiceWindow { window in
            window.jobs.show([try self.job(EngineJSON.running)])
            window.jobs.showLog(meeting: "weekly-planning")
            let log = try XCTUnwrap(window.jobs.openLog)
            let call = "20260112T100300-a1b2c3"
            _ = await waitUntil(5) { log.calls.value?.calls.count == 1 }
            log.toggle(call)
            let opened = await waitUntil(5) { log.texts[call]?.value?.isStarted == true }
            XCTAssertTrue(opened)
            log.toggle(call)
            log.toggle(call)
            _ = await waitUntil(5) { fake.count("models.call") == 2 && log.texts[call]?.isLoading == false }
            XCTAssertEqual(fake.count("models.call"), 2, "a call that ran is read again when it opens")

            hasEnded = true
            window.jobs.receive(try self.job(EngineJSON.done))
            let answered = await waitUntil(5) { log.texts[call]?.value?.isStarted == false }
            XCTAssertTrue(answered, "the open call shows its answer without a second click")
            log.toggle(call)
            log.toggle(call)
            XCTAssertEqual(log.texts[call]?.isLoading, false, "the texts of a call that ended are kept")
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
            // A run known from the service before it: this one never says that the run ended.
            window.jobs.show([try self.job(EngineJSON.running)])
            let detail = MeetingDetailModel(id: "weekly-planning", window: window)
            XCTAssertTrue(detail.engineBlocks())
            window.jobs.load()
            let settled = await waitUntil(5) { !window.jobs.isSupported }
            XCTAssertTrue(settled)
            XCTAssertEqual(MeetingDetailView.engineItems(jobs: window.jobs, meeting: "weekly-planning").count, 0)
            XCTAssertNil(window.jobs.failure)
            XCTAssertFalse(detail.engineBlocks(), "a run nobody can follow blocks no write")
            XCTAssertNil(window.jobs.strip(of: "weekly-planning", showsResult: true))
            XCTAssertEqual(window.jobs.activeMeetings, [])
            XCTAssertFalse(window.jobs.showsToolbarItem)
        }
    }

    /// The toolbar's list is the only place that shows why the runs did not load, so its item stays until a read works.
    func testAFailedReadOfTheRunsKeepsTheToolbarItem() async throws {
        let fake = try FakeMeetingsService()
        fake.fixtureMethods = Self.methods
        var hello = try XCTUnwrap(fake.helloAnswer["result"] as? [String: Any])
        hello["methods"] = Array(Self.methods.union(hello["methods"] as? [String] ?? []))
        fake.helloAnswer = ["result": hello]
        fake.answers["subscribe"] = ["result": ["events": MeetingsAPI.windowEvents]]
        var fails = true
        fake.fixtureReply = { _, _ in
            if fails { throw CocoaError(.fileReadUnknown) }
            return [Any]()
        }
        try await fake.withVoiceWindow { window in
            window.jobs.load()
            let failed = await waitUntil(5) { window.jobs.failure != nil }
            XCTAssertTrue(failed)
            XCTAssertTrue(window.jobs.showsToolbarItem)
            XCTAssertEqual(window.jobs.summary.words, "Engine runs did not load")
            XCTAssertEqual(window.jobs.summary.phase, .failed)
            fails = false
            window.jobs.load()
            let read = await waitUntil(5) { window.jobs.failure == nil }
            XCTAssertTrue(read)
            XCTAssertFalse(window.jobs.showsToolbarItem, "an empty list that was read needs no item")
        }
    }

    func testARunOpensItsMeetingFromThePlacesThatShowNone() throws {
        let window = try window()
        for place in [MeetingsWindowModel.Place.contacts, .projectVoices("orchard")] {
            window.place = place
            window.open(meeting: "weekly-planning")
            XCTAssertEqual(window.place, .all, "\(place) shows no meeting")
            XCTAssertEqual(window.detail?.id, "weekly-planning")
            window.place = place
            MeetingsWindow(primary: false).apply(MeetingsRequest.parse(["--meeting", "design-sync"]), to: window)
            XCTAssertEqual(window.place, .all, "a link to a meeting shows it too")
            window.place = place
            window.showSummary(of: "weekly-planning")
            XCTAssertEqual(window.place, .all, "and so does the notice of a summary")
        }
        for place in [MeetingsWindowModel.Place.all, .needs, .project("orchard")] {
            window.place = place
            window.open(meeting: "design-sync")
            XCTAssertEqual(window.place, place)
            XCTAssertEqual(window.detail?.id, "design-sync")
        }
    }

    /// A failed read stands where its data should be, with the whole set of ways on.
    func testAFailedReadIsDrawnWithItsWaysOn() async throws {
        let failure = MeetingsCLI.Failure(sentence: "The service did not answer.", detail: "timeout")
        let broken = EngineSettingsModel(project: nil, read: { _, _ in throw failure }, write: { _, _ in throw failure })
        await broken.load()
        let mode = EngineModeModel { _, _ in throw failure }
        await mode.load(.project("orchard"))
        let views: [(String, AnyView)] = [
            ("The runs did not load", AnyView(EngineJobsList(active: [], recent: [], failure: failure, title: { _ in "" }, open: { _ in }, cancel: { _ in }))),
            ("These settings did not load", AnyView(EngineSettingRows(model: broken, source: .jobs))),
            ("The mode did not load", AnyView(EngineModePicker(model: mode, title: "Engine mode", identifier: "mode", retry: {}))),
        ]
        for (what, view) in views {
            let renderer = ImageRenderer(content: view.frame(width: 640).padding(12).background(Color(white: 0.12)).environment(\.colorScheme, .dark))
            renderer.scale = 2
            let request = VNRecognizeTextRequest()
            request.recognitionLevel = .accurate
            request.usesLanguageCorrection = false
            try recognizeText(in: try XCTUnwrap(renderer.cgImage), with: request)
            let text = (request.results ?? []).compactMap { $0.topCandidates(1).first?.string }.joined(separator: " ")
            for word in [what, "The service did not answer", "Try again", "Details", "Report a bug"] {
                XCTAssertTrue(text.contains(word), "drawn: \(word) in \(text)")
            }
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
        let battery = try global.rows(.jobs).required(1)
        XCTAssertNil(global.saved(battery))
        XCTAssertEqual(global.inheritTitle(battery), "Default (Wait for power)")
        XCTAssertEqual(global.source(battery), "The default: Wait for power.")
        let finish = try XCTUnwrap(global.rows(.jobs).first { $0.key == "engine.afterFinish" })
        XCTAssertEqual(finish.choices?.map(\.id), ["off", "summary"])
        XCTAssertEqual(global.source(finish), "The default: Do nothing.")
        let name = try global.rows(.models).required(2)
        XCTAssertNil(name.choices)
        XCTAssertEqual(global.inheritTitle(name), "Default")

        let project = settings(project: "orchard", jobs: EngineJSON.jobsSettings(project: true), models: EngineJSON.modelsSettings(project: true))
        await project.load()
        XCTAssertEqual(try project.saved(project.rows(.jobs).required(0)), "off")
        XCTAssertEqual(try project.source(project.rows(.jobs).required(0)), "Saved on this project.")
        let witness = try project.rows(.models).required(0)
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
        try await model.save(model.rows(.jobs).required(0), nil, in: .jobs)
        XCTAssertEqual(written.last?.1, EngineSettingChange(key: "engine.afterRecording", value: nil, clear: true, project: "orchard"))
        XCTAssertNil(try model.saved(model.rows(.jobs).required(0)))
        let name = try model.rows(.models).required(2)
        await model.save(name, "claude-sonnet-5-6", in: .models)
        XCTAssertEqual(model.failures["models.name"]?.sentence, "This account is an API account.")
        XCTAssertNil(model.saved(name))
        XCTAssertEqual(EngineSettingsModel.setArgs(.models, .init(key: "models.name", value: "x", project: "orchard")),
                       ["models", "set", "models.name", "x", "--project", "orchard", "--json"])
        XCTAssertEqual(EngineSettingsModel.setArgs(.jobs, .init(key: "engine.onBattery", clear: true)),
                       ["jobs", "set", "engine.onBattery", "--clear", "--json"])
    }

    /// The page enables the rows of one report while the other is still read, so a save can end first.
    func testASaveOfOneReportKeepsTheReadOfTheOther() async throws {
        var answer: CheckedContinuation<Void, Never>?
        let model = EngineSettingsModel(project: nil, read: { source, _ in
            if source == .models { await withCheckedContinuation { answer = $0 } }
            return try EngineJSON.decode(EngineSettingsReport.self, source == .jobs ? EngineJSON.jobsSettings() : EngineJSON.modelsSettings())
        }, write: { _, _ in try EngineJSON.decode(EngineSettingsReport.self, EngineJSON.jobsSettings(project: true)) })
        let load = Task { await model.load() }
        let waits = await waitUntil(5) { answer != nil }
        XCTAssertTrue(waits)
        await model.save(try XCTUnwrap(model.rows(.jobs).first), "off", in: .jobs)
        try XCTUnwrap(answer).resume()
        await load.value
        XCTAssertTrue(model.isSettled, "the models report is no longer being read")
        XCTAssertFalse(model.rows(.models).isEmpty)
        XCTAssertEqual(model.rows(.jobs).first?.value, "off", "the saved report stays")
    }

    func testOnlyTheSwitchToApiAccountsAsksAboutMoney() async throws {
        let model = settings(project: nil, jobs: EngineJSON.jobsSettings(), models: EngineJSON.modelsSettings())
        await model.load()
        let rows = model.rows(.models)
        XCTAssertTrue(try model.costsMoney(rows.required(1), "all"))
        XCTAssertFalse(try model.costsMoney(rows.required(1), "subscriptions"))
        XCTAssertFalse(try model.costsMoney(rows.required(1), nil), "the default is subscriptions only")
        XCTAssertFalse(try model.costsMoney(rows.required(0), "all"))
    }

    /// A project that clears its own value runs the value of every project: when that is "all", the clear asks first.
    func testAClearThatInheritsApiAccountsAsksAboutMoney() async throws {
        func models(global: String) -> String {
            EngineJSON.modelsSettings().replacingOccurrences(
                of: #""value":"subscriptions","from":"default","saved":{}"#,
                with: #""value":"off","from":"project","saved":{"global":"\#(global)","project":"off"}"#)
        }
        var written: [EngineSettingChange] = []
        func project(global: String) async throws -> (EngineSettingsModel, EngineSettingRow) {
            let model = settings(project: "orchard", jobs: EngineJSON.jobsSettings(project: true), models: models(global: global)) { _, change in
                written.append(change)
                return try EngineJSON.decode(EngineSettingsReport.self, EngineJSON.modelsSettings())
            }
            await model.load()
            return (model, try XCTUnwrap(model.rows(.models).first { $0.key == "models.access" }))
        }
        let clear = EngineSettingChange(key: "models.access", value: nil, clear: true, project: "orchard")

        let (open, row) = try await project(global: "all")
        await open.pick(row, nil, in: .models)
        XCTAssertEqual(written, [], "nothing is saved before the yes")
        let question = try XCTUnwrap(open.costQuestion)
        XCTAssertNil(question.value)
        await open.save(question.row, question.value, in: question.source)
        XCTAssertEqual(written, [clear], "the yes clears the level; it saves no value of its own")

        let (closed, other) = try await project(global: "subscriptions")
        await closed.pick(other, nil, in: .models)
        XCTAssertNil(closed.costQuestion)
        XCTAssertEqual(written, [clear, clear], "a clear to subscriptions saves at once")
    }

    // MARK: Names nobody checked

    func testANameFromTheCallLabelIsUncheckedUntilSomebodySavesOne() {
        XCTAssertTrue(MeetingsWords.isUnchecked(origin: "platform", rename: nil))
        XCTAssertFalse(MeetingsWords.isUnchecked(origin: "platform", rename: "Alice"))
        XCTAssertFalse(MeetingsWords.isUnchecked(origin: "self", rename: nil))
        XCTAssertFalse(MeetingsWords.isUnchecked(origin: "unknown", rename: nil))
    }
}

// MARK: - The summary of a meeting

/// Every state of a summary, with invented people. The shapes follow src/meetings/lib/summary-schema.ts.
enum SummaryJSON {
    static let summary = """
    {"version":1,"meeting":"a","madeAt":"2026-01-12T14:02:00.000Z","transcript":{"revision":"19","lines":214},
     "call":"20260112T140200-a1b2c3","model":"claude-sonnet-5-6",
     "decisions":[
       {"text":"The orchard page goes live on Thursday, after the release check.",
        "lines":[{"line":1,"startSec":9,"at":"00:09","speaker":"Alice","text":"So we go live on Thursday."},
                 {"line":4,"startSec":80,"at":"01:20","speaker":"[Bob: 60 %]","text":"Yes, Thursday, when the release check is green."}]},
       {"text":"The old price table stays until the end of the month.",
        "lines":[{"line":7,"startSec":3725,"at":"1:02:05","speaker":"Alice","text":"We keep the old table this month."}]}],
     "asks":[
       {"text":"Send the new price table to the shop team.","owner":{"name":"Alice","guess":false},
        "lines":[{"line":2,"startSec":31,"at":"00:31","speaker":"Alice","text":"I send them the table today."}]},
       {"text":"Check the checkout on a small screen before Thursday, because two people could not press the button there.",
        "owner":{"name":"Dana","guess":true},
        "lines":[{"line":5,"startSec":95,"at":"01:35","speaker":"[unclear: \\"Speaker 5\\"; 1) Dana 2) Carol]","text":"I can look at the checkout."}]},
       {"text":"Ask for the final photos.","lines":[{"line":6,"speaker":"[Dana]","text":"Somebody has to ask for the photos."}]}],
     "questions":[],"dropped":1}
    """

    static func read(_ state: String, note: String? = nil, summary: String? = summary) -> String {
        "{\"meeting\":\"a\",\"title\":\"Weekly sync\",\"state\":\"\(state)\"\(note.map { ",\"note\":\"\($0)\"" } ?? "")\(summary.map { ",\"summary\":\($0)" } ?? "")}"
    }

    static let none = read("none", note: "No summary yet. To ask the model for one: tools meetings summary a --make", summary: nil)
    static let current = read("current")
    static let older = read("older", note: "Made from an older version of the transcript.")
    static let unknown = read("unknown", note: "The transcript cannot be read now, so nothing says whether it changed since.")

    static func preview(_ extra: String = "") -> String {
        """
        {"meeting":"a","title":"Weekly sync","lines":214,"runs":"here","model":"claude-sonnet-5-6",
         "account":{"id":"work","name":"work","provider":"anthropic-sub","billing":"subscription"},
         "tokens":{"inputMax":12840,"answerMax":8192},"maxListPriceUsd":0.1614\(extra)}
        """
    }
    static let refusedPreview = preview(#","refusal":{"code":"no-account","text":"No enabled subscription account can serve this call."}"#)
    static let replacing = preview(#","replaces":{"madeAt":"2026-01-12T14:02:00.000Z","state":"current"}"#)
}

enum SourcesJSON {
    static func fact(_ fact: String, _ label: String, _ state: String, _ text: String) -> String {
        #"{"fact":"\#(fact)","label":"\#(label)","state":"\#(state)","text":"\#(text)"}"#
    }

    static func report(_ sources: [String], incomplete: String = "", summary: String) -> String {
        #"{"meeting":"a","lengthSec":3480,"sources":[\#(sources.joined(separator: ","))],"incomplete":[\#(incomplete)],"summary":"\#(summary)"}"#
    }

    static let whole = source("orchard-notes", "Orchard Notes", owns: true, [
        fact("words", "Words", "whole", "412 lines, from 00:03 to 57:40."), fact("channels", "Microphone or call", "whole", "Known for all 58 minutes."),
        fact("speaking", "Speaking marks", "whole", "Read for all 58 minutes."), fact("participants", "People in the call", "whole", "4 people."),
        fact("sound", "Sound", "whole", "The microphone and the call, for all 58 minutes."),
    ])
    static let part = source("orchard-notes", "Orchard Notes", owns: true, [
        fact("words", "Words", "whole", "412 lines, from 00:03 to 57:40."), fact("channels", "Microphone or call", "whole", "Known for all 58 minutes."),
        fact("speaking", "Speaking marks", "part",
             "Read for 41 of 58 minutes. The call window was covered for 9 minutes. The call window was not found for 8 minutes."),
        fact("participants", "People in the call", "whole", "4 people."), fact("sound", "Sound", "none", "None on this Mac."),
    ])
    static let own = source("recorder", "Our own recording", owns: false, [
        fact("words", "Words", "none", "The transcript has the words of Orchard Notes."),
        fact("channels", "Microphone or call", "none", "Not measured for this meeting."),
        fact("speaking", "Speaking marks", "none", "Not read in this meeting."),
        fact("participants", "People in the call", "none", "Nobody was read from the call."),
        fact("sound", "Sound", "part", "The microphone for 57 of 58 minutes, the call for 12 of 58 minutes."),
    ])

    private static func source(_ id: String, _ label: String, owns: Bool, _ facts: [String]) -> String {
        #"{"id":"\#(id)","label":"\#(label)","ownsWords":\#(owns),"facts":[\#(facts.joined(separator: ","))]}"#
    }

    static let plain = report([whole], summary: "Words from Orchard Notes.")
    static let missing = report([part], incomplete: #""speaking","sound""#, summary: "Words from Orchard Notes. Not complete: speaking marks, sound.")
    static let two = report([part, own], incomplete: #""speaking","sound""#,
                            summary: "Words from Orchard Notes. Also: Our own recording. Not complete: speaking marks, sound.")
}

@MainActor
final class MeetingsSourcesTests: XCTestCase {
    private func report(_ text: String) throws -> MeetingSourcesReport { try EngineJSON.decode(MeetingSourcesReport.self, text) }

    func testTheBlockIsClosedOnlyForOneSourceThatLacksNothing() throws {
        let detail = MeetingDetailModel(id: "a", window: nil)
        XCTAssertFalse(detail.sourcesAreOpen(try report(SourcesJSON.plain), setting: .auto))
        XCTAssertTrue(detail.sourcesAreOpen(try report(SourcesJSON.missing), setting: .auto))
        XCTAssertTrue(detail.sourcesAreOpen(try report(SourcesJSON.two), setting: .auto))
        XCTAssertTrue(detail.sourcesAreOpen(try report(SourcesJSON.plain), setting: .always))
        XCTAssertFalse(detail.sourcesAreOpen(try report(SourcesJSON.two), setting: .never))
        detail.sourcesOpen = false
        XCTAssertFalse(detail.sourcesAreOpen(try report(SourcesJSON.two), setting: .always), "what the reader did last wins")
    }

    /// A meeting with one whole source still opens its block when our own marks are in doubt.
    func testADoubtAboutOurOwnMarksOpensTheBlock() throws {
        func marked(_ verdict: String) throws -> MeetingSourcesReport {
            let marks = #""marks":{"verdict":"\#(verdict)","text":"Said by the service."},"#
            return try report(SourcesJSON.plain.replacingOccurrences(of: #""summary""#, with: marks + #""summary""#))
        }
        XCTAssertNil(try report(SourcesJSON.plain).marks)
        XCTAssertTrue(try marked("works").isPlain)
        XCTAssertTrue(try marked("no-call").isPlain)
        XCTAssertFalse(try marked("silent").isPlain)
    }

    func testAStateOfANewerServiceReadsAsAPart() throws {
        let fact = try EngineJSON.decode(MeetingSourcesReport.Fact.self, SourcesJSON.fact("sound", "Sound", "mostly", "Most of it."))
        XCTAssertEqual(fact.state, .part)
    }

    /// Behind another tab a change waits for the next show, so no read runs that nobody sees.
    func testAChangeBehindAnotherTabWaitsForTheContextTab() throws {
        let detail = MeetingDetailModel(id: "a", window: nil)
        detail.sourcesChanged()
        XCTAssertFalse(detail.sourcesStale, "nothing was read yet")
        detail.sources = .loaded(try report(SourcesJSON.plain))
        detail.receive(.meetingChanged(try EngineJSON.decode(MeetingsAPI.MeetingChanged.self, #"{"meeting":"a","parts":["timeline"]}"#)))
        XCTAssertFalse(detail.sourcesStale)
        detail.sourcesChanged()
        XCTAssertTrue(detail.sourcesStale)
        // A comparison transcript is told as "show" alone, and the report reads it too.
        detail.sourcesStale = false
        detail.receive(.meetingChanged(try EngineJSON.decode(MeetingsAPI.MeetingChanged.self, #"{"meeting":"a","parts":["show"]}"#)))
        XCTAssertTrue(detail.sourcesStale)
        XCTAssertEqual(detail.sources, .loaded(try report(SourcesJSON.plain)))
    }
}

@MainActor
final class MeetingsSummaryTests: XCTestCase {
    private func read(_ text: String) throws -> SummaryRead { try EngineJSON.decode(SummaryRead.self, text) }

    func testEachStateDecodesAndAStateOfANewerServiceIsUnknown() throws {
        XCTAssertEqual(try read(SummaryJSON.none).state, .none)
        XCTAssertNil(try read(SummaryJSON.none).summary)
        XCTAssertEqual(try read(SummaryJSON.current).state, .current)
        XCTAssertEqual(try read(SummaryJSON.older).note, "Made from an older version of the transcript.")
        XCTAssertEqual(try read(SummaryJSON.unknown).state, .unknown)
        XCTAssertEqual(try read(SummaryJSON.read("archived")).state, .unknown)
        let summary = try XCTUnwrap(read(SummaryJSON.current).summary)
        XCTAssertEqual(summary.sections, [.decisions, .asks], "a section without a point is not shown")
        let made = try EngineJSON.decode(SummaryMade.self, #"{"made":true,"summary":\#(SummaryJSON.summary)}"#)
        XCTAssertEqual(made, .made(summary))
        XCTAssertEqual(try EngineJSON.decode(SummaryMade.self, #"{"made":false,"code":"limit","text":"The plan has no room left."}"#),
                       .refused(.init(code: "limit", text: "The plan has no room left.")))
    }

    func testAGuessedOwnerAndAGuessedSpeakerStayGuesses() throws {
        let summary = try XCTUnwrap(read(SummaryJSON.current).summary)
        XCTAssertEqual(summary.asks.map { $0.owner?.who }, [.name("Alice"), .guess("Dana", percent: nil), nil])
        XCTAssertEqual(try summary.decisions.required(0).lines.map(\.who), [.name("Alice"), .guess("Bob", percent: 60)])
        XCTAssertEqual(try summary.asks.required(1).lines.required(0).who, .open(label: "Speaker 5", candidates: ["Dana", "Carol"]))
        XCTAssertEqual(try summary.asks.required(2).lines.required(0).who, .guess("Dana", percent: nil))
        XCTAssertEqual(try SummaryCitedLine.spoken(summary.decisions.required(0).lines.required(1)),
                       "Bob, a guess, 60 percent: Yes, Thursday, when the release check is green.")
        XCTAssertEqual(try SummaryPointView.times(summary.asks.required(2).lines), "no time")
    }

    func testTheMarkdownHoldsOwnersTimesAndTheMarkOfAGuess() throws {
        let older = try read(SummaryJSON.older)
        let text = try XCTUnwrap(older.summary).markdown(title: older.title, note: older.note)
        XCTAssertTrue(text.hasPrefix("# Weekly sync\n\nSummary made 2026-01-12 "), text)
        XCTAssertTrue(text.contains(" by claude-sonnet-5-6. Made from an older version of the transcript.\n\n## Decisions\n\n"), text)
        XCTAssertTrue(text.contains("- The orchard page goes live on Thursday, after the release check. (00:09, 01:20)\n"), text)
        XCTAssertTrue(text.contains("- **Alice**: Send the new price table to the shop team. (00:31)\n"), text)
        XCTAssertTrue(text.contains("- **[Dana]**: Check the checkout on a small screen"), text)
        XCTAssertTrue(text.contains("- Ask for the final photos.\n"), "no owner and no time leave no empty marks: \(text)")
        XCTAssertFalse(text.contains("Open questions"))
        XCTAssertTrue(text.hasSuffix("no cited line shows the name.\n"), text)
    }

    func testTheQuestionSaysWhatGoesWhereAndTheHighestPrice() throws {
        let rows = SummaryQuestion.rows(try EngineJSON.decode(SummaryPreview.self, SummaryJSON.replacing))
        XCTAssertEqual(rows.map(\.title), ["Sends", "Account", "Model", "At most", "Price", "Replaces"])
        XCTAssertEqual(try rows.required(0).text, "214 lines, the whole transcript")
        XCTAssertTrue(try rows.required(1).text.hasPrefix("work (") && rows.required(1).text.hasSuffix(", subscription)"))
        XCTAssertEqual(try rows.required(3).text, "About 12,840 tokens in and 8,192 out")
        XCTAssertEqual(try rows.required(4).text, "At most about $0.1614 at list price, paid by the subscription")
        XCTAssertTrue(try rows.required(5).text.hasSuffix("The transcript did not change since"))
    }

    func testACitedLineIsFoundByItsNumberInTheSource() {
        func line(_ index: Int, source: Int?) -> TranscriptLine {
            var line = TranscriptLine(id: "row-\(index)", startSec: Double(index), speaker: "Alice", text: "Line \(index)")
            line.sourceIndex = source
            return line
        }
        let entries = [line(0, source: 0), line(1, source: 3), line(2, source: nil)]
        let blocks = TranscriptBlock.build(from: entries, durationSec: nil)
        XCTAssertEqual(TranscriptRevealTarget.of(.init(line: 3), blocks: blocks, entries: entries)?.lineID, "row-1")
        XCTAssertEqual(TranscriptRevealTarget.of(.init(line: 2), blocks: blocks, entries: entries)?.lineID, "row-2")
        XCTAssertNil(TranscriptRevealTarget.of(.init(line: 1), blocks: blocks, entries: entries), "that line left the transcript")
        XCTAssertNotEqual(TranscriptReveal(line: 3), TranscriptReveal(line: 3), "a second click on a line scrolls again")
    }

    func testThePaneSharesTheSlotAndTheSettingsPanelGoesFirst() {
        func pane(settings: Bool = false, voices: Bool = false, summary: Bool = true) -> MeetingDetailView.TrailingPane? {
            MeetingDetailView.trailingPane(tab: .items, width: 2000, setting: .always, sidePanelOpen: settings, voicesOpen: voices, summaryOpen: summary)
        }
        XCTAssertEqual(pane(), .summary)
        XCTAssertEqual(pane(settings: true), .settings)
        XCTAssertEqual(pane(summary: false), .transcript)
        let detail = MeetingDetailModel(id: "a", window: nil)
        detail.voices.open = true
        detail.showSummary()
        XCTAssertFalse(detail.voices.open)
        detail.voices.open = true
        XCTAssertFalse(detail.summary.open)
    }

    // MARK: Against a service

    private static let methods: Set<String> = [MeetingsAPI.Summary.name, MeetingsAPI.SummaryPreviewed.name, MeetingsAPI.SummaryMake.name]

    private func object(_ text: String) throws -> Any { try JSONSerialization.jsonObject(with: Data(text.utf8)) }

    private func service(summary: String = SummaryJSON.none, preview: String, made: String = "{}") throws -> FakeMeetingsService {
        let fake = try FakeMeetingsService()
        fake.answers[MeetingsAPI.Summary.name] = ["result": try object(summary)]
        fake.answers[MeetingsAPI.SummaryPreviewed.name] = ["result": try object(preview)]
        fake.answers[MeetingsAPI.SummaryMake.name] = ["result": try object(made)]
        return fake
    }

    /// The buttons of the notice that says why there is no new summary.
    private func fixes(_ detail: MeetingDetailModel) throws -> [String] {
        guard case .failed(let trouble) = detail.summary.stage else { return [] }
        return MeetingSummaryPane(detail: detail, showLine: { _ in }, close: {}).fixes(trouble).map(\.label)
    }

    func testARefusedPreviewSendsNothing() async throws {
        let fake = try service(preview: SummaryJSON.refusedPreview)
        try await fake.withVoiceWindow { window in
            let detail = MeetingDetailModel(id: "a", window: window)
            let model = detail.summary
            model.load()
            let loaded = await waitUntil(5) { model.read.value?.state == SummaryRead.State.none }
            XCTAssertTrue(loaded)
            model.make()
            XCTAssertEqual(model.stage, .idle, "nothing is sent without the question")
            model.prepare()
            let refused = await waitUntil(5) { !model.stage.isBusy }
            XCTAssertTrue(refused)
            XCTAssertEqual(model.stage, .failed(.init(text: "No enabled subscription account can serve this call.", isSetting: true)))
            XCTAssertEqual(try self.fixes(detail), ["Open the setting", "Try again"], "a refusal has no failure behind it")
            model.make()
            model.load()
            _ = await waitUntil(5) { fake.count(MeetingsAPI.Summary.name) == 2 }
            XCTAssertEqual(fake.count(MeetingsAPI.SummaryMake.name), 0)
        }
    }

    func testOneYesIsOneCallAndItReplacesTheSavedSummary() async throws {
        let fake = try service(summary: SummaryJSON.current, preview: SummaryJSON.replacing,
                               made: #"{"made":true,"summary":\#(SummaryJSON.summary)}"#)
        try await fake.withVoiceWindow { window in
            let detail = MeetingDetailModel(id: "a", window: window)
            let model = detail.summary
            model.load()
            let loaded = await waitUntil(5) { model.saved != nil }
            XCTAssertTrue(loaded)
            model.prepare()
            let asked = await waitUntil(5) { if case .asking = model.stage { true } else { false } }
            XCTAssertTrue(asked)
            XCTAssertEqual(fake.count(MeetingsAPI.SummaryMake.name), 0, "the question sends nothing")
            model.make()
            model.make()
            model.prepare()
            XCTAssertTrue(window.summariesInTheMaking["a"] === model)
            XCTAssertTrue(MeetingDetailModel(id: "a", window: window).summary === model, "the meeting takes a running call back")
            let done = await waitUntil(5) { model.stage == .idle }
            XCTAssertTrue(done)
            XCTAssertEqual(model.read.value?.state, .current)
            XCTAssertNil(window.summariesInTheMaking["a"])
            let sent = fake.received.filter { $0["method"] as? String == MeetingsAPI.SummaryMake.name }
            XCTAssertEqual(sent.count, 1)
            XCTAssertEqual((sent.first?["params"] as? [String: Any])?["replace"] as? Bool, true)
        }
    }

    func testAFailedCallIsNotSentAgainAndItsReasonStays() async throws {
        let fake = try service(preview: SummaryJSON.preview())
        fake.answers[MeetingsAPI.SummaryMake.name] = ["error": ["code": -32603, "message": "broken"]]
        try await fake.withVoiceWindow { window in
            let detail = MeetingDetailModel(id: "a", window: window)
            let model = detail.summary
            model.load()
            model.prepare()
            _ = await waitUntil(5) { if case .asking = model.stage { true } else { false } }
            model.make()
            let failed = await waitUntil(5) { if case .failed = model.stage { true } else { false } }
            XCTAssertTrue(failed)
            model.load()
            _ = await waitUntil(5) { !model.read.isLoading }
            guard case .failed(let trouble) = model.stage else { return XCTFail("the reason stays until the next try") }
            XCTAssertTrue(trouble.text.contains("look for a summary before you try again"), trouble.text)
            XCTAssertEqual(try self.fixes(detail), ["Try again", "Details"])
            XCTAssertEqual(fake.count(MeetingsAPI.SummaryMake.name), 1)
        }
    }

    func testAChangedTranscriptReadsASavedSummaryAgain() async throws {
        let fake = try service(summary: SummaryJSON.current, preview: SummaryJSON.preview())
        try await fake.withVoiceWindow { window in
            let detail = MeetingDetailModel(id: "a", window: window)
            detail.summary.load()
            let loaded = await waitUntil(5) { detail.summary.read.value?.state == .current }
            XCTAssertTrue(loaded)
            fake.answers[MeetingsAPI.Summary.name] = ["result": try self.object(SummaryJSON.older)]
            detail.receive(.meetingChanged(try EngineJSON.decode(MeetingsAPI.MeetingChanged.self, #"{"meeting":"a","parts":["transcript"]}"#)))
            let older = await waitUntil(5) { detail.summary.read.value?.state == .older }
            XCTAssertTrue(older)
        }
    }

    /// A summary made in a terminal, or after an automatic finish, while the pane asks about a new one.
    func testASummaryMadeElsewhereShowsAtOnceAndKeepsTheOpenQuestion() async throws {
        let fake = try service(preview: SummaryJSON.preview())
        try await fake.withVoiceWindow { window in
            let detail = MeetingDetailModel(id: "a", window: window)
            let model = detail.summary
            model.load()
            let loaded = await waitUntil(5) { model.read.value?.state == SummaryRead.State.none }
            XCTAssertTrue(loaded)
            model.prepare()
            let asked = await waitUntil(5) { if case .asking = model.stage { true } else { false } }
            XCTAssertTrue(asked)
            fake.answers[MeetingsAPI.Summary.name] = ["result": try self.object(SummaryJSON.current)]
            detail.receive(.meetingChanged(try EngineJSON.decode(MeetingsAPI.MeetingChanged.self, #"{"meeting":"a","parts":["summary"]}"#)))
            XCTAssertEqual(model.read.value?.state, SummaryRead.State.none, "what the pane shows stays until the answer lands")
            XCTAssertFalse(model.read.isLoading)
            let landed = await waitUntil(5) { model.saved != nil }
            XCTAssertTrue(landed)
            guard case .asking(let question) = model.stage else { return XCTFail("the question stays: \(model.stage)") }
            XCTAssertEqual(question.replaces, .init(madeAt: "2026-01-12T14:02:00.000Z", state: "current"))
            XCTAssertEqual(fake.count(MeetingsAPI.SummaryMake.name), 0)
            XCTAssertEqual(fake.count(MeetingsAPI.Transcript.name) + fake.count(MeetingsAPI.Show.name), 0, "nothing else reads again")
        }
    }

    /// The transcript scrolls to a cited line that is far down and marks it, and a later one brings it back up.
    func testACitedLineScrollsTheTranscriptToIt() async throws {
        try XCTSkipIf(CGDisplayIsAsleep(CGMainDisplayID()) != 0, "a sleeping display draws no scroll animation")
        let fake = try service(preview: SummaryJSON.preview())
        let entries = (0..<150).map { index in
            ["id": "row-\(index)", "startSec": index * 8, "speaker": index / 3 % 2 == 0 ? "Alice" : "Bob",
             "text": "Line \(index) of the invented meeting.", "sourceIndex": index] as [String: Any]
        }
        fake.answers[MeetingsAPI.Transcript.name] = ["result": ["meeting": "a", "entries": entries]]
        try await fake.withVoiceWindow { window in
            let detail = MeetingDetailModel(id: "a", window: window)
            detail.loadTranscript()
            let loaded = await waitUntil(5) { detail.transcript.value != nil }
            XCTAssertTrue(loaded)
            let host = NSHostingView(rootView: TranscriptTab(detail: detail).frame(width: 560, height: 420)
                .background(Color(nsColor: .windowBackgroundColor)).environment(\.colorScheme, .dark).meetingsLook())
            let panel = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 560, height: 420), styleMask: [.borderless], backing: .buffered, defer: false)
            panel.isReleasedWhenClosed = false
            panel.appearance = NSAppearance(named: .darkAqua)
            panel.contentView = host
            panel.orderInForSnapshot()
            defer { panel.orderOut(nil); panel.close() }
            @MainActor func offset(_ view: NSView) -> CGFloat? {
                if let scroll = view as? NSScrollView, scroll.documentView.map({ $0.frame.height > 1000 }) == true { return scroll.documentVisibleRect.minY }
                return view.subviews.lazy.compactMap { offset($0) }.first
            }
            let laidOut = await waitUntil(5) { offset(host) != nil }
            XCTAssertTrue(laidOut)
            detail.showTranscript(line: 120)
            let down = await waitUntil(5) { (offset(host) ?? 0) > 1000 }
            XCTAssertTrue(down, "at \(offset(host) ?? -1)")
            XCTAssertNil(detail.transcriptReveal, "the request is taken once")
            if let folder = ProcessInfo.processInfo.environment["MEETINGS_UI_SNAPSHOTS"] {
                try await Task.sleep(for: .milliseconds(450))
                let bitmap = try XCTUnwrap(host.bitmapImageRepForCachingDisplay(in: host.bounds))
                host.cacheDisplay(in: host.bounds, to: bitmap)
                try XCTUnwrap(bitmap.representation(using: .png, properties: [:]))
                    .write(to: URL(fileURLWithPath: folder).appendingPathComponent("transcript-cited-line-dark.png"))
            }
            detail.showTranscript(line: 0)
            let up = await waitUntil(5) { (offset(host) ?? 1000) < 200 }
            XCTAssertTrue(up, "at \(offset(host) ?? -1)")
        }
    }

    func testAnOlderServiceShowsNoSummary() async throws {
        let fake = try service(preview: SummaryJSON.preview())
        var hello = try XCTUnwrap(fake.helloAnswer["result"] as? [String: Any])
        hello["methods"] = try XCTUnwrap(hello["methods"] as? [String]).filter { !Self.methods.contains($0) }
        fake.helloAnswer = ["result": hello]
        try await fake.withVoiceWindow { window in
            let detail = MeetingDetailModel(id: "a", window: window)
            detail.summary.load()
            let settled = await waitUntil(5) { !detail.summary.isSupported }
            XCTAssertTrue(settled)
            XCTAssertNil(detail.summary.read.failure)
            XCTAssertEqual(fake.count(MeetingsAPI.Summary.name), 0)
        }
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

    /// The failed reads at the widths of their places: the toolbar's list, a settings card, the project summary.
    func testFailedReads() async throws {
        _ = try folder()
        let failure = MeetingsCLI.Failure(sentence: "The service did not answer.", detail: "timeout")
        let broken = EngineSettingsModel(project: nil, read: { _, _ in throw failure }, write: { _, _ in throw failure })
        await broken.load()
        let mode = EngineModeModel { _, _ in throw failure }
        await mode.load(.project("orchard"))
        try picture("failed-jobs-list", width: 400) {
            VStack(alignment: .leading, spacing: 0) {
                EngineJobsLabel(summary: .init(unread: true)).padding(8)
                EngineJobsList(active: [], recent: [], failure: failure, title: { _ in "" }, open: { _ in }, cancel: { _ in })
            }
        }
        try picture("failed-settings", width: 700) { MeetingsEngineCards(settings: broken).padding(20).environment(\.nativeSettingsTheme, .solid) }
        try picture("failed-mode", width: 300) { EngineModePicker(model: mode, title: "Engine mode", identifier: "mode", retry: {}).padding(12) }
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

    /// The Sources block of the Context tab: closed for one source that lacks nothing, open for a hole and for two sources,
    /// at a normal width and in the narrowest column; then on the tab itself.
    func testTheSourcesBlock() throws {
        _ = try folder()
        for (name, text, open) in [("plain", SourcesJSON.plain, false), ("missing", SourcesJSON.missing, true), ("two", SourcesJSON.two, true)] {
            let report = try EngineJSON.decode(MeetingSourcesReport.self, text)
            for width in [CGFloat(438), 760] {
                try picture("sources-\(name)-\(Int(width))", width: width, height: open ? 290 : 44) {
                    MeetingSourcesBlock(report: report, isOpen: .constant(open)).padding(8).frame(maxHeight: .infinity, alignment: .top)
                }
            }
        }
        let detail = MeetingDetailModel(id: "a", window: nil)
        detail.settleDecisionRecord(try EngineJSON.decode(MeetingRecordView.self, #"""
        {"id":"a","title":"Weekly planning","labels":[],"start":"2026-01-12T10:00:00Z","items":[],"speakers":{"labels":{}},"sources":{},"context":[]}
        """#))
        detail.sources = .loaded(try EngineJSON.decode(MeetingSourcesReport.self, SourcesJSON.two))
        try picture("sources-tab", width: 860, height: 620) { ContextTab(detail: detail) }
    }

    /// Each state of the Summary pane: beside the meeting (320 pt), and alone in the narrowest column (438 pt).
    func testTheSummaryPane() throws {
        _ = try folder()
        let asking = try EngineJSON.decode(SummaryPreview.self, SummaryJSON.preview())
        let replacing = try EngineJSON.decode(SummaryPreview.self, SummaryJSON.replacing)
        let refused = try EngineJSON.decode(SummaryPreview.self, SummaryJSON.refusedPreview)
        typealias Stage = MeetingSummaryModel.Stage
        let states: [(name: String, read: String, stage: Stage, open: Set<String>, height: CGFloat)] = [
            ("none", SummaryJSON.none, .idle, [], 260),
            ("asking", SummaryJSON.none, .asking(asking), [], 420),
            ("asking-again", SummaryJSON.current, .asking(replacing), [], 640),
            ("making", SummaryJSON.none, .making(asking), [], 280),
            ("making-again", SummaryJSON.older, .making(replacing), [], 640),
            ("current", SummaryJSON.current, .idle, ["decisions.0", "asks.1"], 780),
            ("current-folded", SummaryJSON.current, .idle, [], 560),
            ("older", SummaryJSON.older, .idle, [], 580),
            ("unknown", SummaryJSON.unknown, .idle, [], 580),
            ("refused", SummaryJSON.none, .failed(.init(try XCTUnwrap(refused.refusal))), [], 340),
            ("failed", SummaryJSON.none, .failed(.init(text: "The model did not answer in three minutes.")), [], 320),
        ]
        for state in states {
            for width in [CGFloat(320), 438] {
                let detail = MeetingDetailModel(id: "a", window: nil)
                detail.summary.show(try EngineJSON.decode(SummaryRead.self, state.read))
                detail.summary.stage = state.stage
                detail.summary.toggled = state.open
                try picture("summary-\(state.name)-\(Int(width))", width: width, height: state.height) {
                    MeetingSummaryPane(detail: detail, showLine: { _ in }, close: {})
                }
            }
        }
    }

    /// The whole window with the summary beside a transcript, at a normal width and at the smallest one.
    func testTheWindowWithASummary() throws {
        let folder = try folder()
        let overview = try JSONDecoder().decode(MeetingsOverview.self, from: MeetingsUXTests.overviewJSON())
        for (name, size, open) in [("wide", NSSize(width: 1440, height: 800), true), ("small", NSSize(width: 900, height: 600), true),
                                   ("small-closed", NSSize(width: 900, height: 600), false)] {
            for scheme in [ColorScheme.light, .dark] {
                let suite = "summary-pictures-\(UUID().uuidString)"
                let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
                defer { defaults.removePersistentDomain(forName: suite) }
                let model = MeetingsWindowModel(defaults: defaults, loadDetail: { _ in })
                model.place = .all
                model.receive(overview)
                model.select("a", tab: .items)
                let detail = try XCTUnwrap(model.detail)
                detail.summary.show(try EngineJSON.decode(SummaryRead.self, SummaryJSON.current))
                detail.summary.toggled = ["asks.1"]
                detail.summary.open = open
                let window = MeetingsWindow.makeWindow(model: model, size: size)
                window.appearance = NSAppearance(named: scheme == .dark ? .darkAqua : .aqua)
                window.alphaValue = 0
                window.ignoresMouseEvents = true
                let frame = try XCTUnwrap(window.contentView?.superview)
                try write(window, frame, to: folder.appendingPathComponent("window-summary-\(name)-\(scheme == .dark ? "dark" : "light").png"))
            }
        }
    }
}
