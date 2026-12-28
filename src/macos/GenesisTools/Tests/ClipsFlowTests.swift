import AVFoundation
import XCTest
@testable import GenesisToolsClips

/// The whole way from a recording to a finished clip, through the window's own model and the real service. It reads the
/// site, runs the scan and renders, so it runs only when `CLIPS_FLOW_RECORDING` names a recording that was found before.
/// `GENESIS_TOOLS_HOME` must be a scratch home; `GENESIS_TOOLS_BIN` and `GENESIS_TOOLS_APP_HOME` name the checkout and the
/// app that scans. It never transcribes.
@MainActor
final class ClipsFlowTests: ClipsWindowCase {
    private var steps: [(String, Double)] = []

    /// Waits for a step and prints how long it took.
    @discardableResult
    private func step(_ what: String, within limit: Double, _ ready: () -> Bool) async throws -> Double {
        let start = ContinuousClock.now
        while !ready() {
            let waited = (ContinuousClock.now - start) / .seconds(1)
            if waited > limit { throw Failure(what: "\(what): not after \(Int(limit)) s") }
            try await Task.sleep(for: .milliseconds(5))
        }
        let took = (ContinuousClock.now - start) / .seconds(1)
        steps.append((what, took))
        print("clips flow: \(what) \(String(format: "%.2f", took)) s")
        return took
    }

    private struct Failure: Error { let what: String }

    private func job(_ kind: String, _ model: ClipsWindowModel, within limit: Double) async throws {
        try await step("\(kind) starts", within: 20) { model.jobs.contains { $0.kind == kind } || model.notice?.isError == true }
        try await step(kind, within: limit) { !model.jobs.contains { $0.kind == kind } }
        if let notice = model.notice, notice.isError { throw Failure(what: "\(kind): \(notice.text)") }
    }

    private func scratchModel(_ environment: [String: String]) throws -> ClipsWindowModel {
        let home = try XCTUnwrap(environment["GENESIS_TOOLS_HOME"], "the flow needs a scratch home")
        XCTAssertTrue(home.hasPrefix("/tmp/"), "the flow never writes into a real home")
        let model = ClipsWindowModel(backend: ClipsService(), player: ClipsPlayer(defaults: defaults, silent: true), defaults: defaults)
        model.start()
        return model
    }

    func testARecordingBecomesAFinishedClip() async throws {
        let environment = ProcessInfo.processInfo.environment
        guard let vod = environment["CLIPS_FLOW_RECORDING"] else { throw XCTSkip("CLIPS_FLOW_RECORDING is not set") }
        let model = try scratchModel(environment)
        try await step("service and overview", within: 60) { model.overview.value != nil }
        let spikes = try await model.backend.call(ClipsAPI.Activity.self, .init(vodId: vod)).spikes
        let from = try XCTUnwrap(environment["CLIPS_FLOW_FROM"].flatMap(Double.init) ?? spikes.first?.fromSec)
        await model.startJob(ClipsAPI.Cut.self, .init(vodId: vod, fromSec: from, toSec: from + 30, quality: "480p"))
        try await job("clip.cut", model, within: 240)
        guard case .clip(let id) = model.notice?.link else { throw Failure(what: "the cut named no clip") }
        model.open(clip: id)
        try await step("clip opens", within: 20) { model.clip.value != nil }

        model.findEffects()
        try await job("clip.scan", model, within: 400)
        try await job("clip.propose", model, within: 60)
        try await step("proposals show", within: 20) { model.proposals.contains { $0.state == .proposed } }
        print("clips flow: webcam question \(model.webcam.map { $0.box.words } ?? "none")")
        if model.showsWebcam {
            model.answerWebcam(model.webcam?.box)
            try await step("webcam saved", within: 20) { model.preview.picture == .result }
            await model.refreshClip(id)
        }
        for proposal in model.proposals { print("clips flow: proposal \(proposal.id) \(proposal.size) at \(proposal.atSec): \(proposal.reason)") }

        for _ in 0..<2 {
            guard let open = model.proposals.first(where: { $0.state == .proposed && !["cut-warning", "do-not-clip", "own-captions"].contains($0.effect) })
            else { break }
            model.pick(proposal: open.id)
            try await step("preview of \(open.id)", within: 180) { model.preview.shown?.reference == model.reference(open) && !model.preview.isRendering }
            model.decide(proposal: open.id, accept: true)
            try await step("\(open.id) accepted", within: 30) { model.proposals.first { $0.id == open.id }?.state == .accepted || model.notice?.isError == true }
        }
        XCTAssertGreaterThanOrEqual(model.proposals.count { $0.state == .accepted }, 1)

        model.preview.showsWhole = true
        try await step("preview of the whole clip", within: 180) { model.preview.shown?.reference == nil && model.preview.shown != nil && !model.preview.isRendering }
        let small = AVURLAsset(url: URL(fileURLWithPath: try XCTUnwrap(model.preview.shown).path))
        let track = try await small.loadTracks(withMediaType: .video)
        let rate = try await XCTUnwrap(track.first).load(.nominalFrameRate)
        print("clips flow: the preview has \(rate) frames a second")
        XCTAssertLessThanOrEqual(rate, 30.5)

        model.type(title: "A title from the flow", for: id)
        try await step("title saved", within: 10) { model.unsavedTitles.isEmpty }
        model.notice = nil
        model.export()
        try await job("clip.export", model, within: 400)
        guard case .reveal(let path) = model.notice?.link else { throw Failure(what: "the export named no file") }
        let movie = AVURLAsset(url: URL(fileURLWithPath: path))
        let pictures = try await movie.loadTracks(withMediaType: .video)
        let picture = try await XCTUnwrap(pictures.first).load(.naturalSize)
        XCTAssertEqual(picture, CGSize(width: 1080, height: 1920))
        print("clips flow: \(path)")
        print("clips flow: all \(String(format: "%.1f", steps.reduce(0) { $0 + $1.1 })) s")
    }

