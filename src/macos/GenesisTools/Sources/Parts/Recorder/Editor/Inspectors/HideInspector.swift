import SwiftUI

/// The parts of the picture to hide: a list, and for the selected one a frame to drag it on, its size, style and time.
struct HideInspector: View {
    @Bindable var model: EditorModel

    var body: some View {
        let _ = RenderProbe.hit("recorder.hideInspector")
        let list = model.project.redactions ?? []
        VStack(alignment: .leading, spacing: 10) {
            Text("Hide and Spotlight").font(RecorderSkin.title)
            Text("Blur, pixelate or black out a part of the picture for a time: an address, a token, a notification. A spotlight does the opposite: it dims the rest to point at it. Each moves with a zoom.")
                .font(.system(size: 12.5)).foregroundStyle(RecorderPalette.dim)
                .fixedSize(horizontal: false, vertical: true)
            HideMakers(model: model)
            ForEach(list) { redaction in
                let selected = model.selectedRedaction == redaction.id, id = redaction.id
                let range = editRange(model.project, fromUs: redaction.startUs, toUs: redaction.endUs)
                VStack(spacing: 6) {
                    RedactionLine(label: redaction.label, style: redaction.style, range: range.edit, recording: range.recording,
                                  tile: model.filmstrip.tile(atSource: redaction.startUs)?.image,
                                  part: RedactionTrack.shownRect(redaction, atSourceUs: redaction.startUs), selected: selected,
                                  choose: { [model] in model.toggleRedaction(id) }, delete: { [model] in model.deleteRedaction(id) })
                        .equatable()
                    if selected {
                        RedactionEditor(model: model, redaction: redaction)
                            .padding(10)
                            .background(RoundedRectangle(cornerRadius: 10, style: .continuous).fill(Color.white.opacity(0.05)))
                            .transition(.genReveal)
                    }
                }
                .clipped()
                .liveRow(selected: selected)
            }
        }
        PrivateDataSection(model: model) // fx B (round 4)
    }
}

struct HideMakers: View {
    let model: EditorModel

    var body: some View {
        let _ = RenderProbe.hit("recorder.hideMakers")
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
        let _ = RenderProbe.hit("recorder.redactionEditor")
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
                InspectorSlider("Dim the rest", words: NumberWords.percent, value: dim, in: 0.2...0.95,
                                spoken: "How dark the rest of the picture gets") { value in
                    model.updateRedaction(id) { $0.dim = abs(value - Looks.spotlightDim) < 0.005 ? nil : (value * 100).rounded() / 100 }
                }
                // R8 11: a soft edge keeps the frame around the lit shape readable.
                let around = redaction.dimAround ?? 0
                InspectorSlider("Soft edge", words: { $0 == 0 ? "Sharp" : "\(Int(($0 * 100).rounded()))%" }, value: around, in: 0...0.3,
                                spoken: "How far the dim fades in from the lit shape") { value in
                    model.updateRedaction(id) { $0.dimAround = value < 0.005 ? nil : (value * 100).rounded() / 100 }
                }
            }
            InspectorSlider("Width", words: NumberWords.percent, value: Double(shown.width), in: 0.02...1, step: 1.0 / 200,
                            spoken: "Hidden part width") { value in
                model.updateRedaction(id) { part in
                    var box = RedactionTrack.shownRect(part, atSourceUs: part.startUs)
                    box.size.width = value
                    part = RedactionTrack.moved(part, to: box, atSourceUs: part.startUs)
                }
            }
            InspectorSlider("Height", words: NumberWords.percent, value: Double(shown.height), in: 0.02...1, step: 1.0 / 200,
                            spoken: "Hidden part height") { value in
                model.updateRedaction(id) { part in
                    var box = RedactionTrack.shownRect(part, atSourceUs: part.startUs)
                    box.size.height = value
                    part = RedactionTrack.moved(part, to: box, atSourceUs: part.startUs)
                }
            }
            let longest: Double = max(0.3, Double(model.project.source.durationUs - redaction.startUs) / 1_000_000)
            InspectorSlider("Lasts", words: NumberWords.seconds, value: Double(redaction.endUs - redaction.startUs) / 1_000_000, in: 0.2...longest, step: 0.1,
                            aside: editLengthAside(model.project, fromUs: redaction.startUs, toUs: redaction.endUs), spoken: "Hidden part length") { value in
                model.updateRedaction(id) { $0.endUs = $0.startUs + Int64((value * 10).rounded() * 100_000) }
            }
        }
    }
}

