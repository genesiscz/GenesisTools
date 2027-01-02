import CoreGraphics
import Foundation
import Observation

/// The chooser of the layouts: the moment it looks at, the frames of the source, every layout for this scene, and what a
/// hand moves now. All its pictures are drawn from one frame of the source, so nothing waits for the renderer.
@MainActor
@Observable
final class LayoutEdit {
    struct Moment: Identifiable {
        let scene: String
        let second: Double
        var image: CGImage?
        var id: Double { second }
    }

    /// What a hand holds until the service has answered it.
    struct Hand: Equatable {
        var boxes: [String: ClipsBox] = [:]
        var values: [String: ClipsValue] = [:]
        /// A layout that misses a box, while that box is drawn.
        var layout: String?
        var isEmpty: Bool { boxes.isEmpty && values.isEmpty && layout == nil }
    }

    private(set) var isOpen = false
    private(set) var second = 0.0
    private(set) var frame: CGImage?
    private(set) var moments: [Moment] = []
    private(set) var layouts: [ClipsLayout] = []
    private(set) var hand = Hand()
    /// A layout is taken for every scene of the clip, and not only for the one on screen.
    var takesAll = false

    @ObservationIgnored private let backend: ClipsBackend
    @ObservationIgnored private var movie = ""
    /// The scenes at the time the layouts were read.
    @ObservationIgnored private var readFor: [ClipsScene] = []
    @ObservationIgnored private var loading: Task<Void, Never>?
    @ObservationIgnored private var seeking: Task<Void, Never>?
    @ObservationIgnored private(set) var reading: Task<Void, Never>?

    init(backend: ClipsBackend) { self.backend = backend }

    /// Whether it stands on this movie. A longer clip has a new one.
    func shows(_ detail: ClipsDetail) -> Bool { movie == detail.clip.movie }

    func open(_ detail: ClipsDetail, scenes: [ClipsScene], at second: Double) {
        close()
        (isOpen, movie) = (true, detail.clip.movie)
        show(second)
    }

    /// Some moments of the clip, for a person who sets a frame that has to fit in all of them.
    func readMoments(_ scenes: [ClipsScene]) {
        guard moments.isEmpty, !scenes.isEmpty else { return }
        moments = Self.moments(scenes)
        loading = Task { [weak self, movie] in
            for moment in Self.moments(scenes) {
                let image = await SourceFrame.read(movie, at: moment.second, width: 360)
                guard let self, !Task.isCancelled else { return }
                if let place = self.moments.firstIndex(where: { $0.second == moment.second }) { self.moments[place].image = image }
            }
        }
    }

    func close() {
        for task in [loading, seeking, reading] { task?.cancel() }
        (isOpen, takesAll) = (false, false)
        (frame, moments, layouts, hand) = (nil, [], [], Hand())
    }

    /// The scenes got other borders.
    func follow(_ scenes: [ClipsScene]) {
        for (place, moment) in moments.enumerated() {
            guard let scene = scenes.first(where: { $0.holds(moment.second) })?.id, scene != moment.scene else { continue }
            moments[place] = Moment(scene: scene, second: moment.second, image: moment.image)
        }
    }

    func show(_ next: Double) {
        second = next
        seeking?.cancel()
        seeking = Task { [weak self, movie] in
            let image = await SourceFrame.read(movie, at: next, width: 1280)
            guard let self, !Task.isCancelled, let image else { return }
            self.frame = image
        }
    }

    /// Every layout for the scene. The ones on screen stay until the new ones are there.
    func read(_ clip: String, _ scene: String, of scenes: [ClipsScene]) {
        readFor = scenes
        reading?.cancel()
        reading = Task { [weak self, backend] in
            do {
                let answer = try await backend.call(ClipsAPI.Layouts.self, .init(clipId: clip, span: scene))
                guard let self, !Task.isCancelled else { return }
                self.layouts = answer.layouts
            } catch {
                HubPerf.log("clips: no layouts: \(ClipsService.failure(error, of: "layout.list").sentence)")
            }
        }
    }

    /// The frames changed while nobody looks at the layouts: what was read shows an older clip.
    func forget(unless scenes: [ClipsScene]) { if readFor != scenes, !layouts.isEmpty { layouts = [] } }

    // MARK: The hand

    func hold(_ part: String, _ box: ClipsBox) { hand.boxes[part] = box }
    func hold(_ values: [String: ClipsValue]) { hand.values.merge(values) { _, new in new } }
    func want(_ layout: String?) { hand.layout = layout }

    /// Lets go, unless the hand has something newer by now.
    func release(_ sent: Hand? = nil) {
        if sent == nil || sent == hand { hand = Hand() }
    }

    /// Some moments of every scene, more of a long one, away from the changes.
    static func moments(_ scenes: [ClipsScene], count: Int = 6) -> [Moment] {
        let whole = max(0.1, scenes.reduce(0) { $0 + $1.toSec - $1.fromSec })
        return scenes.flatMap { scene in
            let length = scene.toSec - scene.fromSec, own = max(1, Int((Double(count) * length / whole).rounded()))
            return (0..<own).map { index in
                Moment(scene: scene.id, second: own == 1 ? scene.atSec : scene.fromSec + length * (Double(index) + 0.5) / Double(own))
            }
        }
    }
}
