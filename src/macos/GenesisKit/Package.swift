// swift-tools-version: 6.2
import Foundation
import PackageDescription

// The SwiftUI components GenesisTools.app and Genesis.app share: the cmux target picker, path and
// copy controls, menu buttons, badges, the hover styles and the instant tooltip. GenesisTools
// depends on it as `../GenesisKit`; Genesis (GenesisPlayground) as
// `../../../../GenesisTools/src/macos/GenesisKit`. See README.md for the rules.
//
// Optional parts live in libraries of their own, so an app compiles only what it imports (Martin, 2026-10-14/15):
// `GenesisKitCharts` (sunburst, treemap, donut, ring, health bar) and `GenesisKitOverlay` (screen effects) may be
// imported by any app, and so may `GenesisKitCamera` (one webcam, its grant and preview; the recorder's camera bubble);
// `GenesisKitPosture` (PostureWatcher: pose and posture rules, re-exporting the camera) and `GenesisKitDisk` (Disk
// Manager: disk providers) are Genesis's. GenesisTools.app links `GenesisKit` and imports the others only where it
// uses them. They reach core helpers through `package` access, not `public`.
//
// `GENESIS_KIT_BASE_ONLY=1` declares GenesisKitBase alone, with no external package: GenesisTools' host-only build
// (src/macos/lib/permissions/app.ts) sets it, because SwiftPM resolves every package a manifest names, linked or
// not, and the three markdown packages cost about 6 s of a cold build that compiles none of them. Setting it for a
// build that imports GenesisKit removes the product that build needs. Unset (Genesis.app, `swift test`, a full
// GenesisTools build) declares everything.
let baseOnly = ProcessInfo.processInfo.environment["GENESIS_KIT_BASE_ONLY"] == "1"

// `GENESIS_KIT_AI_ONLY=1` declares GenesisKitBase, the assistant's libraries and their tests, with no external package.
// `swift test` builds every test target that a manifest names, so without it a change of one assistant file compiles the
// whole kit and its tests (4 GB on disk). Use a scratch folder of its own for it. Unset changes nothing.
let assistantOnly = ProcessInfo.processInfo.environment["GENESIS_KIT_AI_ONLY"] == "1"

// The small base every app links: permissions, perf, path opening and copying, `tools` access, motion and the host
// lookup, with no external package (Martin, 2026-10-18: a 5-10 s cold permissions build). GenesisKit re-exports it,
// so an app that imports GenesisKit sees it too. GenesisTools' permissions host links only this.
let baseProduct: Product = .library(name: "GenesisKitBase", targets: ["GenesisKitBase"])
let baseTarget: Target = .target(name: "GenesisKitBase", path: "Sources/GenesisKitBase")

// The assistant: a chat with a model that any app can use. The border holds the one door for private text and needs nothing
// but Foundation and CryptoKit (a chat that a server names with text gets a fixed id from its hash), the engine holds what needs no screen, and the two others hold the screens. The screens never depend on
// the engine: the app brings one. None of them depends on `GenesisKit`, so an app that takes the assistant compiles no
// Markdown viewer, no diagrams and no hub.
let assistantProducts: [Product] = [
    .library(name: "GenesisKitAIBorder", targets: ["GenesisKitAIBorder"]),
    .library(name: "GenesisKitAIEngine", targets: ["GenesisKitAIEngine"]),
    .library(name: "GenesisKitAIMacHelp", targets: ["GenesisKitAIMacHelp"]),
    // For a test copy of an app: a chat that plays a script.
    .library(name: "GenesisKitAITestHelpers", targets: ["GenesisKitAITestHelpers"]),
    .library(name: "GenesisKitAIAssistantComponents", targets: ["GenesisKitAIAssistantComponents"]),
    .library(name: "GenesisKitAIAssistant", targets: ["GenesisKitAIAssistant"]),
]

// The screens were written in an Xcode app target with these settings. Without them the same text means something else
// here, for example which actor a closure runs on, and no compiler says so. The five after MemberImportVisibility are what
// Xcode sets for SWIFT_APPROACHABLE_CONCURRENCY.
let assistantScreenSettings: [SwiftSetting] = [
    .defaultIsolation(MainActor.self),
    .enableUpcomingFeature("MemberImportVisibility"),
    .enableUpcomingFeature("DisableOutwardActorInference"),
    .enableUpcomingFeature("InferSendableFromCaptures"),
    .enableUpcomingFeature("GlobalActorIsolatedTypesUsability"),
    .enableUpcomingFeature("InferIsolatedConformances"),
    .enableUpcomingFeature("NonisolatedNonsendingByDefault"),
]

