import AVFoundation
import CoreImage
import CoreImage.CIFilterBuiltins
import Foundation

/// The person of the edit's movie, as `tools clips scan --matte` cut them out (Parts/Clips/Sensors/MatteSensor.swift):
/// a grey movie beside the clip, white where the person is, and a JSON that says which part of the picture each stretch
/// of it shows. The renderer only composes it, so the preview and the export show the same and no model runs here.
final class PersonMatte: Sendable {
    struct File: Decodable, Equatable {
        struct Box: Decodable, Equatable {
            var x: Double
            var y: Double
            var width: Double
            var height: Double
        }

        struct Span: Decodable, Equatable {
            var fromUs: Int64
            var toUs: Int64
            /// 0...1 of the picture, from the top left.
            var box: Box
        }

        var version: Int
        var movie: String
        var spans: [Span]
    }

    let spans: [File.Span]
    private let feed: MediaFeed

    init(spans: [File.Span], feed: MediaFeed) {
        self.spans = spans
        self.feed = feed
    }

    /// Nil when the edit names no matte, and with a warning when it names one that is missing or broken.
    static func open(project: EditProject, warnings: RenderWarnings) async -> PersonMatte? {
        guard let name = project.matte else { return nil }
        let folder = URL(fileURLWithPath: project.source.video).deletingLastPathComponent()
        let url = URL(fileURLWithPath: name, relativeTo: folder).absoluteURL
        do {
            let file = try JSONDecoder().decode(File.self, from: Data(contentsOf: url))
            guard file.version == 1 else { throw CocoaError(.fileReadUnknown) }
            let movie = url.deletingLastPathComponent().appendingPathComponent((file.movie as NSString).lastPathComponent)
            guard let feed = try await MediaFeed.open(movie, warnings: warnings, grey: true) else { throw CocoaError(.fileReadCorruptFile) }
            return PersonMatte(spans: file.spans, feed: feed)
        } catch {
            HubPerf.log("recorder.matte: \(url.lastPathComponent): \(error.localizedDescription)")
            warnings.skipped(url)
            return nil
        }
    }

    /// The mask of the frame at a source time over `extent`, the picture's rectangle: white is the person, black the rest.
    func mask(atSourceUs us: Int64, extent: CGRect) -> CIImage {
        let nobody = CIImage(color: .black).cropped(to: extent)
        // A matte frame carries the time of its movie frame, rounded to its own clock.
        guard let span = spans.first(where: { us >= $0.fromUs && us < $0.toUs }), let frame = feed.frame(at: us + 500) else { return nobody }
        return Self.place(frame, box: span.box, extent: extent).composited(over: nobody)
    }

    static func place(_ frame: CIImage, box: File.Box, extent: CGRect) -> CIImage {
        guard frame.extent.width > 0, frame.extent.height > 0 else { return CIImage.empty() }
        // Core Image counts y from the bottom; the box counts it from the top.
        let rect = CGRect(x: extent.minX + box.x * extent.width, y: extent.minY + (1 - box.y - box.height) * extent.height,
                          width: box.width * extent.width, height: box.height * extent.height)
        return frame.clampedToExtent()
            .transformed(by: CGAffineTransform(translationX: -frame.extent.minX, y: -frame.extent.minY))
            .transformed(by: CGAffineTransform(scaleX: rect.width / frame.extent.width, y: rect.height / frame.extent.height))
            .transformed(by: CGAffineTransform(translationX: rect.minX, y: rect.minY))
            .cropped(to: rect.intersection(extent))
    }
}

/// What stands behind the person. `person` is their mask on the finished canvas, moved with the picture.
enum MatteLook {
    /// `drawn` is `picture` with something laid over it; the person of `picture` comes back in front of that.
    static func inFront(of drawn: CIImage, picture: CIImage, person: CIImage) -> CIImage {
        let blend = CIFilter.blendWithRedMask()
        blend.inputImage = picture
        blend.backgroundImage = drawn
        blend.maskImage = person
        return (blend.outputImage ?? drawn).cropped(to: picture.extent)
    }

