import AppKit
import AVFoundation
import CoreTransferable
import SwiftUI
import UniformTypeIdentifiers

struct EditorLayerRow: Identifiable {
    let layer: EditProject.LayerRef
    let stackIndex: Int
    let spans: [Range<Int64>]
    let hidden: Bool
    var id: String { layer.id }
    var name: String { layer.displayName }
    var media: EditProject.MediaLayer? {
        if case let .media(media) = layer { return media }
        return nil
    }
    var icon: String {
        guard let media else { return "video" }
        return switch media.kind {
        case .image: "photo"
        case .video: "film"
        case .drawing: "chart.xyaxis.line"
        }
    }

    static func rows(in project: EditProject, clips: [TimelineMap.Placed]) -> [Self] {
        return project.layerOrder().enumerated().reversed().map { index, layer in
            let ranges: [Range<Int64>]
            let hidden: Bool
            var placed = clips
            switch layer {
            case let .media(media):
                // A block stands only where the layer is seen: some belong to single clips.
                if let only = media.clips { placed = clips.filter { only.contains($0.clip.id) } }
                ranges = [media.startUs..<media.endUs]
                hidden = media.hidden
            case .camera:
                var visible: [Range<Int64>] = []
                var from: Int64 = 0
                let end = project.source.durationUs
                for gap in (project.camera?.hidden ?? []).sorted(by: { $0.startUs < $1.startUs }) {
                    let start = min(end, gap.startUs)
                    if from < start { visible.append(from..<start) }
                    from = max(from, gap.endUs)
                }
                if from < end { visible.append(from..<end) }
                ranges = visible
                hidden = project.camera?.show == false
            }
            let spans = ranges.flatMap { range in
                TimelineMap.outputSpans(fromUs: range.lowerBound, toUs: range.upperBound, placed: placed)
                    .map { $0.fromUs..<$0.toUs }
            }
            return Self(layer: layer, stackIndex: index, spans: spans, hidden: hidden)
        }
    }
}

enum LayerOrderCommand: String, CaseIterable {
    case front = "Bring to Front", forward = "Bring Forward", backward = "Send Backward", back = "Send to Back"
    var move: EditProject.LayerMove {
        switch self {
        case .front: .top
        case .forward: .up
        case .backward: .down
        case .back: .bottom
        }
    }
}

private struct LayerRowLabel: View, Equatable {
    let id: String
    let name: String
    let icon: String
    let hidden: Bool
    /// Its keys take the place of the name on its block; the name stands at the left too.
    let hasKeys: Bool
    let spans: [Range<Int64>]
    let scale: TimelineScale
    let selected: Bool
    let focused: Bool
    let dropTarget: Bool
    let toggle: () -> Void

