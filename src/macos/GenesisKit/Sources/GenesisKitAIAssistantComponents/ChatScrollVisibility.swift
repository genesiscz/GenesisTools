// Copied from Rewinder/apps/timetravel-app/TimeTravel/TimeTravel/Ask/ChatScrollVisibility.swift at 2027-01-02T02:45:06+01:00 at commit hash 5636863b38e45c89878b67c92a80507c651f2b4c
//
//  ChatScrollVisibility.swift
//
//  Whether a view can be seen in the list that scrolls it. macOS 15 says it itself. On macOS 14 the view measures where
//  it stands.
//

import SwiftUI

extension View {
    /// `action` hears true while at least this part of the view can be seen.
    func onScrollVisible(threshold: CGFloat, action: @escaping (Bool) -> Void) -> some View {
        modifier(ChatScrollVisibility(threshold: threshold, action: action))
    }
}

private struct ChatScrollVisibility: ViewModifier {
    let threshold: CGFloat
    let action: (Bool) -> Void

    func body(content: Content) -> some View {
        if #available(macOS 15.0, *) {
            content.onScrollVisibilityChange(threshold: threshold, action)
        } else {
            content
                .onGeometryChange(for: Bool.self) { [threshold] view in
                    let frame = CGRect(origin: .zero, size: view.size)
                    // Outside a list that scrolls there is nothing that could hide it.
                    guard let list = view.bounds(of: .scrollView), frame.height > 0 else { return true }
                    return frame.intersection(list).height >= frame.height * threshold
                } action: { action($0) }
                .onDisappear { action(false) }
        }
    }
}