    /// The cut-out look: the picture loses its colour and its detail, and the person keeps both, with a white line.
    static func cutOut(_ picture: CIImage, person: CIImage, amount: Double) -> CIImage {
        let extent = picture.extent, unit = min(extent.width, extent.height)
        let grey = picture.applyingFilter("CIColorControls", parameters: ["inputSaturation": 0, "inputBrightness": -0.08, "inputContrast": 0.95])
            .clampedToExtent().applyingGaussianBlur(sigma: unit * 0.008).cropped(to: extent)
        let grown = person.clampedToExtent().applyingFilter("CIMorphologyMaximum", parameters: ["inputRadius": unit * 0.008])
            .applyingGaussianBlur(sigma: unit * 0.0012).cropped(to: extent)
        let line = CIImage(color: .white).cropped(to: extent)
        let backdrop = inFront(of: grey, picture: line, person: grown)
        let done = inFront(of: backdrop, picture: picture, person: person)
        guard amount < 0.999 else { return done }
        let level = CIImage(color: CIColor(red: amount, green: amount, blue: amount)).cropped(to: extent)
        return inFront(of: picture, picture: done, person: level)
    }

    /// How much the person and the room behind them grow at the end of a depth move, and how far they slide apart.
    static let depthPerson = 0.16, depthRoom = 0.04, depthSlide = 0.012

    /// The depth move: a camera goes towards the person, so they grow faster than the room behind them. What the person
    /// hid is filled from the picture around them. `share` is how much of the layer's time has passed, 0...1.
    static func depth(_ picture: CIImage, person: CIImage, towards point: CGPoint, share: Double) -> CIImage {
        let extent = picture.extent, unit = min(extent.width, extent.height)
        let t = max(0, min(1, share))
        let move = t * t * (3 - 2 * t)
        guard move > 0.0005 else { return picture }
        // Hair and the soft edge belong to the person too, or they stay behind in the room as a ghost.
        let hole = person.clampedToExtent().applyingFilter("CIMorphologyMaximum", parameters: ["inputRadius": unit * 0.014])
            .applyingGaussianBlur(sigma: unit * 0.004).cropped(to: extent)
        // The filling is mixed as the eye sees brightness. In linear light a few bulbs behind a dark cap shone all over it.
        let seen = picture.applyingFilter("CILinearToSRGBToneCurve")
        let room = inFront(of: seen, picture: CIImage(color: .clear).cropped(to: extent), person: hole)
        // Blurred with its own alpha, what lies around the hole runs into it; the wide one reaches the middle. Only the
        // wide one is made opaque: a line of light stood around the hole when the mix of all three was.
        let near = room.clampedToExtent().applyingGaussianBlur(sigma: unit * 0.03).cropped(to: extent)
        let wide = room.clampedToExtent().applyingGaussianBlur(sigma: unit * 0.14).cropped(to: extent)
            .unpremultiplyingAlpha().settingAlphaOne(in: extent)
        let filled = room.composited(over: near.composited(over: wide)).applyingFilter("CISRGBToneCurveToLinear").cropped(to: extent)
        let slide = unit * depthSlide * move
        let anchor = CGPoint(x: extent.minX + point.x * extent.width, y: extent.minY + (1 - point.y) * extent.height)
        let grown = { (image: CIImage, by: Double, aside: Double) -> CIImage in
            image.clampedToExtent()
                .transformed(by: CGAffineTransform(translationX: -anchor.x, y: -anchor.y))
                .transformed(by: CGAffineTransform(scaleX: 1 + by * move, y: 1 + by * move))
                .transformed(by: CGAffineTransform(translationX: anchor.x + aside, y: anchor.y))
                .cropped(to: extent)
        }
        return inFront(of: grown(filled, depthRoom, -slide), picture: grown(picture, depthPerson, slide),
                       person: grown(person, depthPerson, slide))
    }
}
