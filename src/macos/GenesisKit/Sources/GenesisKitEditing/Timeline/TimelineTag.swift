import GenesisKitBase
import SwiftUI

/// A few words over a block while a hand drags it: where it starts and how long it lasts.
public struct TimelineTag: View {
    let text: String
    @Environment(\.editorSkin) private var skin

    public init(_ text: String) { self.text = text }

    public var body: some View {
        let _ = RenderProbe.hit("kit.timelineTag")
        Text(verbatim: text)
            .font(.system(size: 10, weight: .semibold, design: skin.letters).monospacedDigit())
            .foregroundStyle(.white)
            .padding(.horizontal, 5)
            .frame(height: 15)
            .background(Capsule().fill(Color.black.opacity(0.8)))
            .fixedSize()
            .offset(y: -18)
            .allowsHitTesting(false)
            .accessibilityHidden(true)
    }
}
