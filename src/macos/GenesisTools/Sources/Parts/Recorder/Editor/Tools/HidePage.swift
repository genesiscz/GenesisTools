import GenesisKitEditing
import SwiftUI

/// Parts that nobody may read, and spotlights on one place.
struct HidePage: View {
    @Bindable var model: EditorModel
    let context: ToolContext

    var body: some View {
        let _ = RenderProbe.hit("recorder.hidePage")
        let parts = model.project.redactions ?? [], part = context.chosen("redaction").flatMap { id in parts.first { $0.id == id } }
        ToolPage(.hide, says: part.map(Self.name) ?? (parts.isEmpty ? nil : Plural.count(parts.count, "part"))) {
            ToolTiles(HideStyle.all, chosen: part.flatMap { part in HideStyle.all.first { $0.style == part.style }?.id }, title: \.title, pick: { take($0.style, part) }) { HidePicture(style: $0.style) }
        } chosen: {
            if let part {
                ToolSection { RedactionPicker(model: model, redaction: part).frame(maxWidth: .infinity, maxHeight: 190) }
                HiddenPlace(model: model, part: part)
                HiddenLook(model: model, part: part)
                HiddenTimes(model: model, part: part)
                ToolSection {
                    HStack(spacing: 8) {
                        Button { model.duplicateSelection() } label: { Label("Again after it", systemImage: "plus.square.on.square") }.buttonStyle(EditorKeyStyle(height: 34, fills: true)).instantTooltip("A copy right after it (⌘D)")
                            .accessibilityIdentifier("recorder.hide.duplicate")
                        Button(role: .destructive) { model.deleteRedaction(part.id) } label: { Label("Take it out", systemImage: "trash") }.buttonStyle(EditorKeyStyle(height: 34, fills: true)).instantTooltip("The part is seen again (⌫)")
                            .accessibilityIdentifier("recorder.hide.delete")
                    }
                    .padding(.bottom, 4)
                    ElementCopyLook(model: model, ref: ItemRef(kind: "redaction", id: part.id), word: "hidden part")
                }
            } else {
                ToolSection { InspectorNote("One of these covers the middle of the picture for 3 s from the playhead. Or drag over the part on the picture itself.") }
            }
            ToolSection { PrivateDataSection(model: model) }
        }
    }

    private func take(_ style: EditProject.RedactionStyle, _ part: EditProject.Redaction?) {
        if let part { return model.updateRedaction(part.id) { $0.style = style } }
        if style == .spotlight { model.addSpotlight() } else { model.addRedaction(style: style) }
    }

    static func name(_ part: EditProject.Redaction) -> String { part.label ?? HideStyle.all.first { $0.style == part.style }?.title ?? part.style.rawValue.capitalized }

    static func tool(_ model: EditorModel) -> EditorTool {
        EditorTool(.hide, owns: ["redaction"], key: RecorderTools.key(.hide), says: { _ in
            let parts = model.project.redactions ?? [], lights = parts.count { $0.style == .spotlight }, hidden = parts.count - lights
            let has = [hidden == 0 ? nil : Plural.count(hidden, "hidden part"), lights == 0 ? nil : Plural.count(lights, "spotlight")].compactMap { $0 }
            return has.isEmpty ? "Nothing is hidden" : has.joined(separator: ", ")
        }, list: { context in
            let parts = (model.project.redactions ?? []).sorted { ($0.startUs, $0.id) < ($1.startUs, $1.id) }
            return AnyView(ToolItems(.hide, title: EditorModel.all(parts.count, "part"), items: parts.map { part in
                model.item(.redaction(part.id), name(part), fromUs: part.startUs, toUs: part.endUs) { model.deleteRedaction(part.id) }
            }, context: context))
        }) { AnyView(HidePage(model: model, context: $0)) }
    }
}

/// A way to hide, or the opposite of it.
private struct HideStyle: Identifiable {
    let style: EditProject.RedactionStyle
    let title: String
    var id: String { style.rawValue }

    static let all = [HideStyle(style: .blur, title: "Blur"), HideStyle(style: .pixelate, title: "Pixels"), HideStyle(style: .black, title: "Black"), HideStyle(style: .spotlight, title: "Spotlight")]
}

/// Two lines of words with the middle of them hidden.
private struct HidePicture: View {
    let style: EditProject.RedactionStyle

