import UIKit
import Capacitor
import AVFoundation
import MediaPlayer

class SceneDelegate: UIResponder, UIWindowSceneDelegate {
    var window: UIWindow?

    func scene(_ scene: UIScene, willConnectTo session: UISceneSession, options connectionOptions: UIScene.ConnectionOptions) {
        guard let windowScene = scene as? UIWindowScene else { return }

        window = UIWindow(windowScene: windowScene)
        window?.rootViewController = MainViewController()
        window?.makeKeyAndVisible()

        SceneDelegateProxy.shared.scene(scene, willConnectTo: session, options: connectionOptions)
    }

    func scene(_ scene: UIScene, openURLContexts URLContexts: Set<UIOpenURLContext>) {
        SceneDelegateProxy.shared.scene(scene, openURLContexts: URLContexts)
    }

    func scene(_ scene: UIScene, continue userActivity: NSUserActivity) {
        SceneDelegateProxy.shared.scene(scene, continue: userActivity)
    }
}

// Registers the app's own plugins with the web view.
class MainViewController: CAPBridgeViewController {
    override open func capacitorDidLoad() {
        bridge?.registerPluginInstance(PodcastPlayerPlugin())
    }
}

// Native podcast player. Streams the show's own file (no proxy, no download),
// keeps playing when locked, and saves the position on this phone only.
@objc(PodcastPlayerPlugin)
public class PodcastPlayerPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "PodcastPlayerPlugin"
    public let jsName = "PodcastPlayer"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "play", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "pause", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "toggle", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "seekBy", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "stop", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "getState", returnType: CAPPluginReturnPromise)
    ]

    private var player: AVPlayer?
    private var url = ""
    private var title = ""
    private var show = ""
    private var art: MPMediaItemArtwork?
    private var statusWatch: NSKeyValueObservation?
    private var itemWatch: NSKeyValueObservation?
    private var timer: Any?
    private let savedKey = "podcastPositions"

    override public func load() {
        let commands = MPRemoteCommandCenter.shared()
        commands.playCommand.addTarget { [weak self] _ in self?.resume(); return .success }
        commands.pauseCommand.addTarget { [weak self] _ in self?.halt(); return .success }
        commands.togglePlayPauseCommand.addTarget { [weak self] _ in self?.flip(); return .success }
        commands.skipBackwardCommand.preferredIntervals = [15]
        commands.skipBackwardCommand.addTarget { [weak self] _ in self?.move(by: -15); return .success }
        commands.skipForwardCommand.preferredIntervals = [30]
        commands.skipForwardCommand.addTarget { [weak self] _ in self?.move(by: 30); return .success }
        commands.changePlaybackPositionCommand.addTarget { [weak self] event in
            guard let e = event as? MPChangePlaybackPositionCommandEvent else { return .commandFailed }
            self?.move(to: e.positionTime)
            return .success
        }
        let center = NotificationCenter.default
        center.addObserver(self, selector: #selector(interrupted(_:)), name: AVAudioSession.interruptionNotification, object: nil)
        center.addObserver(self, selector: #selector(finished(_:)), name: .AVPlayerItemDidPlayToEndTime, object: nil)
    }

    // Calls from the web page arrive off the main thread.
    private func onMain(_ call: CAPPluginCall, _ work: @escaping () -> Void) {
        DispatchQueue.main.async {
            work()
            call.resolve(self.snapshot())
        }
    }

    @objc func play(_ call: CAPPluginCall) {
        let next = call.getString("url") ?? ""
        guard let address = URL(string: next), address.scheme?.hasPrefix("http") == true else {
            call.reject("bad address")
            return
        }
        let nextTitle = call.getString("title") ?? ""
        let nextShow = call.getString("show") ?? ""
        let artwork = call.getString("artwork") ?? ""
        onMain(call) {
            if self.url != next || self.player?.currentItem?.status == .failed {
                self.save()
                self.tearDown()
                self.url = next
                self.title = nextTitle
                self.show = nextShow
                self.load(address)
                self.loadArtwork(artwork, for: next)
            }
            self.resume()
        }
    }

    @objc func pause(_ call: CAPPluginCall) { onMain(call) { self.halt() } }
    @objc func toggle(_ call: CAPPluginCall) { onMain(call) { self.flip() } }
    @objc func seekBy(_ call: CAPPluginCall) {
        let seconds = call.getDouble("seconds") ?? 0
        onMain(call) { self.move(by: seconds) }
    }
    @objc func getState(_ call: CAPPluginCall) { onMain(call) {} }
    @objc func stop(_ call: CAPPluginCall) {
        onMain(call) {
            self.save()
            self.tearDown()
            self.url = ""
            MPNowPlayingInfoCenter.default().nowPlayingInfo = nil
            try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
            self.publish()
        }
    }

    private func load(_ address: URL) {
        let item = AVPlayerItem(url: address)
        let p = AVPlayer(playerItem: item)
        player = p
        let saved = (UserDefaults.standard.dictionary(forKey: savedKey) as? [String: Double])?[url] ?? 0
        if saved > 5 {
            p.seek(to: CMTime(seconds: saved, preferredTimescale: 600))
        }
        statusWatch = p.observe(\.timeControlStatus) { [weak self] _, _ in
            DispatchQueue.main.async { self?.publish() }
        }
        itemWatch = item.observe(\.status) { [weak self] _, _ in
            DispatchQueue.main.async { self?.publish() }
        }
        timer = p.addPeriodicTimeObserver(forInterval: CMTime(seconds: 10, preferredTimescale: 1), queue: .main) { [weak self] _ in
            self?.save()
        }
    }

    private func tearDown() {
        player?.pause()
        if let t = timer { player?.removeTimeObserver(t) }
        timer = nil
        statusWatch = nil
        itemWatch = nil
        art = nil
        player = nil
    }

    private func resume() {
        guard let player = player else { return }
        do {
            let session = AVAudioSession.sharedInstance()
            try session.setCategory(.playback, mode: .spokenAudio)
            try session.setActive(true)
        } catch {
            CAPLog.print("podcast audio session: \(error)")
        }
        player.play()
        publish()
    }

    private func halt() {
        player?.pause()
        save()
        publish()
    }

    private func flip() {
        if let p = player, p.timeControlStatus != .paused { halt() } else { resume() }
    }

    private func move(by seconds: Double) {
        guard let p = player else { return }
        let now = p.currentTime().seconds
        if now.isFinite { move(to: now + seconds) }
    }

    private func move(to seconds: Double) {
        player?.seek(to: CMTime(seconds: max(0, seconds), preferredTimescale: 600)) { [weak self] _ in
            DispatchQueue.main.async {
                self?.save()
                self?.publish()
            }
        }
    }

    private func save() {
        guard let p = player, !url.isEmpty, p.currentItem?.status == .readyToPlay else { return }
        let now = p.currentTime().seconds
        guard now.isFinite else { return }
        var all = (UserDefaults.standard.dictionary(forKey: savedKey) as? [String: Double]) ?? [:]
        if all.count > 200 { all = [:] }
        all[url] = now
        UserDefaults.standard.set(all, forKey: savedKey)
    }

    private func snapshot() -> [String: Any] {
        var state = "idle"
        if let p = player {
            if p.currentItem?.status == .failed {
                state = "failed"
            } else {
                switch p.timeControlStatus {
                case .playing: state = "playing"
                case .waitingToPlayAtSpecifiedRate: state = "loading"
                default: state = "paused"
                }
            }
        }
        return ["url": url, "title": title, "show": show, "state": state]
    }

    private func publish() {
        notifyListeners("state", data: snapshot())
        guard let p = player else { return }
        let now = p.currentTime().seconds
        var info: [String: Any] = [
            MPMediaItemPropertyTitle: title,
            MPMediaItemPropertyArtist: show,
            MPNowPlayingInfoPropertyElapsedPlaybackTime: now.isFinite ? now : 0,
            MPNowPlayingInfoPropertyPlaybackRate: p.timeControlStatus == .playing ? 1.0 : 0.0
        ]
        let length = p.currentItem?.duration.seconds ?? 0
        if length.isFinite && length > 0 { info[MPMediaItemPropertyPlaybackDuration] = length }
        if let art = art { info[MPMediaItemPropertyArtwork] = art }
        MPNowPlayingInfoCenter.default().nowPlayingInfo = info
    }

    private func loadArtwork(_ address: String, for episode: String) {
        guard let link = URL(string: address), link.scheme == "https" else { return }
        URLSession.shared.dataTask(with: link) { [weak self] data, _, _ in
            guard let data = data, let image = UIImage(data: data) else { return }
            DispatchQueue.main.async {
                guard let self = self, self.url == episode else { return }
                self.art = MPMediaItemArtwork(boundsSize: image.size) { _ in image }
                self.publish()
            }
        }.resume()
    }

    @objc private func interrupted(_ note: Notification) {
        guard let raw = note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
              let type = AVAudioSession.InterruptionType(rawValue: raw) else { return }
        let options = AVAudioSession.InterruptionOptions(rawValue: note.userInfo?[AVAudioSessionInterruptionOptionKey] as? UInt ?? 0)
        DispatchQueue.main.async {
            if type == .ended && options.contains(.shouldResume) {
                self.resume()
            } else {
                self.save()
                self.publish()
            }
        }
    }

    @objc private func finished(_ note: Notification) {
        DispatchQueue.main.async {
            guard let item = note.object as? AVPlayerItem, item === self.player?.currentItem else { return }
            var all = (UserDefaults.standard.dictionary(forKey: self.savedKey) as? [String: Double]) ?? [:]
            all[self.url] = nil
            UserDefaults.standard.set(all, forKey: self.savedKey)
            self.player?.seek(to: .zero)
            self.player?.pause()
            self.publish()
        }
    }
}
