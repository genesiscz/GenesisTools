import Foundation

/// How a finished clip leaves the app.
struct ClipsExportSettings: Decodable, Equatable {
    /// "apps": as loud as the apps play it. "as-is": the sound of the stream stays.
    var loudness: String
    var isEven: Bool { loudness == "apps" }
}

/// What the export did with the loudness, in LUFS.
struct ClipsLoudness: Decodable, Equatable {
    let from: Double?
    let to: Double?

    /// "Louder: -20.6 to -14.4", for the line of the finished export. nil when there is nothing to say.
    var say: String? {
        // Half a unit is less than anybody hears.
        guard let from, let to, abs(to - from) >= 0.5 else { return nil }
        let words = { (value: Double) in value.formatted(.number.precision(.fractionLength(1)).locale(Locale(identifier: "en_US"))) }
        return "\(to > from ? "Louder" : "Quieter"): \(words(from)) to \(words(to))."
    }
}

extension ClipsAPI {
    enum ExportSettings: ClipsMethod {
        static let name = "export.settings.get"
        struct Params: Encodable {}
        typealias Result = ClipsExportSettings
    }

    enum SetExportSettings: ClipsMethod {
        static let name = "export.settings.set"
        struct Params: Encodable { let loudness: String }
        typealias Result = ClipsExportSettings
    }
}
