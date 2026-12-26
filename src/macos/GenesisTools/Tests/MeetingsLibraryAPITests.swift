import Foundation
import XCTest
@testable import GenesisToolsMeetings

/// The protocol fixture TypeScript writes (src/meetings/lib/service/__fixtures__/meetings-protocol.json): its library
/// examples (projects, dictionary, config.edit, tone.presets) decode with the types of MeetingsAPI+Library.swift.
private enum LibraryFixture {
    static var url: URL {
        URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
            .deletingLastPathComponent().deletingLastPathComponent()
            .appendingPathComponent("meetings/lib/service/__fixtures__/meetings-protocol.json")
    }

    static func examples() throws -> [[String: Any]] {
        let root = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(contentsOf: url)) as? [String: Any])
        return try XCTUnwrap(root["examples"] as? [[String: Any]])
    }
}

final class MeetingsLibraryAPITests: XCTestCase {
    func testTheSourcesOfAMeetingDecodeAsTheServiceSendsThem() throws {
        let example = try XCTUnwrap(LibraryFixture.examples().first { $0["method"] as? String == MeetingsAPI.Sources.name })
        try roundTrip(MeetingsAPI.Sources.Params.self,
                      try XCTUnwrap((example["request"] as? [String: Any])?["params"] as? [String: Any]), MeetingsAPI.Sources.name)
        let report = try MeetingsService.decode(MeetingSourcesReport.self,
                                                try XCTUnwrap((example["reply"] as? [String: Any])?["result"]))
        XCTAssertEqual(report.sources.map(\.ownsWords), [true])
        XCTAssertEqual(report.sources.first?.facts.map(\.fact), ["words", "channels", "speaking", "participants", "sound"])
        XCTAssertEqual(report.sources.first?.facts.last?.state, .whole)
        XCTAssertEqual(report.incomplete, ["channels"])
        XCTAssertFalse(report.isPlain, "a fact is missing")
        XCTAssertFalse(report.summary.isEmpty)
    }

