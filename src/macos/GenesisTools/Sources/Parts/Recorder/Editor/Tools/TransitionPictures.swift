import CoreImage
import Observation
import SwiftUI

/// Small pictures of one join: the last moment of the clip that leaves and the first one of the clip that comes, as the edit
/// draws them, and between them every transition drawn by the same code as the movie.
@MainActor
@Observable
final class TransitionPictures {
    /// What the two pictures depend on: the join, and the edit without its transitions.
    struct Subject: Equatable {
        let join: String
        let project: EditProject

        init(_ join: EditJoin, in project: EditProject) {
            self.join = join.id
            var plain = project
            plain.transitions = nil
            plain.revision = 0
            self.project = plain
        }
    }

    private struct Sides: @unchecked Sendable {
        let leaves: CGImage
        let comes: CGImage
    }

    private struct Film: @unchecked Sendable { let frames: [CGImage] }

    /// The two pictures; nil until they are drawn.
    private(set) var leaves: CGImage?
    private(set) var comes: CGImage?
    private(set) var stills: [String: CGImage] = [:]
    private(set) var films: [String: [CGImage]] = [:]
    private(set) var hasFailed = false
    @ObservationIgnored private var sides: Sides?
    @ObservationIgnored private var subject: Subject?
    /// The numbers each row's still and film were asked for with. Another window can save other numbers under the same id.
    @ObservationIgnored private var drawnAs: [String: EditProject.TransitionShape] = [:]
    @ObservationIgnored private var filmedAs: [String: EditProject.TransitionShape] = [:]

    typealias Frames = @Sendable (_ project: EditProject, _ atOutput: [Int64], _ cursor: CursorTrack?) async throws -> [CGImage]
    @ObservationIgnored private let frames: Frames

    init(frames: @escaping Frames = { project, times, cursor in
        try await stillFrames(project: project, atOutput: times, zoom: ZoomState(project: project, cursor: cursor), maxHeight: 360)
    }) { self.frames = frames }

    /// What a picture depends on: the numbers, not the name or the origin of the look.
    nonisolated private static func numbers(_ shape: EditProject.TransitionShape) -> EditProject.TransitionShape {
        var plain = shape
        (plain.title, plain.from) = (nil, nil)
        return plain
    }

    /// The last moment of the clip that leaves: 40 ms before the join, but never before the clip itself.
    nonisolated static func leavingMoment(_ join: EditJoin) -> Int64 { join.atUs - min(40_000, join.before.outputDurationUs) }

    static let filmFrames = 14
    nonisolated private static let context = CIContext(options: [.cacheIntermediates: false])

    /// Draws the pictures of a join. The old ones stay until the new ones are there, so that nothing flickers.
    func show(_ join: EditJoin?, project: EditProject, cursor: CursorTrack?, rows: [TransitionLibrary.Row]) async {
        guard let join else { return }
        let next = Subject(join, in: project)
        if next != subject || sides == nil {
            // A hand that drags a text or walks through the joins asks for pictures only when it rests.
            if subject != nil { try? await Task.sleep(for: .milliseconds(180)) }
            guard !Task.isCancelled else { return }
            let span = HubPerf.begin("recorder.transitions.pictures", join.id)
            let made = await draw(next.project, join: join, cursor: cursor)
            span.end()
            guard let drawn = made else {
                if !Task.isCancelled { hasFailed = true }
                return
            }
            guard !Task.isCancelled else { return }
            (sides, subject, hasFailed) = (drawn, next, false)
            (leaves, comes, stills, films) = (drawn.leaves, drawn.comes, [:], [:])
            (drawnAs, filmedAs) = ([:], [:])
        }
        guard let sides else { return }
        let missing = rows.filter { stills[$0.id] == nil || drawnAs[$0.id] != Self.numbers($0.transition) }
        guard !missing.isEmpty else { return }
        for row in missing { drawnAs[row.id] = Self.numbers(row.transition) }
        let drawn = await Task.detached(priority: .userInitiated) {
            missing.compactMap { row in Self.blend(sides, row.transition, at: Self.tellingMoment(row.transition)).map { (row.id, $0, Self.numbers(row.transition)) } }
        }.value
        guard !Task.isCancelled, self.sides?.leaves === sides.leaves else { return }
        for (id, picture, numbers) in drawn where drawnAs[id] == numbers { stills[id] = picture }
    }

