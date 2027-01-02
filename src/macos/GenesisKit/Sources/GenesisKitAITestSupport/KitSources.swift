import Foundation

/// The kit's own source files, for tests that hold a rule about them.
public enum KitSources {
    public struct File: Sendable {
        /// Below the package, for example `Sources/GenesisKitAIEngine/Turn.swift`.
        public let path: String
        public let text: String

        public init(path: String, text: String) {
            self.path = path
            self.text = text
        }
    }

    public static func swiftFiles(in folders: [String]) throws -> [File] {
        let package = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()

        return try folders.flatMap { folder in
            let root = package.appendingPathComponent(folder)

            return try FileManager.default.subpathsOfDirectory(atPath: root.path)
                .filter { $0.hasSuffix(".swift") }
                .sorted()
                .map { File(path: "\(folder)/\($0)", text: try String(contentsOf: root.appendingPathComponent($0), encoding: .utf8)) }
        }
    }

    /// The modules that `text` imports. A comment that only names a module is not an import.
    public static func imports(in text: String) -> [String] {
        let statement = #/\s*(?:@\w+(?:\([^)]*\))?\s+)*(?:(?:public|package|internal|private|fileprivate)\s+)?import\s+(?:(?:struct|class|enum|protocol|func|var|let|typealias)\s+)?(\w+)/#

        return text.split(whereSeparator: \.isNewline).compactMap { line in
            line.prefixMatch(of: statement).map { String($0.output.1) }
        }
    }

    /// "<file> imports <module>" for each import that `isForbidden` names.
    public static func forbiddenImports(in files: [File], isForbidden: (String) -> Bool) -> [String] {
        files.flatMap { file in
            imports(in: file.text).filter(isForbidden).map { "\(file.path) imports \($0)" }
        }
    }
}
