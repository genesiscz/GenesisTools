import CoreGraphics
import Foundation
import Observation

/// A clip in its layout and nothing on it. The examples of the page Looks are drawn on these: the poster of a clip has its
/// captions and its hook in it, and an example over them could not be read.
@MainActor
@Observable
final class BareStills {
    private(set) var pictures: [String: CGImage] = [:]

    @ObservationIgnored private let backend: ClipsBackend
    @ObservationIgnored private var asked: Set<String> = []
    @ObservationIgnored private var waiting: [String] = []
    @ObservationIgnored private var work: Task<Void, Never>?

    init(backend: ClipsBackend) { self.backend = backend }

    /// Each clip is asked for once. The service keeps the picture until the clip changes.
    func ask(_ clip: String) {
        guard asked.insert(clip).inserted else { return }
        waiting.append(clip)
        if work == nil { work = Task { [weak self] in await self?.draw() } }
    }

    private func draw() async {
        let span = HubPerf.begin("clips.looks.bareStills", "\(waiting.count)", awaits: true)
        defer { span.end() }
        while !waiting.isEmpty {
            let clip = waiting.removeFirst()
            do {
                let answer = try await backend.call(ClipsAPI.Still.self, .init(clipId: clip, bare: true, width: 360))
                pictures[clip] = await ClipEdit.read(answer.path)
            } catch {
                HubPerf.log("clips.looks: no bare picture: \(ClipsService.failure(error, of: ClipsAPI.Still.name).detail)")
            }
        }
        work = nil
    }
}
