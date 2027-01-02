@testable import GenesisToolsHost
@testable import GenesisToolsReadout
import GenesisKit
import GenesisKitEditing
import SwiftUI
import XCTest

/// The Readout window without a service, a sound or a screen. Its answer is the file that the TypeScript tests keep equal to
/// what the service makes.
@MainActor
final class ReadoutWindowTests: XCTestCase {
    private static let answer = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
        .appendingPathComponent("../../../video/measure/service/__fixtures__/view.json").standardizedFileURL

    private var suite = ""
    private var defaults: UserDefaults { UserDefaults(suiteName: suite) ?? .standard }

    override func setUp() { suite = FileManager.default.temporaryDirectory.appendingPathComponent("readout-\(UUID().uuidString)").path }

    private final class Service: ReadoutBackend {
        var onState: ((ToolsServiceLink.State) -> Void)?
        var onRun: ((ReadoutData.Run) -> Void)?
        var onChanged: ((String?) -> Void)?
        var views: [String: ReadoutData] = [:]
        var calls: [String] = []
        var refusal: ToolsServiceLink.Refusal?
        /// Answers that wait for the test.
        var held: [String: CheckedContinuation<Void, Never>] = [:]
        var holds: Set<String> = []

        func start() { onState?(.connected) }
        func analyses() async throws -> [ReadoutAnalysis] { views.values.sorted { $0.id < $1.id }.map { .init(id: $0.id, movie: $0.movie.path, readings: $0.rows.count) } }
        func view(_ analysis: String) async throws -> ReadoutData {
            calls.append("view \(analysis)")
            if holds.contains(analysis) { await withCheckedContinuation { held[analysis] = $0 } }
            guard let view = views[analysis] else { throw ToolsServiceLink.Refusal(sentence: "There is no analysis of \(analysis)") }
            return view
        }
        func lanes(_ analysis: String, from: Double, to: Double) async throws -> ReadoutData.Part {
            calls.append("lanes \(Int(from)) \(Int(to))")
            return .init(fromSec: from, toSec: to, lanes: views[analysis]?.lanes ?? [])
        }
        func preflight(_ movie: String) async throws -> ReadoutPreflight { .init(can: [], askFirst: []) }
        func open(_ movie: String) async throws -> String { calls.append("open \(movie)"); return "a" }
        func remove(_ analysis: String) async throws { views[analysis] = nil }
        func begin(_ kind: ReadoutData.Run.Kind, on analysis: String, speakers: Int?) async throws -> ReadoutData.Run {
            calls.append("begin \(kind.rawValue) \(analysis) \(speakers.map(String.init) ?? "-")")
            if let refusal { throw refusal }
            return .init(analysis: analysis, kind: kind, state: .running, message: "", share: 0)
        }
        func stop(_ analysis: String) async throws { calls.append("stop \(analysis)") }
        func answer(_ question: String, _ answer: String, voice: String, in analysis: String) async throws { calls.append("answer \(question) \(answer) \(voice)") }
        func agreeWithAnswers(of voice: String, in analysis: String) async throws { calls.append("agree all \(voice)") }
        func agree(_ agreed: Bool, with mark: String, in analysis: String) async throws { calls.append("agree \(agreed) \(mark)") }
        func name(_ voice: String, _ name: String, in analysis: String) async throws { calls.append("name \(voice) \(name)") }
        func report(_ analysis: String) async throws -> [String] { ["/made/report.html"] }
        func judgeFile(_ analysis: String) async throws -> String { "/made/judge.json" }
        func film(_ analysis: String) async throws -> ReadoutFilm {
            calls.append("film \(analysis)")
            if holds.contains("film") { await withCheckedContinuation { held["film"] = $0 } }
            return .init(edit: "/made/film.edit.json", kept: "/made/film-2.edit.json")
        }
    }

