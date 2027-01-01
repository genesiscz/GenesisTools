import SwiftUI

/// The red mark of a moment or a clip that can get the channel punished.
struct DangerMark: View {
    var size: CGFloat = 12

    var body: some View {
        Image(systemName: "exclamationmark.octagon.fill")
            .font(.system(size: size, weight: .bold))
            .foregroundStyle(.red)
            .accessibilityLabel("Dangerous")
    }
}
