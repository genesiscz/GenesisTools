import GenesisKit
import SwiftUI

/// The way to the Voices window from a page that chooses a voice. The side list has its own row with the same words.
struct VoicesKey: View {
    static let title = "Voices…"
    static let tooltip = "Open the Voices window: learn your own voice, hear it, choose who speaks with it"
    static let symbol = "waveform"

    let model: StudioModel

    var body: some View {
        let _ = RenderProbe.hit("clips.voicesKey")
        Button { model.openVoices() } label: { KeyLabel(title: Self.title, symbol: Self.symbol) }
            .buttonStyle(.clipsKey()).fixedSize().instantTooltip(Self.tooltip)
    }
}
