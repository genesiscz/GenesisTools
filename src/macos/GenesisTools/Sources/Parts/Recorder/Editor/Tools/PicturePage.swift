import SwiftUI

/// Pictures and videos on top of the movie, the bubble of the camera, and the cards before and after it.
struct PicturePage: View {
    @Bindable var model: EditorModel
    let context: ToolContext

    @State private var dropSettings = false
    /// The source of the chosen layer, for its crop and its shape.
    @State private var pictures = LatestPicture<LayerKey, CGImage>()

    var body: some View {
        let _ = RenderProbe.hit("recorder.picturePage")
        let row = model.inspectedLayer, media = row?.media, picture = pictures.picture(for: media.map { LayerKey(file: $0.file, id: $0.id) }), canvas = Double(model.layerCanvasSize.width / max(1, model.layerCanvasSize.height))
        let aspect = media.flatMap { model.shownAspect($0, picture: picture.map { CGSize(width: $0.width, height: $0.height) }) } ?? 16.0 / 9
        ToolPage(.picture, says: row?.name) {
            ToolTiles(LayerPlace.all, chosen: media.flatMap { media in LayerPlace.all.first { $0.fits(media, aspect: media.shape == nil ? aspect : 1, canvas: canvas) }?.id }, title: \.title, pick: { take($0, media, media?.shape == nil ? aspect : 1, canvas) }) {
                PlacePicture(place: $0, canvas: canvas)
            }
        } chosen: {
            if let media {
                LayerFile(model: model, layer: media, picture: picture)
                LayerNumbers(model: model, layer: model.shown(media))
                if media.behind != .person || media.source != .movie { KeySection(model.keyHand(media) { change in model.changeLayer(media.id, change) }, changes: "its place, size, opacity or turn") }
                LayerTimes(model: model, layer: media)
                ToolSection {
                    VStack(spacing: 9) {
                        if media.source != .movie { ElementCopyLook(model: model, ref: ItemRef(kind: "layer", id: media.id), word: "picture") }
                        LayerKeys(model: model, layer: media, count: model.layerRows.count)
                    }
                }
            } else if let row {
                ToolSection { LayerValues(model: model, row: row) }
            } else {
                if model.project.camera != nil { ToolSection { CameraBubbleSection(model: model) } }
                ToolSection { InspectorNote("A picture or a video stands on the movie for a time. Drop a file on the picture, or take a place above and choose one.") }
                ToolSection { CardsSection(model: model) }
            }
        }
        .keys {
            IconButton(systemName: "slider.horizontal.3", tooltip: "Set the place and size of new layers", size: 13) { dropSettings = true }
                .popover(isPresented: $dropSettings) { LayerDropSettings() }
            Button { model.chooseLayerFile() } label: { Label("Add", systemImage: "plus") }.buttonStyle(EditorKeyStyle(height: 27))
                .instantTooltip(EditorModel.addLayerTitle).accessibilityIdentifier("recorder.layers.add")
        }
        .task(id: media.map { Source(file: $0.file, id: $0.id, startMs: $0.videoStartMs) }) {
            await pictures.read(media.map { LayerKey(file: $0.file, id: $0.id) }) {
                guard let media else { return nil }
                let span = HubPerf.begin("recorder.layerPicture", URL(fileURLWithPath: media.file).lastPathComponent, awaits: true)
                defer { span.end() }
                return await LayerSource.picture(media, movie: model.asset, atUs: max(media.startUs, min(media.endUs - 1, TimelineMap.sourceTime(atOutput: model.clock.outUs, in: model.project))))
            }
        }
    }

    private struct Source: Equatable {
        let file: String
        let id: String
        let startMs: Int
    }

    /// Whose picture it is: another start of the same video keeps the frame until the new one is read.
    private struct LayerKey: Equatable {
        let file: String
        let id: String
    }

    /// The place for the chosen layer, or for a file that is chosen now.
    private func take(_ place: LayerPlace, _ media: EditProject.MediaLayer?, _ aspect: Double, _ canvas: Double) {
        guard let media else { return model.chooseLayerFile(in: place) }
        let middle = place.middle(aspect: aspect, canvas: canvas)
        model.changeLayer(media.id) { ($0.x, $0.y, $0.width) = (middle.x, middle.y, place.width) }
    }

