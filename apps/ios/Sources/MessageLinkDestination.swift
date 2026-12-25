import Foundation
import MobileCore

enum MessageLinkDestination: Equatable {
  case attachment(String), web(URL), external(URL), computerFile, computerWeb, unsupported

  static func url(from reference: String) -> URL? {
    let trimmed = reference.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty, !trimmed.unicodeScalars.contains(where: { $0.value < 32 }) else { return nil }
    if let direct = URL(string: trimmed) { return direct }
    var allowed = CharacterSet.urlFragmentAllowed
    allowed.insert(charactersIn: "%#[]/:?&=@+$,;!*'()")
    let escaped = trimmed.replacingOccurrences(of: "%(?![0-9A-Fa-f]{2})", with: "%25", options: .regularExpression)
    return escaped.addingPercentEncoding(withAllowedCharacters: allowed).flatMap { URL(string: $0) }
  }

  static func resolve(_ url: URL) -> Self {
    let id: String?
    if url.scheme?.lowercased() == "codex-attachment" {
      id = url.host == "open"
        ? URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems?.first(where: { $0.name == "id" })?.value
        : url.host
    } else { id = nil }
    let decoded = url.absoluteString.removingPercentEncoding ?? url.absoluteString
    let isWindowsDrive = url.absoluteString.range(of: #"^[A-Za-z]:[/\\]"#, options: .regularExpression) != nil
      || decoded.range(of: #"^[A-Za-z]:[/\\]"#, options: .regularExpression) != nil
    let kind = MessageLinkRules.shared.destination(scheme: url.scheme, host: url.host,
      hasCredentials: url.user != nil || url.password != nil, attachmentId: id,
      windowsDrive: isWindowsDrive,
      valid: true)
    switch kind {
    case "attachment": return .attachment(id!)
    case "web": return .web(url)
    case "external": return .external(url)
    case "computerFile": return .computerFile
    case "computerWeb": return .computerWeb
    default: return .unsupported
    }
  }
}
