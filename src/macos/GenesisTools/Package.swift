// swift-tools-version: 5.9
import Foundation
import PackageDescription

// GenesisTools.app is a small host plus optional parts (Martin, 2026-10-18: "make it a bit generic so we can pick
// more parts of the native app to not build"). The host (Sources/Host) is the launcher, `--rpc`, the permission
// faces, vault approval, notifications, the microphone, the link router and the permissions window. Each part is one
// library under Sources/Parts; the executable (Sources/GenesisTools) links the host plus the parts this build asks for.
// No part imports another: a part reaches the others only through the host (a face started in its own process) or
// through GenesisKit's `FeatureSettingsPlugin`, which the executable wires up (Sources/GenesisTools/Parts.swift).
//
// `GENESIS_APP_PARTS` names the parts, comma-separated ("" = the host only). Unset = every part, so a plain
// `swift build`, `swift test` and the IDE see the whole app. `src/macos/lib/permissions/parts.ts` is the one table
// of parts on the TypeScript side; its build passes this variable and a scratch path of its own per parts set.
struct AppPart {
    let id: String
    let target: String
    let path: String
    /// Parts a build with this one makes too (parts.ts `requires`). Never a code dependency: the targets stay apart.
    var requires: [String] = []
    /// Optional GenesisKit libraries this part imports besides the full kit (`GenesisKitCharts` for the hub's Usage
    /// mode sunburst). An app compiles a library only when a linked part names it.
    var kits: [String] = []
}

let allParts: [AppPart] = [
    // The feature settings window (`--features`): General, Background, About, plus each linked part's plug-in.
    AppPart(id: "features", target: "GenesisToolsFeatures", path: "Sources/Parts/Features"),
    // The hub, the widget and Clicky have pages in that window, so a build with one of them makes it too.
    AppPart(id: "hub", target: "GenesisToolsHub", path: "Sources/Parts/Hub", requires: ["features"], kits: ["GenesisKitCharts"]),
    AppPart(id: "widget", target: "GenesisToolsWidget", path: "Sources/Parts/Widget", requires: ["features"]),
    AppPart(id: "clicky", target: "GenesisToolsClicky", path: "Sources/Parts/Clicky", requires: ["features"]),
    AppPart(id: "markdown", target: "GenesisToolsMarkdown", path: "Sources/Parts/Markdown"),
    // The recorder (`--recorder`): its menu bar item, the live recordings' controls and the editor windows. It has
    // pages in the feature settings window (Settings → Recorder), so it makes that window too.
    // GenesisKitCamera: the camera (CameraFrameSource, CameraPreviewView) for the camera bubble, without the posture code.
    AppPart(id: "recorder", target: "GenesisToolsRecorder", path: "Sources/Parts/Recorder", requires: ["features"],
            kits: ["GenesisKitCamera", "GenesisKitEditing"]),
    AppPart(id: "meetings", target: "GenesisToolsMeetings", path: "Sources/Parts/Meetings", requires: ["features"]),
    // The doors to the readers of a movie (`--clips-scan`, `--sense`), which are the kit's GenesisKitVideo: each is a
    // process of its own, so a model that hangs or crashes takes no window with it.
    AppPart(id: "sensors", target: "GenesisToolsSensors", path: "Sources/Parts/Sensors", kits: ["GenesisKitVideo"]),
    // The Clips window (`--clips`).
    AppPart(id: "clips", target: "GenesisToolsClips", path: "Sources/Parts/Clips", requires: ["sensors"], kits: ["GenesisKitEditing"]),
    // The Voices window (`--voices`): voices that are learned from a recording, for `tools say` and for Clips.
    AppPart(id: "voices", target: "GenesisToolsVoices", path: "Sources/Parts/Voices"),
    // The Readout window (`--readout`): what was measured in a video, with each value's rule and error.
    AppPart(id: "readout", target: "GenesisToolsReadout", path: "Sources/Parts/Readout", requires: ["sensors"], kits: ["GenesisKitEditing"]),
]

func part(_ id: String) -> AppPart? {
    allParts.first { $0.id == id }
}