    static func tool(_ model: EditorModel) -> EditorTool {
        EditorTool(.picture, owns: ["layer", "cameraHide"], key: RecorderTools.key(.picture), says: { _ in
            let media = model.layersOnTop.count { $0.media != nil }, cards = model.project.cards
            let has = [model.project.camera == nil ? nil : "The camera", media == 0 ? nil : Plural.count(media, "layer"), cards?.intro == nil ? nil : "an intro", cards?.end == nil ? nil : "an end card"].compactMap { $0 }
            return has.isEmpty ? "Nothing on top" : has.joined(separator: ", ")
        }, list: { context in
            AnyView(ToolItems(.picture, title: EditorModel.all(model.layersOnTop.count, "layer"), items: model.layersOnTop.map { row in
                guard let media = row.media else { return model.item(.layer(row.id), row.name, fromUs: 0, toUs: model.project.source.durationUs) }
                return model.item(.layer(row.id), row.name, fromUs: media.startUs, toUs: media.endUs)
            }, context: context))
        }) { AnyView(PicturePage(model: model, context: $0)) }
    }
}

extension EditorModel {
    /// What a person put onto the picture. In a clip the camera and the game are layers of the movie too; its tool Layout owns
    /// them, and here somebody would delete the face of the streamer.
    var layersOnTop: [EditorLayerRow] { isQuiet ? layerRows.filter { $0.media?.source != .movie } : layerRows }
}

/// The canvas with the layer in it, small.
private struct PlacePicture: View {
    let place: LayerPlace
    let canvas: Double

    var body: some View {
        let _ = RenderProbe.hit("recorder.placePicture")
        GeometryReader { room in
            let size = room.size, middle = place.middle(aspect: 16.0 / 9, canvas: canvas), width = size.width * place.width, height = width * 9 / 16
            ZStack(alignment: .topLeading) {
                RoundedRectangle(cornerRadius: 4, style: .continuous).strokeBorder(.white.opacity(0.35), lineWidth: 1.5)
                RoundedRectangle(cornerRadius: 2.5, style: .continuous).fill(ToolNames[.picture].color).frame(width: width, height: height)
                    .offset(x: middle.x * size.width - width / 2, y: middle.y * size.height - height / 2)
            }
        }
        .aspectRatio(canvas, contentMode: .fit)
        .padding(8)
    }
}

/// The file of a layer, and which part of it is shown.
private struct LayerFile: View {
    let model: EditorModel
    let layer: EditProject.MediaLayer
    let picture: CGImage?
    @State private var isMissing = false

    /// The file of a layer stands beside the movie, or it has its whole path.
    private var path: String {
        URL(fileURLWithPath: layer.file, relativeTo: URL(fileURLWithPath: model.project.source.video).deletingLastPathComponent()).path
    }

    var body: some View {
        let _ = RenderProbe.hit("recorder.layerFile")
        ToolSection(layer.displayName) {
            if isMissing, layer.source != .movie {
                Label("The file is gone, so nothing of it is seen in the movie. Choose it again, or another one.", systemImage: "exclamationmark.triangle.fill")
                    .font(.system(size: 12)).foregroundStyle(Color.red).fixedSize(horizontal: false, vertical: true)
                    .instantTooltip(path).accessibilityIdentifier("recorder.layers.missing")
            }
            if let picture, layer.behind != .person || layer.source != .movie {
                PictureCrop(picture: picture, crop: layer.crop, set: { crop in model.changeLayer(layer.id) { $0.crop = crop } }, drop: { model.finishGesture() }).frame(maxWidth: .infinity, maxHeight: 190)
            }
        } trailing: {
            HStack(spacing: 6) {
                if layer.crop != nil {
                    Button("All of it") { model.edit([.layer(.init(id: layer.id, crop: .some(nil)))]) }.buttonStyle(.genHoverPlain()).instantTooltip("Shows the whole picture again").accessibilityIdentifier("recorder.layers.uncrop")
                }
                if layer.source != .movie {
                    Button("Other") { model.chooseLayerFile(replacing: layer) }.buttonStyle(EditorKeyStyle(height: 27)).instantTooltip("Another file in the same place").accessibilityIdentifier("recorder.layers.replace")
                }
            }
        }
        .fileMissing(path, into: $isMissing)
    }
}

