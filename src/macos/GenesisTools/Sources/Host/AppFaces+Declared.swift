// Generated from the face declarations in src/macos/lib/permissions/parts.ts by
// `bun scripts/native/app-faces.ts --write` (a build writes it too). Do not edit it: change parts.ts.
// src/macos/lib/permissions/permissions.test.ts fails when this file and the declarations drift apart.

extension AppFaces {
    /// Every face: each part's faces in the order of APP_PARTS, then the host's own window.
    static let declared: [AppFace] = [
        AppFace(flag: "--features", aliases: ["--clicky"], part: "features", window: true, quit: .init(name: "Settings", order: 20)),
        AppFace(flag: "--hub", aliases: [], part: "hub", window: true, quit: .init(name: "Hub", order: 30)),
        AppFace(flag: "--review", aliases: [], part: "hub", window: true, quit: .init(name: "Review", order: 40)),
        AppFace(flag: "--widget", aliases: [], part: "widget", window: true, quit: .init(name: "Widget", order: 10)),
        AppFace(flag: "--markdown", aliases: [], part: "markdown", window: true, quit: .init(name: "Markdown viewer", order: 50)),
        AppFace(flag: "--recorder", aliases: [], part: "recorder", window: false, quit: nil),
        AppFace(flag: "--meetings", aliases: [], part: "meetings", window: true, quit: .init(name: "Meetings", order: 60)),
        AppFace(flag: "--clips-scan", aliases: [], part: "sensors", window: false, quit: nil),
        AppFace(flag: "--sense", aliases: [], part: "sensors", window: false, quit: nil),
        AppFace(flag: "--clips", aliases: [], part: "clips", window: true, quit: .init(name: "Clips", order: 70)),
        AppFace(flag: "--voices", aliases: [], part: "voices", window: true, quit: .init(name: "Voices", order: 75)),
        AppFace(flag: "--speak-file", aliases: [], part: "voices", window: false, quit: nil),
        AppFace(flag: "--readout", aliases: [], part: "readout", window: true, quit: .init(name: "Readout", order: 80)),
        AppFace(flag: "--window", aliases: [], part: nil, window: true, quit: .init(name: "Permissions", order: 100)),
        AppFace(flag: "--requests", aliases: [], part: nil, window: true, quit: .init(name: "Requests", order: 101)),
    ]
}

extension AppMenuRow {
    /// The rows of the menu bar menu, top to bottom.
    package static let declared: [AppMenuRow] = [
        AppMenuRow(title: "Open Hub", part: "hub", opens: .launch(["--hub"])),
        AppMenuRow(title: "Settings…", part: "features", opens: .launch(["--features", "--page", "general"])),
        AppMenuRow(title: "Permissions…", part: nil, opens: .launch(["--window"])),
        AppMenuRow(title: "Meetings", part: "meetings", opens: .launch(["--meetings"])),
        AppMenuRow(title: "Clips", part: "clips", opens: .launch(["--clips"])),
        AppMenuRow(title: "Readout", part: "readout", opens: .launch(["--readout"])),
        AppMenuRow(title: "Voices", part: "voices", opens: .launch(["--voices"])),
        AppMenuRow(title: "Work", part: "hub", opens: .launch(["--hub", "--mode", "work"])),
        AppMenuRow(title: "Ask", part: "hub", opens: .launch(["--hub", "--mode", "ask"])),
        AppMenuRow(title: "AI runs", part: "hub", opens: .launch(["--hub", "--usage-section", "calls"])),
        AppMenuRow(title: "Recorder", part: "recorder", opens: .recorder),
        AppMenuRow(title: "Clicky", part: "clicky", opens: .launch(["--features", "--page", "clicky.sound"])),
        AppMenuRow(title: "Markdown", part: "markdown", opens: .launch(["--markdown"])),
        AppMenuRow(title: "Features", part: "features", opens: .launch(["--features"])),
    ]
}
