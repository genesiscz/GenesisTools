import CoreGraphics
import Foundation
import Observation

/// The ways to hide a word: the ready mixes with two moving seconds of this clip for each, and the ones that he saved.
@MainActor
@Observable
final class HideMixes {
    private(set) var answer: ClipsAPI.HideMixes.Result?
    private(set) var movies: [String: URL] = [:]
    private(set) var posters: [String: CGImage] = [:]
    /// The height that the small pictures show in their middle. It is the same word in all of them.
    private(set) var middle = 0.42
    /// The mixes whose movies are being made.
    private(set) var making: Set<String> = []
    /// The values that a hand moves now.
    private(set) var hand: [String: ClipsValue] = [:]
    /// The values are for the chosen word and not for all of them.
    var isForOne = false

    @ObservationIgnored private let backend: ClipsBackend
    @ObservationIgnored private var clip: String?
    @ObservationIgnored private var jobs: [String: String] = [:]
    @ObservationIgnored private(set) var work: Task<Void, Never>?

    init(backend: ClipsBackend) { self.backend = backend }

    var sets: [ClipsMixSet] { answer?.sets ?? [] }
    func set(_ id: String?) -> ClipsMixSet? { sets.first { $0.id == id } }

    /// Reads the mixes, and asks for the movie of each one that has none, one after the other. A movie stays until the clip is
    /// left: it shows the mix, and one word more or less in the clip changes nothing about that.
    func open(_ clip: String) {
        if clip != self.clip { leave() }
        self.clip = clip
        work?.cancel()
        work = Task { [weak self, backend] in
            do {
                let next = try await backend.call(ClipsAPI.HideMixes.self, .init(clipId: clip))
                guard let self, !Task.isCancelled else { return }
                self.answer = next
                for set in next.sets where self.movies[set.id] == nil && !self.making.contains(set.id) && !Task.isCancelled { await self.ask(set.id) }
            } catch {
                HubPerf.log("clips: no ways to hide a word: \(ClipsService.failure(error, of: "audience.sets").sentence)")
            }
        }
    }

    /// Nobody looks at them any more, so what waits does not have to be drawn.
    func close() {
        work?.cancel()
        hand = [:]
        let open = jobs.values
        (jobs, making) = ([:], [])
        for job in open { Task { [backend] in _ = try? await backend.call(ClipsAPI.CancelJob.self, .init(jobId: job)) } }
    }

    func leave() {
        close()
        (clip, movies, posters, isForOne) = (nil, [:], [:], false)
    }

    private func ask(_ id: String) async {
        guard let clip else { return }
        do {
            let answer = try await backend.call(ClipsAPI.PreviewMix.self, .init(clipId: clip, set: id))
            guard clip == self.clip else { return }
            if let middle = answer.middle { self.middle = middle }
            if let job = answer.job { (jobs[id], _) = (job.id, making.insert(id)) }
            if let poster = answer.poster, let image = await ClipEdit.read(poster) { posters[id] = image }
            if let movie = answer.movie { movies[id] = URL(fileURLWithPath: movie) }
        } catch {
            HubPerf.log("clips: no preview of the mix \(id): \(ClipsService.failure(error, of: "audience.preview").sentence)")
        }
    }

    /// Whether the news is for these pictures: nobody has to read about such jobs.
    func hears(_ job: ClipsJob) -> Bool {
        guard job.kind == ClipsAPI.PreviewMix.name else { return false }
        guard !job.isOpen, let id = job.target.url, jobs[id] == job.id else { return true }
        jobs[id] = nil
        making.remove(id)
        if job.state == .done { Task { await ask(id) } }
        return true
    }

    func hold(_ id: String, _ value: ClipsValue) { hand[id] = value }
    func release() { hand = [:] }

    func took(_ set: ClipsMixSet) {
        answer?.sets.removeAll { $0.id == set.id }
        answer?.sets.append(set)
        // The same name can be another mix now.
        (movies[set.id], posters[set.id]) = (nil, nil)
        Task { await ask(set.id) }
    }

    func forgot(_ set: ClipsMixSet) { answer?.sets.removeAll { $0.id == set.id } }
}
