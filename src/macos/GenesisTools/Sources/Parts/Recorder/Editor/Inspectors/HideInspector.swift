import SwiftUI

/// The parts of the picture to hide: a list, and for the selected one a frame to drag it on, its size, style and time.
struct HideInspector: View {
    @Bindable var model: EditorModel

    var body: some View {
        let list = model.project.redactions ?? []
        VStack(alignment: .leading, spacing: 10) {
            Text("Hide and Spotlight").font(RecorderSkin.title)
            Text("Blur, pixelate or black out a part of the picture for a time: an address, a token, a notification. A spotlight does the opposite: it dims the rest to point at it. Each moves with a zoom.")
                .font(.system(size: 12.5)).foregroundStyle(RecorderPalette.dim)
                .fixedSize(horizontal: false, vertical: true)
            HideMakers(model: model)
            ForEach(list) { redaction in
                let selected = model.selectedRedaction == redaction.id
                let range = editRange(model.project, fromUs: redaction.startUs, toUs: redaction.endUs)
                HStack(spacing: 4) {
                    Button {
                        model.selectedRedaction = selected ? nil : redaction.id
                        if !selected, let at = TimelineMap.outputTime(ofSource: redaction.startUs, in: model.project) { model.seek(at) }
                    } label: {
                        HStack(spacing: 8) {
                            RedactionThumb(model: model, redaction: redaction)
                            VStack(alignment: .leading, spacing: 2) {
                                HStack(spacing: 6) {
                                    Text(verbatim: redaction.label ?? redaction.style.rawValue.capitalized)
                                        .font(.system(size: 12.5, weight: .medium)).lineLimit(1).truncationMode(.tail)
                                    if redaction.label != nil { Badge(redaction.style.rawValue.capitalized, color: RecorderPalette.badge) }
                                }
                                Text(verbatim: range.edit)
                                    .font(.system(size: 11.5).monospacedDigit()).foregroundStyle(RecorderPalette.dim)
                                    .lineLimit(1)
                            }
                            Spacer(minLength: 4)
                            Image(systemName: selected ? "chevron.down" : "chevron.right").font(.system(size: 10, weight: .semibold))
                                .foregroundStyle(RecorderPalette.dim)
                        }
                        .padding(.horizontal, 8).padding(.vertical, 6)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.genHoverRow())
                    .instantTooltip(range.recording.map { "\(range.edit) in the edit; \($0)" } ?? "\(range.edit) in the edit")
                    .accessibilityLabel("\(redaction.style == .spotlight ? "Spotlight" : "Hidden part"), \(editRange(model.project, fromUs: redaction.startUs, toUs: redaction.endUs).edit), \(redaction.style.rawValue)")
                    IconButton(systemName: "trash", tooltip: redaction.style == .spotlight ? "Delete this spotlight" : "Delete this hidden part", size: 12) {
                        model.deleteRedaction(redaction.id)
                    }
                }
                if selected {
                    RedactionEditor(model: model, redaction: redaction)
                        .padding(10)
                        .background(RoundedRectangle(cornerRadius: 10, style: .continuous).fill(Color.white.opacity(0.05)))
                        .liveRow(selected: true)
                }
            }
        }
        PrivateDataSection(model: model) // fx B (round 4)
    }
}

struct HideMakers: View {
    let model: EditorModel

    var body: some View {
        HStack(spacing: 8) {
            WideButton(title: "Hide a Part", systemImage: "eye.slash") { model.addRedaction() }
                .instantTooltip("A 3 s blur in the middle of the picture; or drag on the preview to draw one")
                .accessibilityIdentifier("recorder.hide.add")
            WideButton(title: "Spotlight", systemImage: "light.max") { model.addSpotlight() }
                .instantTooltip(model.cursor == nil ? "A 3 s spotlight in the middle: the rest of the picture dims"
                                : "A 3 s spotlight on the pointer: it follows the cursor and the rest of the picture dims")
                .accessibilityIdentifier("recorder.hide.spotlight")
        }
    }
}

/// The name, the frame, the style and the length of one hidden part or spotlight.
struct RedactionEditor: View {
    @Bindable var model: EditorModel
    let redaction: EditProject.Redaction

