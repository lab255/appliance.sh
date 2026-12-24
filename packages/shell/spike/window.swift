// Experiment only. See window.mjs.
import AppKit
import ApplicationServices

let args = Array(CommandLine.arguments.dropFirst())
let pid = pid_t(args[0])!, what = args[1]
func fail(_ why: String) -> Never { FileHandle.standardError.write(Data((why + "\n").utf8)); exit(1) }

let all = (CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as! [[String: Any]])
  .filter { ($0[kCGWindowOwnerPID as String] as? pid_t) == pid && ($0[kCGWindowLayer as String] as? Int) == 0 }
  .map { info -> (id: Int, frame: CGRect) in
    (info[kCGWindowNumber as String] as! Int, CGRect(dictionaryRepresentation: info[kCGWindowBounds as String] as! CFDictionary)!)
  }
  .sorted { $0.frame.width * $0.frame.height > $1.frame.width * $1.frame.height }
guard let main = all.first else { fail("no window") }
func post(_ event: CGEvent?) { event?.post(tap: .cghidEventTap); usleep(60_000) }
func far(_ text: String, _ size: CGFloat) -> CGFloat {
  text.hasPrefix("~") ? size - CGFloat(Double(text.dropFirst())!) : CGFloat(Double(text)!)
}

switch what {
case "prepare":
  NSRunningApplication(processIdentifier: pid)?.activate()
  print("screen \(NSScreen.main?.frame ?? .zero) scale \(NSScreen.main?.backingScaleFactor ?? 0) windows \(all) trusted \(AXIsProcessTrusted())")
case "shot":
  let p = Process()
  p.executableURL = URL(fileURLWithPath: "/usr/sbin/screencapture")
  p.arguments = ["-x", "-o", "-l", String(main.id), args[2]]
  try! p.run(); p.waitUntilExit()
  if p.terminationStatus != 0 || !FileManager.default.fileExists(atPath: args[2]) { fail("screencapture \(p.terminationStatus)") }
case "click", "rightclick":
  let at = CGPoint(x: main.frame.minX + far(args[2], main.frame.width), y: main.frame.minY + far(args[3], main.frame.height))
  let left = what == "click"
  post(CGEvent(mouseEventSource: nil, mouseType: .mouseMoved, mouseCursorPosition: at, mouseButton: .left))
  post(CGEvent(mouseEventSource: nil, mouseType: left ? .leftMouseDown : .rightMouseDown, mouseCursorPosition: at, mouseButton: left ? .left : .right))
  post(CGEvent(mouseEventSource: nil, mouseType: left ? .leftMouseUp : .rightMouseUp, mouseCursorPosition: at, mouseButton: left ? .left : .right))
case "type":
  for unit in args[2].utf16 {
    for down in [true, false] {
      let e = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: down)
      e?.keyboardSetUnicodeString(stringLength: 1, unicodeString: [unit])
      post(e)
    }
  }
case "key":
  let code: CGKeyCode = args[2] == "Escape" ? 53 : 36
  for down in [true, false] {
    let e = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: down)
    if args[2] == "Submit" { e?.flags = .maskCommand }
    post(e)
  }
case "resize":
  var found: CFTypeRef?
  AXUIElementCopyAttributeValue(AXUIElementCreateApplication(pid), kAXWindowsAttribute as CFString, &found)
  guard let window = (found as? [AXUIElement])?.first else { fail("no accessible window; trusted \(AXIsProcessTrusted())") }
  var size = CGSize(width: Double(args[2])!, height: Double(args[3])!)
  let status = AXUIElementSetAttributeValue(window, kAXSizeAttribute as CFString, AXValueCreate(.cgSize, &size)!)
  if status != .success { fail("AX \(status.rawValue)") }
case "tree":
  print("not read on macOS")
default: fail("unknown \(what)")
}
