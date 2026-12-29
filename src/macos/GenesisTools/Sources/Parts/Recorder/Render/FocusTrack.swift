import CoreGraphics
import Foundation
import GenesisKitEditing

/// The frame's camera path (`frame.layout.focusTrack`): which point of the source picture stays in view at a source
/// time. The TypeScript twin is src/utils/recording-editor/focus-track.ts; focus-track.cases.json pins both.
enum FocusTrack {
    static func point(_ track: [EditProject.FocusKey], atUs us: Int64) -> CGPoint? {
        guard let (from, to, share) = MotionCurve.around(track, us: us, absent: .smooth) else { return nil }
        return CGPoint(x: MotionCurve.mix(from.x, to.x, share), y: MotionCurve.mix(from.y, to.y, share))
    }

    /// The point as the picture zoom `view` shows it, 0...1 of the zoomed picture; nil without a camera path.
    static func kept(atSourceUs us: Int64, project: EditProject, view: ZoomCurve.View) -> CGPoint? {
        guard let track = project.frame?.layout?.focusTrack, let point = point(track, atUs: us) else { return nil }
        let rect = view.rect
        return CGPoint(x: (point.x - rect.minX) / rect.width, y: (point.y - rect.minY) / rect.height)
    }
}