    /// A folder of downloaded clips becomes drafts; one is picked, changed, exported by the Publish sheet and looked at. It
    /// never posts.
    func testAFolderBecomesDraftsAndOneIsReadyToPublish() async throws {
        let environment = ProcessInfo.processInfo.environment
        guard let folder = environment["CLIPS_FLOW_FOLDER"] else { throw XCTSkip("CLIPS_FLOW_FOLDER is not set") }
        let model = try scratchModel(environment)
        try await step("service and first page", within: 60) { model.overview.value != nil }
        let drafts = { model.overview.value?.drafts ?? [] }
        model.prepare(folder)
        try await step("preparation starts", within: 30) { model.prepareRun?.state == .running || model.notice?.isError == true }
        try await step("first draft shows", within: 900) { drafts().contains { $0.ready } || model.prepareRun?.state != .running }
        try await step("preparation ends", within: 900) { !model.prepareRuns.contains { $0.state == .running } }
        try await step("every finished clip shows as finished", within: 20) { drafts().allSatisfy(\.ready) }
        for run in model.prepareRuns { print("clips flow: run \(run.state) \(run.ready) of \(run.clips), failed \(run.failed): \(run.message ?? "") words \(run.words.map { "\($0.clips) clips, \($0.soundSec) s" } ?? "none")") }
        for draft in drafts() { print("clips flow: draft \(draft.id) \(draft.durationSec) s \(draft.state) ready \(draft.ready) preview \(draft.preview != nil) poster \(draft.poster != nil): \(draft.reasons.joined(separator: "; ")) | \(draft.notes.joined(separator: "; "))") }
        let first = try XCTUnwrap(drafts().first { $0.ready && $0.state == .draft })
        _ = try await model.backend.call(ClipsAPI.SetDraft.self, .init(clipId: first.id, state: .picked))
        try await step("best picture loaded", within: 300) { !model.jobs.contains { $0.kind == "clip.quality" } }

        model.open(clip: first.id)
        try await step("clip view opens", within: 20) { model.clip.value != nil }
        print("clips flow: webcam question \(model.webcam.map { $0.box.words } ?? "none")")
        if model.showsWebcam { model.answerWebcam(model.webcam?.box) }
        for proposal in model.proposals { print("clips flow: proposal \(proposal.id) \(proposal.state) at \(proposal.atSec): \(proposal.reason)") }
        try await step("result shows", within: 180) { model.preview.shown != nil || model.preview.failure != nil }
        model.type(title: "A title from the flow", for: first.id)

        model.leave()
        await model.loadOverview()
        let overview = try XCTUnwrap(model.overview.value), row = overview.clips.first { $0.id == first.id }
        let publish = PublishModel(backend: model.backend, clip: first.id, title: row?.title ?? first.title, poster: first.poster, streamer: row?.streamer ?? first.streamer, channels: overview.channels)
        model.isHeardByPage = { publish.hear($0) }
        publish.load()
        try await step("movie exported by the sheet", within: 400) { publish.movie == .ready || { if case .failed = publish.movie { true } else { false } }() }
        XCTAssertEqual(publish.movie, .ready)
        try await step("the look at the post", within: 120) { !publish.active.isEmpty && publish.active.allSatisfy { !$0.isStale || $0.preview.failure != nil } }
        for site in publish.active {
            print("clips flow: \(site.platform) ready \(site.preview.value?.ready ?? false) \(site.preview.failure?.sentence ?? "") caption \(site.preview.value?.caption.count ?? 0) letters, findings \(site.preview.value?.findings.map { "\($0.status): \($0.message)" } ?? [])")
        }
        XCTAssertTrue(publish.caption.hasPrefix("A title from the flow"))
        XCTAssertFalse(publish.isSent)
    }
}
