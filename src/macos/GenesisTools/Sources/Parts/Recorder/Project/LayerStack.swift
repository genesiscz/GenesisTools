import Foundation
import GenesisKitEditing

extension EditProject {
    static let cameraLayerID = "camera"

    struct MediaLayer: Codable, Equatable, Identifiable {
        /// `.drawing`: curves, outlines and texts with values over time (GenesisKitEditing/Drawing), which the tool that
        /// measured them wrote. No operation makes one.
        enum Kind: String, Codable { case image, video, drawing }
        /// `.picture`: the outlines of a drawing are places of the movie's picture and go with its zoom, frame and crop.
        enum Ground: String, Codable { case picture }
        /// `.movie`: the edit's own movie at the frame that plays; `file` then only names it.
        enum Source: String, Codable { case movie }
        /// `.texts`: under the captions and the texts. `.person`: there too, and the person of the movie stands in front
        /// of it. With source `.movie` that is the cut-out look (MatteLook.cutOut). Nil: over everything.
        enum Depth: String, Codable, CaseIterable { case texts, person }
        /// What a layer with source `.movie` behind the person does; nil is `.cutOut` (MatteLook).
        enum Look: String, Codable { case cutOut = "cut-out", depth }

        /// One place of a layer that moves (MotionKeys).
        struct Key: Codable, Equatable, MotionTimed {
            var atUs: Int64
            var x: Double
            var y: Double
            var width: Double
            var crop: Crop?
            /// Without one a key has the opacity and the turn of the layer.
            var opacity: Double?
            var turn: Double?
            var ease: MotionEase?
        }

        /// A part of the source, 0...1 from its top left.
        struct Crop: Codable, Equatable {
            var x: Double
            var y: Double
            var width: Double
            var height: Double

            /// The part in `extent`, a Core Image rectangle (y from the bottom), in the whole pixels that lie inside it.
            func rect(in extent: CGRect) -> CGRect {
                let left = (extent.minX + x * extent.width - 0.01).rounded(.up)
                let right = (extent.minX + (x + width) * extent.width + 0.01).rounded(.down)
                let low = (extent.minY + (1 - y - height) * extent.height - 0.01).rounded(.up)
                let high = (extent.minY + (1 - y) * extent.height + 0.01).rounded(.down)
                return CGRect(x: left, y: low, width: max(0, right - left), height: max(0, high - low)).intersection(extent)
            }

            func exactRect(in extent: CGRect) -> CGRect {
                CGRect(x: extent.minX + x * extent.width, y: extent.minY + (1 - y - height) * extent.height,
                       width: width * extent.width, height: height * extent.height)
            }
        }

        var id: String
        var kind: Kind
        var file: String
        var startUs: Int64
        var endUs: Int64
        var x = 0.5, y = 0.5, width = 0.35, opacity = 1.0
        /// Degrees, clockwise, about its middle; nil is straight.
        var turn: Double?
        var shape: CameraShape?
        var hidden = false
        var name: String?
        var videoStartMs = 0
        var videoSound = false
        var loop = false
        var source: Source?
        var crop: Crop?
        var behind: Depth?
        var look: Look?
        /// Rounds the corners of a layer that keeps its own shape, as a share of its shorter side.
        var corner: Double?
        /// 0...1: how blurred it is drawn, for a copy of the picture that only fills the canvas.
        var soft: Double?
        /// 0...1: how dark the soft shadow under it is, in the shape of what is seen.
        var shadow: Double?
        /// Only with kind `.drawing`; nil is the canvas.
        var on: Ground?
        /// The ids of the clips that it shows in, for a part of the movie that plays twice; nil shows it in every clip.
        var clips: [String]?
        /// Its places over time, in time order; it wins over the place, the width and the crop, and over the opacity and the
        /// turn where its keys say them.
        var track: [Key]?

        var displayName: String {
            if let name, !name.isEmpty { return name }
            if source == .movie { return "Part of the movie" }
            return URL(fileURLWithPath: file).lastPathComponent
        }
    }

    struct LayerStack: Codable, Equatable {
        var order: [String] = []
        var media: [MediaLayer] = []
    }

    enum LayerRef: Equatable, Identifiable {
        case camera, media(MediaLayer)

        var id: String {
            switch self {
            case .camera: EditProject.cameraLayerID
            case let .media(layer): layer.id
            }
        }

        var displayName: String {
            switch self {
            case .camera: "Camera"
            case let .media(layer): layer.displayName
            }
        }
    }

    /// The layers of one clip, from the back to the front.
    static func layers(_ order: [LayerRef], inClip clip: String?) -> [LayerRef] {
        order.filter { layer in
            guard case let .media(media) = layer, let only = media.clips else { return true }
            return clip.map(only.contains) ?? false
        }
    }

