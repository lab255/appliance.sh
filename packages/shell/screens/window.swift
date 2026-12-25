// The number of the largest window of a process, for `screencapture -l`.
import CoreGraphics

let windows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as! [[String: Any]]
let own = windows.filter { ($0[kCGWindowOwnerPID as String] as? Int) == Int(CommandLine.arguments[1]) }
func area(_ window: [String: Any]) -> CGFloat {
  let frame = CGRect(dictionaryRepresentation: window[kCGWindowBounds as String] as! CFDictionary)!
  return frame.width * frame.height
}
print(own.max { area($0) < area($1) }![kCGWindowNumber as String]!)
