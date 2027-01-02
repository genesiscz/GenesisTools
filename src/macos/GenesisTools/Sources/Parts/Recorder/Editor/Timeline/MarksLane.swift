import AppKit
import SwiftUI

/// The marks of the recording, where they play: markers (purple flags), spoken lines (blue) and a tick with its label
/// for each kept shortcut (white). Everything is mapped through the cuts and speeds; a cut mark is gone. Texts and
/// shapes are effect-lane items (EffectLanesView.swift).
struct MarksLaneView: View {
    @Bindable var model: EditorModel
    let scale: TimelineScale

    var body: some View {
        let _ = RenderProbe.hit("recorder.marksLaneView")
        let project = model.project
        let captions = project.captions?.show == true ? model.zoom.captionLines : []
        let keys = project.keys?.show == true ? (model.cursor?.keys ?? []) : []

        let markers = model.markers
        Canvas { context, size in
            func bar(_ context: inout GraphicsContext, _ from: Int64, _ to: Int64, row: CGFloat, color: Color) {
                for span in TimelineMap.outputSpans(fromUs: from, toUs: to, in: project) {
                    let rect = CGRect(x: scale.x(span.fromUs), y: row, width: max(2, scale.width(span.toUs - span.fromUs)), height: 5)
                    context.fill(Path(roundedRect: rect, cornerRadius: 2.5), with: .color(color))
                }
            }
            for line in captions { bar(&context, line.fromUs, line.toUs, row: 9, color: Color(red: 0.36, green: 0.62, blue: 1).opacity(0.8)) }
            let places = markers.map { marker in TimelineMap.outputTime(ofSource: marker.us, in: project).map { scale.x($0) } }, starts = places.compactMap { $0 }.sorted()
            for (marker, place) in zip(markers, places) {
                guard let x = place else { continue }
                let flag = Path { path in
                    path.move(to: CGPoint(x: x, y: 0))
                    path.addLine(to: CGPoint(x: x + 7, y: 3.5))
                    path.addLine(to: CGPoint(x: x, y: 7))
                    path.closeSubpath()
                }
                let id = marker.id
                let selected = model.selection == .marker(id: id, atUs: marker.us)
                let marked = selected ? RecorderPalette.ink(1) : Color(red: 0.75, green: 0.55, blue: 1)
                if selected { context.stroke(flag, with: .color(marked), lineWidth: 3) }
                context.fill(flag, with: .color(marked))
                context.fill(Path(CGRect(x: x - 0.75, y: 0, width: 1.5, height: size.height)), with: .color(marked))
                // Its name ends where the next flag stands, or the names of short chapters lie over each other.
                if let label = TimelineView.markLabel(marker.label, room: TimelineView.markRoom(x, starts)) {
                    context.draw(Text(label).font(.system(size: 9, weight: .semibold)).foregroundStyle(marked), at: CGPoint(x: x + 9, y: 4), anchor: .leading)
                }
            }
            for key in keys {
                let sourceUs = Int64(key.ms * 1000)
                guard let outUs = TimelineMap.outputTime(ofSource: sourceUs, in: project) else { continue }
                let x = scale.x(outUs)
                context.fill(Path(CGRect(x: x - 0.75, y: 0, width: 1.5, height: size.height)), with: .color(RecorderPalette.ink(0.85)))
                if let label = key.key {
                    context.draw(Text(label).font(.system(size: 9, weight: .semibold)).foregroundStyle(RecorderPalette.ink(0.85)),
                                 at: CGPoint(x: x + 3, y: size.height / 2), anchor: .leading)
                }
            }
        }
        .frame(height: TimelineView.marksLaneHeight)
        .contentShape(Rectangle())
        .onTapGesture { location in select(atX: location.x) }
        .instantTooltip("Markers (purple flags), review comments (yellow), caption lines (blue) and shortcuts (white lines). Click a marker or a comment to go to it.")
        .accessibilityElement(children: .contain)
        .accessibilityLabel(TimelineView.marksLabel(markers: markers.count, comments: model.reviewComments.count, captions: captions.count,
                                            shortcuts: keys.count))
        .overlay(alignment: .topLeading) {
            ZStack(alignment: .topLeading) {
                ForEach(model.reviewComments) { comment in
                    CommentMarker(model: model, comment: comment, scale: scale)
                }
                let starts = markers.compactMap { TimelineMap.outputTime(ofSource: $0.us, in: project).map { scale.x($0) } }.sorted()
                ForEach(model.project.markers ?? []) { marker in
                    EditMarkerFlag(model: model, marker: marker, scale: scale, starts: starts)
                }
            }
        }
    }