    // The callback belongs to this row's stable editor and ID.
    static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.id == rhs.id && lhs.name == rhs.name && lhs.icon == rhs.icon && lhs.hidden == rhs.hidden && lhs.hasKeys == rhs.hasKeys
            && lhs.spans == rhs.spans && lhs.scale == rhs.scale && lhs.selected == rhs.selected
            && lhs.focused == rhs.focused && lhs.dropTarget == rhs.dropTarget
    }

    var body: some View {
        let _ = RenderProbe.hit("recorder.layerRowLabel")
        if RecorderSkin.isCutout { lane } else { classic }
    }

    private func eye(_ side: CGFloat) -> some View {
        let visibility = "\(hidden ? "Show" : "Hide") \(name)"
        return LiveButton(tooltip: "\(visibility) (H)", pressable: true, action: toggle) {
            Image(systemName: hidden ? "eye.slash" : "eye").frame(width: side, height: side)
                .contentShape(Rectangle())
        }
        .accessibilityLabel(visibility)
    }

    /// The name and the eye before the movie's start, and a block where the layer is in the picture.
    private var lane: some View {
        ZStack(alignment: .leading) {
            Canvas { context, size in
                let block = RecorderSkin.current.block(.cameraHide)
                let words = context.resolve(Text("\(Image(systemName: icon))  \(name)").font(.system(size: 10.5, weight: .semibold)).foregroundStyle(block.ink))
                let needed = words.measure(in: size).width + 18
                for span in spans {
                    let rect = CGRect(x: scale.x(span.lowerBound), y: 3, width: max(2, scale.width(span.upperBound - span.lowerBound) - 1), height: size.height - 6)
                    context.fill(Path(roundedRect: rect, cornerRadius: min(6, rect.width / 2)), with: .color(block.fill.opacity(hidden ? 0.3 : 1)))
                    if rect.width >= needed, !hasKeys { context.draw(words, at: CGPoint(x: rect.minX + 9, y: rect.midY), anchor: .leading) }
                }
            }
            LaneName(word: name, height: TimelineView.sourceRowHeight, isStrong: selected) { eye(20).font(.system(size: 10.5)) }
                .staysAtTheLeft()
        }
        .frame(height: TimelineView.sourceRowHeight)
        .background(selected || dropTarget ? RecorderSkin.current.mark.opacity(0.16) : Color.clear)
        .contentShape(Rectangle())
        .liveRow(selected: selected || focused || dropTarget)
    }

    private var classic: some View {
        HStack(spacing: 6) {
            eye(26)
            Label(name, systemImage: icon).lineLimit(1)
            Spacer()
        }
        .font(.system(size: 11.5, weight: selected ? .semibold : .regular))
        .padding(.horizontal, 6)
        .padding(.bottom, 4)
        .frame(height: TimelineView.sourceRowHeight)
        .background(alignment: .bottom) {
            Canvas { context, size in
                var path = Path()
                for span in spans {
                    path.addRect(CGRect(x: scale.x(span.lowerBound), y: size.height - 4,
                                        width: max(1, scale.width(span.upperBound - span.lowerBound)), height: 3))
                }
                context.fill(path, with: .color(RecorderSkin.current.mark.opacity(hidden ? 0.3 : 0.9)))
            }
        }
        .background(selected || dropTarget ? RecorderSkin.current.mark.opacity(0.16) : Color.clear)
        .contentShape(Rectangle())
        .liveRow(selected: selected || focused || dropTarget)
    }
}

enum LayerRowDrop: Codable, Transferable {
    case row(window: String, id: String)
    case file(URL)
    static var transferRepresentation: some TransferRepresentation {
        CodableRepresentation(contentType: UTType(exportedAs: "tools.genesis.recorder.layer-row"))
        ProxyRepresentation(importing: { (url: URL) in Self.file(url) })
    }
}

