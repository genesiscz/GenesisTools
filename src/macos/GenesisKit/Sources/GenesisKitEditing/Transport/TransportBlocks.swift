import GenesisKit
import SwiftUI

/// "00:12.5 / 00:44.8" beside the play button. Only this view reads the clock.
public struct TransportClock: View {
    let clock: any TimelineClock
    let durationUs: Int64
    let identifier: String
    let label: (Int64) -> String
    @Environment(\.editorSkin) private var skin

    /// `label` writes a time; a window with recordings of many hours writes hours too.
    public init(clock: any TimelineClock, durationUs: Int64, identifier: String,
                label: @escaping (Int64) -> String = { TimelineTime.clock($0, tenths: true) }) {
        self.clock = clock
        self.durationUs = durationUs
        self.identifier = identifier
        self.label = label
    }

    private struct Read: Equatable { let clock: ObjectIdentifier; let durationUs: Int64 }

    public var body: some View {
        // The clock of a live edit moves 30 times a second and the text ten times.
        ClockReader(key: Read(clock: ObjectIdentifier(clock), durationUs: durationUs)) { label(clock.outUs) } content: { time in
            face(time)
        }
    }

    @ViewBuilder private func face(_ time: String) -> some View {
        let _ = RenderProbe.hit("kit.transportClock")
        HStack(spacing: 6) {
            Text(verbatim: time).foregroundStyle(skin.colors.text)
            Text(verbatim: "/").foregroundStyle(skin.colors.dim)
            Text(verbatim: label(durationUs)).foregroundStyle(skin.colors.dim)
        }
        .font(.system(size: 13, weight: .medium, design: skin.letters).monospacedDigit())
        // One element, "Time, 00:12.5 of 00:44.8", not three texts with a bare slash between them.
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("Time")
        .accessibilityValue("\(time) of \(label(durationUs))")
        .accessibilityIdentifier(identifier)
    }
}

/// One step back, play or pause, one step on. The steps are the start and the end of a movie, or the clip before and the
/// next one.
public struct TransportButtons: View {
    /// What the two outer buttons say.
    public struct Tips: Equatable, Sendable {
        public var back: String
        public var on: String

        public init(back: String = "To the start (Home)", on: String = "To the end (End)") {
            self.back = back
            self.on = on
        }
    }

    let isPlaying: Bool
    /// Why there is nothing to play (nil: there is).
    let refusal: String?
    let tips: Tips
    /// There is something to go to on that side.
    let canGoBack: Bool
    let canGoOn: Bool
    let identifier: String
    let toStart: () -> Void
    let toggle: () -> Void
    let toEnd: () -> Void

    public init(isPlaying: Bool, refusal: String? = nil, tips: Tips = Tips(), canGoBack: Bool = true, canGoOn: Bool = true, identifier: String,
                toStart: @escaping () -> Void, toggle: @escaping () -> Void, toEnd: @escaping () -> Void) {
        self.isPlaying = isPlaying
        self.refusal = refusal
        self.tips = tips
        self.canGoBack = canGoBack
        self.canGoOn = canGoOn
        self.identifier = identifier
        self.toStart = toStart
        self.toggle = toggle
        self.toEnd = toEnd
    }

    @Environment(\.editorSkin) private var skin

    public var body: some View {
        let _ = RenderProbe.hit("kit.transportButtons")
        if skin.look == .cutout {
            HStack(spacing: 6) {
                IconButton(systemName: "backward.end.fill", tooltip: tips.back, size: 14, action: toStart).disabled(!canGoBack)
                Button(action: toggle) { Image(systemName: isPlaying ? "pause.fill" : "play.fill").frame(width: 26) }
                    .buttonStyle(EditorKeyStyle(.main, height: 34))
                    .instantTooltip(refusal ?? (isPlaying ? "Pause (Space)" : "Play (Space)"))
                    .accessibilityLabel(isPlaying ? "Pause" : "Play")
                    .disabled(refusal != nil)
                    .accessibilityIdentifier(identifier)
                IconButton(systemName: "forward.end.fill", tooltip: tips.on, size: 14, action: toEnd).disabled(!canGoOn)
            }
        } else { flat }
    }

    @ViewBuilder private var flat: some View {
        IconButton(systemName: "backward.end.fill", tooltip: tips.back, size: 15, action: toStart).disabled(!canGoBack)
        IconButton(systemName: isPlaying ? "pause.fill" : "play.fill",
                   tooltip: refusal ?? (isPlaying ? "Pause (Space)" : "Play (Space)"), size: 18, action: toggle)
            .disabled(refusal != nil)
            .accessibilityIdentifier(identifier)
        IconButton(systemName: "forward.end.fill", tooltip: tips.on, size: 15, action: toEnd).disabled(!canGoOn)
    }
}

