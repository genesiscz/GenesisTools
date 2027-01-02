// swift-tools-version: 6.2
import PackageDescription

let package = Package(
    name: "GenesisClickyPreview",
    platforms: [.macOS(.v14)],
    dependencies: [.package(path: "../GenesisKit")],
    targets: [
        .executableTarget(name: "GenesisClickyPreview", dependencies: ["GenesisKit"], path: "Sources"),
        .testTarget(name: "GenesisClickyPreviewTests",
                    dependencies: ["GenesisClickyPreview", .product(name: "GenesisKitTestHooks", package: "GenesisKit")],
                    path: "Tests/GenesisClickyPreviewTests"),
    ],
    swiftLanguageModes: [.v5]
)
