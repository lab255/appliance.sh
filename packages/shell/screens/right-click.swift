// Right-clicks in the largest window of a process, in the middle of its width
// and so far down it: `swift right-click.swift <process> <0 to 1>`.
import CoreGraphics
import Foundation

let windows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as! [[String: Any]]
let own = windows.filter { ($0[kCGWindowOwnerPID as String] as? Int) == Int(CommandLine.arguments[1]) }
let frames = own.map { CGRect(dictionaryRepresentation: $0[kCGWindowBounds as String] as! CFDictionary)! }
let frame = frames.max { $0.width * $0.height < $1.width * $1.height }!
let at = CGPoint(x: frame.midX, y: frame.minY + frame.height * Double(CommandLine.arguments[2])!)
for type in [CGEventType.mouseMoved, .rightMouseDown, .rightMouseUp] {
  CGEvent(mouseEventSource: nil, mouseType: type, mouseCursorPosition: at, mouseButton: .right)!.post(tap: .cghidEventTap)
  usleep(200_000)
}