let requestedIds: [String]? = ProcessInfo.processInfo.environment["GENESIS_APP_PARTS"].map { value in
    value.split(separator: ",").map { $0.trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty }
}
let unknownIds = (requestedIds ?? []).filter { part($0) == nil }
if !unknownIds.isEmpty {
    fatalError("GENESIS_APP_PARTS names unknown parts: \(unknownIds.joined(separator: ", ")); known: \(allParts.map(\.id).joined(separator: ", "))")
}
let linkedIds = Set((requestedIds ?? allParts.map(\.id)).flatMap { id in [id] + (part(id)?.requires ?? []) })
let linkedParts = allParts.filter { linkedIds.contains($0.id) }

// Typed pieces, joined below: one array expression of all of them is too much for the type checker.
let hostTarget: Target = .target(
    name: "GenesisToolsHost",
    // Only the small base: a host-only build compiles none of the full kit or its external packages (12 s cold).
    dependencies: [.product(name: "GenesisKitBase", package: "GenesisKit")],
    path: "Sources/Host"
)
let fullKit: Target.Dependency = .product(name: "GenesisKit", package: "GenesisKit")

// Every part links the host, the full kit and the optional kit libraries it names, and nothing else; the host links
// only GenesisKitBase.
let partTargets: [Target] = allParts.map { appPart in
    let kits = appPart.kits.map { Target.Dependency.product(name: $0, package: "GenesisKit") }
    return .target(name: appPart.target, dependencies: [.target(name: "GenesisToolsHost"), fullKit] + kits, path: appPart.path)
}

let executableDependencies: [Target.Dependency] =
    [.target(name: "GenesisToolsHost")] + linkedParts.map { Target.Dependency.target(name: $0.target) }
// One define per linked part, read by Sources/GenesisTools/Parts.swift.
let partDefines: [SwiftSetting] = linkedParts.map { SwiftSetting.define("GENESIS_PART_\($0.id.uppercased())") }
let executable: Target = .executableTarget(
    name: "GenesisTools",
    dependencies: executableDependencies,
    path: "Sources/GenesisTools",
    swiftSettings: partDefines
)

// Pure logic (settings, pane order, request parsing, proposals); UI is checked with `--snapshot`
// and `--bench` runs. The exceptions render into a window nobody sees (alpha 0, below the desktop,
// never activated): LiveTimeTests and SessionTranscriptScrollTests, copied from Genesis, and
// WindowTitlebarTests (clicks sent to the title bar strip). It always tests every part.
let testDependencies: [Target.Dependency] = [
    .target(name: "GenesisToolsHost"), .product(name: "GenesisKitTestHooks", package: "GenesisKit"),
    .product(name: "GenesisKitTestSupport", package: "GenesisKit"),
]
    + allParts.map { Target.Dependency.target(name: $0.target) }
let tests: Target = .testTarget(name: "GenesisToolsTests", dependencies: testDependencies, path: "Tests")

// `GENESIS_KIT_BASE_ONLY=1` (set with `GENESIS_APP_PARTS=` by the host-only build in app.ts) makes ../GenesisKit
// declare only GenesisKitBase, so no external package is resolved; the parts and the tests need the full kit, so
// they are not declared then.
let kitBaseOnly = ProcessInfo.processInfo.environment["GENESIS_KIT_BASE_ONLY"] == "1"
if kitBaseOnly && !linkedParts.isEmpty {
    fatalError("GENESIS_KIT_BASE_ONLY=1 builds the host alone; it needs GENESIS_APP_PARTS= (no part)")
}

let package = Package(
    name: "GenesisTools",
    // macOS 14: the session views (GenesisKit Sessions/) use onChange(of:initial:).
    platforms: [.macOS(.v14)],
    // The components shared with Genesis.app (cmux picker, path and copy controls, menu buttons).
    dependencies: [.package(path: "../GenesisKit")],
    targets: kitBaseOnly ? [hostTarget, executable] : [hostTarget] + partTargets + [executable, tests]
)