    var body: some View {
        let _ = RenderProbe.hit("recorder.hidePicture")
        ZStack {
            VStack(alignment: .leading, spacing: 6) { ForEach([44.0, 56, 36], id: \.self) { Capsule().fill(.white.opacity(0.85)).frame(width: $0, height: 5) } }
                .blur(radius: style == .blur ? 3.5 : 0)
            switch style {
            case .blur: EmptyView()
            case .pixelate:
                VStack(spacing: 0) {
                    ForEach(0..<4, id: \.self) { row in HStack(spacing: 0) { ForEach(0..<8, id: \.self) { Rectangle().fill(Color(white: [0.75, 0.35, 0.55, 0.2, 0.65][(row * 3 + $0 * 2) % 5])).frame(width: 7, height: 7) } } }
                }
            case .black: RoundedRectangle(cornerRadius: 3).fill(.black).frame(width: 50, height: 24).overlay { RoundedRectangle(cornerRadius: 3).strokeBorder(.white.opacity(0.35)) }
            case .spotlight: Color.black.opacity(0.65).mask { Rectangle().overlay { Circle().frame(width: 30, height: 30).blendMode(.destinationOut) }.compositingGroup() }
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
}

/// Where the part is. One that follows its text moves with every one of its keys.
private struct HiddenPlace: View {
    let model: EditorModel
    let part: EditProject.Redaction

    var body: some View {
        let _ = RenderProbe.hit("recorder.hiddenPlace")
        let shown = RedactionTrack.shownRect(part, atSourceUs: part.startUs)
        ToolSection("Place") {
            ToolNumbers([
                number("x", "X", shown.midX, "Its middle, from the left edge") { $0.origin.x = $1 - $0.width / 2 },
                number("y", "Y", shown.midY, "Its middle, from the top edge") { $0.origin.y = $1 - $0.height / 2 },
                number("width", "Width", shown.width, "Of the width of the movie") { $0 = $0.insetBy(dx: ($0.width - $1) / 2, dy: 0) },
                number("height", "Height", shown.height, "Of the height of the movie") { $0 = $0.insetBy(dx: 0, dy: ($0.height - $1) / 2) },
            ], columns: 2)
            if model.cursor != nil {
                switchRow("Goes with the cursor", "recorder.hide.follow", part.follow == true) { on in model.updateRedaction(part.id) { $0.follow = on ? true : nil } }
            }
        }
    }

    private func number(_ id: String, _ title: String, _ value: CGFloat, _ help: String, _ set: @escaping (inout CGRect, CGFloat) -> Void) -> InspectorRow {
        var number = InspectorRow.Number(Double(value), in: id == "x" || id == "y" ? 0...1 : 0.02...1, step: 0.005, words: NumberWords.share) { value in
            model.updateRedaction(part.id) { part in
                var box = RedactionTrack.shownRect(part, atSourceUs: part.startUs)
                set(&box, CGFloat(value))
                part = RedactionTrack.moved(part, to: box, atSourceUs: part.startUs)
            }
        }
        number.shownTimes = 100
        return InspectorRow("recorder.hide.\(id)", title, .number(number), help: help)
    }

    private func switchRow(_ title: String, _ id: String, _ isOn: Bool, _ set: @escaping (Bool) -> Void) -> some View {
        InspectorSwitch(title, isOn: Binding(get: { isOn }, set: set)).font(.system(size: 12.5, weight: .medium)).foregroundStyle(RecorderPalette.dim).frame(minHeight: 29).accessibilityIdentifier(id)
    }
}

/// The numbers of the style: the size of the pixels, or how dark it is around a spotlight.
private struct HiddenLook: View {
    let model: EditorModel
    let part: EditProject.Redaction

    var body: some View {
        let _ = RenderProbe.hit("recorder.hiddenLook")
        let id = part.id
        ToolSection("Look") {
            DraftTextField(title: "Name (what it hides)", stored: part.label ?? "", refuse: { model.show($0, error: true) }) { value in
                model.updateRedaction(id) { $0.label = value.isEmpty ? nil : String(value.prefix(60)) }
            }
            .pageField()
            .accessibilityIdentifier("recorder.hide.name")
            if part.style == .pixelate {
                let own = Looks.pixelCell(part, pictureHeight: CGFloat(model.project.source.height))
                ToolSlider("Pixels", Double(own), in: 2...120, step: 1, id: "recorder.hide.cell", help: "How large one of them is, in pixels of the movie. Large ones cannot be read back", words: { "\(NumberWords.whole($0)) px" }) { value in model.updateRedaction(id) { $0.cell = value } }
            }
            if part.style == .spotlight {
                ToolLine("Shape") {
                    GenSegmentedTabs("Shape", items: [.init(EditProject.SpotlightCutout.rounded, "Rounded"), .init(.rect, "Square"), .init(.circle, "Circle")], selection: Binding(get: { part.cutout ?? .rounded }, set: { shape in
                        model.updateRedaction(id) { $0.cutout = shape == .rounded ? nil : shape }
                    }), minSegmentWidth: 50, identifier: "recorder.hide.cutout")
                }
                ToolSlider("Dark around", part.dim ?? Looks.spotlightDim, in: 0.2...0.95, step: 0.01, id: "recorder.hide.dim", shownTimes: 100, words: NumberWords.percent) { value in
                    model.updateRedaction(id) { $0.dim = abs(value - Looks.spotlightDim) < 0.005 ? nil : value }
                }
                ToolSlider("Soft edge", part.dimAround ?? 0, in: 0...0.5, step: 0.01, id: "recorder.hide.around", shownTimes: 100, words: NumberWords.percent) { value in model.updateRedaction(id) { $0.dimAround = value < 0.005 ? nil : value } }
                ToolSlider("Comes, leaves", Double(part.fadeMs ?? 200), in: 0...2000, step: 10, id: "recorder.hide.fade", help: "How long the dark comes and goes", words: NumberWords.ms) { value in model.updateRedaction(id) { $0.fadeMs = Int(value) } }
            }
        }
    }
}

private struct HiddenTimes: View {
    let model: EditorModel
    let part: EditProject.Redaction

    var body: some View {
        let _ = RenderProbe.hit("recorder.hiddenTimes")
        let times = PlayedTimes(model.project, startUs: part.startUs, endUs: part.endUs)
        ToolSection("When", value: model.plays(fromUs: part.startUs, toUs: part.endUs)) {
            ToolNumbers([
                InspectorRow("recorder.hide.from", "From", .number(.init(times.from, in: 0...max(0.01, times.whole - 0.1), step: 0.05, words: NumberWords.seconds) { value in
                    model.updateRedaction(part.id) { ($0.startUs, $0.endUs) = times.moved(toUs: PlayedTimes.us(value)) }
                }), help: "The second of the movie where it starts"),
                InspectorRow("recorder.hide.lasts", "Lasts", .number(.init(times.lasts, in: 0.1...max(0.2, times.whole - times.from), step: 0.05, words: NumberWords.seconds) { value in
                    model.updateRedaction(part.id) { $0.endUs = times.end(afterUs: PlayedTimes.us(value)) }
                }), help: "How long it is hidden"),
            ], columns: 2)
        }
    }
}