struct LayerRowsView: View {
    let model: EditorModel
    let scale: TimelineScale
    @FocusState private var focus: String?
    @State private var target: String?
    @State private var renaming: EditorLayerRow?
    @State private var name = ""
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.snapshotLayerMenu) private var snapshotLayerMenu

    var body: some View {
        let _ = RenderProbe.hit("recorder.layerRowsView")
        LazyVStack(spacing: 0) {
            ForEach(model.layerRows) { row in
                let id = "recorder.timeline.layer." + row.id
                let selected = model.selection == .layer(row.id)
                LayerRowLabel(id: row.id, name: row.name, icon: row.icon, hidden: row.hidden, hasKeys: row.media?.track != nil,
                              spans: row.spans, scale: scale, selected: selected, focused: focus == row.id,
                              dropTarget: target == row.id) {
                    model.toggleVisibility(row)
                }
                .equatable()
                .overlay(alignment: .topLeading) { dots(row) }
                .simultaneousGesture(TapGesture().onEnded { model.selectLayer(row.id); focus = row.id })
                .focusable()
                .focused($focus, equals: row.id)
                .onKeyPress(phases: .down) { key in handle(key, row: row) }
                .draggable(LayerRowDrop.row(window: model.session.holder, id: row.id))
                .dropDestination(for: LayerRowDrop.self) { items, _ in
                    guard items.count == 1, let item = items.first else { return false }
                    return model.dropLayer(item, on: row)
                } isTargeted: { over in
                    if over { target = row.id } else if target == row.id { target = nil }
                }
                .contextMenu { actions(row) }
                .background {
                    if snapshotLayerMenu == row.id {
                        Color.clear.anchorPreference(key: LayerMenuStill.self, value: .bounds) { bounds in
                            LayerMenuStill.Menu(bounds: bounds, commands: AnyView(actions(row)))
                        }
                    }
                }
                .accessibilityElement(children: .contain)
                .accessibilityLabel(row.name)
                .accessibilityValue(row.hidden ? "hidden" : "visible")
                .accessibilityAddTraits(selected ? .isSelected : [])
                .accessibilityIdentifier(id)
                .accessibilityActions { actions(row) }
                .frameProbe(id)
                .id(row.id)
            }
        }
        .animation(reduceMotion ? nil : .easeOut(duration: 0.15), value: model.layerRowIDs)
        .onChange(of: focus) { _, id in
            if let id {
                model.focusedEditorRow = .init(area: .layers, id: id)
                model.requestedRowFocus = model.focusedEditorRow
                model.selectLayer(id)
            } else if model.focusedEditorRow?.isLayer == true { model.focusedEditorRow = nil }
        }
        .onChange(of: model.requestedRowFocus) { _, next in
            if next?.isLayer == true { focus = next?.id }
        }
        .onDisappear { if model.focusedEditorRow?.isLayer == true { model.focusedEditorRow = nil } }
        .sheet(item: $renaming) { row in
            VStack(alignment: .leading, spacing: 12) {
                Text("Rename Layer").font(.headline)
                TextField("Layer name", text: $name).frame(minWidth: 240)
                HStack {
                    Spacer()
                    Button("Cancel", role: .cancel) { renaming = nil }.keyboardShortcut(.cancelAction)
                    Button("Rename") {
                        model.edit([.layer(.init(id: row.id, name: name))])
                        renaming = nil
                    }.keyboardShortcut(.defaultAction).disabled(name.utf16.count > 40)
                }
            }.padding()
        }
    }

    /// The keys of a layer on its block.
    @ViewBuilder private func dots(_ row: EditorLayerRow) -> some View {
        if let media = row.media, media.track != nil, let first = row.spans.first, let last = row.spans.last, RecorderSkin.isCutout {
            let from = scale.x(first.lowerBound), size = CGSize(width: max(2, scale.x(last.upperBound) - from - 1), height: TimelineView.sourceRowHeight - 6)
            KeyedDots(model: model, thing: media, id: media.id, scale: scale, from: from, size: size, choose: { model.selectLayer(media.id) }) { change in model.changeLayer(media.id, change) }
                .offset(x: from, y: 3)
        }
    }

    @ViewBuilder private func actions(_ row: EditorLayerRow) -> some View {
        ForEach(LayerOrderCommand.allCases, id: \.self) { command in
            Button(command.rawValue) { model.moveLayer(row.id, to: command.move) }
                .disabled(command == .front || command == .forward
                          ? row.stackIndex == model.layerRows.count - 1 : row.stackIndex == 0)
        }
        Divider()
        Button(row.hidden ? "Show" : row.media == nil ? "Hide Camera" : "Hide") { model.toggleVisibility(row) }
        if let media = row.media {
            Button("Rename…") { HubMainBusy.measure("recorder.layers.renameSheet"); name = row.name; renaming = row }
            if media.kind != .drawing { Button("Replace File…") { model.chooseLayerFile(replacing: media) } }
            Divider()
            Button("Delete", role: .destructive) { model.edit([.layerRemove(.init(id: row.id))]) }
        }
    }

    private func handle(_ key: KeyPress, row: EditorLayerRow) -> KeyPress.Result {
        if key.modifiers.isEmpty, key.characters.lowercased() == "h", EditorMenuTarget.singleKeysOn {
            model.toggleVisibility(row)
            return .handled
        }
        guard key.modifiers == .command || key.modifiers == [.command, .shift] else { return .ignored }
        let shift = key.modifiers.contains(.shift)
        switch key.characters {
        case "[", "{": model.moveLayer(row.id, to: shift ? .bottom : .down)
        case "]", "}": model.moveLayer(row.id, to: shift ? .top : .up)
        default: return .ignored
        }
        return .handled
    }
}