let assistantTargets: [Target] = [
    .target(name: "GenesisKitAIBorder", path: "Sources/GenesisKitAIBorder", swiftSettings: [.swiftLanguageMode(.v6)]),
    .target(
        name: "GenesisKitAIEngine", dependencies: ["GenesisKitAIBorder"], path: "Sources/GenesisKitAIEngine",
        swiftSettings: [.swiftLanguageMode(.v6)]),
    // Help with the Mac itself. An app that does not want it does not link it.
    .target(
        name: "GenesisKitAIMacHelp", dependencies: ["GenesisKitAIBorder", "GenesisKitAIEngine"],
        path: "Sources/GenesisKitAIMacHelp", swiftSettings: [.swiftLanguageMode(.v6)]),
    .target(
        name: "GenesisKitAIAssistantComponents", dependencies: ["GenesisKitAIBorder", "GenesisKitBase"],
        path: "Sources/GenesisKitAIAssistantComponents", swiftSettings: assistantScreenSettings),
    .target(
        name: "GenesisKitAIAssistant", dependencies: ["GenesisKitAIBorder", "GenesisKitAIAssistantComponents"],
        path: "Sources/GenesisKitAIAssistant", swiftSettings: assistantScreenSettings),
    // A chat that plays a script and asks no model, for screens and tests.
    .target(
        name: "GenesisKitAITestHelpers", dependencies: ["GenesisKitAIBorder"], path: "Sources/GenesisKitAITestHelpers",
        swiftSettings: [.swiftLanguageMode(.v6)]),
    // Tests only: what the assistant's tests share.
    .target(
        name: "GenesisKitAITestSupport", path: "Sources/GenesisKitAITestSupport", swiftSettings: [.swiftLanguageMode(.v6)]),
    .testTarget(
        name: "GenesisKitAIBorderTests",
        dependencies: ["GenesisKitAIBorder", "GenesisKitAITestSupport", "GenesisKitTestHooks"],
        path: "Tests/GenesisKitAIBorderTests", swiftSettings: [.swiftLanguageMode(.v6)]),
    .testTarget(
        name: "GenesisKitAITestHelpersTests",
        dependencies: ["GenesisKitAIBorder", "GenesisKitAITestHelpers", "GenesisKitTestHooks"],
        path: "Tests/GenesisKitAITestHelpersTests", swiftSettings: [.swiftLanguageMode(.v6)]),
    .testTarget(
        name: "GenesisKitAIEngineTests",
        dependencies: ["GenesisKitAIEngine", "GenesisKitAITestSupport", "GenesisKitTestHooks"],
        path: "Tests/GenesisKitAIEngineTests", swiftSettings: [.swiftLanguageMode(.v6)]),
    .testTarget(
        name: "GenesisKitAIMacHelpTests",
        dependencies: ["GenesisKitAIMacHelp", "GenesisKitAITestSupport", "GenesisKitTestHooks"],
        path: "Tests/GenesisKitAIMacHelpTests", swiftSettings: [.swiftLanguageMode(.v6)]),
    .testTarget(
        name: "GenesisKitAIAssistantTests",
        dependencies: [
            "GenesisKitAIAssistantComponents", "GenesisKitAIAssistant", "GenesisKitAITestHelpers", "GenesisKitAITestSupport",
            "GenesisKitTestHooks",
        ],
        path: "Tests/GenesisKitAIAssistantTests"),
]

// Tests only: a window asked to become key is only ordered front, and the app never activates, so a test run
// never takes the user's keyboard focus. It also gives the test process a home and preferences of its own. Every
// test target links it.
let testHooksTarget: Target = .target(
    name: "GenesisKitTestHooks", path: "Sources/GenesisKitTestHooks", linkerSettings: [.linkedFramework("AppKit")])

let kitProducts: [Product] = [
    .library(name: "GenesisKit", targets: ["GenesisKit"]),
    .library(name: "GenesisKitCharts", targets: ["GenesisKitCharts"]),
    .library(name: "GenesisKitOverlay", targets: ["GenesisKitOverlay"]),
    .library(name: "GenesisKitCamera", targets: ["GenesisKitCamera"]),
    .library(name: "GenesisKitPosture", targets: ["GenesisKitPosture"]),
    .library(name: "GenesisKitDisk", targets: ["GenesisKitDisk"]),
    // Test targets only: the one copy of the `tools` disk fixtures (KitFixture). The GenesisTools bun tests
    // read the same files by path. An app target never links it.
    .library(name: "GenesisKitFixtures", targets: ["GenesisKitFixtures"]),
    .library(name: "GenesisKitTestHooks", targets: ["GenesisKitTestHooks"]),
    // Test targets only: reading the text of a rendered picture, with a fallback when Vision's model cannot start.
    .library(name: "GenesisKitTestSupport", targets: ["GenesisKitTestSupport"]),
    // The design system's fixture (every component with its variants and looks) and the command that draws it.
    .library(name: "GenesisKitCatalog", targets: ["GenesisKitCatalog"]),
    .executable(name: "genesis-kit-catalog", targets: ["GenesisKitCatalogTool"]),
]

