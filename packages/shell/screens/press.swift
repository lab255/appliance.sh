// Presses in the largest window of a process, so many points from its own corner:
// `swift press.swift <process> <x> <y>`.
import CoreGraphics
import Foundation

let windows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as! [[String: Any]]
let own = windows.filter { ($0[kCGWindowOwnerPID as String] as? Int) == Int(CommandLine.arguments[1]) }
let frames = own.map { CGRect(dictionaryRepresentation: $0[kCGWindowBounds as String] as! CFDictionary)! }
let frame = frames.max { $0.width * $0.height < $1.width * $1.height }!
let at = CGPoint(
  x: frame.minX + Double(CommandLine.arguments[2])!, y: frame.minY + Double(CommandLine.arguments[3])!)
for type in [CGEventType.mouseMoved, .leftMouseDown, .leftMouseUp] {
  CGEvent(mouseEventSource: nil, mouseType: type, mouseCursorPosition: at, mouseButton: .left)!.post(tap: .cghidEventTap)
  usleep(200_000)
}
