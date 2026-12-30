// The engine that starts VMs, for an `appliance` command that was installed by
// itself: that looks for it in ~/.appliance/bin. Nothing here signs anything. The
// engine has its own signature, and a copy of its bytes keeps it. Nothing here shows
// anything either: ../launcher-check runs it for the tests.
import Foundation
import Security

enum Engine {
  static let name = "appliance-vm"
  /// Of an engine that Appliance released, as in ../../scripts/package.mjs.
  static let released =
    #"identifier "appliance-vm" and anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] exists and "#
    + #"certificate leaf[field.1.2.840.113635.100.6.1.13] exists and certificate leaf[subject.OU] = "CPSYSMAZTA""#
  static let right = "com.apple.security.virtualization"

  /// Put the engine there, unless that very one is there already. A VM that runs
  /// from another one goes on with it.
  static func place(from source: String, in folder: Folder, requirement: String) throws {
    let file = open(source, O_RDONLY | O_NOFOLLOW | O_CLOEXEC)
    guard file >= 0 else { throw Failure(source) }
    defer { close(file) }
    // Not a copy of the file: that would take along that it was downloaded, for example.
    let bytes = try contents(of: file, source)
    let bin = try folder.inner("bin")
    if bin.has(name, with: bytes) { return }
    try bin.replace(name, with: bytes, mode: 0o755) { try check($0, requirement) }
  }

  /// It is signed as it has to be, and has the one right that it needs and no other.
  private static func check(_ path: String, _ requirement: String) throws {
    func must(_ status: OSStatus) throws {
      guard status != errSecSuccess else { return }
      let why = SecCopyErrorMessageString(status, nil) as String? ?? String(status)
      throw Failure(saying: "\(name): \(why)", EPERM)
    }
    var code: SecStaticCode?
    var needed: SecRequirement?
    var its: CFDictionary?
    try must(SecStaticCodeCreateWithPath(URL(fileURLWithPath: path) as CFURL, [], &code))
    try must(SecRequirementCreateWithString(requirement as CFString, [], &needed))
    let strictly = SecCSFlags(rawValue: kSecCSStrictValidate | kSecCSCheckAllArchitectures)
    try must(SecStaticCodeCheckValidity(code!, strictly, needed))
    let all = SecCSFlags(rawValue: kSecCSSigningInformation | kSecCSRequirementInformation)
    try must(SecCodeCopySigningInformation(code!, all, &its))
    let rights = (its as? [String: Any])?[kSecCodeInfoEntitlementsDict as String] as? [String: CFTypeRef]
    guard let rights, rights.count == 1, let value = rights[right], CFGetTypeID(value) == CFBooleanGetTypeID(),
      CFBooleanGetValue((value as! CFBoolean))
    else { throw Failure(saying: "\(name): not with the one right that it needs", EPERM) }
  }
}
