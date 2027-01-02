import Foundation

/// Asks the compiler whether one text compiles against the modules that this test run built. A test holds with it what
/// must not compile.
public enum SwiftTypecheck {
    public struct Failure: Error, CustomStringConvertible {
        public let description: String
    }

    private static func holdsModules(_ folder: URL) -> Bool {
        let names = (try? FileManager.default.contentsOfDirectory(atPath: folder.path)) ?? []
        return names.contains { $0.hasSuffix(".swiftmodule") }
    }

    /// The errors of `source`, one line each. Empty means that it compiles.
    public static func errors(in source: String, testBundle: Bundle) throws -> [String] {
        let products = testBundle.bundleURL.deletingLastPathComponent()
        // One build system puts the modules into a folder of their own, the other one beside the test bundle.
        let places = [products.appendingPathComponent("Modules"), products]

        guard let modules = places.first(where: holdsModules) else {
            throw Failure(description: "There is no module beside the test bundle (\(products.path)), so no text can be checked.")
        }

        let folder = FileManager.default.temporaryDirectory.appendingPathComponent("typecheck-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: folder) }
        let file = folder.appendingPathComponent("case.swift")
        try source.write(to: file, atomically: true, encoding: .utf8)

        let process = Process()
        process.executableURL = URL(fileURLWithPath: "/usr/bin/xcrun")
        process.arguments = [
            "swiftc", "-typecheck", "-swift-version", "6", "-I", modules.path,
            "-module-cache-path", products.appendingPathComponent("ModuleCache").path, file.path,
        ]
        let output = Pipe()
        process.standardOutput = output
        process.standardError = output
        try process.run()
        let text = String(decoding: output.fileHandleForReading.readDataToEndOfFile(), as: UTF8.self)
        process.waitUntilExit()
        let errors = text.split(whereSeparator: \.isNewline).filter { $0.contains("error:") }.map(String.init)

        guard process.terminationStatus == 0 || !errors.isEmpty else {
            throw Failure(description: "swiftc ended with \(process.terminationStatus) and named no error: \(text)")
        }

        return errors
    }
}