/// Where a layer stands and how it looks.
private struct LayerNumbers: View {
    let model: EditorModel
    let layer: EditProject.MediaLayer

    var body: some View {
        let _ = RenderProbe.hit("recorder.layerNumbers")
        ToolSection("Place and look") {
            FittedNumbers([
                share("x", "X", layer.x, 0...1, "The middle of it, from the left edge") { $0.x = $1 },
                share("y", "Y", layer.y, 0...1, "The middle of it, from the top edge") { $0.y = $1 },
                share("width", "Width", layer.width, 0.05...1, "Of the width of the picture") { $0.width = $1 },
            ])
            FittedLine("Shape") {
                GenSegmentedTabs("Shape", items: [.init("own", "Own"), .init("square", "Square"), .init("rounded", "Round"), .init("circle", "Circle")], selection: Binding(get: { layer.shape?.rawValue ?? "own" }, set: { shape in
                    model.edit([.layer(.init(id: layer.id, shape: .some(EditProject.CameraShape(rawValue: shape))))])
                }), minSegmentWidth: 42, identifier: "recorder.layers.shape")
            }
            if layer.shape == nil { slider("corner", "Round corners", layer.corner ?? 0, 0...0.5) { $0.corner = $1 } }
            slider("shadow", "Shadow", layer.shadow ?? 0, 0...1) { $0.shadow = $1 }
            slider("opacity", "Seen", layer.opacity, 0...1) { $0.opacity = $1 }
            ToolSlider("Turn", layer.turn ?? 0, in: -180...180, step: 1, id: "recorder.layers.turn", help: "Degrees, to the right", words: NumberWords.degrees) { value in
                model.changeLayer(layer.id) { $0.turn = value == 0 ? nil : value }
            }
            slider("soft", "Out of focus", layer.soft ?? 0, 0...1) { $0.soft = $1 }
            if layer.source != .movie {
                ToolLine("Stands") {
                    MenuButton(items: {
                        let depths: [(EditProject.MediaLayer.Depth?, String)] = [(nil, "Over the texts"), (.texts, "Under the texts")] + (model.project.matte != nil || layer.behind == .person ? [(.person, "Behind the person")] : [])
                        return depths.map { depth, name in
                            .action(name, checked: layer.behind == depth) { model.edit([.layer(.init(id: layer.id, behind: depth.flatMap { EditOp.LayerDepth(rawValue: $0.rawValue) } ?? EditOp.LayerDepth.none))]) }
                        }
                    }) {
                        HStack(spacing: 6) {
                            Text(verbatim: layer.behind == nil ? "Over the texts" : layer.behind == .texts ? "Under the texts" : "Behind the person").font(.system(size: 12.5, weight: .bold, design: .rounded))
                            Image(systemName: "chevron.down").font(.system(size: 9, weight: .bold)).foregroundStyle(RecorderPalette.dim)
                        }
                        .foregroundStyle(RecorderPalette.text).padding(.horizontal, 10).frame(height: 28)
                        .background(RecorderPalette.well, in: RoundedRectangle(cornerRadius: 9, style: .continuous))
                    }
                    .accessibilityLabel("What it stands behind").accessibilityIdentifier("recorder.layers.depth")
                }
            }
        }
    }

    private func share(_ id: String, _ title: String, _ value: Double, _ range: ClosedRange<Double>, _ help: String, _ set: @escaping (inout EditProject.MediaLayer, Double) -> Void) -> InspectorRow {
        var number = InspectorRow.Number(value, in: range, step: 0.005, words: NumberWords.share) { value in model.changeLayer(layer.id) { set(&$0, value) } }
        number.shownTimes = 100
        return InspectorRow("recorder.layers.\(id)", title, .number(number), help: help)
    }

    private func slider(_ id: String, _ title: String, _ value: Double, _ range: ClosedRange<Double>, _ set: @escaping (inout EditProject.MediaLayer, Double) -> Void) -> some View {
        ToolSlider(title, value, in: range, step: 0.01, id: "recorder.layers.\(id)", shownTimes: 100, words: NumberWords.percent) { value in model.changeLayer(layer.id) { set(&$0, value) } }
    }
}

