import Foundation
import Observation

/// The page of one streamer: who he is, his clips and streams, and what counts as a moment for him.
@MainActor
@Observable
final class StreamerModel {
    enum Tab: String, CaseIterable { case clips = "Clips", viewers = "On the site", recordings = "Recordings", moments = "Moments", camera = "Camera" }

    let slug: String
    private let backend: ClipsBackend
    private(set) var page: ClipsLoad<ClipsStreamerPage> = .idle
    private(set) var recordings: ClipsLoad<[ClipsRecordingRow]> = .idle
    private(set) var rules: ClipsLoad<ClipsMomentRules> = .idle
    private(set) var webcam: ClipsLoad<ClipsBox?> = .idle
    /// A picture of his stream, with the camera that the clips found.
    private(set) var cameraSeen: ClipsAPI.GetWebcam.Seen?
    var tab = Tab.clips { didSet { if tab != oldValue { HubMainBusy.measure("clips.streamer.tab") } } }
    /// The reason whose words and seconds stand open.
    var reason = ClipsReason.chat
    var word: String?
    @ObservationIgnored var tell: (ClipsFailure) -> Void = { _ in }
    @ObservationIgnored private var saving: Task<Void, Never>?
    @ObservationIgnored private var turn = 0

    init(slug: String, backend: ClipsBackend) {
        self.slug = slug
        self.backend = backend
    }

    func can(_ method: String) -> Bool { backend.methods.contains(method) }

    var rule: ClipsMomentRules.Rule? { rules.value?.reasons.first { $0.reason == reason } }

    func read(_ overview: ClipsOverview?, row: ClipsStreamerRow?) async {
        async let page: Void = readPage(overview, row)
        async let recordings: Void = readRecordings(overview)
        async let rules: Void = readRules()
        async let webcam: Void = readWebcam()
        _ = await (page, recordings, rules, webcam)
    }

    private func readPage(_ overview: ClipsOverview?, _ row: ClipsStreamerRow?) async {
        let span = HubPerf.begin("clips.streamer.page", slug, awaits: true)
        defer { span.end() }
        if page.value == nil { page = .loading }
        do {
            if can(ClipsAPI.Streamer.name) { return page = .loaded(try await backend.call(ClipsAPI.Streamer.self, .init(streamer: slug))) }
        } catch {
            if page.value == nil { page = .failed(ClipsService.failure(error, of: ClipsAPI.Streamer.name)) }
            return
        }
        // A service without this answer: what the overview says about him.
        guard let known = overview?.streamers.first(where: { $0.slug == slug }) else {
            return page = .failed(ClipsFailure(sentence: "Nobody with this name is in the list."))
        }
        let own = overview?.recordings.filter { $0.streamer == slug } ?? []
        page = .loaded(ClipsStreamerPage(row: row ?? ClipsStreamerRow(known, mark: 0), sites: own.map(\.site).reduce(into: []) { if !$0.contains($1) { $0.append($1) } }, last: nil,
                                         recordings: own.count, may: .init(say: StreamerVerdict(known).words, quote: nil, url: nil), face: nil, neverCutOut: nil))
    }

    private func readRecordings(_ overview: ClipsOverview?) async {
        let span = HubPerf.begin("clips.streamer.recordings", slug, awaits: true)
        defer { span.end() }
        if recordings.value == nil { recordings = .loading }
        do {
            if can(ClipsAPI.StreamerRecordings.name) { return recordings = .loaded(try await backend.call(ClipsAPI.StreamerRecordings.self, .init(streamer: slug)).recordings) }
        } catch {
            if recordings.value == nil { recordings = .failed(ClipsService.failure(error, of: ClipsAPI.StreamerRecordings.name)) }
            return
        }
        recordings = .loaded((overview?.recordings ?? []).filter { $0.streamer == slug }.map {
            ClipsRecordingRow(recordingId: $0.id, title: $0.title, startedAt: nil, durationSec: $0.durationSec, chat: nil, moments: $0.spikes, clips: 0, note: nil)
        })
    }

    private func readRules() async {
        let span = HubPerf.begin("clips.streamer.rules", slug, awaits: true)
        defer { span.end() }
        guard can(ClipsAPI.Moments.name) else { return rules = .failed(.newerService("What counts as a moment")) }
        if rules.value == nil { rules = .loading }
        do { take(try await backend.call(ClipsAPI.Moments.self, .init(streamer: slug))) } catch {
            if rules.value == nil { rules = .failed(ClipsService.failure(error, of: ClipsAPI.Moments.name)) }
        }
    }

    private func readWebcam() async {
        let span = HubPerf.begin("clips.streamer.webcam", slug, awaits: true)
        defer { span.end() }
        do {
            let read = try await backend.call(ClipsAPI.GetWebcam.self, .init(streamer: slug))
            if cameraSeen != read.seen { cameraSeen = read.seen }
            webcam = .loaded(read.box)
        } catch { webcam = .failed(ClipsService.failure(error, of: ClipsAPI.GetWebcam.name)) }
    }

