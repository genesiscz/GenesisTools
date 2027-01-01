import AVFoundation
import CoreImage
import CoreImage.CIFilterBuiltins
import Foundation

// Round 4 fx-render: the magnifier lens and the 3D tilt camera (the transitions are in RenderTransitions.swift). The edit's
// shape is in EditProject (`transitions`, `lens`, `tilt`) and src/utils/recording-editor/fx.ts; EditRenderer calls
// these per frame, so the preview and every export draw the same.

/// The magnifier lens: a round, magnified copy of the picture under a point, with a ring and a soft shadow, drawn
/// on the zoomed picture so it keeps its size through a zoom.
enum LensLook {
    struct Mark: Equatable {
        /// The lens centre, 0...1 of the source picture from the top left.
        var x: Double
        var y: Double
        var radius: Double
        var magnification: Double
        var ring: String
        var opacity: Double
    }

    /// The lenses at a source time, each fading in and out over 0.2 s of the time it plays (TimelineMap.Shown); a
    /// following lens sits on the pointer the viewer sees (`CursorTrack.pointerPoint`; a movie without a cursor track
    /// holds the lens's own point). The drawn pointer is not magnified: it keeps its size with its hotspot on the lens's
    /// centre, the one point the magnification does not move, so it still points at the right magnified content.
    static func marks(atSourceUs us: Int64, project: EditProject, track: CursorTrack?) -> [Mark] {
        let placed = TimelineMap.placed(project)
        guard let outUs = TimelineMap.outputTime(ofSource: us, placed: placed) else { return [] }
        let pointer = CursorTrack.Pointer(project)
        return (project.lens?.items ?? []).compactMap { lens in
            guard us >= lens.startUs, us < lens.endUs,
                  let shown = TimelineMap.shown(fromUs: lens.startUs, toUs: lens.endUs, placed: placed) else { return nil }
            let opacity = shown.fade(atOutput: outUs, overUs: min(200_000, max(1, shown.playedUs / 3)))
            let point = lens.follow ? track?.pointerPoint(atMs: Double(us) / 1000, pointer: pointer) : nil
            return Mark(x: point?.x ?? lens.x, y: point?.y ?? lens.y, radius: lens.radius, magnification: lens.magnification,
                        ring: lens.ring, opacity: opacity)
        }
    }

    /// Where a source point lands on the picture (Core Image coordinates, y up) under the zoom `view`.
    static func pictureCenter(x: Double, y: Double, view: ZoomCurve.View, picture: CGRect) -> CGPoint {
        let rect = view.scale > 1.0005 ? view.rect : CGRect(x: 0, y: 0, width: 1, height: 1)
        let u = (x - rect.minX) / rect.width
        let v = (y - rect.minY) / rect.height
        return CGPoint(x: picture.minX + u * picture.width, y: picture.minY + (1 - v) * picture.height)
    }

    static func draw(_ marks: [Mark], view: ZoomCurve.View, on picture: CIImage) -> CIImage {
        let extent = picture.extent
        var result = picture
        for mark in marks where mark.opacity > 0.001 {
            let center = pictureCenter(x: mark.x, y: mark.y, view: view, picture: extent)
            // It grows from 85 % as it fades in.
            let radius = mark.radius * min(extent.width, extent.height) * (0.85 + 0.15 * mark.opacity)
            guard radius > 2 else { continue }
            let ring = max(2, radius * 0.045)
            let magnify = CGAffineTransform(translationX: -center.x, y: -center.y)
                .concatenating(CGAffineTransform(scaleX: mark.magnification, y: mark.magnification))
                .concatenating(CGAffineTransform(translationX: center.x, y: center.y))
            let inside = disc(center: center, radius: radius, color: .white)
            let content = picture.clampedToExtent().transformed(by: magnify)
                .applyingFilter("CIBlendWithAlphaMask", parameters: [kCIInputBackgroundImageKey: CIImage.empty(), kCIInputMaskImageKey: inside])
            let border = disc(center: center, radius: radius + ring, color: Looks.color(mark.ring))
            let shadow = disc(center: CGPoint(x: center.x, y: center.y - radius * 0.06), radius: radius * 1.12,
                              color: CIColor(red: 0, green: 0, blue: 0, alpha: 0.5), soft: radius * 0.22)
            var lens = content.composited(over: border).composited(over: shadow)
            if mark.opacity < 0.999 {
                lens = lens.applyingFilter("CIColorMatrix", parameters: ["inputAVector": CIVector(x: 0, y: 0, z: 0, w: mark.opacity)])
            }
            result = lens.composited(over: result).cropped(to: extent)
        }
        return result
    }

    /// A filled circle with a 1.5 px (or `soft`) edge.
    static func disc(center: CGPoint, radius: Double, color: CIColor, soft: Double = 1.5) -> CIImage {
        let gradient = CIFilter.radialGradient()
        gradient.center = center
        gradient.radius0 = Float(max(0, radius - soft))
        gradient.radius1 = Float(radius)
        gradient.color0 = color
        gradient.color1 = CIColor(red: color.red, green: color.green, blue: color.blue, alpha: 0)
        let box = CGRect(x: center.x - radius, y: center.y - radius, width: radius * 2, height: radius * 2)
        return (gradient.outputImage ?? CIImage.empty()).cropped(to: box)
    }
}

