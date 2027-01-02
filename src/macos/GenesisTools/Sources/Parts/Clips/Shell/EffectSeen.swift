import Foundation
import Observation

extension ClipsAPI {
    enum EffectFit: ClipsMethod {
        static let name = "effects.fit"
        struct Params: Encodable { let effect: String }
        struct Result: Decodable, Equatable {
            let fits: Int
            let of: Int
            /// Clips that nobody has looked at yet.
            let unknown: Int
        }
    }
}

/// The chosen effect of the page Looks: the clip of the stage with it, and in how many clips it would come. The picture is
/// drawn by the code that exports the clip, and nothing is written.
@MainActor
@Observable
final class EffectSeen {
    enum Picture: Equatable {
        case none, drawing
        case shown(path: String, atSec: Double)
        /// Why it cannot stand in this clip, as a sentence.
        case refused(String)
    }

    struct Question: Equatable { let effect: String; let clip: String; let second: Double }

    private let backend: ClipsBackend
    private(set) var picture = Picture.none
    private(set) var fit: ClipsAPI.EffectFit.Result?
    /// Why the effect cannot stand in this clip, nil when it can.
    var refusal: String? { if case .refused(let why) = picture { why } else { nil } }
    /// The second that the picture over the stage shows.
    var second: Double? { if case .shown(_, let second) = picture { second } else { nil } }
    /// An effect that has something to see is asked about, and its picture is not there: its second is not known yet.
    var isWaiting: Bool { question != nil && second == nil }
    private(set) var question: Question?
    /// Moves when the same picture was drawn again with other values, so that the file is read anew.
    private(set) var turn = 0
    /// True: the page goes on to another effect by itself, so nobody reads why this one cannot stand there.
    @ObservationIgnored var refused: () -> Bool = { false }
    @ObservationIgnored private var drawing: Task<Void, Never>?
    @ObservationIgnored private var counted: String?

    init(backend: ClipsBackend) { self.backend = backend }

    /// A sound and a check have nothing to see.
    static func isSeen(_ effect: ClipsEffect) -> Bool { !["sound", "guards"].contains(effect.group) }

    func look(at effect: ClipsEffect?, on card: ClipCard?) {
        if let effect { count(effect.id) }
        guard let effect, let card, card.gone == nil, Self.isSeen(effect), backend.methods.contains(ClipsAPI.Still.name) else { return clear() }
        let next = Question(effect: effect.id, clip: card.id, second: card.bestSecond)
        guard next != question else { return }
        question = next
        draw(after: .milliseconds(120))
    }

    /// Its controls changed, and the service has saved them.
    func again() { if question != nil { draw(after: .zero) } }

    func clear() {
        drawing?.cancel()
        (question, picture) = (nil, .none)
    }

    private func draw(after pause: Duration) {
        guard let asked = question else { return }
        drawing?.cancel()
        // At once: the picture of the question before belongs to another clip or effect.
        picture = .drawing
        drawing = Task {
            // Somebody who walks over the tiles with the arrows asks for the last one only.
            try? await Task.sleep(for: pause)
            guard !Task.isCancelled else { return }
            do {
                let span = HubPerf.begin("clips.looks.effectStill", asked.clip, awaits: true)
                defer { span.end() }
                let answer = try await backend.call(ClipsAPI.Still.self, .init(clipId: asked.clip, effect: asked.effect, atSec: asked.second, width: 720))
                guard question == asked, !Task.isCancelled else { return }
                picture = .shown(path: answer.path, atSec: answer.atSec ?? asked.second)
                turn += 1
            } catch {
                guard question == asked, !Task.isCancelled else { return }
                picture = .none
                if !refused() { picture = .refused(ClipsService.failure(error, of: ClipsAPI.Still.name).sentence) }
            }
        }
    }

    private func count(_ effect: String) {
        guard counted != effect, backend.methods.contains(ClipsAPI.EffectFit.name) else { return }
        (counted, fit) = (effect, nil)
        Task {
            let span = HubPerf.begin("clips.looks.effectFit", effect, awaits: true)
            defer { span.end() }
            let answer = try? await backend.call(ClipsAPI.EffectFit.self, .init(effect: effect))
            if counted == effect { fit = answer }
        }
    }

    /// "Fits 5 of your 8 clips. 2 are not read yet." One line beside the controls holds no longer sentence.
    static func says(_ fit: ClipsAPI.EffectFit.Result) -> String {
        let rest = fit.unknown == 0 ? "" : fit.unknown == 1 ? " 1 is not read yet." : " \(fit.unknown) are not read yet."
        guard fit.of > 0 else { return fit.unknown == 0 ? "You have no clips yet." : "The app has not looked at your clips yet." }
        if fit.of == 1 { return (fit.fits == 1 ? "Fits your one clip." : "Does not fit your one clip.") + rest }
        return "Fits \(fit.fits == 0 ? "none" : fit.fits == fit.of ? "all" : "\(fit.fits)") of your \(fit.of) clips." + rest
    }
}
