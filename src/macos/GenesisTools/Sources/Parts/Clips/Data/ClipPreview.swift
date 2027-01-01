import Foundation
import Observation

/// The picture of a clip: the finished 9:16 edit, or the wide source it was cut from. A person judges the result, so it
/// comes first, and an effect that is only selected is shown inside the edit before it is accepted. The service renders
/// it small; the edit on disk never changes for it.
@MainActor
@Observable
final class ClipPreview {
    static let jobKind = "clip.preview"

    enum Picture: String, CaseIterable, Identifiable {
        case result, source
        var id: String { rawValue }
        var title: String { self == .result ? "Result" : "Source" }
    }

    /// What a finished preview shows.
    struct Shown: Equatable {
        let path: String
        let spans: [ClipsSpan]
        /// The effect in it, as the service names it; nil for the edit as it is.
        let reference: String?
    }

    /// Which picture the person wants.
    var picture = Picture.result {
        didSet {
            guard picture != oldValue else { return }
            changed()
            show(plays: player.isPlaying)
            if picture == .result, waits { ask(for: wanted) }
        }
    }
    /// The whole edit as it is, instead of the part around the selected effect.
    var showsWhole = false { didSet { if showsWhole != oldValue { ask(for: wanted) } } }
    private(set) var isRendering = false
    private(set) var failure: ClipsFailure?
    private(set) var shown: Shown?
    /// The result is on screen. False while its first rendering runs, and the source plays meanwhile.
    var isResult: Bool { picture == .result && shown != nil }

    /// Another picture stands in front now.
    @ObservationIgnored var changed: () -> Void = {}
    @ObservationIgnored private let backend: ClipsBackend
    @ObservationIgnored private let player: ClipsPlayer
    @ObservationIgnored private let defaults: UserDefaults
    @ObservationIgnored private var clip: String?
    @ObservationIgnored private var source: (movie: URL, page: URL?)?
    @ObservationIgnored private var wanted: String?
    @ObservationIgnored private var playsNext = false
    /// A prepared clip starts again at its end; in the editor only an effect does.
    @ObservationIgnored private var repeatsWhole = false
    @ObservationIgnored private var job: String?
    /// A preview that ended before the call that asked for it was answered.
    @ObservationIgnored private var early: ClipsJob?
    /// A job wrote the file anew, under the name it had before.
    @ObservationIgnored private var isFresh = false
    /// The source was in front when the edit was asked for: nothing is rendered until the result is wanted.
    @ObservationIgnored private var waits = false
    /// The newest question wins: an answer for an older one is dropped.
    @ObservationIgnored private var turn = 0
    @ObservationIgnored private var work: Task<Void, Never>?

    init(backend: ClipsBackend, player: ClipsPlayer, defaults: UserDefaults) {
        self.backend = backend
        self.player = player
        self.defaults = defaults
    }

    /// A clip starts at its start, wherever the recording before it stood. A finished picture that lies ready shows first.
    func open(clip id: String, movie: String, page: URL?, shows path: String? = nil) {
        close()
        clip = id
        source = (URL(fileURLWithPath: movie), page)
        if let path { shown = Shown(path: path, spans: [], reference: nil) }
        show(plays: false, from: 0)
    }

    /// Renders a clip whose finished picture is on screen already. That one stays until the next is there.
    func follow(clip id: String, movie: String, shows path: String) {
        close()
        picture = .result
        clip = id
        source = (URL(fileURLWithPath: movie), nil)
        shown = Shown(path: path, spans: [], reference: nil)
        repeatsWhole = true
    }

    func close() {
        turn += 1
        work?.cancel()
        cancelJob()
        clip = nil
        source = nil
        shown = nil
        wanted = nil
        waits = false
        failure = nil
        isRendering = false
        showsWhole = false
        repeatsWhole = false
    }

    /// Asks for the edit with this effect in it. Stepping through a list asks once, for the row where it stops.
    func ask(for reference: String?, plays: Bool = false, after rest: Duration = .milliseconds(200)) {
        guard clip != nil else { return }
        wanted = reference
        turn += 1
        let asked = turn
        work?.cancel()
        waits = picture == .source
        if waits {
            if plays { player.play() }
            return
        }
        playsNext = plays
        work = Task { [weak self] in
            try? await Task.sleep(for: rest)
            if !Task.isCancelled { await self?.load(asked) }
        }
    }

    func retry() { ask(for: wanted) }

    func heard(_ job: ClipsJob) {
        guard !job.isOpen else { return }
        guard job.id == self.job else { return early = job }
        self.job = nil
        if job.state == .done {
            isFresh = true
            let asked = turn
            Task { await load(asked) }
        } else if job.state == .failed {
            isRendering = false
            failure = ClipsFailure(sentence: "The picture of the clip could not be drawn.", detail: job.message ?? "")
        }
    }

    private func load(_ asked: Int) async {
        guard asked == turn, let clip else { return }
        let reference = showsWhole ? nil : wanted
        do {
            let answer = try await backend.call(ClipsAPI.Preview.self, .init(clipId: clip, proposalId: reference))
            guard asked == turn else { return }
            failure = nil
            if let path = answer.path, let spans = answer.spans {
                cancelJob()
                isRendering = false
                let next = Shown(path: path, spans: spans, reference: reference)
                // The stretches of a file change only with the file.
                let changes = next.path != shown?.path || next.reference != shown?.reference || isFresh
                shown = next
                isFresh = false
                if picture == .result {
                    if changes { show(plays: playsNext || player.isPlaying) } else if playsNext { player.play() }
                }
                playsNext = false
            } else if let started = answer.job {
                if started.id != job { cancelJob() }
                job = started.id
                isRendering = true
                if let early, early.id == started.id { heard(early) }
            }
        } catch {
            guard asked == turn else { return }
            isRendering = false
            failure = ClipsService.failure(error, of: "clip.preview")
            HubPerf.log("clips: no preview: \(failure?.sentence ?? "")")
        }
    }

    /// A preview nobody waits for any more must not keep the next one waiting.
    private func cancelJob() {
        guard let job else { return }
        self.job = nil
        Task { [backend] in _ = try? await backend.call(ClipsAPI.CancelJob.self, .init(jobId: job)) }
    }

    private func show(plays: Bool, from start: Double? = nil) {
        guard let source else { return }
        let second = start ?? player.second
        if picture == .result, let shown {
            let repeats = repeatsWhole || shown.reference != nil && ClipsPreferences.repeatEffect.value(defaults)
            player.load(URL(fileURLWithPath: shown.path), page: source.page, start: second, spans: shown.spans, repeats: repeats)
        } else {
            player.load(source.movie, page: source.page, start: second)
        }
        if plays { player.play() }
    }

    /// A second outside the part on screen: the whole edit has it.
    func reveal(_ second: Double) {
        guard isResult, let shown, shown.reference != nil, !shown.spans.contains(where: { $0.fromSec <= second && second <= $0.toSec }) else { return }
        showsWhole = true
    }
}
