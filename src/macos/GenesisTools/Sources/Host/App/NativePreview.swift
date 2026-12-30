import Foundation
import GenesisKitBase

/// A home as one spelling: a trailing slash, `.` and `..` parts and symlinks (`/tmp` is `/private/tmp`) name the same
/// folder, so they give the same notification name and a later launch reaches the window that holds the lock.
package func canonicalHome(_ path: String) -> String {
    URL(fileURLWithPath: path).standardizedFileURL.resolvingSymlinksInPath().path
}

package enum NativePreview {
    package static var enabled: Bool { Bundle.main.object(forInfoDictionaryKey: "GenesisToolsPreview") as? Bool == true }
    package static var namespace: String {
        enabled ? (Bundle.main.bundleIdentifier ?? "native-preview") : "com.genesiscz.genesistools"
    }
    package static var root: URL {
        FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
            .appendingPathComponent(namespace, isDirectory: true)
    }
    /// The names of a window's forwarded request and of its answer. They are distributed notifications, which every process
    /// of the login session sees, while the lock is per home: a window started on a sandbox (`GENESIS_TOOLS_HOME`) followed
    /// the requests meant for the real window, and the other way round. A sandbox home carries its path in the name; the real
    /// home keeps the old name, so a window from an older build still takes the request.
    package static func requestPrefix(_ window: String, home: String = GenesisToolsHome.home(), realHome: String = NSHomeDirectory()) -> String {
        let base = namespace + "." + window
        let canonical = canonicalHome(home)
        return canonical == canonicalHome(realHome) ? base : base + ".home:" + canonical
    }

    package static func hubFile(_ name: String) -> URL {
        if enabled { return root.appendingPathComponent("hub", isDirectory: true).appendingPathComponent(name) }
        // Under GenesisToolsHome.home() (GENESIS_TOOLS_HOME), as the face records a rebuild reads beside it.
        return GenesisToolsHome.url("hub")
            .appendingPathComponent(name)
    }
}

/// The widget, the feature settings face (Clicky, dictation and Focus run in it), the Clips window and the Voices window are in staging. They run in the Preview bundles, and in the normal app only on a machine whose
/// owner turned them on with `bun scripts/native/staging.ts on` (the defaults key below). A normal install never has it.
package enum NativeStaging {
    static let defaultsKey = "GenesisToolsStagingFaces"
    package static var facesEnabled: Bool { NativePreview.enabled || UserDefaults.standard.bool(forKey: defaultsKey) }

    /// The feature settings face under both its names (`--clicky` is the old one).
    static let settingsFaces: Set<String> = ["--features", "--clicky"]

    /// The Clips window. Its pictures and its bench are drawn off screen and end by themselves, so they run anywhere.
    static let clipsFace = "--clips"

    /// The Voices window. Its pictures open no microphone and make no sound, so they run anywhere too.
    static let voicesFace = "--voices"

    /// Whether these arguments start a staged face this app may not run. The exceptions are the off-screen Settings
    /// runs, a snapshot (`--features --page <id> --snapshot <png>`, one page drawn, then exit) and a headless run
    /// (`--features --page <id> --headless`): neither starts Clicky nor Flow. The widget has no such mode, so
    /// `--widget --snapshot` is refused like any widget launch.
    /// `--snapshot` with no path after it is refused too: the face would read no snapshot path and start for real.
    static func refuses(_ arguments: [String], facesEnabled: Bool) -> Bool {
        guard !facesEnabled, let face = arguments.first,
              face == "--widget" || face == clipsFace || face == voicesFace || settingsFaces.contains(face) else {
            return false
        }
        if face == clipsFace { return snapshotPath(arguments) == nil && !arguments.contains("--bench") }
        if face == voicesFace { return snapshotPath(arguments) == nil }
        // `--features --headless` (scripts/native/settings-v2.ts) is the same off-screen Settings without a picture.
        return !(settingsFaces.contains(face) && (snapshotPath(arguments) != nil || arguments.contains("--headless")))
    }

    /// The value after `--snapshot`, when there is one and it is not the next flag.
    package static func snapshotPath(_ arguments: [String]) -> String? {
        guard let flag = arguments.firstIndex(of: "--snapshot"), arguments.indices.contains(flag + 1) else { return nil }
        let path = arguments[flag + 1]
        return path.isEmpty || path.hasPrefix("-") ? nil : path
    }
}
