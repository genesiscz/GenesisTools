import SwiftUI

/// A page that is longer than the window. Its lower edge fades until the end is reached, so nobody takes a cut picture for the
/// end of the page.
struct PageScroll<Content: View>: View {
    @ViewBuilder let content: Content
    @Environment(\.clipsSkin) private var skin
    @State private var goesOn = false

    var body: some View {
        let _ = RenderProbe.hit("clips.pageScroll")
        ScrollView(.vertical) {
            content.onGeometryChange(for: Bool.self) { page in
                page.bounds(of: .named("page")).map { page.frame(in: .named("page")).maxY > $0.height + 12 } ?? false
            } action: { goesOn = $0 }
        }
        .coordinateSpace(.named("page"))
        .overlay(alignment: .bottom) {
            LinearGradient(colors: [skin(.window).opacity(0), skin(.window)], startPoint: .top, endPoint: .bottom).frame(height: 40).opacity(goesOn ? 1 : 0)
                .animation(ClipsMotion.fade, value: goesOn).allowsHitTesting(false).accessibilityHidden(true)
        }
    }
}
