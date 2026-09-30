import AppKit
import WebKit

struct Quota: Decodable {
    let usedPercent: Double
    let resetsAt: String
    let capturedAt: String?
    let stale: Bool

    func label(offline: Bool, now: Date = Date()) -> String {
        guard usedPercent.isFinite, (0...100).contains(usedPercent),
              let reset = parseDate(resetsAt), reset > now else { return "—" }
        let old = offline || stale || (capturedAt.flatMap(parseDate).map { now.timeIntervalSince($0) > 900 } ?? true)
        return "\(old ? "~" : "")\(Int(usedPercent.rounded()))%"
    }
}

func parseDate(_ string: String) -> Date? {
    let formatter = ISO8601DateFormatter()
    formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    if let date = formatter.date(from: string) { return date }
    formatter.formatOptions = [.withInternetDateTime]
    return formatter.date(from: string)
}

struct Provider: Decodable { let id: String; let weekly: Quota? }
struct Payload: Decodable { let version: Int; let providers: [Provider] }

final class AppDelegate: NSObject, NSApplicationDelegate, WKNavigationDelegate, WKUIDelegate, URLSessionTaskDelegate {
    private var item: NSStatusItem!
    private let popover = NSPopover()
    private var web: WKWebView!
    private var timer: Timer?
    private var request: URLSessionDataTask?
    private var payload: Payload?
    private var offline = true
    private var panelFailed = true
    private var base: URL!
    private lazy var session = URLSession(configuration: .ephemeral, delegate: self, delegateQueue: nil)

    func applicationDidFinishLaunching(_ notification: Notification) {
        let port = UserDefaults.standard.integer(forKey: "port")
        base = URL(string: "http://127.0.0.1:\((1024...65535).contains(port) ? port : 8787)")!
        item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        item.button?.title = "Claude —  ·  Codex —"
        item.button?.font = .monospacedDigitSystemFont(ofSize: 12, weight: .medium)
        item.button?.toolTip = "Claude Code og Codex — brukt ukekvote. Høyreklikk for meny."
        item.button?.target = self
        item.button?.action = #selector(toggle)
        item.button?.sendAction(on: [.leftMouseUp, .rightMouseUp])
        web = WKWebView(frame: NSRect(x: 0, y: 0, width: 420, height: 700))
        web.navigationDelegate = self
        web.uiDelegate = self
        let controller = NSViewController()
        controller.view = web
        popover.contentViewController = controller
        popover.contentSize = NSSize(width: 420, height: 700)
        popover.behavior = .transient
        loadPanel()
        refresh()
        timer = Timer.scheduledTimer(withTimeInterval: 30, repeats: true) { [weak self] _ in self?.refresh() }
        timer?.tolerance = 3
    }

    private func loadPanel() { web.load(URLRequest(url: base.appendingPathComponent("desktop"))) }

    @objc private func toggle() {
        guard let button = item.button else { return }
        if NSApp.currentEvent?.type == .rightMouseUp {
            let menu = NSMenu()
            for (title, action) in [("Åpne dashbordet", #selector(openDashboard)), ("Oppdater", #selector(reload)), ("Avslutt Usage", #selector(quit))] {
                let entry = NSMenuItem(title: title, action: action, keyEquivalent: "")
                entry.target = self
                menu.addItem(entry)
            }
            item.menu = menu
            button.performClick(nil)
            item.menu = nil
        } else if popover.isShown {
            popover.performClose(nil)
        } else {
            if panelFailed { loadPanel() }
            popover.show(relativeTo: button.bounds, of: button, preferredEdge: .minY)
            NSApp.activate(ignoringOtherApps: true)
            refresh()
        }
    }

    @objc private func openDashboard() { NSWorkspace.shared.open(base) }
    @objc private func reload() { loadPanel(); refresh() }
    @objc private func quit() { NSApp.terminate(nil) }

    private func refresh() {
        guard request == nil else { return }
        var urlRequest = URLRequest(url: base.appendingPathComponent("api/desktop"))
        urlRequest.timeoutInterval = 8
        urlRequest.cachePolicy = .reloadIgnoringLocalCacheData
        request = session.dataTask(with: urlRequest) { [weak self] data, response, error in
            let parsed: Payload? = {
                guard error == nil, (response as? HTTPURLResponse)?.statusCode == 200,
                      let data = data, data.count <= 65536,
                      let result = try? JSONDecoder().decode(Payload.self, from: data),
                      result.version == 1, result.providers.count == 2 else { return nil }
                return result
            }()
            DispatchQueue.main.async {
                guard let self = self else { return }
                self.request = nil
                self.offline = parsed == nil
                if let parsed = parsed { self.payload = parsed }
                self.item.button?.title = ["claude", "codex"].map { id in
                    let title = id == "claude" ? "Claude" : "Codex"
                    let value = self.payload?.providers.first { $0.id == id }?.weekly?.label(offline: self.offline) ?? "—"
                    return "\(title) \(value)"
                }.joined(separator: "  ·  ")
            }
        }
        request?.resume()
    }

    // A local daemon must never redirect the polling request to another host.
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(nil)
    }

    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let url = navigationAction.request.url else { decisionHandler(.cancel); return }
        if url.scheme == "about" { decisionHandler(.allow); return }
        guard url.scheme == base.scheme, url.host == base.host, url.port == base.port else {
            decisionHandler(.cancel); return
        }
        if navigationAction.navigationType == .linkActivated {
            NSWorkspace.shared.open(url)
            decisionHandler(.cancel)
        } else { decisionHandler(.allow) }
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        if (error as NSError).code == NSURLErrorCancelled { return }
        panelFailed = true
        webView.loadHTMLString("""
        <html lang="nb"><meta name="color-scheme" content="light dark"><body style="font:15px -apple-system;padding:28px;line-height:1.7">
        <h2>Dashbordet er frakoblet</h2><p>Start claude-usage på denne maskinen. Høyreklikk på menylinjen og velg Oppdater når dashbordet kjører.</p></body></html>
        """, baseURL: nil)
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        if webView.url?.path == "/desktop" { panelFailed = false }
    }

    func applicationWillTerminate(_ notification: Notification) {
        timer?.invalidate()
        request?.cancel()
        session.invalidateAndCancel()
    }
}

if CommandLine.arguments.contains("--self-test") {
    let now = Date(timeIntervalSince1970: 1_790_000_000)
    let quota = Quota(usedPercent: 42, resetsAt: "2030-01-01T00:00:00.000Z", capturedAt: "2026-09-21T08:53:20.000Z", stale: false)
    assert(quota.label(offline: true, now: now) == "~42%")
    let expired = Quota(usedPercent: 42, resetsAt: "2020-01-01T00:00:00Z", capturedAt: nil, stale: false)
    assert(expired.label(offline: false, now: now) == "—")
    let fresh = Quota(usedPercent: 0, resetsAt: "2030-01-01T00:00:00Z", capturedAt: ISO8601DateFormatter().string(from: now), stale: false)
    assert(fresh.label(offline: false, now: now) == "0%")
    assert(fresh.label(offline: false, now: now.addingTimeInterval(901)) == "~0%")
    let corrupt = Quota(usedPercent: .infinity, resetsAt: "2030-01-01T00:00:00Z", capturedAt: nil, stale: false)
    assert(corrupt.label(offline: false, now: now) == "—")
    print("macOS quota tests passed")
} else {
    let app = NSApplication.shared
    let delegate = AppDelegate()
    app.delegate = delegate
    app.setActivationPolicy(.accessory)
    app.run()
}