extension EditorModel {
    /// Chooses the hidden part and takes the playhead to it, or lets go of the chosen one. It reads the part as it is now:
    /// a row that compares equal keeps the closure it was first given.
    func toggleRedaction(_ id: String) {
        let selected = selectedRedaction == id
        selectedRedaction = selected ? nil : id
        if !selected, let part = project.redactions?.first(where: { $0.id == id }),
           let at = TimelineMap.outputTime(ofSource: part.startUs, in: project) { seek(at) }
    }
}

/// One hidden part or spotlight in the list: it takes only what it shows.
struct RedactionLine: View, Equatable {
    let label: String?
    let style: EditProject.RedactionStyle
    let range: String
    let recording: String?
    /// The frame of the recording at the part's start, and where the part stands on it (0...1).
    let tile: CGImage?
    let part: CGRect
    let selected: Bool
    let choose: () -> Void
    let delete: () -> Void
    @GenReduceMotion private var reduceMotion

    static func == (left: RedactionLine, right: RedactionLine) -> Bool {
        left.label == right.label && left.style == right.style && left.range == right.range && left.recording == right.recording
            && left.tile === right.tile && left.part == right.part && left.selected == right.selected
    }

    var body: some View {
        let _ = RenderProbe.hit("recorder.redactionLine")
        let what = style == .spotlight ? "spotlight" : "hidden part"
        HStack(spacing: 4) {
            HStack(spacing: 8) {
                thumbnail
                VStack(alignment: .leading, spacing: 2) {
                    HStack(spacing: 6) {
                        Text(verbatim: label ?? style.rawValue.capitalized)
                            .font(.system(size: 12.5, weight: .medium)).lineLimit(1).truncationMode(.tail)
                        if label != nil { Badge(style.rawValue.capitalized, color: RecorderPalette.badge) }
                    }
                    Text(verbatim: range)
                        .font(.system(size: 11.5).monospacedDigit()).foregroundStyle(RecorderPalette.dim)
                        .lineLimit(1)
                }
                Spacer(minLength: 4)
                Image(systemName: selected ? "chevron.down" : "chevron.right").font(.system(size: 10, weight: .semibold))
                    .foregroundStyle(RecorderPalette.dim)
            }
            .padding(.horizontal, 8).padding(.vertical, 6)
            .contentShape(Rectangle())
            // lint-rules-ignore: the list's `ForEach` sets `.liveRow` on the row's outer view, around this line and its editor
            .rowButton { GenMotion.perform(expanding: !selected, reduceMotion: reduceMotion, choose) }
            .instantTooltip(recording.map { "\(range) in the edit; \($0)" } ?? "\(range) in the edit")
            .accessibilityLabel("\(style == .spotlight ? "Spotlight" : "Hidden part"), \(range), \(style.rawValue)")
            IconButton(systemName: "trash", tooltip: "Delete this \(what)", size: 12, action: delete)
        }
    }

    /// Which part this row hides, as the row's leading picture.
    private var thumbnail: some View {
        Group {
            if let tile, let crop = tile.cropping(to: CGRect(x: part.minX * Double(tile.width), y: part.minY * Double(tile.height),
                                                             width: max(1, part.width * Double(tile.width)),
                                                             height: max(1, part.height * Double(tile.height))).integral) {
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
        let _ = RenderProbe.hit("recorder.redactionPicker")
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