extension EditorModel {
    static let addLayerTitle = "Add Image or Video…"
    nonisolated static let soundLanesShownKey = "recorder.editor.soundLanesShown"
    nonisolated static let layerDropDefaultsKey = "recorder.editor.layerDropDefaults"

    struct DropDefaults {
        var width: Double
        var atPointer: Bool
        private let defaults: UserDefaults

        init(defaults: UserDefaults = .standard) {
            self.defaults = defaults
            let saved = defaults.dictionary(forKey: EditorModel.layerDropDefaultsKey)
            width = min(1, max(0.05, saved?["width"] as? Double ?? 0.35))
            atPointer = saved?["at"] as? String == "pointer"
        }

        func save() {
            defaults.set(["width": width, "at": atPointer ? "pointer" : "centre"] as [String: Any],
                         forKey: EditorModel.layerDropDefaultsKey)
        }
    }

    /// The recorder builds its AppKit menu before hosting the editor. The library can reinstall the bar.
    static func addLayerCommand(to bar: NSMenu?) {
        guard bar?.item(withTitle: "Timeline") != nil, let edit = bar?.item(withTitle: "Edit")?.submenu,
              edit.item(withTitle: addLayerTitle) == nil else { return }
        let command = EditorCommand(title: addLayerTitle, key: "", label: "") { $0.chooseLayerFile() }
        let item = edit.addItem(withTitle: command.title, action: #selector(EditorMenuTarget.run(_:)), keyEquivalent: "")
        item.target = EditorMenuTarget.shared
        item.representedObject = CommandBox(command)
    }

    /// `place` is for a new layer: it was taken before the file.
    func chooseLayerFile(replacing media: EditProject.MediaLayer? = nil, in place: LayerPlace? = nil) {
        let panel = NSOpenPanel()
        panel.allowedContentTypes = media.map { $0.kind == .image ? [UTType.image] : [UTType.movie] } ?? [.image, .movie]
        panel.canChooseDirectories = false
        panel.allowsMultipleSelection = false
        panel.prompt = media == nil ? "Add" : "Replace"
        panel.begin { [weak self] response in
            guard response == .OK, let url = panel.url else { return }
            _ = self?.acceptLayerFile(url, in: place, replacing: media)
        }
    }

    @discardableResult
    func acceptLayerFile(_ url: URL, pointer: CGPoint? = nil, in place: LayerPlace? = nil, replacing media: EditProject.MediaLayer? = nil) -> Bool {
        guard url.isFileURL, let type = UTType(filenameExtension: url.pathExtension),
              type.conforms(to: .image) || type.conforms(to: .movie) else {
            show("Choose an image or video file.", error: true)
            return false
        }
        let kind: EditProject.MediaLayer.Kind = type.conforms(to: .image) ? .image : .video
        guard media == nil || media?.kind == kind else {
            show("Choose a replacement of the same media type.", error: true)
            return false
        }
        let start = TimelineMap.sourceTime(atOutput: clock.outUs, in: project)
        guard media != nil || start < project.source.durationUs else {
            show("Move the playhead before the end to add a layer.", error: true)
            return false
        }
        let folder = URL(fileURLWithPath: project.source.video).deletingLastPathComponent()
        let defaults = DropDefaults()
        show("Importing \(url.lastPathComponent)…", error: false)
        Task {
            do {
                let copied = try await Task.detached(priority: .userInitiated) {
                    try Self.copyLayerFile(url, to: folder)
                }.value
                if let media {
                    // One layer op changes only the file, preserving its identity, order, settings and undo.
                    let data = try JSONSerialization.data(withJSONObject: ["op": "layer", "id": media.id,
                                                                           "file": copied.lastPathComponent])
                    applyOps(String(decoding: data, as: UTF8.self)) { result in
                        switch result {
                        case .success: self.show("Replaced \(media.displayName).", error: false)
                        case let .failure(error):
                            self.show("Could not replace \(media.displayName). \(copied.lastPathComponent) is in the recording folder. \(error.reason)",
                                      error: true)
                        }
                    }
                } else {
                    // A place keeps its room to the edges, so it needs the shape of the file, which nobody knew at the click.
                    let shape = EditProject.MediaLayer(id: "", kind: kind, file: copied.path, startUs: start, endUs: start + 1)
                    let picture = place == nil ? nil : await LayerSource.picture(shape, movie: AVURLAsset(url: URL(fileURLWithPath: project.source.video)), atUs: start)
                    let aspect = picture.map { Double($0.width) / Double(max(1, $0.height)) } ?? 16.0 / 9
                    let position = place?.middle(aspect: aspect, canvas: Double(layerCanvasSize.width / max(1, layerCanvasSize.height))) ?? (defaults.atPointer ? pointer : nil)
                    let op = EditOp.LayerAdd(kind: kind, file: copied.lastPathComponent, startUs: start,
                                             x: position?.x ?? 0.5, y: position?.y ?? 0.5, width: place?.width ?? defaults.width)
                    edit([.layerAdd(op)], then: { before, after in
                        let oldIDs = Set((before.layers?.media ?? []).map(\.id))
                        if let added = after.layers?.media.first(where: {
                            $0.file == copied.lastPathComponent && !oldIDs.contains($0.id)
                        }) {
                            self.selectLayer(added.id)
                        }
                        self.show("Added \(copied.lastPathComponent).", error: false)
                    }, failed: { reason in
                        self.show("Could not add the layer. \(copied.lastPathComponent) is in the recording folder. \(reason)", error: true)
                    })
                }
            } catch { show("Could not import \(url.lastPathComponent). \(error.localizedDescription)", error: true) }
        }
        return true
    }

    /// copyItem refuses to overwrite. Retry only a name collision, including one with another simultaneous import.
    nonisolated static func copyLayerFile(_ source: URL, to folder: URL) throws -> URL {
        let scoped = source.startAccessingSecurityScopedResource()
        defer { if scoped { source.stopAccessingSecurityScopedResource() } }
        let file = source.resolvingSymlinksInPath()
        guard try file.resourceValues(forKeys: [.isRegularFileKey]).isRegularFile == true else {
            throw CocoaError(.fileReadUnsupportedScheme, userInfo: [NSLocalizedDescriptionKey: "Choose a regular image or video file."])
        }
        let name = source.deletingPathExtension().lastPathComponent
        var suffix = 1
        while true {
            let filename = suffix == 1 ? source.lastPathComponent : "\(name) \(suffix).\(source.pathExtension)"
            let target = folder.appendingPathComponent(filename)
            do {
                try FileManager.default.copyItem(at: file, to: target)
                return target
            } catch let error as CocoaError where error.code == .fileWriteFileExists {
                suffix += 1
            }
        }
    }

    func moveLayer(_ id: String, to move: EditProject.LayerMove) {
        edit([.layerMove(.init(id: id, to: move))])
    }

    func toggleVisibility(_ row: EditorLayerRow) {
        edit([.layer(.init(id: row.id, hidden: !row.hidden))])
    }

    func dropLayer(_ item: LayerRowDrop, on target: EditorLayerRow) -> Bool {
        switch item {
        case let .row(window, id):
            guard window == session.holder, layersByID[id] != nil, id != target.id,
                  let current = layersByID[target.id] else { return false }
            moveLayer(id, to: .index(current.stackIndex))
            return true
        case let .file(url): return acceptLayerFile(url)
        }
    }
}
