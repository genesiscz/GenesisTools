import Foundation
import GenesisKitBase

/// One file of a font with the measures of its letters: a row of fonts.json (src/utils/recording-editor/text-fonts), or of
/// the table of his own fonts (styles/fonts/fonts.json), which has the same shape.
public struct FontRow: Decodable, Sendable {
    public let family: String, title: String, weight: Int, italic: Bool, file: String
    public let capHeight: Double, other: Double
    public let advances: String, tops: String, bottoms: String
}

/// The tables of fonts that the renderer and the pickers read: the bundled one, then the person's own. His own is read
/// again when the file changes, so a font that he adds is there without a restart.
public final class FontTables: @unchecked Sendable {
    public struct Table: Decodable, Sendable {
        /// The characters of `advances`, `tops` and `bottoms`, in their order.
        public let chars: String
        public let fonts: [FontRow]
        /// Where the files of the rows are.
        public fileprivate(set) var folder = URL(fileURLWithPath: "/")
        /// The table of the fonts that he added. Its place says nothing: a bundled table that does not read leaves no gap.
        public fileprivate(set) var isOwn = false

        private enum CodingKeys: String, CodingKey { case chars, fonts }
    }

    public static let shared = FontTables(bundled: bundledFolder(), own: GenesisToolsHome.url("styles/fonts", isDirectory: true))

    private let bundled: Table?
    private let own: URL
    private let lock = NSLock()
    private var ownTable: Table?
    private var ownStamp = ""

    public init(bundled: URL?, own: URL) {
        self.bundled = bundled.flatMap(Self.read)
        self.own = own
    }

    /// The tables as they are now, the bundled one first, and a mark that changes with them.
    public func current() -> (stamp: String, tables: [Table]) {
        var status = stat()
        let found = stat(own.appendingPathComponent("fonts.json").path, &status) == 0
        let stamp = found ? "\(status.st_ino) \(status.st_size) \(status.st_mtimespec.tv_sec).\(status.st_mtimespec.tv_nsec)" : ""
        lock.lock()
        defer { lock.unlock() }
        if stamp != ownStamp {
            ownStamp = stamp
            ownTable = found ? Self.read(own) : nil
            ownTable?.isOwn = true
        }
        return (ownStamp, [bundled, ownTable].compactMap { $0 })
    }

    private static func read(_ folder: URL) -> Table? {
        guard let data = try? Data(contentsOf: folder.appendingPathComponent("fonts.json")), var table = try? JSONDecoder().decode(Table.self, from: data) else { return nil }
        table.folder = folder
        return table
    }

    /// Contents/Resources/text-fonts of the app, else the checkout that this binary was built from.
    public static func bundledFolder() -> URL? {
        var places = [Bundle.main.resourceURL?.appendingPathComponent("text-fonts")]
        if let asked = ProcessInfo.processInfo.environment["GENESIS_TEXT_FONTS_DIR"] { places.insert(URL(fileURLWithPath: asked), at: 0) }
        var up = URL(fileURLWithPath: #filePath)
        while up.path.count > 1, up.lastPathComponent != "src" { up.deleteLastPathComponent() }
        places.append(up.appendingPathComponent("utils/recording-editor/text-fonts"))
        return places.compactMap { $0 }.first { FileManager.default.fileExists(atPath: $0.appendingPathComponent("fonts.json").path) }
    }
}
