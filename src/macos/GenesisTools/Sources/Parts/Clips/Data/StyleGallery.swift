import CoreGraphics
import Foundation
import Observation

/// The gallery of the caption styles: what there is, the picture of each one, and two moving seconds of this clip in the
/// style that the pointer rests on.
@MainActor
@Observable
final class StyleGallery {
    private(set) var isOpen = false
    private(set) var answer: ClipsCaptions?
    /// Why there are no styles to show. What was read before stays on the page.
    private(set) var failure: ClipsFailure?
    private(set) var pictures: [String: CGImage] = [:]
    /// The style under the pointer.
    private(set) var pointed: String?
    /// The movies that were made since the clip was changed last, by style.
    private(set) var movies: [String: URL] = [:]
    /// The looks beside the layouts, for as long as this clip is open.
    @ObservationIgnored private var row: [String] = []
    /// The style that plays while the pointer rests on none: only for a clip without words, whose own movie shows no captions.
    private(set) var resting: String?
    /// The style whose movie is being made.
    private(set) var making: String?
    /// The controls that a hand moves now.
    private(set) var hand: [String: ClipsValue] = [:]

    @ObservationIgnored private let backend: ClipsBackend
    @ObservationIgnored private var clip: String?
    @ObservationIgnored private var paths: [String: String] = [:]
    @ObservationIgnored private var pause: Task<Void, Never>?
    @ObservationIgnored private var job: String?
    @ObservationIgnored private(set) var reading: Task<Void, Never>?

    /// A pointer that only passes over a tile makes no movie.
    static let rest = Duration.milliseconds(300)

    init(backend: ClipsBackend) { self.backend = backend }

    var chosen: ClipsCaptions.Style? { answer?.chosen.flatMap { style($0.styleId) } }
    func style(_ id: String) -> ClipsCaptions.Style? { answer?.styles.first { $0.id == id } }

    func open() { isOpen = true }

    func close() {
        isOpen = false
        point(at: nil)
        hand = [:]
    }

    /// Another clip: its movies and its choice are its own. The styles stay.
    func leaveClip() {
        close()
        clip = nil
        row = []
        movies = [:]
        answer?.chosen = nil
        answer?.example = nil
        answer?.phrase = nil
        resting = nil
    }

    func read(_ clip: String?, then: (@MainActor () -> Void)? = nil) {
        if clip != self.clip { (movies, resting) = ([:], nil) }
        self.clip = clip
        reading?.cancel()
        reading = Task { [weak self, backend] in
            do {
                let next = try await backend.call(ClipsAPI.CaptionStyles.self, .init(clipId: clip))
                guard let self, !Task.isCancelled else { return }
                (self.answer, self.failure) = (next, nil)
                then?()
                await self.readPictures(next.styles)
            } catch {
                guard let self, !Task.isCancelled else { return }
                let failure = ClipsService.failure(error, of: "captions.styles")
                HubPerf.log("clips: no caption styles: \(failure.sentence)")
                if self.answer == nil { self.failure = failure }
            }
        }
    }

    func readAgain() {
        failure = nil
        read(clip)
    }

    private func readPictures(_ styles: [ClipsCaptions.Style]) async {
        for style in styles {
            guard let path = style.picture, paths[style.id] != path else { continue }
            let image = await ClipEdit.read(path)
            guard !Task.isCancelled else { return }
            if let image { (pictures[style.id], paths[style.id]) = (image, path) }
        }
    }

    /// The clip has another look now, so the movies of before show something else.
    func forgetMovies() {
        movies = [:]
        if pointed == nil, resting != nil { look() }
    }

    // MARK: The pointer

    func point(at id: String?) {
        guard id != pointed else { return }
        pointed = id
        look()
    }

    /// The style that shows when nobody points.
    func rest(on id: String?) {
        guard id != resting else { return }
        resting = id
        if pointed == nil { look() }
    }

    /// The style that the stage plays now.
    private var seen: String? { pointed ?? resting }

    private func look() {
        making = nil
        pause?.cancel()
        if let job {
            // Nobody looks there any more, and the next style must not wait for it.
            self.job = nil
            Task { [backend] in _ = try? await backend.call(ClipsAPI.CancelJob.self, .init(jobId: job)) }
        }
        guard let id = seen, movies[id] == nil else { return }
        pause = Task { [weak self] in
            try? await Task.sleep(for: Self.rest)
            if !Task.isCancelled { await self?.ask(id) }
        }
    }

    private func ask(_ id: String) async {
        guard let clip else { return }
        do {
            let answer = try await backend.call(ClipsAPI.PreviewStyle.self, .init(clipId: clip, styleId: id))
            guard seen == id, clip == self.clip else { return }
            making = answer.job == nil ? nil : id
            job = answer.job?.id
            if let movie = answer.movie { movies[id] = URL(fileURLWithPath: movie) }
        } catch {
            if seen == id { making = nil }
            HubPerf.log("clips: no preview of \(id): \(ClipsService.failure(error, of: "captions.preview").sentence)")
        }
    }

    /// Whether the news is for the gallery: nobody has to read about these jobs.
    func hears(_ job: ClipsJob) -> Bool {
        if job.kind == ClipsAPI.PreviewStyle.picturesJob {
            if job.state == .done { read(clip) }
            return true
        }
        guard job.kind == ClipsAPI.PreviewStyle.name else { return false }
        guard !job.isOpen, let id = job.target.url, id == seen else { return true }
        (self.job, making) = (nil, nil)
        if job.state == .done { Task { await ask(id) } }
        return true
    }

    // MARK: The hand

    func hold(_ id: String, _ value: ClipsValue) { hand[id] = value }
    func release() { hand = [:] }

    /// What a control stands at: under the hand, as a person set it, or as the style has it.
    func value(_ id: String) -> ClipsValue? {
        hand[id] ?? (answer?.chosen?.changes[id] ?? nil) ?? (chosen?.values[id] ?? nil)
    }

    /// The shape and the colour of a box say nothing while there is no box.
    func isIdle(_ param: ClipsParam) -> Bool { param.id.hasPrefix("box-") && value("box")?.text ?? "none" == "none" }

    /// The styles for a short row: the chosen one, then the first of each group.
    /// While the clip is open the row stays as it is, so that a look can be taken back with one more click or key.
    func short(_ now: String?, count: Int = 6) -> [ClipsCaptions.Style] {
        guard let answer else { return [] }
        if row.count == count, now.map(row.contains) ?? true { return row.compactMap(style) }
        let next = row.isEmpty ? began(answer, now, count) : [now].compactMap { $0.flatMap(style) } + row.prefix(count - 1).compactMap(style)
        row = next.map(\.id)
        return next
    }

    private func began(_ answer: ClipsCaptions, _ now: String?, _ count: Int) -> [ClipsCaptions.Style] {
        let chosen = now.flatMap(style)
        let firsts = answer.groups.compactMap { group in answer.styles.first { $0.group == group.id && $0.id != now } }
        return Array(([chosen].compactMap { $0 } + firsts).prefix(count))
    }
}
