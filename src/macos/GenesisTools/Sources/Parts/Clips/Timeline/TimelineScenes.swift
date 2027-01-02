import AppKit

/// The layouts of a clip as a row of the timeline: where one layout ends and the next one begins. A clip that is arranged in
/// one way has no such row.
extension TimelineContent {
    struct Scene: Equatable {
        let id: String
        /// How the picture is built there: "Face on top".
        let title: String
        /// What happened at its start.
        let say: String
        let from: Double
        let to: Double
        /// The finder was not sure and nobody has looked.
        let isUnsure: Bool
        /// The layout chooser looks at it.
        let isShown: Bool
        /// The layout is only proposed: the clip shows the whole stream.
        var isIdea = false
    }
}

extension TimelineLayout {
    func sceneFrame(_ scene: TimelineContent.Scene, scale: ClipWindow) -> CGRect {
        let left = scale.x(scene.from)
        return CGRect(x: left, y: scenesFrame.minY, width: max(2, scale.x(scene.to) - left - 2), height: scenesFrame.height)
    }

    /// The change of the scene under the pointer, as the index of the scene that starts there.
    func border(at point: CGPoint, _ scenes: [TimelineContent.Scene], scale: ClipWindow) -> Int? {
        guard scenesFrame.contains(point) else { return nil }
        return scenes.indices.dropFirst().first { abs(scale.x(scenes[$0].from) - point.x) < 5 }
    }
}

extension TimelinePainter {
    func drawScenes(_ context: CGContext) {
        guard layout.scenesFrame.height > 0 else { return }
        for (index, scene) in content.scenes.enumerated() {
            var frame = layout.sceneFrame(scene, scale: scale)
            if let border {
                // The two scenes beside a border follow the hand.
                let x = scale.x(border.second)
                if index == border.index { frame = CGRect(x: x, y: frame.minY, width: max(2, frame.maxX - x), height: frame.height) }
                if index == border.index - 1 { frame.size.width = max(2, x - frame.minX) }
            }
            guard frame.maxX > 0, frame.minX < scale.width else { continue }
            if scene.isIdea { idea(frame, TimelineSkin.tool(.layout), context) } else { key(frame, TimelineSkin.tool(.layout), context) }
            if scene.isShown, content.scenes.count > 1 { ring(frame, context) }
            let words = NSAttributedString(string: (scene.isUnsure ? "? " : "") + scene.title, attributes: [.font: TimelineSkin.block(frame.height), .foregroundColor: TimelineSkin.color(scene.isIdea ? .text : .ink)])
            let left = max(playedLeft(frame), frame.minX) + 9, room = min(scale.width, frame.maxX) - left - 6, height = words.size().height
            guard room > 24 else { continue }
            words.draw(with: CGRect(x: left, y: frame.midY - height / 2, width: room, height: height), options: [.usesLineFragmentOrigin, .truncatesLastVisibleLine])
        }
    }
}