    var body: some View {
        let id = redaction.id
        // A part with keyframes follows its text: the controls show and move its box at its start, and every key with it.
        let tracked = redaction.track?.isEmpty == false
        let shown = RedactionTrack.shownRect(redaction, atSourceUs: redaction.startUs)
        VStack(alignment: .leading, spacing: 8) {
            DraftTextField(title: "Name (what it hides)", stored: redaction.label ?? "", refuse: { model.show($0, error: true) }) { value in
                let name = String(value.prefix(60))
                model.updateRedaction(id) { $0.label = name.trimmingCharacters(in: .whitespaces).isEmpty ? nil : name }
            }
            .textFieldStyle(.roundedBorder)
            .accessibilityIdentifier("recorder.hide.name")
            if redaction.follow == true && !tracked {
                Text("Centred on the pointer: only its size below counts.")
                    .font(.system(size: 11.5)).foregroundStyle(RecorderPalette.dim)
                    .fixedSize(horizontal: false, vertical: true)
            } else {
                RedactionPicker(model: model, redaction: redaction)
            }
            GenSegmentedTabs("Style", items: EditProject.RedactionStyle.allCases.map { .init($0, $0.rawValue.capitalized) },
                             selection: Binding(get: { redaction.style }, set: { value in
                                 let revealed = redaction.style != .spotlight && value == .spotlight
                                 model.updateRedaction(id) { $0.style = value }
                                 // A spotlight lights its rectangle: what the blur hid is readable again.
                                 if revealed { model.show("This part is a spotlight now: what it hid shows again (⌘Z hides it).", error: true) }
                             }),
                             minSegmentWidth: 70, identifier: "recorder.hide.style", fillsWidth: true)
            SwitchRow("Follow the cursor", isOn: Binding(get: { redaction.follow == true }, set: { on in
                model.updateRedaction(id) { $0.follow = on ? true : nil }
            }))
            .disabled(model.cursor == nil || tracked)
            .accessibilityIdentifier("recorder.hide.follow")
            // lint-rules-ignore: short list (only a hidden part that is open draws its values, a handful at most)
            .instantTooltip(tracked ? "This part follows its text through its keyframes, so it cannot follow the pointer"
                            : model.cursor == nil ? "This recording has no cursor track"
                            : "The part keeps its size and moves with the pointer, so a spotlight lights where you point")
            if redaction.style == .spotlight {
                GenSegmentedTabs("Lit shape", items: [.init(EditProject.SpotlightCutout.rounded, "Rounded"), .init(.rect, "Rectangle"), .init(.circle, "Circle")],
                                 selection: Binding(get: { redaction.cutout ?? .rounded }, set: { value in
                                     model.updateRedaction(id) { $0.cutout = value == .rounded ? nil : value }
                                 }),
                                 minSegmentWidth: 70, identifier: "recorder.hide.cutout", fillsWidth: true)
                let dim = redaction.dim ?? Looks.spotlightDim
                InspectorSlider("Dim the rest", shows: "\(Int((dim * 100).rounded()))%", value: dim, in: 0.2...0.95,
                                spoken: "How dark the rest of the picture gets") { value in
                    model.updateRedaction(id) { $0.dim = abs(value - Looks.spotlightDim) < 0.005 ? nil : (value * 100).rounded() / 100 }
                }
                // R8 11: a soft edge keeps the frame around the lit shape readable.
                let around = redaction.dimAround ?? 0
                InspectorSlider("Soft edge", shows: around == 0 ? "Sharp" : "\(Int((around * 100).rounded()))%", value: around, in: 0...0.3,
                                spoken: "How far the dim fades in from the lit shape") { value in
                    model.updateRedaction(id) { $0.dimAround = value < 0.005 ? nil : (value * 100).rounded() / 100 }
                }
            }
            InspectorSlider("Width", shows: "\(Int((shown.width * 100).rounded()))%", value: Double(shown.width), in: 0.02...1, step: 1.0 / 200,
                            spoken: "Hidden part width") { value in
                model.updateRedaction(id) { part in
                    var box = RedactionTrack.shownRect(part, atSourceUs: part.startUs)
                    box.size.width = value
                    part = RedactionTrack.moved(part, to: box, atSourceUs: part.startUs)
                }
            }
            InspectorSlider("Height", shows: "\(Int((shown.height * 100).rounded()))%", value: Double(shown.height), in: 0.02...1, step: 1.0 / 200,
                            spoken: "Hidden part height") { value in
                model.updateRedaction(id) { part in
                    var box = RedactionTrack.shownRect(part, atSourceUs: part.startUs)
                    box.size.height = value
                    part = RedactionTrack.moved(part, to: box, atSourceUs: part.startUs)
                }
            }
            SectionLabel(text: "Lasts", value: editLength(model.project, fromUs: redaction.startUs, toUs: redaction.endUs))
            let longest: Double = max(0.3, Double(model.project.source.durationUs - redaction.startUs) / 1_000_000)
            EditorSlider(value: Binding(get: { Double(redaction.endUs - redaction.startUs) / 1_000_000 }, set: { value in
                model.updateRedaction(id) { $0.endUs = $0.startUs + Int64((value * 10).rounded() * 100_000) }
            }), in: 0.2...longest)
            .accessibilityLabel("Hidden part length")
        }
    }
}

