// Copied from Rewinder/apps/timetravel-app/TimeTravel/TimeTravel/Ask/Bar/BarPanelController.swift at 2027-01-02T03:57:04+01:00 at commit hash 2eeb1d458093db3b4aad15eebb51e6770034df35
//
//  BarPanelController.swift
//
//  The panel of the small bar. It does not activate the app, so the application in front stays in front. A closed panel
//  holds nothing: no view and no monitor of the mouse.
//

import AppKit
import SwiftUI

/// What the app gives to the panel of the small bar. The model, the title and the lock have no default.
@MainActor
public struct BarHost {
    /// `stepAside` takes the bar off the screen while the window in front is read, and `comeBack` brings it back.
    public var model: (_ stepAside: @escaping () -> Void, _ comeBack: @escaping () -> Void) -> BarModel
    public var title: () -> String
    /// Runs it when the history may be seen. An app without a lock gives `{ $0() }`.
    public var whenUnlocked: (@escaping @MainActor () -> Void) -> Void
    public var windowCloses: () -> Void = {}
    /// True: another place of the app showed the chat, so no bar opens.
    public var showsElsewhere: () -> Bool = { false }
    /// Sets what the app wants of the panel, such as its appearance.
    public var dress: (NSWindow) -> Void = { _ in }
    /// The screen that a test wants its windows on.
    public var testScreen: () -> NSScreen? = { nil }
    /// Brings the panel up and gives it the keys. A test gives its own, so that no window shows.
    public var show: (NSWindow) -> Void = { $0.makeKeyAndOrderFront(nil) }
    /// What the panel holds, with the look of the app.
    public var root: (_ model: BarModel, _ tallest: CGFloat, _ onHeight: @escaping (CGFloat) -> Void) -> AnyView = {
        model, tallest, onHeight in
        AnyView(BarView(model: model, desk: model.desk, tallest: tallest, onHeight: onHeight))
    }

    public init(model: @escaping (_ stepAside: @escaping () -> Void, _ comeBack: @escaping () -> Void) -> BarModel,
                title: @escaping () -> String, whenUnlocked: @escaping (@escaping @MainActor () -> Void) -> Void) {
        self.model = model
        self.title = title
        self.whenUnlocked = whenUnlocked
    }
}

@MainActor
public final class BarPanelController {
    private let host: BarHost
    private var panel: AssistantPanel?
    /// For the tests.
    package var window: NSPanel? { panel }
    /// The screen that the bar opened on, without the menu bar and the Dock.
    private var area = CGRect.zero
    private var monitors: [Any] = []

    private lazy var model: BarModel = {
        let model = host.model({ [weak self] in self?.panel?.orderOut(nil) },
                               { [weak self] in if let self, let panel = self.panel { self.host.show(panel) } })
        model.hide = { [weak self] in self?.remove() }
        return model
    }()

    public init(host: BarHost) {
        self.host = host
    }

    public var isShown: Bool { panel?.isVisible == true }

    /// The shortcut and the menu. The same key closes it again.
    public func toggle() {
        if model.isOpen { return model.close() }
        host.whenUnlocked { self.present() }
    }

    public func close() {
        if panel != nil { model.close() }
    }

    private func present() {
        if host.showsElsewhere() { return }
        let screens = NSScreen.screens.map { BarRules.Screen(frame: $0.frame, visible: $0.visibleFrame) }
        guard let screen = host.testScreen().map({ BarRules.Screen(frame: $0.frame, visible: $0.visibleFrame) })
                ?? BarRules.screen(under: NSEvent.mouseLocation, of: screens) else { return }
        area = screen.visible
        // Before the panel is there: it must not take the front window for itself.
        model.open()
        let start = BarRules.frame(height: 160, on: area)
        let panel = AssistantPanel(contentRect: start, styleMask: [.borderless, .nonactivatingPanel], backing: .buffered,
                             defer: false)
        panel.title = host.title()
        panel.isReleasedWhenClosed = false
        panel.level = .floating
        panel.hidesOnDeactivate = false
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = true
        panel.isMovableByWindowBackground = true
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
        host.dress(panel)
        panel.onEscape = { [weak self] in self?.model.escape() }
        let hosting = NSHostingView(rootView: host.root(model, BarRules.tallest(on: area),
                                                         { [weak self] in self?.resize(to: $0) }))
        hosting.sizingOptions = []
        hosting.frame = NSRect(origin: .zero, size: start.size)
        panel.contentView = hosting
        self.panel = panel
        // The panel takes the keyboard without the app.
        host.show(panel)
        model.session.focus()
        watchClicks()
    }

    private func resize(to height: CGFloat) {
        guard let panel else { return }
        var frame = BarRules.frame(height: height, on: area)
        // Where the person moved it: the top and the left edge stay.
        frame.origin = CGPoint(x: panel.frame.minX, y: panel.frame.maxY - frame.height)
        panel.setFrame(frame, display: true)
    }

    private func watchClicks() {
        let clicks: NSEvent.EventTypeMask = [.leftMouseDown, .rightMouseDown, .otherMouseDown]
        // In another application.
        if let monitor = NSEvent.addGlobalMonitorForEvents(matching: clicks, handler: { [weak self] _ in
            MainActor.assumeIsolated { self?.clickedOutside() }
        }) { monitors.append(monitor) }
        // In another window of this app. Its popovers, sheets and file panels belong to it.
        if let monitor = NSEvent.addLocalMonitorForEvents(matching: clicks, handler: { [weak self] event in
            MainActor.assumeIsolated {
                guard let self, let panel = self.panel, let window = event.window else { return }
                if window !== panel, window.parent !== panel, window.sheetParent !== panel,
                   !(window is NSSavePanel) {
                    self.clickedOutside()
                }
            }
            return event
        }) { monitors.append(monitor) }
    }

    private func clickedOutside() {
        // A file panel of the field is open.
        guard !NSApp.windows.contains(where: { $0 is NSSavePanel && $0.isVisible }) else { return }
        if model.closesOnOutsideClick { model.close() }
    }

    private func remove() {
        monitors.forEach(NSEvent.removeMonitor)
        monitors = []
        guard let panel else { return }
        panel.orderOut(nil)
        panel.contentView = nil
        self.panel = nil
        host.windowCloses()
    }
}