    /// A click on the lane: a marker within 6 pt puts the playhead on it; otherwise the playhead goes to the click.
    private func select(atX x: CGFloat) {
        let project = model.project
        for marker in model.markers {
            if let outUs = TimelineMap.outputTime(ofSource: marker.us, in: project), abs(scale.x(outUs) - x) <= 6 {
                let id = marker.id
                model.selectMarker(id: id, atUs: marker.us)
                return
            }
        }
        model.seek(scale.us(x))
    }
}

/// A review comment on the marks lane: a yellow bubble at its time (a bar along its range), dimmed once resolved. A
/// click goes there and opens its popover: the words, who wrote them, the page they came from, Resolve and Delete.
/// A marker set while editing, over the flag the lane draws: a click goes to it, its menu deletes it (the recording's
/// own markers cannot be deleted here).
private struct EditMarkerFlag: View {
    let model: EditorModel
    let marker: EditProject.Marker
    let scale: TimelineScale
    /// Where every flag of the lane stands, in order: a name ends at the next one, drawn and clicked alike.
    let starts: [CGFloat]
    @State private var hovered = false

    var body: some View {
        let _ = RenderProbe.hit("recorder.editMarkerFlag")
        if let out = TimelineMap.outputTime(ofSource: marker.atUs, in: model.project) {
            // The flag (7 pt) and its label as the lane draws them (the label 9 pt right of the line), the label laid
            // out unseen here: a click on either selects the marker.
            let label = TimelineView.markLabel(marker.label, room: TimelineView.markRoom(scale.x(out), starts))
            HStack(spacing: 2) {
                Color.clear.frame(width: 7)
                if let label { Text(verbatim: label).font(.system(size: 9, weight: .semibold)).hidden() }
            }
            .padding(.horizontal, 4)
            .frame(height: TimelineView.marksLaneHeight)
            .background(RoundedRectangle(cornerRadius: 3, style: .continuous).fill(RecorderPalette.ink(hovered ? 0.12 : 0)))
            .contentShape(Rectangle())
            .onHover { inside in
                hovered = inside
                (inside ? NSCursor.pointingHand : NSCursor.arrow).set()
            }
            .onTapGesture { model.selectMarker(id: marker.id, atUs: marker.atUs) }
            .contextMenu {
                Button("Go to “\(marker.label)”") { model.seek(out) }
                Button("Delete Marker", role: .destructive) { model.deleteMarker(marker.id) }
            }
            .accessibilityElement()
            .accessibilityLabel("Marker \(marker.label) at \(formatClock(out, tenths: true))")
            .accessibilityAddTraits(.isButton)
            .accessibilityAction { model.selectMarker(id: marker.id, atUs: marker.atUs) }
            .accessibilityAction(named: "Delete Marker") { model.deleteMarker(marker.id) }
            .liveRow()
            .offset(x: scale.x(out) - 4)
        }
    }
}

private struct CommentMarker: View {
    @Bindable var model: EditorModel
    let comment: ReviewComment
    let scale: TimelineScale

    static let color = Color(red: 1, green: 0.8, blue: 0.2)

    var body: some View {
        let _ = RenderProbe.hit("recorder.commentMarker")
        let out = TimelineMap.outputTime(ofSource: comment.atUs, in: model.project)
        let end = comment.toUs.flatMap { TimelineMap.outputSpans(fromUs: comment.atUs, toUs: $0, in: model.project).last?.toUs }
        let tint = Self.color.opacity(comment.isResolved ? 0.4 : 1)
        if let out {
            let presented = Binding(get: { model.openComment == comment.id }, set: { if !$0 { model.openComment = nil } })
            HStack(spacing: 0) {
                Image(systemName: comment.isResolved ? "checkmark.bubble.fill" : "text.bubble.fill")
                    .font(.system(size: 10.5))
                    .foregroundStyle(tint)
                    .frame(width: 14, height: TimelineView.marksLaneHeight)
                if let end, end > out {
                    Capsule().fill(tint.opacity(0.55))
                        .frame(width: max(2, scale.width(end - out) - 14), height: 4)
                }
            }
            .contentShape(Rectangle())
            .onHover { inside in (inside ? NSCursor.pointingHand : NSCursor.arrow).set() }
            .onTapGesture { model.goToComment(comment) }
            .instantTooltip(comment.text.isEmpty ? "A comment" : comment.text)
            .accessibilityElement()
            .accessibilityLabel("Comment at \(formatClock(out, tenths: true)): \(comment.text)\(comment.isResolved ? ", resolved" : "")")
            .accessibilityAddTraits(.isButton)
            .accessibilityAction { model.goToComment(comment) }
            .liveRow(selected: model.openComment == comment.id)
            // After `.liveRow`, so the popover's buttons never take the marker's resting environment.
            .popover(isPresented: presented, arrowEdge: .bottom) {
                CommentPopover(model: model, comment: comment)
            }
            .offset(x: scale.x(out) - 7)
        }
    }
}

