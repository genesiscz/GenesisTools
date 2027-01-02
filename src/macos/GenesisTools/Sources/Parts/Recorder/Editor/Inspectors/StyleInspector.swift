import AppKit
import GenesisKitEditing
import SwiftUI

struct StyleInspector: View {
    @Bindable var model: EditorModel
    @GenReduceMotion private var reduceMotion

    var body: some View {
        let _ = RenderProbe.hit("recorder.styleInspector")
        let frame = model.project.frame
        VStack(alignment: .leading, spacing: 10) {
            Text("Style").font(RecorderSkin.title)
            // The canvas shape is always here: a vertical Short or a square post must not hide behind a switch.
            SectionLabel(text: "Canvas")
            GenSegmentedTabs("Canvas", items: EditProject.CanvasAspect.allCases.map { .init($0, $0 == .source ? "Source" : $0.rawValue) },
                             selection: Binding(get: { frame?.aspect ?? .source }, set: { model.setCanvas($0) }),
                             minSegmentWidth: 40, identifier: "recorder.style.canvas", fillsWidth: true)
                .instantTooltip("The movie's shape; 9:16 for a Short or a Reel, 1:1 for a post. Another shape than Source puts the movie on a frame.")
            SwitchRow("Frame", isOn: Binding(get: { frame != nil }, set: { model.setFrame($0) }).disclosing(reduceMotion: reduceMotion))
            .accessibilityIdentifier("recorder.style.frame")
            if frame == nil {
                Text("A background, padding, rounded corners and a shadow around the movie, as in a product video.")
                    .font(.system(size: 11.5)).foregroundStyle(RecorderPalette.dim)
                    .fixedSize(horizontal: false, vertical: true)
            }
            if let frame {
                VStack(alignment: .leading, spacing: 10) { FrameValues(model: model, frame: frame) }
                    .transition(.genReveal)
            }
            if model.project.camera != nil && model.inspectedLayer == nil {
                Divider().padding(.vertical, 4)
                CameraBubbleSection(model: model)
            }
            // Colour (Editor/Tools/ColourPage.swift).
            Divider().padding(.vertical, 4)
            SectionLabel(text: "Colour")
            let stretch = model.colourStretch
            ColourGrades(model: model, stretch: stretch)
            // The sections of a tool page bring their own margin; this tab has one already.
            ColourNumbers(model: model, stretch: stretch).padding(.horizontal, -16)
            // Round 4 fx-render: transitions, tilt, lens (EditorRenderFx.swift).
            Divider().padding(.vertical, 4)
            RenderFxSection(model: model)
        }
    }
}

extension EditorModel {
    /// The shape of the movie. Another one than its own puts the movie on a frame.
    func setCanvas(_ shape: EditProject.CanvasAspect) {
        setLooks { project in
            if shape != .source, project.frame == nil { project.frame = EditProject.Frame() }
            project.frame?.aspect = shape == .source ? nil : shape
        }
    }

    func setFrame(_ on: Bool) {
        setLooks { $0.frame = on ? ($0.frame ?? EditProject.Frame()) : nil }
    }
}

/// The background, the room and the corners of the frame around the movie.
struct FrameValues: View {
    @Bindable var model: EditorModel
    let frame: EditProject.Frame

    /// Background presets: two colors are a gradient from the top left, one is a flat color.
    private static let backgrounds: [(name: String, colors: [String])] = [
        ("Indigo", ["#4F46E5", "#DB2777"]),
        ("Ocean", ["#0EA5E9", "#14B8A6"]),
        ("Sunset", ["#F97316", "#E11D48"]),
        ("Forest", ["#16A34A", "#0F766E"]),
        ("Graphite", ["#27272A"]),
        ("Paper", ["#F4F4F5"]),
    ]