// The markdown viewer's "Native+" renderer: diagrams and highlighted code without a web view.
let kitDependencies: [Package.Dependency] = [
    .package(url: "https://github.com/lukilabs/beautiful-mermaid-swift", from: "1.0.4"),
    .package(url: "https://github.com/smittytone/HighlighterSwift", from: "3.1.0"),
]

let kitTargets: [Target] = [
    .target(
        name: "GenesisKit",
        dependencies: [
            "GenesisKitBase",
            .product(name: "BeautifulMermaid", package: "beautiful-mermaid-swift"),
            .product(name: "Highlighter", package: "HighlighterSwift"),
        ],
        path: "Sources/GenesisKit",
        // The markdown viewer's renderer (markdown-it, highlight.js, mermaid). An installed app copies it to
        // Contents/Resources/webview, which is read first; `swift test` and `swift run` read it from here.
        resources: [.copy("Markdown/Resources/webview")]
    ),
    .target(name: "GenesisKitCharts", dependencies: ["GenesisKit"], path: "Sources/GenesisKitCharts"),
    .target(name: "GenesisKitOverlay", dependencies: ["GenesisKit"], path: "Sources/GenesisKitOverlay"),
    // One webcam at low energy, without the pose and posture code: the recorder's camera bubble links only this.
    .target(name: "GenesisKitCamera", dependencies: ["GenesisKit"], path: "Sources/GenesisKitCamera"),
    .target(name: "GenesisKitPosture", dependencies: ["GenesisKit", "GenesisKitCamera"], path: "Sources/GenesisKitPosture"),
    .target(name: "GenesisKitDisk", dependencies: ["GenesisKit"], path: "Sources/GenesisKitDisk"),
    // Disk/: the frozen CLI contracts and real `tools` JSON output the disk decoders are tested against.
    // Widget/: the golden widget snapshots src/hub/lib/widget/snapshot-golden.test.ts writes from the real builder.
    .target(
        name: "GenesisKitFixtures", path: "Sources/GenesisKitFixtures",
        resources: [.copy("Disk"), .copy("Git"), .copy("Recording"), .copy("Widget")]),
    .target(name: "GenesisKitTestSupport", path: "Sources/GenesisKitTestSupport", linkerSettings: [.linkedFramework("Vision")]),
    // No app links these two: the catalog is the kit's own picture book, drawn by `bun run kit:catalog`.
    .target(
        name: "GenesisKitCatalog",
        dependencies: [
            "GenesisKit", "GenesisKitAIBorder", "GenesisKitAIAssistantComponents", "GenesisKitAIAssistant",
            "GenesisKitAITestHelpers",
        ], path: "Sources/GenesisKitCatalog"),
    .executableTarget(
        name: "GenesisKitCatalogTool", dependencies: ["GenesisKit", "GenesisKitCatalog"], path: "Sources/GenesisKitCatalogTool",
        resources: [.copy("Board")]
    ),
    .testTarget(
        name: "GenesisKitTests",
        dependencies: [
            "GenesisKitBase", "GenesisKit", "GenesisKitCharts", "GenesisKitOverlay", "GenesisKitCamera", "GenesisKitPosture", "GenesisKitDisk",
            "GenesisKitFixtures", "GenesisKitTestHooks", "GenesisKitTestSupport", "GenesisKitCatalog",
        ],
        path: "Tests/GenesisKitTests"
    ),
]

let package = Package(
    name: "GenesisKit",
    platforms: [.macOS(.v14)],
    products: [baseProduct] + (baseOnly ? [] : assistantProducts + (assistantOnly ? [] : kitProducts)),
    dependencies: baseOnly || assistantOnly ? [] : kitDependencies,
    targets: [baseTarget] + (baseOnly ? [] : [testHooksTarget] + assistantTargets + (assistantOnly ? [] : kitTargets)),
    // Every target stays in Swift 5 mode, also a new one. A target that is ready for Swift 6 says
    // `swiftSettings: [.swiftLanguageMode(.v6)]` itself.
    swiftLanguageModes: [.v5]
)
