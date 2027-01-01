// Small native client for macos.py. Use a fresh AX connection for each request.
import AppKit
import ApplicationServices
import ImageIO

func require(_ ok: Bool, _ message: String) {
    if !ok {
        FileHandle.standardError.write(Data((message + "\n").utf8))
        exit(1)
    }
}

func attr(_ element: AXUIElement, _ name: String) -> CFTypeRef? {
    var value: CFTypeRef?
    let result = AXUIElementCopyAttributeValue(element, name as CFString, &value)
    return result == .success ? value : nil
}

func json(_ object: Any) throws {
    FileHandle.standardOutput.write(try JSONSerialization.data(withJSONObject: object))
}

let args = CommandLine.arguments
let pid = pid_t(args[1])!
let app = AXUIElementCreateApplication(pid)

func window() -> AXUIElement {
    guard let win = (attr(app, "AXWindows") as? [AXUIElement])?.first else {
        require(false, "No AX window for \(pid)")
        exit(1)
    }
    return win
}

var nodes = [[String: Any]]()
func visit(_ element: AXUIElement, _ depth: Int = 0) {
    let labels = ["AXTitle", "AXDescription", "AXValue"].compactMap { attr(element, $0) as? String }
    for label in Set(labels) where !label.isEmpty {
        if args[2] == "press" && label == args[3] {
            require(AXUIElementPerformAction(element, "AXPress" as CFString) == .success, "AXPress failed")
            exit(0)
        }
        let role = attr(element, "AXRole") as? String ?? ""
        var point = CGPoint.zero, size = CGSize.zero
        if role == "AXButton", let position = attr(element, "AXPosition"), let extent = attr(element, "AXSize") {
            AXValueGetValue(position as! AXValue, .cgPoint, &point)
            AXValueGetValue(extent as! AXValue, .cgSize, &size)
        }
        nodes.append(["name": label, "role": role,
                      "bounds": [point.x, point.y, size.width, size.height]])
    }
    if depth < 16, let children = attr(element, "AXChildren") as? [AXUIElement] {
        for child in children { visit(child, depth + 1) }
    }
}

switch args[2] {
case "window":
    require(AXIsProcessTrusted() && CGPreflightScreenCaptureAccess() && CGPreflightPostEventAccess(),
            "Grant Accessibility and Screen Recording access to the runner")
    let windows = CGWindowListCopyWindowInfo(.optionOnScreenOnly, kCGNullWindowID) as? [[String: Any]] ?? []
    for w in windows where w["kCGWindowOwnerPID"] as? Int32 == pid && w["kCGWindowLayer"] as? Int == 0 {
        guard let title = w["kCGWindowName"] as? String, title.contains(args[3]),
              let bounds = w["kCGWindowBounds"] as? [String: CGFloat] else { continue }
        AXUIElementSetAttributeValue(app, "AXFrontmost" as CFString, kCFBooleanTrue)
        // The helper and the app can be linked against different SDKs, with
        // different title bar heights. Read the actual content view from AX.
        let children = attr(window(), "AXChildren") as? [AXUIElement] ?? []
        guard let content = children.first(where: { attr($0, "AXRole") as? String == "AXGroup" }),
              let position = attr(content, "AXPosition") else { continue }
        var point = CGPoint.zero
        guard AXValueGetValue(position as! AXValue, .cgPoint, &point) else { continue }
        try json(["id": w["kCGWindowNumber"]!, "x": bounds["X"]!, "y": bounds["Y"]!,
                  "titleHeight": point.y - bounds["Y"]!])
        exit(0)
    }
    try json([:])
case "browser":
    let workspace = NSWorkspace.shared
    let url = URL(string: "https://example.org/")!
    let handler = workspace.urlForApplication(toOpen: url)
    require(handler != nil, "No default browser for HTTPS links")
    try json(["active": workspace.frontmostApplication?.bundleURL == handler])
case "tree", "press":
    visit(window())
    require(args[2] == "tree", "Missing button")
    try json(nodes)
case "resize":
    var size = CGSize(width: Int(args[3])!, height: Int(args[4])!)
    let value = AXValueCreate(.cgSize, &size)!
    require(AXUIElementSetAttributeValue(window(), "AXSize" as CFString, value) == .success, "AX resize failed")
case "mouse":
    let point = CGPoint(x: Double(args[4])!, y: Double(args[5])!)
    let types: [String: CGEventType] = ["move": .mouseMoved, "drag": .leftMouseDragged,
                                       "down": .leftMouseDown, "up": .leftMouseUp]
    let event = CGEvent(mouseEventSource: nil, mouseType: types[args[3]]!, mouseCursorPosition: point,
                        mouseButton: .left)!
    event.setIntegerValueField(.mouseEventClickState, value: 1)
    event.post(tap: .cghidEventTap)
    usleep(50000)
case "keys":
    for key in args.dropFirst(3) {
        let control = key.hasPrefix("ctrl+")
        let code = CGKeyCode(key.split(separator: "+").last!)!
        func send(_ key: CGKeyCode, _ down: Bool, _ flags: CGEventFlags) {
            let event = CGEvent(keyboardEventSource: nil, virtualKey: key, keyDown: down)!
            event.flags = flags
            event.post(tap: .cghidEventTap)
            usleep(40000)
        }
        if control { send(59, true, .maskControl) }
        send(code, true, control ? .maskControl : [])
        send(code, false, control ? .maskControl : [])
        if control { send(59, false, []) }
    }
case "pixels":
    let url = URL(fileURLWithPath: args[3])
    let source = CGImageSourceCreateWithURL(url as CFURL, nil)!
    let image = CGImageSourceCreateImageAtIndex(source, 0, nil)!
    let w = image.width, h = image.height
    let flags = CGBitmapInfo.byteOrder32Little.rawValue | CGImageAlphaInfo.premultipliedFirst.rawValue
    let context = CGContext(data: nil, width: w, height: h, bitsPerComponent: 8, bytesPerRow: w * 4,
                            space: image.colorSpace!, bitmapInfo: flags)!
    context.draw(image, in: CGRect(x: 0, y: 0, width: w, height: h))
    FileHandle.standardOutput.write(Data("\(w) \(h)\n".utf8))
    FileHandle.standardOutput.write(Data(bytes: context.data!, count: w * h * 4))
default:
    require(false, "Unknown macOS driver operation")
}