private struct CommentPopover: View {
    let model: EditorModel
    let comment: ReviewComment

    var body: some View {
        let _ = RenderProbe.hit("recorder.commentPopover")
        VStack(alignment: .leading, spacing: 8) {
            Text(verbatim: comment.text.isEmpty ? "(no words)" : comment.text)
                .font(.system(size: 13))
                .textSelection(.enabled)
                .fixedSize(horizontal: false, vertical: true)
            HStack(spacing: 6) {
                if let author = comment.author { Text(verbatim: author) }
                Text(verbatim: comment.toUs.map { editRange(model.project, fromUs: comment.atUs, toUs: $0).edit }
                    ?? TimelineMap.outputTime(ofSource: comment.atUs, in: model.project).map { formatClock($0, tenths: true) }
                    ?? "Cut from the edit")
                    .monospacedDigit()
            }
            .font(.system(size: 11)).foregroundStyle(.secondary)
            HStack(spacing: 10) {
                if let link = comment.link, let url = URL(string: link) {
                    // `ExternalLink` is a view of the hub part; its opener and glyph are the same.
                    Button { ExternalOpener.open(url) } label: {
                        HStack(spacing: 3) {
                            Text(verbatim: comment.linkTitle)
                            Image(systemName: "arrow.up.right.square").font(.system(size: 9)).accessibilityHidden(true)
                        }
                    }
                    .buttonStyle(.genHoverPlain())
                    .onHover { inside in (inside ? NSCursor.pointingHand : NSCursor.arrow).set() }
                    .instantTooltip(link)
                    .accessibilityRemoveTraits(.isButton)
                    .accessibilityAddTraits(.isLink)
                }
                Spacer(minLength: 12)
                Button(comment.isResolved ? "Reopen" : "Resolve") { model.resolveComment(comment.id, !comment.isResolved) }
                    .buttonStyle(.genHoverPlain())
                Button("Delete", role: .destructive) { model.deleteComment(comment.id) }
                    .buttonStyle(.genHoverPlain())
                    .foregroundStyle(.red)
            }
            .font(.system(size: 12, weight: .medium))
        }
        .padding(12)
        .frame(width: 280, alignment: .leading)
    }
}

extension TimelineView {
    /// The room for the name of the flag at `x`, before the next one of `starts` (in order).
    nonisolated static func markRoom(_ x: CGFloat, _ starts: [CGFloat]) -> CGFloat { (starts.first { $0 > x } ?? .infinity) - x - 12 }

    /// As much of a marker's name as has room before the next one, with "…" where it is cut; nil where not even a word fits.
    nonisolated static func markLabel(_ name: String, room: CGFloat) -> String? {
        let font = NSFont.systemFont(ofSize: 9, weight: .semibold), width = { (text: String) in (text as NSString).size(withAttributes: [.font: font]).width }
        guard room >= 18, !name.isEmpty else { return nil }
        if room == .infinity || width(name) <= room { return name }
        var fits = 0, most = name.count
        while fits < most {
            let middle = (fits + most + 1) / 2
            if width(name.prefix(middle).trimmingCharacters(in: .whitespaces) + "…") <= room { fits = middle } else { most = middle - 1 }
        }
        return fits < 2 ? nil : name.prefix(fits).trimmingCharacters(in: .whitespaces) + "…"
    }

    /// What the marks lane holds, without the kinds it has none of: "Marks: 4 caption lines", not "0 markers, 0
    /// comments, 4 caption lines, 0 shortcuts".
    nonisolated static func marksLabel(markers: Int, comments: Int, captions: Int, shortcuts: Int) -> String {
        let parts = [(markers, "marker"), (comments, "comment"), (captions, "caption line"), (shortcuts, "shortcut")]
            .filter { $0.0 > 0 }.map { Plural.count($0.0, $0.1) }
        return parts.isEmpty ? "Marks: none" : "Marks: " + parts.joined(separator: ", ")
    }
}