/// When a layer is there, and what a video does in that time.
private struct LayerTimes: View {
    let model: EditorModel
    let layer: EditProject.MediaLayer

    var body: some View {
        let _ = RenderProbe.hit("recorder.layerTimes")
        let times = PlayedTimes(model.project, startUs: layer.startUs, endUs: layer.endUs)
        ToolSection("When", value: model.plays(fromUs: layer.startUs, toUs: layer.endUs)) {
            ToolNumbers([
                InspectorRow("recorder.layers.from", "From", .number(.init(times.from, in: 0...max(0.01, times.whole - 0.05), step: 0.05, words: NumberWords.seconds) { value in
                    model.changeLayer(layer.id) { ($0.startUs, $0.endUs) = times.moved(toUs: PlayedTimes.us(value)) }
                }), help: "The second of the movie where it comes"),
                InspectorRow("recorder.layers.lasts", "Lasts", .number(.init(times.lasts, in: 0.05...max(0.1, times.whole - times.from), step: 0.05, words: NumberWords.seconds) { value in
                    model.changeLayer(layer.id) { $0.endUs = times.end(afterUs: PlayedTimes.us(value)) }
                }), help: "How long it stays"),
            ], columns: 2)
            if layer.kind == .video, layer.source != .movie {
                ToolNumbers([InspectorRow("recorder.layers.videoStart", "The video starts at", .number(.init(Double(layer.videoStartMs) / 1000, in: 0...36_000, step: 0.1, words: NumberWords.seconds) { value in
                    model.changeLayer(layer.id) { $0.videoStartMs = Int((value * 1000).rounded()) }
                }), help: "The second of its own file")], columns: 1)
                toggle("Its sound plays", "recorder.layers.sound", layer.videoSound) { .init(id: layer.id, videoSound: $0) }
                toggle("Again until its end", "recorder.layers.loop", layer.loop) { .init(id: layer.id, loop: $0) }
            }
        }
    }

    private func toggle(_ title: String, _ id: String, _ isOn: Bool, _ op: @escaping (Bool) -> EditOp.Layer) -> some View {
        InspectorSwitch(title, isOn: Binding(get: { isOn }, set: { model.edit([.layer(op($0))]) }))
            .font(.system(size: 12.5, weight: .medium)).foregroundStyle(RecorderPalette.dim).frame(minHeight: 29).accessibilityIdentifier(id)
    }
}

private struct LayerKeys: View {
    let model: EditorModel
    let layer: EditProject.MediaLayer
    let count: Int

    var body: some View {
        let _ = RenderProbe.hit("recorder.layerKeys")
        HStack(spacing: 8) {
            Button { model.edit([.layer(.init(id: layer.id, hidden: !layer.hidden))]) } label: { Label(layer.hidden ? "Show it" : "Hide it", systemImage: layer.hidden ? "eye" : "eye.slash") }
                .buttonStyle(EditorKeyStyle(height: 34, fills: true)).instantTooltip(layer.hidden ? "It is there again" : "It stays in the edit and is not seen").accessibilityIdentifier("recorder.layers.hidden")
            if count > 1 {
                Button { model.moveLayer(layer.id, to: .up) } label: { Image(systemName: "square.2.layers.3d.top.filled") }.buttonStyle(EditorKeyStyle(height: 34)).instantTooltip("Over the next one")
                    .accessibilityLabel("Bring it forward").accessibilityIdentifier("recorder.layers.up")
                Button { model.moveLayer(layer.id, to: .down) } label: { Image(systemName: "square.2.layers.3d.bottom.filled") }.buttonStyle(EditorKeyStyle(height: 34)).instantTooltip("Under the one before")
                    .accessibilityLabel("Send it back").accessibilityIdentifier("recorder.layers.down")
            }
            Button(role: .destructive) { model.deleteSelection() } label: { Image(systemName: "trash") }.buttonStyle(EditorKeyStyle(height: 34)).instantTooltip("Take it out (⌫)")
                .accessibilityLabel("Take it out").accessibilityIdentifier("recorder.layers.delete")
        }
        .padding(.bottom, 4)
    }
}