    func layerOrder() -> [LayerRef] {
        let stack = layers ?? LayerStack()
        var byID: [String: LayerRef] = [:]
        if camera != nil { byID[Self.cameraLayerID] = .camera }
        for layer in stack.media where layer.id != Self.cameraLayerID {
            byID[layer.id] = .media(layer)
        }
        var ordered: [LayerRef] = []
        if !stack.order.contains(Self.cameraLayerID), let camera = byID.removeValue(forKey: Self.cameraLayerID) {
            ordered.append(camera)
        }
        for id in stack.order {
            if let layer = byID.removeValue(forKey: id) { ordered.append(layer) }
        }
        for layer in stack.media {
            if let remaining = byID.removeValue(forKey: layer.id) { ordered.append(remaining) }
        }
        return ordered
    }

    enum LayerMove: Equatable, Codable {
        case top, bottom, up, down, index(Int)

        init(from decoder: Decoder) throws {
            let c = try decoder.singleValueContainer()
            if let index = try? c.decode(Int.self) {
                self = .index(index)
                return
            }
            switch try c.decode(String.self) {
            case "top": self = .top
            case "bottom": self = .bottom
            case "up": self = .up
            case "down": self = .down
            default: throw DecodingError.dataCorruptedError(in: c, debugDescription: "Expected top, bottom, up, down or a layer index")
            }
        }

        func encode(to encoder: Encoder) throws {
            var c = encoder.singleValueContainer()
            switch self {
            case .top: try c.encode("top")
            case .bottom: try c.encode("bottom")
            case .up: try c.encode("up")
            case .down: try c.encode("down")
            case let .index(index): try c.encode(index)
            }
        }
    }

    func movingLayer(_ id: String, to move: LayerMove) throws -> EditProject {
        var order = layerOrder().map(\.id)
        guard let from = order.firstIndex(of: id) else { throw LayerError("no layer \(id)") }
        let last = order.count - 1
        let to: Int
        switch move {
        case .top: to = last
        case .bottom: to = 0
        case .up: to = min(from + 1, last)
        case .down: to = max(from - 1, 0)
        case let .index(index): to = min(last, max(0, index))
        }
        guard from != to else { return self }
        order.remove(at: from)
        order.insert(id, at: to)
        var next = self
        next.layers = LayerStack(order: order, media: layers?.media ?? [])
        return next
    }

    private struct LayerError: LocalizedError {
        var errorDescription: String?
        init(_ message: String) { errorDescription = message }
    }

    static func cameraSize(forWidth width: Double, canvas: CGSize) -> Double {
        let short = min(canvas.width, canvas.height)
        guard short > 0 else { return width }
        return width * canvas.width / short
    }

    static func layerWidth(forCameraSize size: Double, canvas: CGSize) -> Double {
        size / cameraSize(forWidth: 1, canvas: canvas)
    }
}

extension EditProject.MediaLayer {
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.init(id: try c.decode(String.self, forKey: .id), kind: try c.decode(Kind.self, forKey: .kind),
                  file: try c.decode(String.self, forKey: .file), startUs: try c.decode(Int64.self, forKey: .startUs),
                  endUs: try c.decode(Int64.self, forKey: .endUs))
        x = try c.decodeIfPresent(Double.self, forKey: .x) ?? x
        y = try c.decodeIfPresent(Double.self, forKey: .y) ?? y
        width = try c.decodeIfPresent(Double.self, forKey: .width) ?? width
        opacity = try c.decodeIfPresent(Double.self, forKey: .opacity) ?? opacity
        turn = try c.decodeIfPresent(Double.self, forKey: .turn)
        shape = try c.decodeIfPresent(EditProject.CameraShape.self, forKey: .shape)
        hidden = try c.decodeIfPresent(Bool.self, forKey: .hidden) ?? hidden
        name = try c.decodeIfPresent(String.self, forKey: .name)
        videoStartMs = try c.decodeIfPresent(Int.self, forKey: .videoStartMs) ?? videoStartMs
        videoSound = try c.decodeIfPresent(Bool.self, forKey: .videoSound) ?? videoSound
        loop = try c.decodeIfPresent(Bool.self, forKey: .loop) ?? loop
        source = try c.decodeIfPresent(Source.self, forKey: .source)
        crop = try c.decodeIfPresent(Crop.self, forKey: .crop)
        behind = try c.decodeIfPresent(Depth.self, forKey: .behind)
        look = try c.decodeIfPresent(Look.self, forKey: .look)
        corner = try c.decodeIfPresent(Double.self, forKey: .corner)
        soft = try c.decodeIfPresent(Double.self, forKey: .soft)
        shadow = try c.decodeIfPresent(Double.self, forKey: .shadow)
        on = try c.decodeIfPresent(Ground.self, forKey: .on)
        clips = try c.decodeIfPresent([String].self, forKey: .clips)
        track = try c.decodeIfPresent([Key].self, forKey: .track)
    }
}

extension EditProject.LayerStack {
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.init(order: try c.decodeIfPresent([String].self, forKey: .order) ?? [],
                  media: try c.decodeIfPresent([EditProject.MediaLayer].self, forKey: .media) ?? [])
    }
}