/// The 3D tilt camera: the framed picture (with its shadow) turned slightly about two axes and seen in perspective,
/// drifting slowly, with a stronger tilt that settles at the start and comes back at the end.
enum TiltLook {
    struct Pose: Equatable {
        /// Radians about the horizontal axis (top away from the viewer when positive) and the vertical axis.
        var pitch: Double
        var yaw: Double
        /// The picture's scale, so its tilted corners stay on the canvas.
        var scale: Double
    }

    private static func degrees(_ value: Double) -> Double { value * .pi / 180 }

    static func pose(atOutputUs us: Int64, lengthUs: Int64, tilt: EditProject.Tilt) -> Pose? {
        let strength = min(1, max(0, tilt.strength))
        let seconds = Double(us) / 1_000_000
        var pitch: Double
        var yaw: Double
        if tilt.drift {
            pitch = strength * degrees(4 + 1.5 * sin(2 * .pi * seconds / 9 + 1))
            yaw = strength * degrees(6 * sin(2 * .pi * seconds / 13))
        } else {
            pitch = strength * degrees(4)
            yaw = strength * degrees(-5)
        }
        var scale = 1 - 0.07 * strength
        let sweep = max(0.4, strength)
        if tilt.tiltIn, tilt.inMs > 0 {
            let left = 1 - TransitionLook.smooth(min(1, Double(us) / (Double(tilt.inMs) * 1000)))
            pitch += left * degrees(22) * sweep
            yaw -= left * degrees(28) * sweep
            scale *= 1 - 0.14 * left
        }
        if tilt.tiltOut, tilt.outMs > 0 {
            let left = 1 - TransitionLook.smooth(min(1, Double(max(0, lengthUs - us)) / (Double(tilt.outMs) * 1000)))
            pitch += left * degrees(22) * sweep
            yaw += left * degrees(28) * sweep
            scale *= 1 - 0.14 * left
        }
        guard abs(pitch) > 1e-5 || abs(yaw) > 1e-5 || abs(scale - 1) > 1e-5 else { return nil }
        return Pose(pitch: pitch, yaw: yaw, scale: scale)
    }

    /// Where a point of the canvas (Core Image coordinates) lands after the turn about `pivot`, seen from a camera
    /// 2.2 canvas widths away.
    static func project(_ point: CGPoint, pose: Pose, pivot: CGPoint, distance: Double) -> CGPoint {
        let x = Double(point.x - pivot.x), y = Double(point.y - pivot.y)
        let x1 = x * cos(pose.yaw)
        let z1 = x * sin(pose.yaw)
        let y2 = y * cos(pose.pitch) - z1 * sin(pose.pitch)
        let z2 = y * sin(pose.pitch) + z1 * cos(pose.pitch)
        let factor = distance / max(distance * 0.2, distance + z2) * pose.scale
        return CGPoint(x: Double(pivot.x) + x1 * factor, y: Double(pivot.y) + y2 * factor)
    }

    /// The turn of a canvas point (Core Image coordinates) about the canvas centre, seen from 2.2 canvas widths away.
    private static func turning(pose: Pose, canvas: CGSize) -> (CGPoint) -> CGPoint {
        let pivot = CGPoint(x: canvas.width / 2, y: canvas.height / 2)
        let distance = 2.2 * Double(max(canvas.width, canvas.height))
        return { project($0, pose: pose, pivot: pivot, distance: distance) }
    }

    /// The turn as one projective map of the canvas (Core Image coordinates). `project` is a plane turned and seen in
    /// perspective, so the four corners of any layer give this same map: the editor's preview handles follow the
    /// turned picture with it (Looks.sourceToCanvas). Nil for a turn that folds the canvas onto a line.
    static func homography(pose: Pose, canvas: CGSize) -> Homography? {
        Homography(rect: CGRect(origin: .zero, size: canvas), corner: turning(pose: pose, canvas: canvas))
    }

    /// `layer` (whose extent must be `rect`) turned by `pose` about the canvas centre.
    static func apply(_ layer: CIImage, rect: CGRect, pose: Pose, canvas: CGSize) -> CIImage {
        let turn = turning(pose: pose, canvas: canvas)
        let corner = { (x: CGFloat, y: CGFloat) in CIVector(cgPoint: turn(CGPoint(x: x, y: y))) }
        return layer.applyingFilter("CIPerspectiveTransform", parameters: [
            "inputTopLeft": corner(rect.minX, rect.maxY),
            "inputTopRight": corner(rect.maxX, rect.maxY),
            "inputBottomLeft": corner(rect.minX, rect.minY),
            "inputBottomRight": corner(rect.maxX, rect.minY),
        ])
    }

    /// `image` on a clear layer exactly `rect` large, so a perspective transform maps the same corners as another
    /// layer's (the cursor turns with the picture).
    static func pin(_ image: CIImage, to rect: CGRect) -> CIImage {
        image.composited(over: CIImage(color: .clear).cropped(to: rect)).cropped(to: rect)
    }
}