    /// Every step of a transition, for the tile under the pointer.
    func film(_ id: String, _ shape: EditProject.TransitionShape) async {
        let numbers = Self.numbers(shape)
        guard films[id] == nil || filmedAs[id] != numbers, let sides else { return }
        films[id] = nil
        filmedAs[id] = numbers
        let film = await Task.detached(priority: .userInitiated) {
            Film(frames: (0..<Self.filmFrames).compactMap { Self.blend(sides, shape, at: (Double($0) + 0.5) / Double(Self.filmFrames)) })
        }.value
        guard self.sides?.leaves === sides.leaves, filmedAs[id] == numbers else { return }
        films[id] = film.frames
    }

    /// The moment that shows best what a transition does: near the middle, and before the colour where it goes through one.
    nonisolated static func tellingMoment(_ shape: EditProject.TransitionShape) -> Double {
        if shape.ms == 0 { return 0 }
        return shape.through == nil ? 0.46 : 0.3
    }

    private func draw(_ project: EditProject, join: EditJoin, cursor: CursorTrack?) async -> Sides? {
        do {
            let images = try await frames(project, [Self.leavingMoment(join), join.atUs + 1_000], cursor)
            guard images.count == 2 else { return nil }
            return Sides(leaves: images[0], comes: images[1])
        } catch {
            HubPerf.log("recorder.transitions.pictures failed at \(join.atUs) µs: \(error.localizedDescription)")
            return nil
        }
    }

    /// One moment of a transition, 240 points wide at most.
    nonisolated private static func blend(_ sides: Sides, _ shape: EditProject.TransitionShape, at progress: Double) -> CGImage? {
        let scale = min(1, 320 / Double(max(sides.leaves.width, sides.leaves.height)))
        let small = { (picture: CGImage) in CIImage(cgImage: picture).transformed(by: CGAffineTransform(scaleX: scale, y: scale)) }
        let live = small(sides.leaves), extent = live.extent.integral
        let mark = TransitionLook.Mark(shape: shape, progress: progress, incoming: false, otherSourceUs: 0, otherRedactions: [])
        let whole = shape.ms == 0 ? (progress < 0.5 ? live : small(sides.comes)) : TransitionLook.blend(live: live.cropped(to: extent), still: small(sides.comes).cropped(to: extent), mark: mark)
        return context.createCGImage(whole, from: extent)
    }
}

/// A transition as a small picture of the chosen join. It plays while the pointer is on it.
struct TransitionPicture: View {
    let row: TransitionLibrary.Row
    let pictures: TransitionPictures
    @State private var isPointed = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        let _ = RenderProbe.hit("recorder.transitionPicture")
        ZStack {
            if let still = pictures.stills[row.id] {
                if isPointed, !reduceMotion, let film = pictures.films[row.id], !film.isEmpty {
                    SwiftUI.TimelineView(.animation(minimumInterval: 1.0 / 30)) { now in Self.fill(film[Self.frame(at: now.date, of: film.count, ms: row.transition.ms)]) }
                } else {
                    Self.fill(still)
                }
            } else {
                Image(systemName: row.plays ? ToolNames[.transitions].symbol : "scissors").font(.system(size: 15, weight: .bold)).foregroundStyle(.white.opacity(0.4))
            }
        }
        .onHover { isPointed = $0 }
        .task(id: Filmed(isPointed: isPointed, shape: row.transition)) { if isPointed, row.plays { await pictures.film(row.id, row.transition) } }
    }

    private struct Filmed: Equatable {
        let isPointed: Bool
        let shape: EditProject.TransitionShape
    }

    static func fill(_ picture: CGImage) -> some View {
        GeometryReader { place in
            Image(decorative: picture, scale: 1).resizable().interpolation(.medium).aspectRatio(contentMode: .fill)
                .frame(width: place.size.width, height: place.size.height)
        }
        .clipped()
    }

    /// Both clips rest for half a second before and after the move, which plays at its real speed.
    nonisolated static func frame(at date: Date, of count: Int, ms: Int) -> Int {
        let rest = 0.5, length = max(0.05, Double(ms) / 1000), at = date.timeIntervalSinceReferenceDate.truncatingRemainder(dividingBy: length + 2 * rest) - rest
        return min(count - 1, max(0, Int(at / length * Double(count))))
    }
}