    /// His yes to the place that the app found.
    func saveCamera(_ box: ClipsBox, on clip: String) {
        HubMainBusy.measure("clips.streamer.saveCamera")
        Task {
            do {
                let span = HubPerf.begin("clips.streamer.saveCamera", slug, awaits: true)
                defer { span.end() }
                webcam = .loaded(try await backend.call(ClipsAPI.SetWebcam.self, .init(streamer: slug, box: box, clipId: clip)).box)
            } catch { tell(ClipsService.failure(error, of: ClipsAPI.SetWebcam.name)) }
        }
    }

    /// Loads the chat of a stream, so that its words can be counted. The page is read again when the job ends.
    func readChat(at address: String) {
        HubMainBusy.measure("clips.streamer.readChat")
        Task {
            do {
                let span = HubPerf.begin("clips.streamer.readChat", slug, awaits: true)
                defer { span.end() }
                _ = try await backend.call(ClipsAPI.OpenRecording.self, .init(url: address))
            } catch { tell(ClipsService.failure(error, of: ClipsAPI.OpenRecording.name)) }
        }
    }

    private func take(_ read: ClipsMomentRules) {
        rules = .loaded(read)
        if rule == nil, let first = read.reasons.first { reason = first.reason }
        if word == nil || !read.words.contains(where: { $0.id == word }) { word = words(of: reason).first?.id }
    }

    /// The words that belong to a reason: what the chat writes, or what he says.
    func words(of reason: ClipsReason) -> [ClipsMomentRules.Word] {
        let who = reason == .chat ? "chat" : reason == .said ? "he" : ""
        return rules.value?.words.filter { $0.who == who } ?? []
    }

    func open(_ next: ClipsReason) {
        HubMainBusy.measure("clips.streamer.reason")
        reason = next
        word = words(of: next).first?.id
    }

    // MARK: Changes. The window shows each one at once; the newest one is saved when the hand rests.

    /// A click on the dots: one more, and after three none.
    func turn(dots rule: ClipsMomentRules.Rule) {
        HubMainBusy.measure("clips.streamer.dots")
        change(rule.reason, after: 0.3) { $0.dots = (rule.dots + 1) % 4 }
    }

    func set(before: Double? = nil, after: Double? = nil) {
        change(reason, after: 0.4) {
            if let before { $0.beforeSec = min(120, max(0, before)).rounded() }
            if let after { $0.afterSec = min(120, max(0, after)).rounded() }
        }
    }

    private func change(_ reason: ClipsReason, after delay: Double, _ change: (inout ClipsMomentRules.Rule) -> Void) {
        guard var shown = rules.value, let index = shown.reasons.firstIndex(where: { $0.reason == reason }) else { return }
        change(&shown.reasons[index])
        rules = .loaded(shown)
        let rule = shown.reasons[index]
        saving?.cancel()
        saving = Task {
            try? await Task.sleep(for: .seconds(delay))
            if !Task.isCancelled { await save(rule, for: slug) }
        }
    }

    /// The same numbers for every streamer.
    func useForAll() {
        HubMainBusy.measure("clips.streamer.useForAll")
        guard let rule else { return }
        Task {
            await save(rule, for: nil)
            // The answer for all of them has no stream to try it on, so his own page is read again.
            await readRules()
        }
    }

    private func save(_ rule: ClipsMomentRules.Rule, for streamer: String?) async {
        let span = HubPerf.begin("clips.streamer.saveRule", slug, awaits: true)
        defer { span.end() }
        turn += 1
        let own = turn
        do {
            let read = try await backend.call(ClipsAPI.SetMoments.self, .init(streamer: streamer, reason: rule.reason, dots: rule.dots, beforeSec: rule.beforeSec, afterSec: rule.afterSec))
            if own == turn, streamer != nil { take(read) }
        } catch {
            tell(ClipsService.failure(error, of: ClipsAPI.SetMoments.name))
            await readRules()
        }
    }

    func set(word: String, who: String, on: Bool?) {
        HubMainBusy.measure("clips.streamer.setWord")
        Task {
            do {
                let span = HubPerf.begin("clips.streamer.setWord", slug, awaits: true)
                defer { span.end() }
                take(try await backend.call(ClipsAPI.SetWord.self, .init(streamer: slug, word: word, who: who, on: on)))
            } catch { tell(ClipsService.failure(error, of: ClipsAPI.SetWord.name)) }
        }
    }

    func watch(_ after: ClipsStreamerRow.After, count: Int? = nil) async -> [ClipsStreamerRow]? {
        let span = HubPerf.begin("clips.streamer.watch", slug, awaits: true)
        defer { span.end() }
        do { return try await backend.call(ClipsAPI.Watch.self, .init(streamer: slug, after: after, count: count, watched: true)).streamers } catch {
            tell(ClipsService.failure(error, of: ClipsAPI.Watch.name))
            return nil
        }
    }
}
