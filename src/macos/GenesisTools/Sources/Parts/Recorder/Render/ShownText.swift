import Foundation
import GenesisKitEditing

/// A text of the edit on one frame.
struct ShownText {
    /// As it is laid out: with keys for its size in the largest one.
    var note: EditProject.TextNote
    /// How far it has come or gone.
    var opacity: Double
    /// How long it has played since its first frame, which drives how it comes in.
    var sinceUs: Int64
    /// A text with a look; the others are a plate or plain letters.
    var card: TextCardScene?
    /// How a text without a look is sized, turned and seen now.
    var pose = TextCardPose()

    /// A text without a look at one moment.
    static func plate(_ note: EditProject.TextNote, atSourceUs us: Int64) -> (note: EditProject.TextNote, pose: TextCardPose) {
        var drawn = MotionKeys.placed(note, atSourceUs: us)
        let place = drawn.place, (size, wraps) = TextCardScene.laidOut(note)
        drawn.size = size
        if wraps != 1 { drawn.block = EditProject.TextBlock(width: min(0.95, (note.block?.width ?? 0.8) * wraps), align: note.block?.align) }
        return (drawn, TextCardPose(opacity: place.opacity, scale: place.size / max(0.001, size), turn: -place.turn))
    }
}
