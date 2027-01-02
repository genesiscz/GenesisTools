import AppKit
import ApplicationServices

/// The view tree beside a `--snapshot` PNG: `<shot>.tree.json` lists every accessibility element of the window with its
/// role, identifier, whether it has a label (never the text), its frame in window points (top-left origin) and its style
/// flags. `tools control compare-tree` matches two trees by identifier and role path and tells a moved, resized, added,
/// removed or restyled control from a screen that only shows other data (titles, counts).
///
/// It reads the window's own accessibility tree through the AX API on this process (the path `tools control` takes),
/// which needs the Accessibility grant; without it the file says `"source": "none"` and holds no nodes.
package enum SnapshotViewTree {
    /// `shot.png` -> `shot.tree.json`.
    package static func sidecarPath(for png: String) -> String {
        SnapshotSidecar.path(for: png, suffix: "tree")
    }

    private static let maxNodes = 20_000
    private static let maxDepth = 60

    /// With `--snapshot-names`: the same tree with the words of each element, so that a script finds a changed part by its name
    /// and marks it. Only for pictures of invented data, because the words of a real window are private.
    @MainActor
    package static func writeNamed(png: String, face: String, window: NSWindow) {
        guard CommandLine.arguments.contains("--snapshot-names") else { return }
        write(png: png, face: face, window: window, named: true)
    }

    @MainActor
    package static func write(png: String, face: String, window: NSWindow, named: Bool = false) {
        let started = Date()
        var nodes: [[String: Any]] = []
        var source = "none"
        var truncated = false
        if AXIsProcessTrusted(), let root = windowElement(window) {
            source = "ax"
            walk(root, path: "AXWindow", depth: 0, origin: topLeft(of: window), named: named, into: &nodes, truncated: &truncated)
        }
        let record: [String: Any] = [
            // 2: `truncated` covers the depth cap too (version 1 set it for the node cap only).
            "version": 2,
            "face": face,
            "source": source,
            "window": ["width": Double(window.frame.width.rounded()), "height": Double(window.frame.height.rounded())],
            // Set when the node cap or the depth cap left an element out, so a reader never takes the tree as whole.
            "truncated": truncated,
            "nodes": nodes,
        ]
        SnapshotSidecar.write(
            record, png: png, suffix: "tree", options: [.sortedKeys], label: "snapshot tree",
            summary: "\(nodes.count) nodes (\(source))", started: started)
    }

    /// The top-left corner of the window in the AX coordinate space (global, y down from the primary screen's top).
    private static func topLeft(of window: NSWindow) -> CGPoint {
        let primaryHeight = NSScreen.screens.first?.frame.height ?? window.frame.maxY
        return CGPoint(x: window.frame.minX, y: primaryHeight - window.frame.maxY)
    }

    private static func windowElement(_ window: NSWindow) -> AXUIElement? {
        let app = AXUIElementCreateApplication(getpid())
        var value: CFTypeRef?
        guard AXUIElementCopyAttributeValue(app, kAXWindowsAttribute as CFString, &value) == .success,
              let windows = value as? [AXUIElement] else { return nil }
        let origin = topLeft(of: window)
        let wanted = CGRect(origin: origin, size: window.frame.size)
        return windows.first { candidate in
            guard let frame = frame(candidate) else { return false }
            return abs(frame.minX - wanted.minX) < 2 && abs(frame.minY - wanted.minY) < 2 && abs(frame.width - wanted.width) < 2
        } ?? windows.first
    }

    private static func walk(
        _ element: AXUIElement, path: String, depth: Int, origin: CGPoint, named: Bool, into nodes: inout [[String: Any]], truncated: inout Bool
    ) {
        guard depth < maxDepth, nodes.count < maxNodes else {
            truncated = true
            return
        }
        let role = string(element, kAXRoleAttribute) ?? "AXUnknown"
        var node: [String: Any] = ["path": path, "role": role, "depth": depth]
        if let subrole = string(element, kAXSubroleAttribute) { node["subrole"] = subrole }
        if let identifier = string(element, kAXIdentifierAttribute), !identifier.isEmpty { node["identifier"] = identifier }
        let words = [kAXTitleAttribute, kAXDescriptionAttribute, "AXLabel"].compactMap { string(element, $0) }.first { !$0.isEmpty }
        node["hasLabel"] = words != nil
        if named, let name = words ?? [kAXPlaceholderValueAttribute, kAXValueAttribute].compactMap({ string(element, $0) }).first(where: { !$0.isEmpty }) {
            node["name"] = String(name.prefix(200))
        }
        if let frame = frame(element) {
            node["frame"] = [
                "x": Double((frame.minX - origin.x).rounded()),
                "y": Double((frame.minY - origin.y).rounded()),
                "w": Double(frame.width.rounded()),
                "h": Double(frame.height.rounded()),
            ]
        }
        for (key, attribute) in [("enabled", kAXEnabledAttribute), ("selected", kAXSelectedAttribute), ("focused", kAXFocusedAttribute)] {
            if let flag = bool(element, attribute) { node[key] = flag }
        }
        nodes.append(node)

        var value: CFTypeRef?
        guard AXUIElementCopyAttributeValue(element, kAXChildrenAttribute as CFString, &value) == .success,
              let children = value as? [AXUIElement] else { return }
        var seen: [String: Int] = [:]
        for child in children {
            let childRole = string(child, kAXRoleAttribute) ?? "AXUnknown"
            let index = seen[childRole, default: 0]
            seen[childRole] = index + 1
            walk(child, path: "\(path)/\(childRole)[\(index)]", depth: depth + 1, origin: origin, named: named, into: &nodes, truncated: &truncated)
        }
    }

    private static func string(_ element: AXUIElement, _ attribute: String) -> String? {
        var value: CFTypeRef?
        guard AXUIElementCopyAttributeValue(element, attribute as CFString, &value) == .success else { return nil }
        return value as? String
    }

    private static func bool(_ element: AXUIElement, _ attribute: String) -> Bool? {
        var value: CFTypeRef?
        guard AXUIElementCopyAttributeValue(element, attribute as CFString, &value) == .success else { return nil }
        return (value as? NSNumber)?.boolValue
    }

    private static func frame(_ element: AXUIElement) -> CGRect? {
        var position: CFTypeRef?
        var size: CFTypeRef?
        guard AXUIElementCopyAttributeValue(element, kAXPositionAttribute as CFString, &position) == .success,
              AXUIElementCopyAttributeValue(element, kAXSizeAttribute as CFString, &size) == .success,
              let positionValue = position, let sizeValue = size,
              CFGetTypeID(positionValue) == AXValueGetTypeID(), CFGetTypeID(sizeValue) == AXValueGetTypeID()
        else { return nil }
        var point = CGPoint.zero
        var extent = CGSize.zero
        // The type ids were checked above, so these casts cannot fail.
        AXValueGetValue(positionValue as! AXValue, .cgPoint, &point)
        AXValueGetValue(sizeValue as! AXValue, .cgSize, &extent)
        // SwiftUI gives an element that draws nothing a place without end.
        guard point.x.isFinite, point.y.isFinite, extent.width.isFinite, extent.height.isFinite else { return nil }
        return CGRect(origin: point, size: extent)
    }
}
