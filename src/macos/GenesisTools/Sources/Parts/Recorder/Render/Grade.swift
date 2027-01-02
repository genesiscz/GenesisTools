import CoreImage

/// Colour, from the edit's `grade` (src/utils/recording-editor/grade.ts): five numbers for the whole movie and five for a
/// stretch of the source. The numbers change the source picture alone; texts, layers and the frame keep their colour.
struct GradeValues: Codable, Equatable {
    var exposure = 0.0
    var contrast = 1.0
    var saturation = 1.0
    var warmth = 0.0
    var tint = 0.0

    static let neutral = GradeValues()

    /// The numbers with their room and their names, in the order of the page.
    static let fields: [(id: String, title: String, path: WritableKeyPath<GradeValues, Double>, range: ClosedRange<Double>, help: String)] = [
        ("exposure", "Exposure", \.exposure, -2...2, "Stops of light"),
        ("contrast", "Contrast", \.contrast, 0.5...1.5, "How far the dark stands from the light"),
        ("saturation", "Saturation", \.saturation, 0...2, "0 % is black and white"),
        ("warmth", "Warmth", \.warmth, -1...1, "Towards amber, or towards blue"),
        ("tint", "Tint", \.tint, -1...1, "Towards magenta, or towards green"),
    ]

    /// The picture with these numbers. The exposure is light (linear); the others work on the picture as it is seen.
    func draw(on picture: CIImage) -> CIImage {
        guard self != .neutral else { return picture }
        var image = picture
        if exposure != 0 { image = image.applyingFilter("CIExposureAdjust", parameters: [kCIInputEVKey: exposure]) }
        if contrast != 1 || saturation != 1 || warmth != 0 || tint != 0 {
            image = image.applyingFilter("CILinearToSRGBToneCurve")
            if contrast != 1 || saturation != 1 {
                image = image.applyingFilter("CIColorControls", parameters: [kCIInputContrastKey: contrast, kCIInputSaturationKey: saturation])
            }
            if warmth != 0 || tint != 0 {
                var red = 1 + 0.17 * warmth + 0.07 * tint, green = 1 - 0.14 * tint, blue = 1 - 0.17 * warmth + 0.07 * tint
                // The same light as before, so warmth and tint do not also brighten or darken.
                let light = 0.2126 * red + 0.7152 * green + 0.0722 * blue
                (red, green, blue) = (red / light, green / light, blue / light)
                image = image.applyingFilter("CIColorMatrix", parameters: [
                    "inputRVector": CIVector(x: red, y: 0, z: 0, w: 0),
                    "inputGVector": CIVector(x: 0, y: green, z: 0, w: 0),
                    "inputBVector": CIVector(x: 0, y: 0, z: blue, w: 0),
                ])
            }
            image = image.applyingFilter("CIColorClamp").applyingFilter("CISRGBToneCurveToLinear")
        }
        return image.cropped(to: picture.extent)
    }
}

/// The ready grades (GRADE_PRESETS in grade.ts, and grade.cases.json holds the two to each other).
struct GradePreset: Identifiable, Equatable {
    let id: String
    let title: String
    let values: GradeValues

    static let all = [
        GradePreset(id: "original", title: "Original", values: GradeValues()),
        GradePreset(id: "bright", title: "Bright", values: GradeValues(exposure: 0.4, contrast: 0.97)),
        GradePreset(id: "vivid", title: "Vivid", values: GradeValues(contrast: 1.12, saturation: 1.35)),
        GradePreset(id: "warm", title: "Warm", values: GradeValues(saturation: 1.1, warmth: 0.45)),
        GradePreset(id: "cool", title: "Cool", values: GradeValues(saturation: 1.05, warmth: -0.45)),
        GradePreset(id: "drama", title: "Drama", values: GradeValues(exposure: -0.15, contrast: 1.3, saturation: 0.9)),
        GradePreset(id: "faded", title: "Faded", values: GradeValues(exposure: 0.15, contrast: 0.82, saturation: 0.72, warmth: 0.12)),
        GradePreset(id: "night", title: "Night lift", values: GradeValues(exposure: 0.85, contrast: 0.9, saturation: 1.08)),
        GradePreset(id: "mono", title: "Black and white", values: GradeValues(contrast: 1.15, saturation: 0)),
    ]
}

extension EditProject {
    struct Grade: Codable, Equatable {
        struct Stretch: Codable, Equatable, Identifiable {
            var id: String
            var startUs: Int64
            var endUs: Int64
            var exposure = 0.0
            var contrast = 1.0
            var saturation = 1.0
            var warmth = 0.0
            var tint = 0.0

            var values: GradeValues {
                get { GradeValues(exposure: exposure, contrast: contrast, saturation: saturation, warmth: warmth, tint: tint) }
                set { (exposure, contrast, saturation, warmth, tint) = (newValue.exposure, newValue.contrast, newValue.saturation, newValue.warmth, newValue.tint) }
            }
        }

        var all: GradeValues?
        var stretches: [Stretch]?

        /// Nothing to keep: the movie plays as it was recorded.
        var isEmpty: Bool { (all ?? .neutral) == .neutral && (stretches ?? []).isEmpty }

        /// gradeAt in grade.ts: the later stretch wins, else the whole; nil leaves the picture as it is.
        func values(atSourceUs us: Int64) -> GradeValues? {
            let found = stretches?.last { us >= $0.startUs && us < $0.endUs }?.values ?? all
            return found == .neutral ? nil : found
        }
    }
}
