import Foundation
import Network

/// Bounded macOS NWBrowser helper that distinguishes genuine empty LAN discovery
/// from local network privacy PolicyDenied (Apple TN3179).
struct OutputEvent: Encodable {
    let event: String
    let serviceType: String?
    let name: String?
    let domain: String?
    let code: Int?
    let message: String?
}

func emit(_ payload: OutputEvent) {
    if let data = try? JSONEncoder().encode(payload),
       let line = String(data: data, encoding: .utf8) {
        print(line)
        fflush(stdout)
    }
}

let args = CommandLine.arguments
let serviceType = args.count > 1 ? args[1] : "_codex-host._tcp"
let durationSeconds = args.count > 2 ? (Double(args[2]) ?? 5.0) : 5.0

let parameters = NWParameters()
parameters.includePeerToPeer = false
let descriptor = NWBrowser.Descriptor.bonjour(type: serviceType, domain: "local.")
let browser = NWBrowser(for: descriptor, using: parameters)
let queue = DispatchQueue(label: "com.bcai.agenthub.nwbrowser")

browser.stateUpdateHandler = { state in
    switch state {
    case .ready:
        emit(OutputEvent(event: "ready", serviceType: serviceType, name: nil, domain: nil, code: nil, message: nil))
    case .waiting(let error):
        if case .dns(let dnsErr) = error, dnsErr == -65570 {
            emit(OutputEvent(event: "policyDenied", serviceType: serviceType, name: nil, domain: nil, code: Int(dnsErr), message: "Local network permission denied or awaiting user response"))
        } else {
            emit(OutputEvent(event: "waiting", serviceType: serviceType, name: nil, domain: nil, code: nil, message: "\(error)"))
        }
    case .failed(let error):
        if case .dns(let dnsErr) = error, dnsErr == -65570 {
            emit(OutputEvent(event: "policyDenied", serviceType: serviceType, name: nil, domain: nil, code: Int(dnsErr), message: "Local network permission denied"))
        } else {
            emit(OutputEvent(event: "failed", serviceType: serviceType, name: nil, domain: nil, code: nil, message: "\(error)"))
        }
        browser.cancel()
        exit(0)
    default:
        break
    }
}

browser.browseResultsChangedHandler = { results, _ in
    for result in results {
        if case .service(let name, let type, let domain, _) = result.endpoint {
            emit(OutputEvent(event: "found", serviceType: type, name: name, domain: domain, code: nil, message: nil))
        }
    }
}

browser.start(queue: queue)
queue.asyncAfter(deadline: .now() + max(0.5, min(durationSeconds, 30.0))) {
    browser.cancel()
    emit(OutputEvent(event: "done", serviceType: serviceType, name: nil, domain: nil, code: nil, message: nil))
    exit(0)
}

dispatchMain()