/// How close the timeline looks: out, a slider, in, and the whole length. In a narrow bar the slider gives way first.
public struct TransportZoom: View {
    /// What the controls say, with the keys of this window, and how far one press goes.
    public struct Words: Equatable, Sendable {
        public var out: String
        public var into: String
        public var level: String
        public var fit: String
        /// The steps of the two buttons: under 1 shows more time, over 1 less.
        public var steps: (out: Double, into: Double)

        public init(out: String = "Zoom the timeline out (⌘−)", into: String = "Zoom the timeline in (⌘=)", level: String = "Timeline scale",
                    fit: String = "Fit the whole edit in the timeline (⌘0)", steps: (out: Double, into: Double) = (0.7, 1.4)) {
            self.out = out
            self.into = into
            self.level = level
            self.fit = fit
            self.steps = steps
        }

        public static func == (lhs: Self, rhs: Self) -> Bool {
            lhs.out == rhs.out && lhs.into == rhs.into && lhs.level == rhs.level && lhs.fit == rhs.fit && lhs.steps == rhs.steps
        }
    }

    let level: Binding<Double>
    let range: ClosedRange<Double>
    let isFitted: Bool
    let words: Words
    let identifier: String
    let zoom: (Double) -> Void
    let fit: () -> Void
    @Environment(\.editorSkin) private var skin

    public init(level: Binding<Double>, in range: ClosedRange<Double>, isFitted: Bool, words: Words = Words(), identifier: String,
                zoom: @escaping (Double) -> Void, fit: @escaping () -> Void) {
        self.level = level
        self.range = range
        self.isFitted = isFitted
        self.words = words
        self.identifier = identifier
        self.zoom = zoom
        self.fit = fit
    }

    public var body: some View {
        let _ = RenderProbe.hit("kit.transportZoom")
        ViewThatFits(in: .horizontal) {
            controls(slider: true)
            controls(slider: false)
        }
    }

    /// No part of the line is filled: the scale has no amount.
    @ViewBuilder private var scale: some View {
        if skin.look == .cutout { EditorSlider(value: level, in: range).environment(\.editorSkin, skin.colored(.clear)).environment(\.sliderNumber, .needless("how far the timeline is zoomed")) } else { Slider(value: level, in: range) }
    }

    private func controls(slider: Bool) -> some View {
        HStack(spacing: 6) {
            IconButton(systemName: "minus", tooltip: words.out, size: 11) { zoom(words.steps.out) }
            if slider {
                scale.frame(width: skin.look == .cutout ? 90 : 110)
                    .instantTooltip(words.level)
                    .accessibilityLabel(words.level)
            }
            IconButton(systemName: "plus", tooltip: words.into, size: 11) { zoom(words.steps.into) }
            Button(action: fit) {
                // 22 pt each way: the word alone took presses on 15 by 14 pt.
                Text("Fit").frame(minWidth: 22, minHeight: 22).contentShape(Rectangle())
            }
            .buttonStyle(.genHoverPlain())
            .font(.system(size: 11.5, weight: .medium, design: skin.letters))
            .foregroundStyle(isFitted ? skin.colors.dim : skin.colors.text)
            .instantTooltip(words.fit)
            .accessibilityIdentifier(identifier)
        }
        .fixedSize()
    }
}

/// A thin slider over the whole length, with the time before it and the length behind: for a page that shows a movie and
/// no timeline. Only this view reads the clock.
public struct TransportScrubber: View {
    let clock: any TimelineClock
    let durationUs: Int64
    let label: (Int64) -> String
    let seek: (Int64) -> Void

    public init(clock: any TimelineClock, durationUs: Int64, label: @escaping (Int64) -> String = { TimelineTime.clock($0) },
                seek: @escaping (Int64) -> Void) {
        self.clock = clock
        self.durationUs = durationUs
        self.label = label
        self.seek = seek
    }

    /// The whole movie, however short. A slider takes no empty range, so one without a length has a stand-in and is off.
    static func range(durationUs: Int64) -> ClosedRange<Double> { 0...Double(max(1, durationUs)) }

    static func inside(_ us: Double, durationUs: Int64) -> Int64 { min(max(0, durationUs), max(0, Int64(us))) }

    public var body: some View {
        let _ = RenderProbe.hit("kit.transportScrubber")
        HStack(spacing: 10) {
            Text(verbatim: label(clock.outUs)).monospacedDigit()
            Slider(value: Binding(get: { Double(Self.inside(Double(clock.outUs), durationUs: durationUs)) },
                                  set: { seek(Self.inside($0, durationUs: durationUs)) }), in: Self.range(durationUs: durationUs))
                .disabled(durationUs <= 0)
                .labelsHidden()
                .controlSize(.mini)
                .accessibilityLabel("Place in the movie")
                .accessibilityValue(label(clock.outUs))
            Text(verbatim: label(durationUs)).monospacedDigit().foregroundStyle(.secondary)
        }
        .font(.callout)
    }
}