    func testSeatDecisionAndProjectRoleRoundTrip() throws {
        let seats = MeetingSeats(room: ["Alice"], remote: [.init(name: "Carol", label: "Call", fromSec: 10, toSec: 20)], microphones: [.init(id: "self", people: ["Alice"])])
        var action = DecisionAction(kind: "set")
        action.seats = seats
        let encoded = try JSONEncoder().encode(action)
        XCTAssertEqual(try JSONDecoder().decode(DecisionAction.self, from: encoded).seats, seats)
        let person = try JSONDecoder().decode(PairedPerson.self, from: Data(#"{"name":"Alice","role":"Engineer","aliases":["Al"],"pairedBy":[]}"#.utf8))
        XCTAssertEqual(person.role, "Engineer")
        XCTAssertEqual(person.aliases, ["Al"])
        let old = try JSONDecoder().decode(PairedPerson.self, from: Data(#"{"name":"Bob","pairedBy":[]}"#.utf8))
        XCTAssertNil(old.role)
        XCTAssertNil(old.aliases)
    }

    private static let review = "2026-11-03-1000-design-review"

    /// The params decode as the Swift type and encode back to the same object.
    private func roundTrip<P: Codable>(_ type: P.Type, _ params: [String: Any], _ label: String) throws {
        let typed = try MeetingsService.decode(P.self, params)
        let encoded = try MeetingsService.paramsObject(typed)
        XCTAssertTrue(NSDictionary(dictionary: encoded).isEqual(to: params), "\(label): \(encoded) is not \(params)")
    }

    private static let methods = [
        MeetingsAPI.ProjectsAdd.name, MeetingsAPI.ProjectsRename.name, MeetingsAPI.ProjectsRemove.name, MeetingsAPI.ProjectsRestore.name,
        MeetingsAPI.ProjectsLabels.name, MeetingsAPI.ProjectsUnpair.name, MeetingsAPI.ProjectsPreview.name,
        MeetingsAPI.DictionaryShowEntries.name, MeetingsAPI.DictionaryAdd.name, MeetingsAPI.DictionaryRemove.name,
        MeetingsAPI.DictionaryTest.name, MeetingsAPI.ConfigEdit.name, MeetingsAPI.TonePresets.name,
        MeetingsAPI.ProjectsSuggestions.name, MeetingsAPI.ProjectsMeetingPeople.name, MeetingsAPI.ProjectsPairFromMeetings.name,
    ]

    func testEveryLibraryExampleDecodesWithTheSwiftTypes() throws {
        var decoded: [String: Int] = [:]
        var refusals: [String] = []
        var removedProjectBackup: String?
        for example in try LibraryFixture.examples() {
            let method = try XCTUnwrap(example["method"] as? String)
            guard Self.methods.contains(method) else { continue }
            let params = (example["request"] as? [String: Any])?["params"] as? [String: Any] ?? [:]
            let reply = example["reply"] as? [String: Any]
            let result = reply?["result"]
            let label = "\(method) (\(example["note"] as? String ?? "plain"))"
            switch method {
            case MeetingsAPI.ProjectsAdd.name:
                try roundTrip(MeetingsAPI.ProjectsAdd.Params.self, params, label)
                if let result { XCTAssertEqual(try MeetingsService.decode(MeetingsAPI.ProjectsAdd.Result.self, result), .init(name: "Atlas", added: true)) }
            case MeetingsAPI.ProjectsRename.name:
                try roundTrip(MeetingsAPI.ProjectsRename.Params.self, params, label)
                if let result { XCTAssertEqual(try MeetingsService.decode(MeetingsAPI.ProjectsRename.Result.self, result).meetings, [Self.review]) }
            case MeetingsAPI.ProjectsRemove.name:
                try roundTrip(MeetingsAPI.ProjectsRemove.Params.self, params, label)
                if let result {
                    let removal = try MeetingsService.decode(MeetingsAPI.ProjectsRemove.Result.self, result)
                    XCTAssertEqual(removal.unassigned, [Self.review])
                    XCTAssertNotNil(removal.backup.range(of: #"-project-Harbor(-[0-9]+)?\.json$"#, options: .regularExpression), removal.backup)
                    removedProjectBackup = removal.backup
                }
            case MeetingsAPI.ProjectsRestore.name:
                try roundTrip(MeetingsAPI.ProjectsRestore.Params.self, params, label)
                if let result {
                    let request = try MeetingsService.decode(MeetingsAPI.ProjectsRestore.Params.self, params)
                    XCTAssertEqual(request.backup, try XCTUnwrap(removedProjectBackup))
                    let restore = try MeetingsService.decode(MeetingsAPI.ProjectsRestore.Result.self, result)
                    XCTAssertEqual(restore, .init(name: "Harbor", meetings: [Self.review], sources: ["wisprflow"]))
                }
            case MeetingsAPI.ProjectsLabels.name:
                try roundTrip(MeetingsAPI.ProjectsLabels.Params.self, params, label)
                if let result { XCTAssertEqual(try MeetingsService.decode(MeetingsAPI.ProjectsLabels.Result.self, result).labels, ["Checkout"]) }
            case MeetingsAPI.ProjectsUnpair.name:
                try roundTrip(MeetingsAPI.ProjectsUnpair.Params.self, params, label)
                if let result {
                    let removed = try MeetingsService.decode(MeetingsAPI.ProjectsUnpair.Result.self, result).removed
                    if params["entry"] != nil {
                        XCTAssertEqual(removed, [.init(project: "Atlas", name: "Alex Example", email: "alex@example.com", left: true)])
                    } else {
                        XCTAssertEqual(removed, [], label)
                    }
                }
            case MeetingsAPI.ProjectsPreview.name:
                try roundTrip(MeetingsAPI.ProjectsPreview.Params.self, params, label)
                if let result {
                    let rows = try MeetingsService.decode(MeetingsAPI.ProjectsPreview.Result.self, result)
                    XCTAssertEqual(rows.map(\.id), ["2026-11-03-1400-retro", Self.review])
                    XCTAssertEqual(rows.first?.draft, ["Atlas"], "the draft's title word matches the retro")
                }
            case MeetingsAPI.ProjectsSuggestions.name:
                try roundTrip(MeetingsAPI.ProjectsSuggestions.Params.self, params, label)
                if let result {
                    let suggestions = try MeetingsService.decode(MeetingsAPI.ProjectsSuggestions.Result.self, result)
                    XCTAssertEqual(suggestions.folders["wisprflow"], .init(values: ["Design", "Ops"], from: "source", reason: nil))
                    XCTAssertEqual(suggestions.calendars.values, ["Home", "Work"])
                    XCTAssertEqual(suggestions.labels, ["Checkout"])
                }
            case MeetingsAPI.ProjectsMeetingPeople.name:
                try roundTrip(MeetingsAPI.ProjectsMeetingPeople.Params.self, params, label)
                if let result {
                    let people = try MeetingsService.decode(MeetingsAPI.ProjectsMeetingPeople.Result.self, result)
                    XCTAssertEqual(people.map(\.name), ["Alex Example"])
                    XCTAssertEqual(people.first?.meetings, 1)
                    XCTAssertEqual(people.first?.last.id, Self.review)
                }
            case MeetingsAPI.ProjectsPairFromMeetings.name:
                try roundTrip(MeetingsAPI.ProjectsPairFromMeetings.Params.self, params, label)
                if let result {
                    let paired = try MeetingsService.decode(MeetingsAPI.ProjectsPairFromMeetings.Result.self, result).paired
                    XCTAssertEqual(paired.map(\.name), ["Alex Example"])
                    XCTAssertEqual(paired.first?.by.kind, "manual")
                    XCTAssertEqual(paired.first.map { MeetingsWords.pairedBy($0.by) }, "by hand: from the meeting “Design review” on 2026-11-03")
                }
            case MeetingsAPI.DictionaryShowEntries.name:
                try roundTrip(MeetingsAPI.DictionaryShowEntries.Params.self, params, label)
                if let result {
                    let shown = try MeetingsService.decode(MeetingsAPI.DictionaryShowEntries.Result.self, result)
                    XCTAssertEqual(shown.entries.map(\.level), ["project Atlas"])
                }
            case MeetingsAPI.DictionaryAdd.name:
                try roundTrip(MeetingsAPI.DictionaryAdd.Params.self, params, label)
                if let result {
                    let added = try MeetingsService.decode(MeetingsAPI.DictionaryAdd.Result.self, result)
                    XCTAssertEqual(added.entry, SavedDictionaryEntry(type: "fix", value: "Atlass", substitution: "Atlas"))
                    XCTAssertEqual(added.level, "project Atlas")
                }
            case MeetingsAPI.DictionaryRemove.name:
                try roundTrip(MeetingsAPI.DictionaryRemove.Params.self, params, label)
                if let result { XCTAssertTrue(try MeetingsService.decode(MeetingsAPI.DictionaryRemove.Result.self, result).removed) }
            case MeetingsAPI.DictionaryTest.name:
                try roundTrip(MeetingsAPI.DictionaryTest.Params.self, params, label)
                if let result { XCTAssertEqual(try MeetingsService.decode(MeetingsAPI.DictionaryTest.Result.self, result).text, "The Atlas page") }
            case MeetingsAPI.ConfigEdit.name:
                try roundTrip(MeetingsAPI.ConfigEdit.Params.self, params, label)
                if let result {
                    let changes = try MeetingsService.decode(MeetingsAPI.ConfigEdit.Result.self, result)
                    XCTAssertEqual(changes.map(\.path), [["sources", "wisprflow", "match", "Atlas", "folders"],
                                                         ["projects", "Atlas", "match", "title", "words"]])
                    XCTAssertEqual(changes.last?.value, .array([.string("review")]))
                }
            case MeetingsAPI.TonePresets.name:
                try roundTrip(MeetingsAPI.TonePresets.Params.self, params, label)
                if let result {
                    let presets = try MeetingsService.decode(MeetingsAPI.TonePresets.Result.self, result).presets
                    XCTAssertEqual(presets.prefix(3).map(\.name), ["beep", "soft", "click"])
                    XCTAssertEqual(presets.first, .init(name: "beep", label: "Beep", kind: "sine", volume: 0.6, hz: 880, sec: 0.15,
                                                        file: nil, available: true))
                    XCTAssertTrue(presets.contains { $0.kind == "file" && $0.file == "/System/Library/Sounds/Tink.aiff" })
                }
            default:
                continue
            }
            if let error = reply?["error"] as? [String: Any], (error["code"] as? NSNumber)?.intValue == MeetingsAPI.refusedCode {
                let data = try XCTUnwrap(error["data"], "\(label): a refusal names its code")
                refusals.append(try MeetingsService.decode(MeetingsAPI.ErrorData.self, data).code)
            }
            decoded[method, default: 0] += 1
        }
        for method in Self.methods {
            XCTAssertGreaterThan(decoded[method] ?? 0, 0, "the fixture has an example of \(method)")
        }
        // An Undo's add of an entry made again since, and a project meetings still have.
        XCTAssertEqual(Set(refusals), ["dictionary-exists", "project-in-use"])
    }

    /// The service lists every library method in its hello, so the window can call them.
    func testTheHelloListsTheLibraryMethods() throws {
        let hello = try XCTUnwrap(try LibraryFixture.examples().first {
            $0["method"] as? String == MeetingsAPI.Hello.name && ($0["reply"] as? [String: Any])?["result"] != nil
        })
        let result = try XCTUnwrap((hello["reply"] as? [String: Any])?["result"])
        let methods = Set(try MeetingsService.decode(MeetingsAPI.Hello.Result.self, result).methods)
        XCTAssertTrue(Set(Self.methods).isSubset(of: methods), "missing: \(Set(Self.methods).subtracting(methods))")
    }

    /// A tone setting writes only its own members (the schema is strict), and reads every version 5 shape.
    func testAToneSoundSettingRoundTripsEachShape() throws {
        let settings: [(MeetingsAPI.ToneSoundSetting, [String: Any])] = [
            (.sine(hz: 440, sec: 0.2, volume: 0.5), ["hz": 440, "sec": 0.2, "volume": 0.5]),
            (.preset("soft", volume: nil), ["preset": "soft"]),
            (.preset("tink", volume: 0.3), ["preset": "tink", "volume": 0.3]),
            (.file("/sounds/chime.wav", volume: nil), ["file": "/sounds/chime.wav"]),
        ]
        for (setting, object) in settings {
            let encoded = try MeetingsService.paramsObject(setting)
            XCTAssertTrue(NSDictionary(dictionary: encoded).isEqual(to: object), "\(encoded) is not \(object)")
            XCTAssertEqual(try MeetingsService.decode(MeetingsAPI.ToneSoundSetting.self, object), setting)
        }
        // A version 4 sine with a member left out reads with the engine's defaults.
        XCTAssertEqual(try MeetingsService.decode(MeetingsAPI.ToneSoundSetting.self, ["hz": 523]),
                       .sine(hz: 523, sec: 0.15, volume: 0.6))
    }

    /// `expect: null` (the page read nothing there) stays apart from no expect (no check), both ways.
    func testAConfigEditKeepsANullExpectApartFromNone() throws {
        let guarded = MeetingsAPI.ConfigEdit.Edit(path: "global.assign.ask", value: .bool(false), expect: .null)
        let plain = MeetingsAPI.ConfigEdit.Edit(path: "global.assign.ask", unset: true)
        let encoded = try MeetingsService.paramsObject(MeetingsAPI.ConfigEdit.Params(edits: [guarded, plain]))
        let edits = try XCTUnwrap(encoded["edits"] as? [[String: Any]])
        XCTAssertTrue(try edits.required(0)["expect"] is NSNull, "a null expect is sent")
        XCTAssertNil(try edits.required(1)["expect"], "no expect is left out")
        XCTAssertNil(try edits.required(1)["value"], "an unset sends no value")
        let decoded = try MeetingsService.decode(MeetingsAPI.ConfigEdit.Params.self, encoded)
        XCTAssertEqual(decoded.edits, [guarded, plain])
    }
}

/// The engine mode pickers (EngineModePicker): the fixture's `projects.mode` and `meeting.mode` decode, the menu lists
/// what the answer lists, and a refused save keeps the saved value.
@MainActor
final class MeetingsEngineModeTests: XCTestCase {
    private static let review = "2026-11-03-1000-design-review"

    /// The fixture's replies for one method, with their params, in the order they were captured.
    private func replies(_ method: String) throws -> [(params: [String: Any], result: [String: Any])] {
        try LibraryFixture.examples().compactMap { example in
            guard example["method"] as? String == method,
                  let result = (example["reply"] as? [String: Any])?["result"] as? [String: Any] else { return nil }
            return ((example["request"] as? [String: Any])?["params"] as? [String: Any] ?? [:], result)
        }
    }

    private func roundTrip<P: Codable>(_ type: P.Type, _ params: [String: Any]) throws {
        let encoded = try MeetingsService.paramsObject(try MeetingsService.decode(P.self, params))
        XCTAssertTrue(NSDictionary(dictionary: encoded).isEqual(to: params), "\(encoded) is not \(params)")
    }

    func testTheFixtureModeExamplesDecodeAndRoundTrip() throws {
        let projects = try replies(MeetingsAPI.ProjectsMode.name)
        let meetings = try replies(MeetingsAPI.MeetingMode.name)
        XCTAssertEqual(projects.count, 2)
        XCTAssertEqual(meetings.count, 3)
        for example in projects { try roundTrip(MeetingsAPI.ProjectsMode.Params.self, example.params) }
        for example in meetings { try roundTrip(MeetingsAPI.MeetingMode.Params.self, example.params) }

        // A1: the project saved as automatic shows automatic; cleared, it shows the default choice.
        let saved = EngineModeState.project(try MeetingsService.decode(MeetingsAPI.ProjectsMode.Result.self, projects.required(0).result))
        XCTAssertEqual(saved.saved, "automatic")
        XCTAssertFalse(saved.choices.isEmpty)
        let cleared = EngineModeState.project(try MeetingsService.decode(MeetingsAPI.ProjectsMode.Result.self, projects.required(1).result))
        XCTAssertNil(cleared.saved)
        XCTAssertEqual(cleared.inheritTitle, "Default (Automatic)", "both commands run the same engine by default")

        // A2: a meeting that saves none in a project that saves automatic reads "Same as project (Automatic)".
        let inherits = EngineModeState.meeting(try MeetingsService.decode(MeetingsAPI.MeetingMode.Result.self, meetings.required(0).result))
        XCTAssertNil(inherits.saved)
        XCTAssertEqual(inherits.inheritTitle, "Same as project (Automatic)")
        XCTAssertEqual(inherits.source, "Runs Automatic, saved on project Atlas.")
        let own = EngineModeState.meeting(try MeetingsService.decode(MeetingsAPI.MeetingMode.Result.self, meetings.required(1).result))
        XCTAssertEqual(own.saved, "three-pass")
        XCTAssertEqual(own.source, "Runs Three-pass, saved on this meeting.")
        XCTAssertNil(EngineModeState.meeting(try MeetingsService.decode(MeetingsAPI.MeetingMode.Result.self, meetings.required(2).result)).saved)
    }

    /// A3: the choices are the service's, so a mode the TypeScript registry adds reaches the menu with no Swift change.
    func testAModeTheServiceAddsReachesThePickerWithoutASwiftChange() async throws {
        var result = try XCTUnwrap(try replies(MeetingsAPI.ProjectsMode.name).first?.result)
        var choices = try XCTUnwrap(result["choices"] as? [[String: Any]])
        choices.append(["id": "four-pass", "title": "Four-pass", "description": "An invented mode for this test."])
        result["choices"] = choices
        let decoded = try MeetingsService.decode(MeetingsAPI.ProjectsMode.Result.self, result)
        let model = EngineModeModel { _, _ in .project(decoded) }
        await model.load(.project("Atlas"))
        let shown = try XCTUnwrap(model.state.value)
        XCTAssertEqual(shown.choices.last, MeetingsAPI.ModeChoice(id: "four-pass", title: "Four-pass", description: "An invented mode for this test."))
        XCTAssertEqual(shown.choices.count, choices.count)
        XCTAssertEqual(shown.title(of: "four-pass"), "Four-pass")
    }

    /// A4: a refused save leaves the control on the saved value and says why; the next pick clears the reason.
    func testARefusedSaveKeepsTheSavedValueAndSaysWhy() async throws {
        let read = EngineModeState.project(try MeetingsService.decode(MeetingsAPI.ProjectsMode.Result.self,
                                                                      try XCTUnwrap(try replies(MeetingsAPI.ProjectsMode.name).first?.result)))
        let cleared = EngineModeState.project(try MeetingsService.decode(MeetingsAPI.ProjectsMode.Result.self,
                                                                         try XCTUnwrap(try replies(MeetingsAPI.ProjectsMode.name).last?.result)))
        var asked: [MeetingsAPI.ModeChange] = []
        var refuse = true
        let model = EngineModeModel { _, change in
            asked.append(change)
            if change != .read, refuse {
                throw MeetingsCLI.Failure(sentence: "The config is locked by another write.", detail: "config.lock held", code: "failed")
            }
            return change == .clear ? cleared : read
        }
        await model.load(.project("Atlas"))
        XCTAssertEqual(model.shown, "automatic")
        await model.pick("legacy")
        XCTAssertEqual(asked, [.read, .save("legacy")])
        XCTAssertEqual(model.shown, "automatic", "the control goes back to the saved value")
        XCTAssertFalse(model.isSaving)
        XCTAssertEqual(model.saveFailure?.sentence, "The config is locked by another write.")
        XCTAssertEqual(model.saveFailure?.detail, "config.lock held")

        refuse = false
        await model.pick(nil)
        XCTAssertEqual(asked.last, .clear, "Default clears the saved mode")
        XCTAssertNil(model.saveFailure)
        XCTAssertNil(model.shown, "the control shows that this level saves none")
        await model.pick(nil)
        XCTAssertEqual(asked.count, 3, "a second clear writes nothing")
        await model.pick("automatic")
        XCTAssertEqual(asked.last, .save("automatic"), "the value that was cleared is a new save")
        XCTAssertEqual(asked.count, 4)
        XCTAssertEqual(model.shown, "automatic")
        await model.pick("automatic")
        XCTAssertEqual(asked.count, 4, "a pick of the value already saved writes nothing")
    }

    /// A read that answers after a pick is older than the pick: a saved mode stays, and a refused one gives the control back.
    func testAReadThatAPickOvertookChangesNothing() async throws {
        let read = EngineModeState.project(try MeetingsService.decode(MeetingsAPI.ProjectsMode.Result.self,
                                                                      try XCTUnwrap(try replies(MeetingsAPI.ProjectsMode.name).first?.result)))
        let cleared = EngineModeState.project(try MeetingsService.decode(MeetingsAPI.ProjectsMode.Result.self,
                                                                         try XCTUnwrap(try replies(MeetingsAPI.ProjectsMode.name).last?.result)))
        for refuses in [false, true] {
            var slowRead: CheckedContinuation<EngineModeState, Never>?
            var isSlow = false
            let model = EngineModeModel { _, change in
                guard change == .read else {
                    if refuses { throw MeetingsCLI.Failure(sentence: "The config is locked by another write.", detail: "") }
                    return cleared
                }
                return isSlow ? await withCheckedContinuation { slowRead = $0 } : read
            }
            await model.load(.project("Atlas"))
            isSlow = true
            let reload = Task { await model.load(.project("Atlas")) }
            while slowRead == nil { await Task.yield() }
            await model.pick(nil)
            XCTAssertFalse(model.state.isLoading)
            XCTAssertEqual(model.saveFailure != nil, refuses)
            slowRead?.resume(returning: read)
            await reload.value
            XCTAssertEqual(model.shown, refuses ? "automatic" : nil)
            XCTAssertEqual(model.saveFailure != nil, refuses, "the reason stays on screen")
        }
    }

    /// A saved project mode is announced with the project name, so an open meeting of it reads its mode again; a
    /// refused save and a save on a meeting announce nothing.
    func testASavedProjectModeIsAnnouncedToItsOpenMeetings() async throws {
        let read = EngineModeState.project(try MeetingsService.decode(MeetingsAPI.ProjectsMode.Result.self,
                                                                      try XCTUnwrap(try replies(MeetingsAPI.ProjectsMode.name).first?.result)))
        var announced: [String] = []
        let token = NotificationCenter.default.addObserver(forName: EngineModeModel.projectModeSaved, object: nil, queue: nil) { saved in
            announced.append(saved.object as? String ?? "")
        }
        defer { NotificationCenter.default.removeObserver(token) }
        var refuse = true
        let model = EngineModeModel { _, change in
            if change != .read, refuse {
                throw MeetingsCLI.Failure(sentence: "The config is locked by another write.", detail: "config.lock held", code: "failed")
            }
            return read
        }
        await model.load(.project("Atlas"))
        await model.pick("legacy")
        XCTAssertEqual(announced, [], "a refused save announces nothing")
        refuse = false
        await model.pick("legacy")
        XCTAssertEqual(announced, ["Atlas"])
        await model.load(.meeting(Self.review))
        await model.pick("guarded")
        XCTAssertEqual(announced, ["Atlas"], "a meeting saves only its own mode")
    }

    /// The sidebar can show another project before the answer of a save arrives: the mode is saved all the same, so the
    /// open meetings of the first project must still read theirs again, and the picker keeps what it shows now.
    func testAProjectModeSavedAfterThePickerMovedOnIsStillAnnounced() async throws {
        let read = EngineModeState.project(try MeetingsService.decode(MeetingsAPI.ProjectsMode.Result.self,
                                                                      try XCTUnwrap(try replies(MeetingsAPI.ProjectsMode.name).first?.result)))
        let cleared = EngineModeState.project(try MeetingsService.decode(MeetingsAPI.ProjectsMode.Result.self,
                                                                         try XCTUnwrap(try replies(MeetingsAPI.ProjectsMode.name).last?.result)))
        var announced: [String] = []
        let token = NotificationCenter.default.addObserver(forName: EngineModeModel.projectModeSaved, object: nil, queue: nil) { saved in
            announced.append(saved.object as? String ?? "")
        }
        defer { NotificationCenter.default.removeObserver(token) }
        var answer: CheckedContinuation<Void, Never>?
        let model = EngineModeModel { target, change in
            if change != .read { await withCheckedContinuation { answer = $0 } }
            return target == .project("Atlas") ? read : cleared
        }
        await model.load(.project("Atlas"))
        let save = Task { await model.pick("legacy") }
        let asked = await waitUntil(5) { answer != nil }
        XCTAssertTrue(asked)
        await model.load(.project("Orchard"))
        try XCTUnwrap(answer).resume()
        await save.value
        XCTAssertEqual(announced, ["Atlas"])
        XCTAssertEqual(model.target, .project("Orchard"))
        XCTAssertNil(model.shown, "the late answer of Atlas does not show on Orchard")
    }

    /// A failed read is an error state with the reason, never an empty menu.
    func testAFailedReadShowsItsReason() async throws {
        let model = EngineModeModel { _, _ in
            throw MeetingsCLI.Failure(sentence: "No meeting matches nope.", detail: "meeting-not-found", code: "meeting-not-found")
        }
        await model.load(.meeting("nope"))
        XCTAssertNil(model.state.value)
        XCTAssertEqual(model.state.failure?.sentence, "No meeting matches nope.")
    }
}
