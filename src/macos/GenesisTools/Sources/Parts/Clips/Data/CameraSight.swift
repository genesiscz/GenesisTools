import AVFoundation
import Observation
import Vision

/// Where he is in the picture of a recording at the second on screen. Nobody scanned the recording. The place of his camera
/// is known for his usual scene at best: in another one that corner holds a lamp, and he sits in the middle.
@MainActor
@Observable
final class CameraSight {
    /// The part of the picture with him in its middle; nil while he sits in the corner that is known for him.
    private(set) var part: ClipsBox?
    /// He fills the picture, so there is no game to show beside him.
    private(set) var fills = false

    @ObservationIgnored private let output = AVPlayerItemVideoOutput(pixelBufferAttributes: [
        kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA, kCVPixelBufferWidthKey as String: 640, kCVPixelBufferHeightKey as String: 360,
    ])
    @ObservationIgnored private weak var item: AVPlayerItem?

    enum Seen: Equatable { case corner, large(ClipsBox), small(ClipsBox), nobody }

    /// Looks at the picture on screen once.
    func look(at player: ClipsPlayer, camera: ClipsBox?, isSure: Bool, aspect: Double) async {
        guard let now = player.av.currentItem else { return }
        if item !== now {
            item?.remove(output)
            now.add(output)
            item = now
            // A picture that stands gives the new output nothing until it is asked for again.
            if !player.isPlaying { player.seek(player.second) }
        }
        // A stream on a slow line has its first picture late. Another second on the stage ends this look.
        for _ in 0..<120 {
            if let picture = output.copyPixelBuffer(forItemTime: now.currentTime(), itemTimeForDisplay: nil) {
                let faces = await Self.faces(in: picture)
                guard !Task.isCancelled else { return }
                switch Self.seen(faces, camera: camera, isSure: isSure, aspect: aspect) {
                case .corner: if part != nil { (part, fills) = (nil, false) }
                case .large(let next): take(next, fills: true)
                case .small(let next): take(next, fills: false)
                case .nobody: break
                }
                return
            }
            try? await Task.sleep(for: .milliseconds(100))
            guard !Task.isCancelled else { return }
        }
    }

    /// The picture stands still while he only leans.
    private func take(_ next: ClipsBox, fills: Bool) {
        if let part, self.fills == fills, abs(part.x - next.x) + abs(part.y - next.y) < next.width * 0.18 { return }
        (part, self.fills) = (next, fills)
    }

    /// What the faces say, each 0...1 from the top left. Nobody: he looks away, so the picture stays as it is.
    nonisolated static func seen(_ faces: [CGRect], camera: ClipsBox?, isSure: Bool = true, aspect: Double) -> Seen {
        func isHisCorner(_ face: CGRect) -> Bool {
            guard let camera else { return false }
            return CGRect(x: camera.x, y: camera.y, width: camera.width, height: camera.height).contains(CGPoint(x: face.midX, y: face.midY)) && face.height < camera.height * 0.8
        }
        guard let largest = faces.max(by: { $0.height < $1.height }) else { return .nobody }
        if largest.height >= large, !isHisCorner(largest) {
            let width = min(1, 9.0 / 16 / max(0.1, aspect))
            return .large(ClipsBox(x: min(max(0, largest.midX - width / 2), 1 - width), y: 0, width: width, height: 1))
        }
        if faces.contains(where: isHisCorner) { return .corner }
        // Without a corner that a person confirmed the one with the largest face is he. Other faces are in the game, or guests.
        guard camera == nil || !isSure, largest.height >= small else { return .nobody }
        let height = min(1, largest.height * 2.6), width = min(1, height * 1.65 / max(0.1, aspect))
        return .small(ClipsBox(x: min(max(0, largest.midX - width / 2), 1 - width), y: min(max(0, largest.midY - height * 0.46), 1 - height), width: width, height: height))
    }

    /// A face in a corner is at most 0.14 of the picture high; one in front of a camera that fills it begins at 0.2.
    private nonisolated static let large = 0.18
    /// Smaller faces are on a poster in the game.
    private nonisolated static let small = 0.06

    private nonisolated static func faces(in picture: sending CVPixelBuffer) async -> [CGRect] {
        let span = HubPerf.begin("clips.camera.faces", awaits: true)
        defer { span.end() }
        let request = VNDetectFaceRectanglesRequest()
        do {
            try VNImageRequestHandler(cvPixelBuffer: picture).perform([request])
        } catch {
            HubPerf.log("clips.recording: no look at the picture: \(error.localizedDescription)")
        }
        return (request.results ?? []).filter { $0.confidence > 0.4 }.map { CGRect(x: $0.boundingBox.minX, y: 1 - $0.boundingBox.maxY, width: $0.boundingBox.width, height: $0.boundingBox.height) }
    }
}
