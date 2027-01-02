import SwiftUI

struct CursorInspector: View {
    @Bindable var model: EditorModel

    var body: some View {
        let _ = RenderProbe.hit("recorder.cursorInspector")
        Text("Cursor and Clicks").font(RecorderSkin.title)
        ClicksSection(model: model)
        CursorSection(model: model)
    }
}

/// The rings and the sound at each click.
struct ClicksSection: View {
    @Bindable var model: EditorModel
    private static let clickColors = ["#FFD60A", "#FF453A", "#0A84FF", "#FFFFFF"]
    private static let clickColorNames = ["#FFD60A": "yellow", "#FF453A": "red", "#0A84FF": "blue", "#FFFFFF": "white"]

    var body: some View {
        let _ = RenderProbe.hit("recorder.clicksSection")
        let clicks = model.project.clicks
        VStack(alignment: .leading, spacing: 10) {
            // Without a cursor track there are no clicks to ring: the note below says so, and no switch pretends.
            if model.cursor != nil {
                SwitchRow("Click rings", isOn: Binding(get: { clicks?.highlight == true }, set: { on in
                    model.setLooks { project in
                        var next = project.clicks ?? EditProject.Clicks()
                        next.highlight = on
                        project.clicks = next
                    }
                }))
                .accessibilityIdentifier("recorder.style.clicks")
                .instantTooltip("A ring at each click as it plays. To move or delete single marks, use “Circle every click” under Mark or Text: it adds circles that you can edit.")
                SwitchRow("Click sound", isOn: Binding(get: { clicks?.sound == true }, set: { on in
                    model.setLooks { $0.clicks = EditProject.Clicks.settingSound(on, in: $0.clicks) }
                }))
                .instantTooltip("A soft tick at each click in the movie's sound; off by default")
                .accessibilityIdentifier("recorder.style.clickSound")
            }
            if model.cursor == nil {
                Text("This recording has no cursor track, so there are no clicks to draw.")
                    .font(.system(size: 11.5)).foregroundStyle(RecorderPalette.dim)
                    .fixedSize(horizontal: false, vertical: true)
            } else if let clicks, clicks.highlight {
                HStack(spacing: 8) {
                    ForEach(Self.clickColors, id: \.self) { hex in
                        Button {
                            model.setLooks { $0.clicks?.color = hex }
                        } label: {
                            Circle().fill(swiftColor(hex)).frame(width: 20, height: 20)
                                .overlay(Circle().strokeBorder(RecorderPalette.ink(clicks.color == hex ? 0.95 : 0.2), lineWidth: clicks.color == hex ? 2 : 1))
                        }
                        .buttonStyle(.genHoverPlain())
                        .accessibilityLabel("Click color \(Self.clickColorNames[hex] ?? hex)")
                    }
                }
                InspectorSlider("Size", words: NumberWords.share, value: clicks.radius, in: EditLimits.clicksRadius, step: 1.0 / 1000, aside: sizePixels(clicks.radius, model, .pictureHeight),
                                id: "recorder.style.clickSize", spoken: "Click size") { value in
                    model.setLooks { $0.clicks?.radius = value }
                }
            }
        }
    }
}

/// The cursor that the editor draws: its size, how smooth it moves, and when it hides.
struct CursorSection: View {
    @Bindable var model: EditorModel

    var body: some View {
        let _ = RenderProbe.hit("recorder.cursorSection")
        VStack(alignment: .leading, spacing: 10) {
            let cursor = model.project.cursor ?? EditProject.Cursor()
            if model.cursor?.drawsCursor == true {
                SwitchRow("Show cursor", isOn: Binding(get: { cursor.show }, set: { on in
                    model.setCursor { $0.show = on }
                }))
                .accessibilityIdentifier("recorder.style.cursor")
                if cursor.show {
                    InspectorSlider("Cursor size", words: { String(format: "%.1f×", $0) }, value: cursor.size, in: 0.5...3, step: 1.0 / 10,
                                    id: "recorder.style.cursorSize") { value in model.setCursor { $0.size = value } }
                    // fx B (round 4): the smooth cursor, when on, replaces these two.
                    if model.project.cursorSmooth == nil {
                        InspectorSlider("Smoothing", words: NumberWords.percent, value: cursor.smoothing, in: 0...1, step: 1.0 / 20,
                                        id: "recorder.style.cursorSmoothing", spoken: "Cursor smoothing") { value in
                            model.setCursor { $0.smoothing = value }
                        }
                        SwitchRow("Hide when still", isOn: Binding(get: { (cursor.hideAfterMs ?? 0) > 0 }, set: { on in
                            model.setCursor { $0.hideAfterMs = on ? 1500 : 0 }
                        }))
                        .accessibilityIdentifier("recorder.style.cursorHide")
                        if let hide = cursor.hideAfterMs, hide > 0 {
                            InspectorSlider("Hide after", words: { String(format: "%.1f s", $0 / 1000) }, value: Double(hide), in: 250...EditLimits.cursorHideAfterMs.upperBound,
                                            id: "recorder.style.cursorHideAfter", spoken: "Hide the cursor after") { value in
                                model.setCursor { $0.hideAfterMs = Int((value / 250).rounded() * 250) }
                            }
                        }
                    }
                }
                if cursor.show { SmoothCursorSection(model: model) } // fx B (round 4)
            } else if let track = model.cursor, let note = EditorView.cursorNote(for: track) {
                Text(note)
                    .font(.system(size: 11.5)).foregroundStyle(RecorderPalette.dim)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
    }
}
