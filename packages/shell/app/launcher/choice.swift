// Which of the two desktops opens, and that only one of them is open. Nothing
// here shows anything: ../launcher-check runs it for the tests.
import Foundation

enum Desktop: String {
  case new, classic
  var other: Desktop { self == .new ? .classic : .new }

  /// The new one needs a macOS that the earlier one does not.
  static func opens(_ choice: Desktop, newRunsHere: Bool) -> Desktop { newRunsHere ? choice : .classic }
}

struct Failure: Error {
  let why: String
  init(_ what: String, _ number: Int32 = errno) { why = "\(what): \(String(cString: strerror(number)))" }
}

/// The folder `.appliance` of the person. It is opened once, and all else is
/// reached from there: neither it nor a file in it may be a link to another
/// place, or belong to someone else.
final class Folder {
  static let choice = "desktop-choice.json"
  static let lock = "desktop.lock"
  /// More than any choice has.
  static let most = 4096
  private let folder: Int32

  init(in home: String) throws {
    let path = home + "/.appliance"
    if mkdir(path, 0o700) != 0 && errno != EEXIST { throw Failure(path) }
    folder = open(path, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC)
    guard folder >= 0 else { throw Failure(path) }
    var its = stat()
    guard fstat(folder, &its) == 0, its.st_uid == getuid() else {
      close(folder)
      throw Failure(path, EPERM)
    }
  }
  deinit { close(folder) }

  /// A regular file of this person, or nothing.
  private func file(_ name: String, _ how: Int32) -> (Int32, stat)? {
    // One that is no regular file could keep this waiting.
    let file = openat(folder, name, how | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC, 0o600)
    guard file >= 0 else { return nil }
    var its = stat()
    if fstat(file, &its) == 0, its.st_mode & S_IFMT == S_IFREG, its.st_uid == getuid() { return (file, its) }
    close(file)
    return nil
  }

  /// What was chosen. Whatever is not exactly a choice is none, and then it is the new one.
  func read() -> Desktop {
    guard let (file, its) = file(Folder.choice, O_RDONLY) else { return .new }
    defer { close(file) }
    guard its.st_size <= Folder.most else { return .new }
    var bytes = [UInt8](repeating: 0, count: Folder.most + 1)
    var count = 0
    while count < bytes.count {
      let more = bytes.withUnsafeMutableBytes { Darwin.read(file, $0.baseAddress! + count, $0.count - count) }
      if more < 0 { return .new }
      if more == 0 { break }
      count += more
    }
    // With a zero in it, it would be read as another way to write letters down.
    guard count <= Folder.most, !bytes[..<count].contains(0), let text = String(bytes: bytes[..<count], encoding: .utf8),
      let all = try? JSONSerialization.jsonObject(with: Data(text.utf8)) as? [String: Any], all.count == 2,
      let version = all["version"] as? NSNumber, CFGetTypeID(version) != CFBooleanGetTypeID(), version == 1,
      let desktop = all["desktop"] as? String
    else { return .new }
    return Desktop(rawValue: desktop) ?? .new
  }

  /// In a new file that then takes the name, so that nothing is ever written through what is there.
  func write(_ desktop: Desktop) throws {
    let made = ".\(Folder.choice).\(UUID().uuidString)"
    let file = openat(folder, made, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0o600)
    guard file >= 0 else { throw Failure(Folder.choice) }
    let bytes = Array("{\"version\":1,\"desktop\":\"\(desktop.rawValue)\"}\n".utf8)
    var failure: Failure?
    if Darwin.write(file, bytes, bytes.count) != bytes.count || fsync(file) != 0 { failure = Failure(Folder.choice) }
    close(file)
    if failure == nil && renameat(folder, made, folder, Folder.choice) != 0 { failure = Failure(Folder.choice) }
    guard let failure else { return }
    unlinkat(folder, made, 0)
    throw failure
  }

  /// The lock that says one of the desktops is open, or nil while another has it.
  /// It holds until all that were given this descriptor have closed it or ended,
  /// however they ended. The file stays: a new one would be another lock.
  func lock() throws -> Int32? {
    guard let (file, _) = file(Folder.lock, O_RDWR | O_CREAT) else { throw Failure(Folder.lock) }
    if flock(file, LOCK_EX | LOCK_NB) == 0 { return file }
    let number = errno
    close(file)
    if number == EWOULDBLOCK { return nil }
    throw Failure(Folder.lock, number)
  }
}
