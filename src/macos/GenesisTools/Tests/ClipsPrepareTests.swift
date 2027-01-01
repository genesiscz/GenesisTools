import AppKit
import XCTest
@testable import GenesisToolsClips

/// Clips that prepare themselves, and jobs that end before their call is answered.
@MainActor
final class ClipsPrepareTests: ClipsWindowCase {
    func testAFinishedPreparationDoesNotHideTheOneThatWaitsForAYes() async throws {
        let model = try await openWindow(try fixture())
        let run = { (id: String, words: String) in
            try JSONDecoder().decode(ClipsPrepareRun.self, from: Data(#"{"id":"\#(id)","source":"bob-plays","sourceId":null,"title":null,"streamer":null,"state":"finished","clip":null,"clips":1,"ready":1,"failed":0,"message":null,"words":\#(words)}"#.utf8))
        }
        model.prepareRuns = [try run("new", "null"), try run("old", #"{"clips":1,"soundSec":10,"workSec":2}"#)]
        XCTAssertEqual(model.prepareRun?.id, "old")
    }

    func testAPreparationIsFollowedAndItsWordsWaitForAYes() async throws {
        let backend = try fixture()
        let model = try await openWindow(backend)
        try await until("the preparations") { model.prepareRun != nil }
        XCTAssertEqual(model.prepareRun?.state, .running)
        XCTAssertEqual(model.prepareRun?.progress, 0.5)
        let finished = #"{"id":"prepare-1","source":"bob-plays","sourceId":"kick-100200","title":null,"streamer":"bob-plays","state":"finished","clip":null,"clips":5,"ready":5,"failed":0,"message":null,"words":{"clips":3,"soundSec":112,"workSec":23}}"#
        backend.onSignal?(.prepare(try JSONDecoder().decode(ClipsPrepareRun.self, from: Data(finished.utf8))))
        XCTAssertEqual(model.prepareRuns.count, 1)
        let reads = backend.calls.filter { $0 == "overview" }.count
        try await until("the list to be read again") { backend.calls.filter { $0 == "overview" }.count > reads - 1 }
        XCTAssertEqual(model.prepareRun?.words?.clips, 3)
        XCTAssertFalse(backend.calls.contains("prepare.words"))
        let quiet = finished.replacingOccurrences(of: #"{"clips":3,"soundSec":112,"workSec":23}"#, with: "null")
        backend.onSignal?(.prepare(try JSONDecoder().decode(ClipsPrepareRun.self, from: Data(quiet.utf8))))
        XCTAssertNil(model.prepareRun, "a finished preparation with nothing left to ask says nothing")
    }

    func testAJobThatEndedBeforeItsCallWasAnsweredDoesNotStayInTheList() async throws {
        let model = try await openWindow(try fixture())
        let job = { (state: String) in
            try JSONDecoder().decode(ClipsJob.self, from: Data(#"{"id":"job-early","kind":"clip.cut","label":"Loading the moment","state":"\#(state)","message":"No room","target":{}}"#.utf8))
        }
        model.heard(try job("failed"))
        XCTAssertEqual(model.notice?.isError, true)
        model.heard(try job("queued"))
        XCTAssertFalse(model.jobs.contains { $0.id == "job-early" })
    }
}