/// The hidden area of the frame at the redaction's start, as the row's leading picture: which part this row hides.
private struct RedactionThumb: View {
    let model: EditorModel
    let redaction: EditProject.Redaction

    var body: some View {
        let shown = RedactionTrack.shownRect(redaction, atSourceUs: redaction.startUs)
        Group {
            if let tile = model.filmstrip.tile(atSource: redaction.startUs),
               let crop = tile.image.cropping(to: CGRect(x: shown.minX * Double(tile.image.width), y: shown.minY * Double(tile.image.height),
                                                         width: max(1, shown.width * Double(tile.image.width)),
                                                         height: max(1, shown.height * Double(tile.image.height))).integral) {
                Image(decorative: crop, scale: 1).resizable().aspectRatio(contentMode: .fill)
            } else {
                Image(systemName: "eye.slash").font(.system(size: 11)).foregroundStyle(RecorderPalette.dim)
            }
        }
        .frame(width: 44, height: 28)
        .background(Color.black.opacity(0.5))
        .clipShape(RoundedRectangle(cornerRadius: 4, style: .continuous))
        .accessibilityHidden(true)
    }
}

/// The source frame at the redaction's start with its rectangle on it; dragging moves the rectangle.
struct RedactionPicker: View {
    @Bindable var model: EditorModel
    let redaction: EditProject.Redaction
    @State private var grab: CGSize?

    var body: some View {
        let aspect = CGFloat(model.project.source.width) / CGFloat(max(1, model.project.source.height))
        GeometryReader { geometry in
            let size = geometry.size
            // Where the part shows at its start: a part with keyframes moves them all with this box.
            let shown = RedactionTrack.shownRect(redaction, atSourceUs: redaction.startUs)
            let rect = CGRect(x: shown.minX * size.width, y: shown.minY * size.height,
                              width: shown.width * size.width, height: shown.height * size.height)
            ZStack(alignment: .topLeading) {
                if let tile = model.filmstrip.tile(atSource: redaction.startUs) {
                    Image(decorative: tile.image, scale: 1).resizable().aspectRatio(contentMode: .fill)
                        .frame(width: size.width, height: size.height).clipped()
                } else {
                    Color.black
                }
                Rectangle().fill(Color.black.opacity(0.45))
                    .frame(width: rect.width, height: rect.height)
                    .overlay(Rectangle().strokeBorder(Color.white, style: StrokeStyle(lineWidth: 1.5, dash: [5, 3])))
                    .offset(x: rect.minX, y: rect.minY)
            }
            .contentShape(Rectangle())
            .gesture(DragGesture(minimumDistance: 0).onChanged { value in
                // The rectangle keeps the offset of the point grabbed; a press outside it centres it there.
                let offset = grab ?? (rect.contains(value.startLocation)
                    ? CGSize(width: value.startLocation.x - rect.minX, height: value.startLocation.y - rect.minY)
                    : CGSize(width: rect.width / 2, height: rect.height / 2))
                grab = offset
                model.updateRedaction(redaction.id) { part in
                    var box = RedactionTrack.shownRect(part, atSourceUs: part.startUs)
                    box.origin = CGPoint(x: (value.location.x - offset.width) / size.width, y: (value.location.y - offset.height) / size.height)
                    part = RedactionTrack.moved(part, to: box, atSourceUs: part.startUs)
                }
            }.onEnded { _ in grab = nil })
        }
        .aspectRatio(aspect, contentMode: .fit)
        .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
        .accessibilityLabel("Hidden part position")
        .accessibilityIdentifier("recorder.hide.position")
    }
}
