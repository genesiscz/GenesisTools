import SwiftUI

/// What stands at the left edge of a lane in the new look: its name, and the one key that a lane can have.
struct LaneName<Key: View>: View {
    let word: String
    let height: CGFloat
    var isStrong = false
    @ViewBuilder let key: Key

    var body: some View {
        let _ = RenderProbe.hit("recorder.laneName")
        HStack(spacing: 2) {
            Text(verbatim: word)
                .font(.system(size: 11.5, weight: isStrong ? .semibold : .medium))
                .foregroundStyle(isStrong ? RecorderPalette.text : RecorderPalette.dim)
                .lineLimit(1)
            Spacer(minLength: 0)
            key
        }
        .padding(.leading, 8)
        .frame(width: TimelineView.inset - 6, height: height)
        .background(RecorderPalette.window)
        .contentShape(Rectangle())
    }
}

extension LaneName where Key == EmptyView {
    init(_ word: String, height: CGFloat, isStrong: Bool = false) {
        self.init(word: word, height: height, isStrong: isStrong) { EmptyView() }
    }
}

extension View {
    /// Stays at the left edge while the timeline scrolls under it. It is moved after the layout, so a scroll step makes
    /// no view again.
    func staysAtTheLeft() -> some View {
        visualEffect { content, lane in
            content.offset(x: max(0, -lane.frame(in: .named(TimelineView.space)).minX))
        }
    }
}

/// The names of the lanes that are one drawing: the clips, the marks, the sound and the music.
struct DrawnLaneNames: View {
    let layout: TimelineLayout

    var body: some View {
        let _ = RenderProbe.hit("recorder.drawnLaneNames")
        ZStack(alignment: .topLeading) {
            LaneName("Clips", height: TimelineView.clipLaneHeight, isStrong: true).offset(y: layout.clipTop)
            if layout.marks { LaneName("Marks", height: TimelineView.marksLaneHeight).offset(y: layout.marksTop) }
            if layout.audio { LaneName("Sound", height: TimelineView.audioLaneHeight).offset(y: layout.audioTop) }
            if layout.music { LaneName("Music", height: TimelineView.musicLaneHeight).offset(y: layout.musicTop) }
        }
        .staysAtTheLeft()
        // Each lane says its own name to VoiceOver.
        .accessibilityHidden(true)
    }
}