    private static func view(_ id: String? = nil, _ change: (inout [String: Any]) -> Void = { _ in }) throws -> ReadoutData {
        var object = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(contentsOf: answer)) as? [String: Any])
        if let id { object["id"] = id }
        change(&object)
        return try JSONDecoder().decode(ReadoutData.self, from: JSONSerialization.data(withJSONObject: object))
    }

    /// The same video before anybody measured it.
    private static func plain(_ id: String) throws -> ReadoutData {
        try view(id) { view in
            view["isMeasured"] = false
            for key in ["lanes", "moments", "rows", "marks"] { view[key] = [Any]() }
        }
    }

    private func opened(_ given: Service? = nil) async throws -> (ReadoutModel, Service) {
        let service = given ?? Service()
        if service.views.isEmpty { service.views["a"] = try Self.view("a") }
        let model = ReadoutModel(backend: service, defaults: defaults)
        model.movieFile = { _ in nil }
        await model.readAll()
        return (model, service)
    }

    private func until(_ condition: @MainActor () -> Bool, _ words: String, line: UInt = #line) async {
        for _ in 0..<200 where !condition() { try? await Task.sleep(for: .milliseconds(10)) }
        XCTAssertTrue(condition(), words, line: line)
    }

    func testTheWindowReadsTheAnswerOfTheServiceAndOpensTheFirstMoment() async throws {
        let (model, _) = try await opened()
        XCTAssertEqual(model.chosen, "a")
        XCTAssertEqual(model.moments.count, 8)
        XCTAssertEqual(model.moment?.voice, "B")
        XCTAssertEqual(model.player.second, model.moments[0].fromSec, "the movie stands where the chosen moment starts")
        XCTAssertEqual(model.data?.refused.first?.place, "The moment at 0:05.0 of Guest")
        XCTAssertEqual(model.data?.lanes.last?.usual?.says, "usual 121 Hz")
        XCTAssertNil(model.data?.lanes.last?.values.first ?? nil, "a place without a value is a hole")
        let named = model.moments.flatMap(\.rows) + (model.data?.clues.flatMap(\.rows) ?? [])
        XCTAssertEqual(model.rows(named).count, named.count, "each id names a value")
    }

    func testAVideoThatACommandAddsOpensInAnEmptyWindow() async throws {
        let service = Service()
        let model = ReadoutModel(backend: service, defaults: defaults)
        model.movieFile = { _ in nil }
        await model.readAll()
        XCTAssertNil(model.chosen)
        service.views["a"] = try Self.view("a")
        service.onChanged?("a")
        await until({ model.data?.id == "a" }, "the only video opens by itself")
    }

    func testARemovedVideoMakesPlaceForTheNextOneAndTheLastOneLeavesTheWindowEmpty() async throws {
        let service = Service()
        service.views = ["a": try Self.view("a"), "b": try Self.view("b")]
        let (model, _) = try await opened(service)
        let list = try XCTUnwrap(model.analyses)
        await model.remove(list[0])
        XCTAssertEqual(model.data?.id, "b")
        // A command in a terminal removes it.
        service.views = [:]
        service.onChanged?("b")
        await until({ model.chosen == nil }, "nothing is chosen")
        XCTAssertNil(model.data)
        XCTAssertNil(model.viewFailure, "a video that somebody removed is no failure")
        XCTAssertEqual(model.analyses, [])
    }

    func testTheFirstMeasurementCountsThePeopleOfThePageAndItsFirstMomentBringsTheMovie() async throws {
        let service = Service()
        service.views = ["a": try Self.plain("a")]
        let (model, _) = try await opened(service)
        XCTAssertFalse(model.canStep(1))
        XCTAssertFalse(model.canStep(-1))
        model.people = 2
        await model.begin(.run)
        XCTAssertEqual(service.calls.filter { $0.hasPrefix("begin") }, ["begin run a 2"], "the menu and the button start the same run")
        service.views["a"] = try Self.view("a")
        service.onRun?(.init(analysis: "a", kind: .run, state: .done, message: "", share: 1))
        await until({ model.momentIndex == 0 }, "the first moment is chosen")
        XCTAssertEqual(model.player.second, model.moments[0].fromSec)
        XCTAssertTrue(model.canStep(1))
    }

    func testAHandOnTheTimeBringsTheDetailsAlongUnlessTheyStay() async throws {
        let (model, _) = try await opened()
        model.seek(model.moments[5].fromSec + 0.5)
        XCTAssertEqual(model.momentIndex, 5)
        model.follows = false
        model.seek(model.moments[2].fromSec + 0.5)
        XCTAssertEqual(model.momentIndex, 5)
    }

    func testATimeIsWrittenAsTheServiceWritesIt() async throws {
        let (model, _) = try await opened()
        let moment = try XCTUnwrap(model.moment)
        XCTAssertEqual(ReadoutTime.clock(ReadoutModel.us(moment.fromSec), tenths: true), moment.at)
        XCTAssertEqual(ReadoutTime.clock(725_000_000), "12:05")
    }

    func testALateAnswerNeverReplacesTheVideoThatWasChosenAfterIt() async throws {
        let service = Service()
        service.views = ["a": try Self.view("a"), "b": try Self.view("b")]
        let (model, _) = try await opened(service)
        service.holds = ["b"]
        let slow = Task { await model.choose("b") }
        await until({ service.held["b"] != nil }, "b is asked for")
        await model.choose("a")
        service.held["b"]?.resume()
        await slow.value
        XCTAssertEqual(model.chosen, "a")
        XCTAssertEqual(model.data?.id, "a")
    }

    func testTheFilmOpensInTheEditorUnlessAnotherVideoWasChosen() async throws {
        let service = Service()
        service.views = ["a": try Self.view("a"), "b": try Self.view("b")]
        let (model, _) = try await opened(service)
        var shown: [String] = []
        model.openEditor = { path, _ in shown.append(path) }
        await model.choose("a")
        await model.makeFilm()
        XCTAssertEqual(shown, ["/made/film.edit.json"])
        XCTAssertEqual(model.written, ["/made/film.edit.json", "/made/film-2.edit.json"])
        XCTAssertTrue(model.keptFilm, "it says that the changed one is still there")

        service.holds = ["film"]
        let slow = Task { await model.makeFilm() }
        await until({ service.held["film"] != nil }, "the film is asked for")
        await model.choose("b")
        service.held["film"]?.resume()
        await slow.value
        XCTAssertEqual(shown.count, 1, "no editor comes up for a video that is no longer shown")
        XCTAssertEqual(model.written, [])
        XCTAssertFalse(model.keptFilm)
    }

    func testARunShowsItsStateAndItsEndReadsTheVideoAgain() async throws {
        let (model, service) = try await opened()
        await model.begin(.run, speakers: 2)
        XCTAssertTrue(model.isRunning)
        await model.begin(.run)
        XCTAssertEqual(service.calls.filter { $0.hasPrefix("begin") }, ["begin run a 2"], "one run at a time")
        service.calls = []
        service.onRun?(.init(analysis: "a", kind: .run, state: .done, message: "", share: 1))
        XCTAssertFalse(model.isRunning)
        await until({ service.calls.contains("view a") }, "the end of a run reads the values again")
        XCTAssertNil(model.problem)
    }

    func testAFailedRunSaysWhyAndAnotherOnesFailureStaysAway() async throws {
        let (model, service) = try await opened()
        service.onRun?(.init(analysis: "other", kind: .run, state: .failed, message: "The movie is gone", share: 0))
        XCTAssertNil(model.problem)
        service.onRun?(.init(analysis: "a", kind: .run, state: .failed, message: "The movie is gone", share: 0))
        XCTAssertEqual(model.problem?.headline.contains("movie is gone"), true)
        service.refusal = .init(sentence: "Nobody said how many people speak")
        await model.begin(.conclude)
        XCTAssertEqual(model.problem?.headline.contains("how many people speak"), true)
    }

    func testAnAnswerGoesToTheVoiceOfTheMomentAndNotToItsName() async throws {
        let (model, service) = try await opened()
        let moment = try XCTUnwrap(model.moment)
        XCTAssertEqual(moment.speaker, "Guest")
        XCTAssertEqual(moment.questions.map(\.answer), Array(repeating: .yes, count: 6), "an answered question stays, so that it can be changed")
        await model.answer("same-topic", "yes", of: moment)
        await model.agreeWithAnswers(of: moment)
        await model.name("B", "  Alice ")
        await model.name("B", "   ")
        XCTAssertEqual(Array(service.calls.suffix(3)), ["answer same-topic yes B", "agree all B", "name B Alice"])
    }

    func testAChosenMomentBringsTheMovieAndTheStepsStopAtTheEnds() async throws {
        let (model, _) = try await opened()
        model.step(-1)
        XCTAssertEqual(model.momentIndex, 0)
        model.choose(moment: model.moments[6].id)
        XCTAssertEqual(model.player.second, model.moments[6].fromSec)
        model.step(1)
        model.step(1)
        XCTAssertEqual(model.momentIndex, 7)
        model.show(clue: "pitch")
        XCTAssertEqual(model.tab, .clues)
        XCTAssertTrue(model.openClues.contains("pitch"))
    }

    func testAZoomAsksForFinerCurvesAndAFitGoesBackToAll() async throws {
        let (model, service) = try await opened()
        model.setWidth(800)
        XCTAssertTrue(model.isFitted)
        model.choose(moment: model.moments[3].id)
        model.zoom(by: 8)
        XCTAssertFalse(model.isFitted)
        await until({ model.finer != nil }, "the finer curves come")
        XCTAssertEqual(service.calls.filter { $0.hasPrefix("lanes") }.count, 1)
        let shown = try XCTUnwrap(model.curves)
        XCTAssertLessThan(shown.toSec - shown.fromSec, 200)
        XCTAssertLessThanOrEqual(ReadoutModel.us(shown.fromSec), model.timeline.startUs)
        model.fitTimeline()
        XCTAssertTrue(model.isFitted)
        XCTAssertEqual(model.curves?.fromSec, 0)
    }

    func testThePointerTakesTheNearestMarkAndASecondPressTheNextOne() {
        let window = TimelineWindow(durationUs: 100_000_000, width: 1000)
        let marks: [(id: String, from: Double, to: Double)] = [("a", 10, 10.2), ("b", 10.4, 10.6), ("c", 50, 60)]
        XCTAssertEqual(SpanMark.pick(marks, at: 101, in: window, last: nil), "a")
        XCTAssertEqual(SpanMark.pick(marks, at: 101, in: window, last: "a"), "b")
        XCTAssertEqual(SpanMark.pick(marks, at: 101, in: window, last: "b"), "a")
        XCTAssertEqual(SpanMark.pick(marks, at: 550, in: window, last: nil), "c")
        XCTAssertNil(SpanMark.pick(marks, at: 300, in: window, last: nil))
    }

    func testACurveHasAHoleWhereNobodyReadAValue() {
        let curve = LaneCurve(id: "voice.pitch/speaker:A", values: [1, 2, nil, 3, nil, nil], from: 0, to: 6, low: 0, high: 4, usual: nil, isHill: false,
                              window: TimelineWindow(durationUs: 6_000_000, width: 600))
        XCTAssertEqual(curve.runs(in: CGSize(width: 600, height: 50)).map { $0.map(\.x) }, [[50, 150], [350]])
    }

    func testOnlyAVideoIsTakenFromADrop() {
        XCTAssertTrue(ReadoutWindowView.isMovie(URL(fileURLWithPath: "/made/a.mp4")))
        XCTAssertTrue(ReadoutWindowView.isMovie(URL(fileURLWithPath: "/made/a.MOV")))
        XCTAssertFalse(ReadoutWindowView.isMovie(URL(fileURLWithPath: "/made/a.png")))
        XCTAssertFalse(ReadoutWindowView.isMovie(URL(string: "https://example.com/a.mp4")!))
    }

    func testTheSettingsOfTheReaderStay() async throws {
        let (model, _) = try await opened()
        XCTAssertTrue(model.follows)
        (model.follows, model.playsChosen, model.showsInspector) = (false, true, false)
        let (again, _) = try await opened()
        XCTAssertEqual([again.follows, again.playsChosen, again.showsInspector], [false, true, false])
    }
}
