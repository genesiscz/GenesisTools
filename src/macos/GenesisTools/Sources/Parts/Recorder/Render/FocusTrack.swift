import CoreGraphics
import Foundation

/// The frame's camera path (`frame.layout.focusTrack`): which point of the source picture stays in view at a source
/// time. The TypeScript twin is src/utils/recording-editor/focus-track.ts; focus-track.cases.json pins both.
enum FocusTrack {
    static func point(_ track: [EditProject.FocusKey], atUs us: Int64) -> CGPoint? {
        let nextIndex = track.firstIndex { $0.atUs > us }
        guard let from = nextIndex.map({ track[max(0, $0 - 1)] }) ?? track.last else { return nil }
        guard let nextIndex, nextIndex > 0, track[nextIndex].ease != .cut else { return CGPoint(x: from.x, y: from.y) }
        let to = track[nextIndex]
        let t = Double(us - from.atUs) / Double(to.atUs - from.atUs)
        let amount = to.ease == .linear ? t : t * t * (3 - 2 * t)
        return CGPoint(x: from.x + (to.x - from.x) * amount, y: from.y + (to.y - from.y) * amount)
    }

    /// The point as the picture zoom `view` shows it, 0...1 of the zoomed picture; nil without a camera path.
    static func kept(atSourceUs us: Int64, project: EditProject, view: ZoomCurve.View) -> CGPoint? {
        guard let track = project.frame?.layout?.focusTrack, let point = point(track, atUs: us) else { return nil }
        let rect = view.rect
        return CGPoint(x: (point.x - rect.minX) / rect.width, y: (point.y - rect.minY) / rect.height)
    }
}