    var body: some View {
        let _ = RenderProbe.hit("recorder.frameValues")
        if (frame.aspect ?? .source) != .source {
            SwitchRow("Crop to fill", isOn: Binding(get: { frame.fit == .cover }, set: { on in
                model.setLooks { $0.frame?.fit = on ? .cover : nil }
            }))
            .instantTooltip("Crops the movie to the canvas's shape; the crop follows the cursor")
            .accessibilityIdentifier("recorder.style.fill")
        }
        LazyVGrid(columns: Array(repeating: GridItem(.flexible(minimum: 30), spacing: 6), count: 6), spacing: 8) {
            ForEach(Self.backgrounds, id: \.name) { preset in
                let selected = frame.background.kind != .image && frame.background.colors == preset.colors
                Button {
                    model.setLooks {
                        $0.frame?.background = EditProject.Background(kind: preset.colors.count > 1 ? .gradient : .color,
                                                                      colors: preset.colors)
                    }
                } label: {
                    RoundedRectangle(cornerRadius: 7, style: .continuous)
                        .fill(LinearGradient(colors: preset.colors.map(swiftColor), startPoint: .topLeading, endPoint: .bottomTrailing))
                        .frame(maxWidth: .infinity, minHeight: 26, maxHeight: 26)
                        .overlay(RoundedRectangle(cornerRadius: 7, style: .continuous)
                            .strokeBorder(RecorderPalette.ink(selected ? 0.95 : 0.15), lineWidth: selected ? 2 : 1))
                }
                .buttonStyle(.genHoverPlain())
                .instantTooltip(preset.name)
                .accessibilityLabel("\(preset.name) background")
            }
        }
        HStack(spacing: 8) {
            PageKey("Desktop picture", symbol: "photo", tooltip: "The picture of the main display's desktop",
                    fullWidth: true, identifier: "recorder.style.desktopPicture") { model.useDesktopPicture() }
            PageKey("An image…", symbol: "folder", tooltip: "A picture file for the frame's background",
                    fullWidth: true, identifier: "recorder.style.chooseImage") { model.chooseBackgroundImage() }
        }
        .padding(.vertical, 4)
        if frame.background.kind == .image {
            // The picture in use, as a selected tile, so the swatches above read as "not chosen".
            if let image = frame.background.image {
                HStack(spacing: 8) {
                    BackgroundPictureTile(path: image)
                    PathLabel(path: image, font: .system(size: 12), title: URL(fileURLWithPath: image).lastPathComponent, color: RecorderPalette.text)
                    Spacer(minLength: 4)
                }
            }
            InspectorSlider("Picture blur", words: NumberWords.percent, value: frame.background.blur ?? 0, in: 0...1, step: 1.0 / 20,
                            id: "recorder.style.pictureBlur") { value in
                model.setLooks { $0.frame?.background.blur = value }
            }
        }
        InspectorSlider("Padding", words: NumberWords.percent, value: frame.padding, in: EditLimits.framePadding, step: 1.0 / 200,
                        id: "recorder.style.padding") { value in model.setLooks { $0.frame?.padding = value } }
        InspectorSlider("Corners", words: NumberWords.share, value: frame.cornerRadius, in: EditLimits.frameCornerRadius, step: 1.0 / 1000, aside: sizePixels(frame.cornerRadius, model, .canvasShort),
                        id: "recorder.style.corners") { value in model.setLooks { $0.frame?.cornerRadius = value } }
        SwitchRow("Shadow", isOn: Binding(get: { frame.shadow }, set: { on in model.setLooks { $0.frame?.shadow = on } }))
    }
}

/// A small thumbnail of the background picture with the selected ring, read off the main thread.
private struct BackgroundPictureTile: View {
    let path: String
    @State private var picture = LatestPicture<String, NSImage>()

    var body: some View {
        let _ = RenderProbe.hit("recorder.backgroundPictureTile")
        Group {
            if let image = picture.picture(for: path) {
                Image(nsImage: image).resizable().aspectRatio(contentMode: .fill)
            } else {
                Image(systemName: "photo").font(.system(size: 12)).foregroundStyle(RecorderPalette.dim)
            }
        }
        .frame(width: 46, height: 30)
        .clipShape(RoundedRectangle(cornerRadius: 7, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 7, style: .continuous).strokeBorder(RecorderPalette.ink(0.95), lineWidth: 2))
        .task(id: path) {
            let url = URL(fileURLWithPath: path)
            await picture.read(path) {
                let span = HubPerf.begin("recorder.backgroundThumbnail", url.lastPathComponent, awaits: true)
                defer { span.end() }
                return await Task.detached(priority: .utility) {
                    guard let source = CGImageSourceCreateWithURL(url as CFURL, nil),
                          let cg = CGImageSourceCreateThumbnailAtIndex(source, 0, [
                              kCGImageSourceCreateThumbnailFromImageAlways: true, kCGImageSourceThumbnailMaxPixelSize: 120,
                          ] as CFDictionary) else { return nil }
                    return NSImage(cgImage: cg, size: NSSize(width: cg.width, height: cg.height))
                }.value
            }
        }
        .accessibilityLabel("Background picture")
    }
}
