import Foundation
import Observation

/// The stage plays what would be posted. A clip that was changed since its movie was made, or that nobody has drawn yet, is
/// drawn small when it rests on the stage for a moment. It costs a few seconds of work, so walking through the wall asks for
/// nothing, and a clip that could not be drawn is not asked for again.
@MainActor
@Observable
final class StageDrawing {
    private let backend: ClipsBackend
    /// The clip that is drawn now.
    private(set) var clip: String?
    @ObservationIgnored private var job: String?
    @ObservationIgnored private var waiting: Task<Void, Never>?
    @ObservationIgnored private var refused: Set<String> = []
    @ObservationIgnored var rest = Duration.milliseconds(700)
    /// Something newer can be read.
    @ObservationIgnored var drawn: () -> Void = {}

    init(backend: ClipsBackend) { self.backend = backend }

    func look(at card: ClipCard?, isHeld: Bool) {
        waiting?.cancel()
        guard let card, card.previewIsNow == false, card.ready, card.gone == nil, !isHeld, clip != card.id, !refused.contains(card.id), backend.methods.contains(ClipsAPI.Preview.name) else { return }
        waiting = Task { [weak self, rest] in
            try? await Task.sleep(for: rest)
            guard !Task.isCancelled else { return }
            await self?.draw(card.id)
        }
    }

    private func draw(_ id: String) async {
        let span = HubPerf.begin("clips.stage.draw", id, awaits: true)
        defer { span.end() }
        clip = id
        do {
            let answer = try await backend.call(ClipsAPI.Preview.self, .init(clipId: id))
            guard clip == id else { return }
            job = answer.job?.id
            if answer.path != nil { end() }
        } catch {
            HubPerf.log("clips: the stage could not draw \(id): \(ClipsService.failure(error, of: ClipsAPI.Preview.name).sentence)")
            refused.insert(id)
            if clip == id { (clip, job) = (nil, nil) }
        }
    }

    func hear(_ next: ClipsJob) {
        guard let job, next.id == job, !next.isOpen, let id = clip else { return }
        if next.state != .done { refused.insert(id) }
        end()
    }

    private func end() {
        (clip, job) = (nil, nil)
        drawn()
    }
}
