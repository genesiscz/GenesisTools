// swift-tools-version: 6.2
import PackageDescription

let package = Package(
    name: "GenesisWidgetPreview",
    platforms: [.macOS(.v14)],
    dependencies: [.package(path: "../GenesisKit")],
    targets: [
        .executableTarget(name: "GenesisWidgetPreview", dependencies: ["GenesisKit"], path: "Sources")
    ],
    swiftLanguageModes: [.v5]
)
