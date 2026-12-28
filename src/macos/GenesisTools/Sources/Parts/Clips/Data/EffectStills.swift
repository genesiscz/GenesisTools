import CoreGraphics
import Observation

/// This clip with an effect that it does not have, at one second: a small picture for each, or why it cannot stand there.
/// Nothing is written for it. The service draws one after the other, and only for the ones that a person sees.
@MainActor
@Observable
final class EffectStills {
    private(set) var pictures: [String: CGImage] = [:]
    private(set) var reasons: [String: String] = [:]
    /// The ones whose picture could not be drawn. That says nothing about the effect.
    private(set) var missing: Set<String> = []
    private(set) var second = 0.0
    /// One more for each second that was opened.
    private(set) var turn = 0

    @ObservationIgnored private let backend: ClipsBackend
    @ObservationIgnored private var clip: String?
    /// What one tile shows: an effect at the second that was opened, or an idea of the director where it is seen best.
    struct Wish: Equatable { let key: String; let effect: String; var reference: String?; var second: Double? }

    @ObservationIgnored private var waiting: [Wish] = []
    @ObservationIgnored private var asked: Set<String> = []
    @ObservationIgnored private var work: Task<Void, Never>?

    init(backend: ClipsBackend) { self.backend = backend }

    func open(_ clip: String, at second: Double) {
        close()
        (self.clip, self.second, turn) = (clip, second, turn + 1)
    }

    func close() {
        work?.cancel()
        (work, clip, waiting, asked, pictures, reasons, missing) = (nil, nil, [], [], [:], [:], [])
    }

    /// The tile of an effect came on screen. The newest one is drawn first: a person who scrolls looks there.
    func ask(_ wish: Wish) {
        guard clip != nil, asked.insert(wish.key).inserted else { return }
        waiting.append(wish)
        if work == nil { work = Task { [weak self] in await self?.draw() } }
    }

    /// It went away again before its turn.
    func forget(_ key: String) {
        guard let place = waiting.firstIndex(where: { $0.key == key }) else { return }
        waiting.remove(at: place)
        asked.remove(key)
    }

    private func draw() async {
        while let clip, let wish = waiting.popLast() {
            do {
                let answer = try await backend.call(ClipsAPI.Still.self, .init(clipId: clip, id: wish.reference, effect: wish.reference == nil ? wish.effect : nil, atSec: ((wish.second ?? second) * 100).rounded() / 100, width: 240))
                let image = await ClipEdit.read(answer.path)
                guard !Task.isCancelled, clip == self.clip else { return }
                pictures[wish.key] = image
            } catch {
                guard !Task.isCancelled, clip == self.clip else { return }
                let failure = ClipsService.failure(error, of: "proposal.still")
                if let reason = Self.reason(failure.sentence) { reasons[wish.key] = reason } else {
                    missing.insert(wish.key)
                    HubPerf.log("clips: no picture of \(wish.effect): \(failure.sentence) \(failure.detail)")
                }
            }
        }
        work = nil
    }

    /// "“Beat cut” cannot stand there: this clip has no music" as "This clip has no music"; nil for any other sentence.
    /// What stands in its way already is a reason too, with the names of both.
    static func reason(_ sentence: String) -> String? {
        if sentence.contains("change the same thing at the same time") { return sentence }
        guard let start = sentence.range(of: "cannot stand there")?.upperBound else { return nil }
        let words = sentence[start...].drop { ": .".contains($0) }
        return words.isEmpty ? "It cannot stand at this second" : words.prefix(1).uppercased() + words.dropFirst()
    }
}
