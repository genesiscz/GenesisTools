// Copied from Rewinder/apps/timetravel-app/TimeTravel/TimeTravel/UI/Theme.swift at 2027-01-02T02:58:53+01:00 at commit hash 67987bd0001b972292c53a1e01119d1a3ecb638b
//
//  AssistantShimmer.swift
//
//  The light that runs over a place that waits for its words.
//

import SwiftUI

private nonisolated struct StillLightKey: EnvironmentKey { static let defaultValue = false }

nonisolated extension EnvironmentValues {
    /// Stops the light, so that a picture in a test is the same twice.
    public var assistantStillLight: Bool { get { self[StillLightKey.self] } set { self[StillLightKey.self] = newValue } }
}

private struct ShimmerEffect: ViewModifier {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.assistantStillLight) private var stillLight
    @State private var phase: CGFloat = 0

    @ViewBuilder
    func body(content: Content) -> some View {
        if !reduceMotion && !stillLight {
            // The GeometryReader and the repeating animation are installed only while the light runs, because both cost
            // layout for each view that has them.
            content
                .overlay(
                    GeometryReader { geo in
                        LinearGradient(
                            colors: [
                                Color.white.opacity(0),
                                Color.white.opacity(0.15),
                                Color.white.opacity(0)
                            ],
                            startPoint: .leading,
                            endPoint: .trailing
                        )
                        .frame(width: geo.size.width * 0.5)
                        .offset(x: phase * geo.size.width * 1.5 - geo.size.width * 0.25)
                        // The mask gets the size of what it masks. In the half width of the light it wraps anew.
                        .frame(width: geo.size.width, height: geo.size.height, alignment: .leading)
                        .mask(content)
                    }
                )
                .onAppear {
                    withAnimation(reduceMotion ? nil : .linear(duration: 1.5).repeatForever(autoreverses: false)) {
                        phase = 1
                    }
                }
        } else {
            content
        }
    }
}

extension View {
    func shimmer() -> some View {
        modifier(ShimmerEffect())
    }
}
