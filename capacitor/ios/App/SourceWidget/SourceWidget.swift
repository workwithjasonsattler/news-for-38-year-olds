// SOURCE! Top Stories widget, LARGE only. Built from scratch from spec v7 (Dec 20, 2026).
// SwiftUI, iOS 17+ (Edit Widget setting uses App Intents). Fetches the public list itself; no account, no shared storage.
// Layout: 14 header-top, 30 header, 144 featured, 81 row, 81 row, 17 footer, 14 bottom.
// Side padding 16. Whole rows only: a row that does not fit is dropped, never clipped.

import WidgetKit
import SwiftUI
import AppIntents

// Our own domain, so the host can change without a new app build.
private let server = "https://app.newsfor38yearolds.com"
private let endpoint = URL(string: server + "/api/widget/top?n=8")!

private func topURL(_ always: String) -> URL {
    var c = URLComponents(url: endpoint, resolvingAgainstBaseURL: false)!
    if !always.isEmpty { c.queryItems?.append(URLQueryItem(name: "always", value: always)) }
    return c.url ?? endpoint
}

/// "ProPublica — Health Care" counts as ProPublica.
private func publisher(_ outlet: String) -> String {
    (outlet.components(separatedBy: " \u{2014} ").first ?? outlet).lowercased()
}

// MARK: - Edit Widget setting

private struct SourceName: Decodable { let outlet: String? }

struct SourceOptions: DynamicOptionsProvider {
    func results() async throws -> [String] {
        var req = URLRequest(url: URL(string: server + "/api/sources")!)
        req.timeoutInterval = 10
        let (data, _) = try await URLSession.shared.data(for: req)
        let rows = try JSONDecoder().decode([SourceName].self, from: data)
        var seen = Set<String>()
        var names = ["None"]
        for r in rows {
            let n = (r.outlet ?? "").components(separatedBy: " \u{2014} ").first ?? ""
            if !n.isEmpty && seen.insert(n.lowercased()).inserted { names.append(n) }
        }
        return names
    }
}

struct TopStoriesIntent: WidgetConfigurationIntent {
    static var title: LocalizedStringResource = "Top Stories"
    static var description = IntentDescription("Choose a source to always include on the large sizes.")

    @Parameter(title: "Always include", optionsProvider: SourceOptions())
    var source: String?

    var always: String { (source == nil || source == "None") ? "" : source! }
}

// MARK: - Layout constants (change here, nowhere else)

private enum L {
    // Large
    static let side: CGFloat = 16
    static let top: CGFloat = 14
    static let bottom: CGFloat = 14
    static let header: CGFloat = 34
    static let footer: CGFloat = 17
    static let leadMax: CGFloat = 160       // lead row never taller than this
    static let leadMin: CGFloat = 96        // outlet line + 2 headline lines still fit
    static let rowMax: CGFloat = 100
    static let rowMin: CGFloat = 66         // outlet line + 2 headline lines still fit
    static let leadWeight: CGFloat = 1.5    // the lead gets 1.5 rows' worth of height
    static let leadPic: CGFloat = 88
    static let rowPic: CGFloat = 64
    static let picInset: CGFloat = 10       // picture keeps at least this much air above and below
    static let picRadius: CGFloat = 10
    static let picGap: CGFloat = 12
    static let footerGap: CGFloat = 6
    static var chrome: CGFloat { top + header + footer + bottom + footerGap }
    // Extra Large portrait (iOS 27), spec v8: a lead and three rows
    static let xlLead: CGFloat = 176        // tall enough for 5 full lines at 22 pt
    static let xlLeadMin: CGFloat = 136     // shorten the lead to 4 lines before dropping a row
    static let xlLeadPic: CGFloat = 120
    static let xlRowPic: CGFloat = 80
    static let xlRowMax: CGFloat = 130
    static let xlRowMin: CGFloat = 84       // 3 lines at 16 pt
    static let xlInset: CGFloat = 6
    // Medium
    static let mTop: CGFloat = 12, mBottom: CGFloat = 12, mHeader: CGFloat = 22, mFooter: CGFloat = 14
    static var mChrome: CGFloat { mTop + mHeader + mFooter + mBottom }
    static let mPic: CGFloat = 84
    // Small
    static let sPad: CGFloat = 14
}

// MARK: - Look

private func adaptive(_ light: UInt32, _ dark: UInt32) -> Color {
    Color(UIColor { tc in
        let v = tc.userInterfaceStyle == .dark ? dark : light
        return UIColor(red: CGFloat((v >> 16) & 255) / 255, green: CGFloat((v >> 8) & 255) / 255,
                       blue: CGFloat(v & 255) / 255, alpha: 1)
    })
}

private extension Color {
    static let ink = adaptive(0x14161B, 0xF3F0E8)        // text: ink on white, paper-white on ink
    static let inkSoft = adaptive(0x55575E, 0xB4B2A9)    // secondary text
    static let surface = adaptive(0xFFFFFF, 0x14161B)    // widget background
    static let signal = Color(red: 1.0, green: 0.243, blue: 0.114)      // #FF3E1D
}

// MARK: - Data

struct APIStory: Decodable {
    let id: String
    let headline: String
    let outlet: String
    let date: String?
    let thumb: String?
    let group_id: String?
    let other_sources: Int?
}
struct APILabels: Decodable {
    let title: String?
    let normal: String?
    let fallback_title: String?
    let fallback_sub: String?
}
struct APITop: Decodable {
    let fallback: Bool?
    let labels: APILabels?
    let stories: [APIStory]
    let pinned: APIStory?
}

struct Story: Identifiable, Codable {
    let id: String          // id the app opens in Full coverage (group_id, else id)
    let headline: String
    let outlet: String
    let published: Date?
    let others: Int
    var imageFile: String?  // file name in the widget's own cache folder; nil = no picture
}

struct Snapshot: Codable {
    var fetchedAt: Date
    var title: String
    var rule: String
    var stories: [Story]
    var pinned: Story? = nil     // the "Always include" source's newest story
}

enum EntryState { case stories, empty, offlineNoCache }

struct SourceEntry: TimelineEntry {
    let date: Date               // timeline date; ages ("33m") are measured against this
    let snapshot: Snapshot
    let images: [String: UIImage]
    let state: EntryState
    var isPlaceholder = false
}

// MARK: - Own storage (last good list survives offline)

private enum Store {
    static func dir(_ key: String) -> URL {
        let base = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0]
        let safe = String(key.lowercased().filter { $0.isLetter || $0.isNumber })
        let d = base.appendingPathComponent("top-stories-widget-" + safe, isDirectory: true)
        try? FileManager.default.createDirectory(at: d, withIntermediateDirectories: true)
        return d
    }
    static func save(_ s: Snapshot, images: [String: Data], key: String) {
        let dir = self.dir(key)
        let json = dir.appendingPathComponent("last.json")
        // Replace the old pictures with the new ones.
        if let old = try? FileManager.default.contentsOfDirectory(atPath: dir.path) {
            for f in old where f.hasSuffix(".jpg") || f.hasSuffix(".png") { try? FileManager.default.removeItem(at: dir.appendingPathComponent(f)) }
        }
        for (name, data) in images { try? data.write(to: dir.appendingPathComponent(name)) }
        if let data = try? JSONEncoder().encode(s) { try? data.write(to: json) }
    }

    static func load(_ key: String) -> (Snapshot, [String: UIImage])? {
        let dir = self.dir(key)
        let json = dir.appendingPathComponent("last.json")
        guard let data = try? Data(contentsOf: json), let s = try? JSONDecoder().decode(Snapshot.self, from: data) else { return nil }
        var imgs: [String: UIImage] = [:]
        for st in s.stories + [s.pinned].compactMap({ $0 }) {
            if let f = st.imageFile, let d = try? Data(contentsOf: dir.appendingPathComponent(f)), let i = UIImage(data: d) { imgs[f] = i }
        }
        return (s, imgs)
    }
}

// MARK: - Fetching

private let bundledTitle = "Top Stories"
private let bundledRule = "Most covered today, one per source"

private func parseDate(_ s: String?) -> Date? {
    guard let s = s else { return nil }
    let f = ISO8601DateFormatter()
    f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    if let d = f.date(from: s) { return d }
    f.formatOptions = [.withInternetDateTime]
    return f.date(from: s)
}

private func clean(_ s: String?, _ fallback: String) -> String {
    let t = (s ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    return t.isEmpty ? fallback : t
}

private func logoURL(_ outlet: String) -> String? {
    var c = URLComponents(url: endpoint, resolvingAgainstBaseURL: false)
    c?.path = "/api/logo"
    c?.queryItems = [URLQueryItem(name: "o", value: outlet)]
    return c?.url?.absoluteString
}

private func isLogoFile(_ f: String?) -> Bool { f?.hasPrefix("l") == true }

private func initials(_ outlet: String) -> String {
    let skip: Set<String> = ["the", "a", "an"]
    let words = outlet.split(separator: " ").map(String.init).filter { !skip.contains($0.lowercased()) }
    if words.count >= 2 { return (String(words[0].prefix(1)) + String(words[1].prefix(1))).uppercased() }
    return String((words.first ?? outlet).prefix(2)).uppercased()
}

private func fetchImageData(_ urlString: String?, timeout: TimeInterval = 10) async -> Data? {
    guard let t = urlString, let u = URL(string: t) else { return nil }
    var r = URLRequest(url: u)
    r.timeoutInterval = timeout
    r.setValue("SOURCE-widget/1.0 (https://app.newsfor38yearolds.com; lolgopstudios@gmail.com)", forHTTPHeaderField: "User-Agent")
    guard let (d, resp) = try? await URLSession.shared.data(for: r),
          (resp as? HTTPURLResponse)?.statusCode == 200,
          UIImage(data: d) != nil else { return nil }
    return d
}

/// Returns a fresh snapshot (and its picture data), or nil if the list could not be fetched.
private func fetchFresh(always: String, timeout: TimeInterval = 15) async -> (Snapshot, [String: Data])? {
    do {
        var req = URLRequest(url: topURL(always))
        req.timeoutInterval = timeout
        let (data, resp) = try await URLSession.shared.data(for: req)
        guard (resp as? HTTPURLResponse)?.statusCode == 200 else { return nil }
        let top = try JSONDecoder().decode(APITop.self, from: data)

        // One story per source: first five distinct outlets (Small/Medium show 1, Large 3, Extra Large 5), in the server's order.
        var seen = Set<String>()
        let picks = top.stories.filter { seen.insert($0.outlet.lowercased()).inserted }.prefix(5)

        // Pictures are fetched side by side so a slow one does not hold up the others.
        // Order of fallback: the story's own photo, then the outlet's logo, then (in the view) an initials tile.
        var list = Array(picks)
        if let p = top.pinned { list.append(p) }   // fetched with the others, then set aside
        var fetched: [Int: (Data, Bool)] = [:]     // (data, isLogo)
        await withTaskGroup(of: (Int, Data?, Bool).self) { group in
            for (i, s) in list.enumerated() {
                group.addTask {
                    if let d = await fetchImageData(s.thumb, timeout: min(timeout, 10)) { return (i, d, false) }
                    if let d = await fetchImageData(logoURL(s.outlet), timeout: min(timeout, 10)) { return (i, d, true) }
                    return (i, nil, false)
                }
            }
            for await (i, d, isLogo) in group { if let d = d { fetched[i] = (d, isLogo) } }
        }
        var stories: [Story] = []
        var imgs: [String: Data] = [:]
        for (i, s) in list.enumerated() {
            var file: String? = nil
            if let (d, isLogo) = fetched[i] {
                file = isLogo ? "l\(i).png" : "p\(i).jpg"     // "l" prefix = logo, "p" = photo
                imgs[file!] = d
            }
            stories.append(Story(id: s.group_id ?? s.id, headline: s.headline, outlet: s.outlet,
                                 published: parseDate(s.date), others: max(0, s.other_sources ?? 0), imageFile: file))
        }
        let pinned: Story? = top.pinned == nil ? nil : stories.removeLast()
        let fb = top.fallback ?? false
        let title = clean(fb ? top.labels?.fallback_title : top.labels?.title, bundledTitle)
        let rule = clean(fb ? top.labels?.fallback_sub : top.labels?.normal, bundledRule)
        return (Snapshot(fetchedAt: Date(), title: title, rule: rule, stories: stories, pinned: pinned), imgs)
    } catch {
        return nil
    }
}

private func uiImages(_ d: [String: Data]) -> [String: UIImage] {
    var o: [String: UIImage] = [:]
    for (k, v) in d { if let i = UIImage(data: v) { o[k] = i } }
    return o
}

// MARK: - Gallery preview (option A: finished content, SOURCE! artwork, no publisher photos)

private func inkTile(_ seed: Int) -> UIImage {
    let size = CGSize(width: 240, height: 240)
    return UIGraphicsImageRenderer(size: size).image { ctx in
        UIColor(red: 0.078, green: 0.086, blue: 0.106, alpha: 1).setFill()
        ctx.fill(CGRect(origin: .zero, size: size))
        let font = UIFont.systemFont(ofSize: 170 - CGFloat(seed) * 8, weight: .heavy)
        let attrs: [NSAttributedString.Key: Any] = [.font: font, .foregroundColor: UIColor(red: 1, green: 0.243, blue: 0.114, alpha: 1)]
        let str = NSString(string: "!")
        let sz = str.size(withAttributes: attrs)
        str.draw(at: CGPoint(x: (size.width - sz.width) / 2, y: (size.height - sz.height) / 2), withAttributes: attrs)
    }
}

private func sampleEntry(placeholder: Bool = false) -> SourceEntry {
    let now = Date()
    let stories = [
        Story(id: "s1", headline: "The story the most sources cover goes first, with a bigger picture and a longer headline so you can read it",
              outlet: "The lead outlet", published: now.addingTimeInterval(-33 * 60), others: 4, imageFile: "s1"),
        Story(id: "s2", headline: "Each story appears once, from one source, with a count of the others covering it",
              outlet: "Next outlet", published: now.addingTimeInterval(-2 * 3600), others: 3, imageFile: "s2"),
        Story(id: "s3", headline: "Tap any story to open it in the app, newest coverage first",
              outlet: "Third outlet", published: now.addingTimeInterval(-5 * 3600), others: 2, imageFile: "s3"),
        Story(id: "s4", headline: "The line at the bottom says how the list is chosen and when it was last updated",
              outlet: "Fourth outlet", published: now.addingTimeInterval(-7 * 3600), others: 2, imageFile: "s4"),
        Story(id: "s5", headline: "Pictures come from the stories themselves, or the outlet's logo when a story has none",
              outlet: "Fifth outlet", published: now.addingTimeInterval(-9 * 3600), others: 1, imageFile: "s5"),
    ]
    let snap = Snapshot(fetchedAt: now, title: bundledTitle, rule: bundledRule, stories: stories)
    return SourceEntry(date: now, snapshot: snap,
                       images: ["s1": inkTile(0), "s2": inkTile(1), "s3": inkTile(2), "s4": inkTile(3), "s5": inkTile(4)],
                       state: .stories, isPlaceholder: placeholder)
}

// Dummy photos for the gallery sample: public-domain NASA pictures on Wikimedia Commons, so the previews
// read clearly as photos. Fetched when the gallery opens; ink tiles stand in if the fetch fails.
private let commonsSamplePhotos = [
    "NASA-Apollo8-Dec24-Earthrise.jpg",
    "Good_Morning_From_the_International_Space_Station.jpg",
    "As08-16-2593.jpg",
    "ISS061-E-4566_-_View_of_Earth.jpg",
    "ISS029-E-5306_-_View_of_Earth.jpg",
]

private func commonsURL(_ file: String) -> String {
    "https://commons.wikimedia.org/wiki/Special:FilePath/\(file)?width=480"
}

private func sampleEntryWithPhotos() async -> SourceEntry {
    let base = sampleEntry()
    var fetched: [Int: Data] = [:]
    await withTaskGroup(of: (Int, Data?).self) { group in
        for (i, f) in commonsSamplePhotos.enumerated() {
            group.addTask { (i, await fetchImageData(commonsURL(f), timeout: 3)) }
        }
        for await (i, d) in group { if let d = d { fetched[i] = d } }
    }
    var imgs = base.images
    for (i, d) in fetched { if let img = UIImage(data: d) { imgs["s\(i + 1)"] = img } }
    return SourceEntry(date: base.date, snapshot: base.snapshot, images: imgs, state: base.state)
}

// MARK: - Provider

struct Provider: AppIntentTimelineProvider {
    func placeholder(in context: Context) -> SourceEntry { sampleEntry(placeholder: true) }

    func snapshot(for configuration: TopStoriesIntent, in context: Context) async -> SourceEntry {
        let key = configuration.always
        if context.isPreview {
            // Add Widget gallery: today's real list, then the last saved one, then the bundled sample.
            let now = Date()
            if let (fresh, data) = await fetchFresh(always: key, timeout: 3), !fresh.stories.isEmpty {
                return SourceEntry(date: now, snapshot: fresh, images: uiImages(data), state: .stories)
            }
            if let (cached, imgs) = Store.load(key), !cached.stories.isEmpty {
                return SourceEntry(date: now, snapshot: cached, images: imgs, state: .stories)
            }
            return await sampleEntryWithPhotos()
        }
        return await makeEntries(at: Date(), always: key).first ?? sampleEntry()
    }

    func timeline(for configuration: TopStoriesIntent, in context: Context) async -> Timeline<SourceEntry> {
        let now = Date()
        let entries = await makeEntries(at: now, always: configuration.always)
        // Reload in 30 minutes when it worked, sooner when offline with nothing to show.
        let failed = entries.first?.state == .offlineNoCache
        return Timeline(entries: entries, policy: .after(now.addingTimeInterval(failed ? 10 * 60 : 30 * 60)))
    }

    /// Several entries 10 minutes apart so the ages ("33m") stay right between fetches.
    private func makeEntries(at now: Date, always: String) async -> [SourceEntry] {
        var snap: Snapshot
        var images: [String: UIImage]
        var state: EntryState = .stories

        if let (fresh, data) = await fetchFresh(always: always) {
            Store.save(fresh, images: data, key: always)
            snap = fresh
            images = uiImages(data)
        } else if let (cached, imgs) = Store.load(always) {
            snap = cached           // offline: keep the last list and its Updated time
            images = imgs
        } else {
            let empty = Snapshot(fetchedAt: now, title: bundledTitle, rule: bundledRule, stories: [])
            return [SourceEntry(date: now, snapshot: empty, images: [:], state: .offlineNoCache)]
        }
        if snap.stories.isEmpty { state = .empty }
        return (0..<4).map { i in
            SourceEntry(date: now.addingTimeInterval(Double(i) * 10 * 60), snapshot: snap, images: images, state: state)
        }
    }
}

// MARK: - Small helpers

private func shortAge(_ d: Date?, now: Date) -> String? {
    guard let d = d else { return nil }
    let secs = max(0, now.timeIntervalSince(d))
    if secs < 90 { return "now" }
    let m = Int(secs / 60)
    if m < 60 { return "\(m)m" }
    let h = m / 60
    if h < 24 { return "\(h)h" }
    return "\(h / 24)d"
}

private func spokenAge(_ d: Date?, now: Date) -> String {
    guard let d = d else { return "" }
    let m = max(0, Int(now.timeIntervalSince(d) / 60))
    if m < 2 { return "just now" }
    if m < 60 { return "\(m) minutes ago" }
    let h = m / 60
    if h < 24 { return h == 1 ? "1 hour ago" : "\(h) hours ago" }
    return "\(h / 24) days ago"
}

private func updatedText(_ fetched: Date, now: Date) -> String {
    let f = DateFormatter()
    if now.timeIntervalSince(fetched) > 24 * 3600 {
        f.setLocalizedDateFormatFromTemplate("MMMd")
    } else {
        f.timeStyle = .short
        f.dateStyle = .none
    }
    return "Updated " + f.string(from: fetched)
}

private func storyURL(_ id: String) -> URL {
    let q = id.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? id
    return URL(string: "source://story?id=\(q)") ?? readURL
}
private let readURL = URL(string: "source://read?top=1")!

// MARK: - Views

private enum Kind {
    case lead, leadMedium, row, leadXL, rowXL
    var size: CGFloat { switch self { case .lead: return 20; case .leadXL: return 22; case .leadMedium: return 18; case .row, .rowXL: return 16 } }
    var weight: Font.Weight { (self == .row || self == .rowXL) ? .medium : .semibold }
    var vpad: CGFloat { switch self { case .row, .rowXL: return 5; default: return 7 } }
}

private struct Meta: View {
    let story: Story
    let now: Date
    var onPhoto = false

    private var rest: String {
        var r = ""
        if story.others > 0 { r += "+\(story.others)" }
        if let a = shortAge(story.published, now: now) { r += (r.isEmpty ? "" : " \u{00B7} ") + a }
        return r
    }

    var body: some View {
        HStack(spacing: 5) {
            Text(story.outlet)
                .font(.system(size: 12, weight: .semibold))
                .foregroundColor(onPhoto ? .white : .ink)
                .lineLimit(1)
            if !rest.isEmpty {
                Text(rest)
                    .font(.system(size: 12, weight: .regular))
                    .foregroundColor(onPhoto ? Color.white.opacity(0.78) : .inkSoft)
                    .lineLimit(1)
                    .fixedSize()
            }
        }
    }
}

private struct Pic: View {
    let image: UIImage?
    let isLogo: Bool
    let outlet: String
    let size: CGFloat

    private var shape: RoundedRectangle { RoundedRectangle(cornerRadius: L.picRadius, style: .continuous) }

    var body: some View {
        Group {
            if let image = image, !isLogo {
                Image(uiImage: image).resizable().aspectRatio(contentMode: .fill)
                    .frame(width: size, height: size)
            } else if let image = image {
                // Outlet logo: shown whole on a light tile, never cropped.
                ZStack {
                    Color.white
                    Image(uiImage: image).resizable().aspectRatio(contentMode: .fit).padding(size * 0.14)
                }
                .frame(width: size, height: size)
            } else {
                // No picture and no logo: the SOURCE! art tile (ink tile, orange "!").
                ZStack {
                    Color(red: 0.078, green: 0.086, blue: 0.106)
                    Text("!").font(.system(size: size * 0.62, weight: .heavy)).foregroundColor(.signal)
                }
                .frame(width: size, height: size)
            }
        }
        .clipShape(shape)
        .overlay(shape.stroke(Color.ink.opacity(isLogo ? 0.12 : (image == nil ? 0.18 : 0)), lineWidth: 0.5))
        .accessibilityHidden(true)
    }
}

private struct StoryRow: View {
    let story: Story
    let image: UIImage?
    let isLogo: Bool
    let now: Date
    let kind: Kind
    let height: CGFloat
    let picSize: CGFloat

    // Headline limited to n lines, measured at its natural height.
    private func block(_ n: Int) -> some View {
        VStack(alignment: .leading, spacing: 3) {
            Meta(story: story, now: now)
            Text(story.headline)
                .font(.system(size: kind.size, weight: kind.weight))
                .foregroundColor(.ink)
                .lineLimit(n)
                .fixedSize(horizontal: false, vertical: true)
        }
        .frame(maxWidth: .infinity, alignment: .topLeading)
    }

    // Try the most lines first; fall to fewer so the row is never clipped.
    @ViewBuilder private var fitted: some View {
        switch kind {
        case .lead, .leadMedium, .leadXL:
            ViewThatFits(in: .vertical) { block(5); block(4); block(3); block(2) }
        case .row:
            ViewThatFits(in: .vertical) { block(3); block(2) }
        case .rowXL:
            ViewThatFits(in: .vertical) { block(3); block(2) }
        }
    }

    var body: some View {
        HStack(alignment: .center, spacing: L.picGap) {
            fitted
                .padding(.vertical, kind.vpad)
                .frame(maxHeight: .infinity, alignment: .center)
            Pic(image: image, isLogo: isLogo, outlet: story.outlet, size: picSize)
        }
        .frame(height: height)
        .clipped()
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(a11y)
    }

    private var a11y: String {
        var s = "\(story.headline). \(story.outlet)."
        if story.others > 0 { s += story.others == 1 ? " 1 other source." : " \(story.others) other sources." }
        let a = spokenAge(story.published, now: now)
        if !a.isEmpty { s += " \(a)." }
        return s
    }
}

private struct Hairline: View {
    var body: some View { Rectangle().fill(Color.ink.opacity(0.2)).frame(height: 0.5) }
}

private struct Header: View {
    let title: String
    var titleSize: CGFloat = 24
    var markSize: CGFloat = 12
    var height: CGFloat = L.header
    var body: some View {
        HStack(alignment: .center) {
            Text(title)
                .font(.system(size: titleSize, weight: .bold))
                .foregroundColor(.signal)       // large bold only: orange on white is about 3.2:1
                .lineLimit(1)
                .minimumScaleFactor(0.9)
            Spacer(minLength: 8)
            (Text("SOURCE").font(.system(size: markSize, weight: .semibold)).foregroundColor(.ink)
             + Text("!").font(.system(size: markSize, weight: .semibold)).foregroundColor(.signal))
                .accessibilityLabel("SOURCE!")
        }
        .frame(height: height)
    }
}

private struct Footer: View {
    let text: String
    var size: CGFloat = 10
    var height: CGFloat = L.footer
    var body: some View {
        Text(text)
            .font(.system(size: size))
            .foregroundColor(.inkSoft)
            .lineLimit(1)
            .minimumScaleFactor(0.8)
            .frame(height: height, alignment: .center)
            .frame(maxWidth: .infinity, alignment: .leading)
    }
}

private struct Message: View {
    let line1: String
    let line2: String
    var compact = false
    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(line1).font(.system(size: compact ? 14 : 17, weight: .semibold)).foregroundColor(.ink)
            Text(line2).font(.system(size: compact ? 11 : 13)).foregroundColor(.inkSoft)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .padding(.top, compact ? 6 : 14)
    }
}

private func messageLines(_ state: EntryState) -> (String, String) {
    state == .empty ? ("No top stories yet.", "Open SOURCE! to choose sources.")
                    : ("Can't reach SOURCE! right now.", "Open SOURCE! to try again.")
}

/// "Always include": if that source isn't already showing, it takes the last spot. The lead stays.
/// Kept outside the view body, because a ViewBuilder can't hold this kind of statement.
private func withPinned(_ stories: [Story], pinned: Story?) -> ([Story], String?) {
    guard let p = pinned, stories.count > 1,
          !stories.contains(where: { publisher($0.outlet) == publisher(p.outlet) })
    else { return (stories, nil) }
    var list = stories
    list[list.count - 1] = p
    return (list, p.outlet.components(separatedBy: " \u{2014} ").first)
}

private func footerText(_ e: SourceEntry, plus: String? = nil) -> String {
    if e.state == .offlineNoCache { return "Not updated yet" }
    let rule = plus.map { "Top stories, plus \($0)" } ?? e.snapshot.rule
    return "\(rule) \u{00B7} \(updatedText(e.snapshot.fetchedAt, now: e.date))"
}

// MARK: Large: the lead story is the point; two compact stories under it

struct LargeView: View {
    let entry: SourceEntry
    var maxStories: Int = 3
    var xl = false          // Extra Large portrait: a lead and three rows

    /// Heights planned to the real widget size, shared out evenly with the lead weighted 1.5 rows.
    /// Content is centered in each row, so spare height becomes even air, never a gap under the text.
    /// A row is dropped only if the minimums do not fit. Nothing is clipped.
    static func plan(count: Int, space: CGFloat, xl: Bool = false) -> (n: Int, f: CGFloat, r: CGFloat) {
        var n = max(1, count)
        if xl {
            while n >= 1 {
                if n == 1 { return (1, min(space, 200), L.xlRowMin) }
                let rows = CGFloat(n - 1)
                // Rows share the leftover height (up to xlRowMax) so the page is full, with no gap above the footer.
                var f = L.xlLead
                var r = min(L.xlRowMax, (space - f) / rows)
                if r < L.xlRowMin {
                    // Not enough room: shorten the lead first (5 lines to 4), then give up a row.
                    f = space - rows * L.xlRowMin
                    r = L.xlRowMin
                    if f < L.xlLeadMin { n -= 1; continue }
                }
                return (n, f, r)
            }
        }
        while n >= 1 {
            if n == 1 {
                if space >= L.leadMin { return (1, min(L.leadMax, space), L.rowMin) }
            } else {
                let rows = CGFloat(n - 1)
                let unit = space / (L.leadWeight + rows)
                let f = min(L.leadMax, unit * L.leadWeight)
                let r = min(L.rowMax, (space - f) / rows)
                if f >= L.leadMin && r >= L.rowMin { return (n, f, r) }
            }
            n -= 1
        }
        return (1, L.leadMin, L.rowMin)
    }

    var body: some View {
        GeometryReader { geo in
            let avail = geo.size.height - L.chrome
            let s = entry.snapshot
            let now = entry.date
            let plan = Self.plan(count: min(maxStories, s.stories.count), space: avail, xl: xl)
            // "Always include" may take the last spot (see withPinned).
            let (shown, added) = withPinned(Array(s.stories.prefix(plan.n)), pinned: s.pinned)

            VStack(spacing: 0) {
                Link(destination: readURL) { Header(title: s.title) }
                    .padding(.top, L.top)

                if entry.state == .stories {
                    ForEach(Array(shown.enumerated()), id: \.element.id) { i, st in
                        Link(destination: storyURL(st.id)) {
                            StoryRow(story: st, image: st.imageFile.flatMap { entry.images[$0] }, isLogo: isLogoFile(st.imageFile), now: now,
                                     kind: i == 0 ? (xl ? .leadXL : .lead) : (xl ? .rowXL : .row),
                                     height: i == 0 ? plan.f : plan.r,
                                     picSize: i == 0 ? min(xl ? L.xlLeadPic : L.leadPic, plan.f - 2 * (xl ? L.xlInset : L.picInset))
                                                     : min(xl ? L.xlRowPic : L.rowPic, plan.r - 2 * (xl ? L.xlInset : L.picInset)))
                        }
                        .overlay(alignment: .top) { if i > 0 { Hairline() } }
                    }
                } else {
                    let m = messageLines(entry.state)
                    Message(line1: m.0, line2: m.1)
                }

                Spacer(minLength: L.footerGap)
                Footer(text: footerText(entry, plus: added))
                    .padding(.bottom, L.bottom)
            }
            .padding(.horizontal, L.side)
        }
        .widgetURL(readURL)
    }
}

// MARK: Medium: the lead story, nothing else

struct MediumView: View {
    let entry: SourceEntry
    var body: some View {
        GeometryReader { geo in
            let s = entry.snapshot
            let space = max(60, geo.size.height - L.mChrome)
            VStack(spacing: 0) {
                Link(destination: readURL) { Header(title: s.title, titleSize: 17, markSize: 11, height: L.mHeader) }
                    .padding(.top, L.mTop)
                if entry.state == .stories, let st = s.stories.first {
                    Link(destination: storyURL(st.id)) {
                        StoryRow(story: st, image: st.imageFile.flatMap { entry.images[$0] }, isLogo: isLogoFile(st.imageFile), now: entry.date,
                                 kind: .leadMedium, height: space, picSize: min(L.mPic, space - 6))
                    }
                } else {
                    let m = messageLines(entry.state)
                    Message(line1: m.0, line2: m.1, compact: true)
                }
                Spacer(minLength: 0)
                Footer(text: footerText(entry), size: 9.5, height: L.mFooter)
                    .padding(.bottom, L.mBottom)
            }
            .padding(.horizontal, L.side)
        }
        .widgetURL(readURL)
    }
}

// MARK: Small: the lead headline, as large as it fits

struct SmallView: View {
    let entry: SourceEntry

    private func headline(_ t: String, _ n: Int) -> some View {
        Text(t).font(.system(size: 16, weight: .semibold)).foregroundColor(.ink)
            .lineLimit(n).fixedSize(horizontal: false, vertical: true)
            .frame(maxWidth: .infinity, alignment: .topLeading)
    }

    private var updated: String {
        entry.state == .offlineNoCache ? "Not updated yet" : updatedText(entry.snapshot.fetchedAt, now: entry.date)
    }

    // Photo tile: the lead story's own photo, full-bleed, headline in white over a dark fade.
    private func photoBlock(_ st: Story, _ n: Int) -> some View {
        VStack(alignment: .leading, spacing: 3) {
            Meta(story: st, now: entry.date, onPhoto: true)
            Text(st.headline).font(.system(size: 16, weight: .semibold)).foregroundColor(.white)
                .lineLimit(n).fixedSize(horizontal: false, vertical: true)
            Text(updated).font(.system(size: 9)).foregroundColor(Color.white.opacity(0.72)).lineLimit(1)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func photoCard(_ st: Story, _ img: UIImage) -> some View {
        GeometryReader { geo in
            ZStack(alignment: .bottomLeading) {
                Image(uiImage: img).resizable().aspectRatio(contentMode: .fill)
                    .frame(width: geo.size.width, height: geo.size.height).clipped()
                LinearGradient(stops: [
                    .init(color: Color.black.opacity(0.40), location: 0),
                    .init(color: Color.black.opacity(0.0), location: 0.26),
                    .init(color: Color.black.opacity(0.30), location: 0.42),
                    .init(color: Color.black.opacity(0.88), location: 1)
                ], startPoint: .top, endPoint: .bottom)
                VStack(alignment: .leading, spacing: 4) {
                    Text(entry.snapshot.title).font(.system(size: 13, weight: .bold)).foregroundColor(.white).lineLimit(1)
                    ViewThatFits(in: .vertical) {
                        photoBlock(st, 6); photoBlock(st, 5); photoBlock(st, 4); photoBlock(st, 3); photoBlock(st, 2)
                    }
                    .frame(maxHeight: .infinity, alignment: .bottom)
                }
                .padding(L.sPad)
            }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("\(st.headline). \(st.outlet).")
        .widgetURL(storyURL(st.id))
    }

    private func textCard(_ lead: Story?) -> some View {
        let s = entry.snapshot
        return VStack(alignment: .leading, spacing: 4) {
            Text(s.title).font(.system(size: 13, weight: .bold)).foregroundColor(.signal).lineLimit(1)
            if let st = lead {
                Meta(story: st, now: entry.date)
                ViewThatFits(in: .vertical) {
                    headline(st.headline, 6); headline(st.headline, 5); headline(st.headline, 4)
                    headline(st.headline, 3); headline(st.headline, 2)
                }
                .frame(maxHeight: .infinity, alignment: .top)
                .accessibilityLabel("\(st.headline). \(st.outlet).")
            } else {
                let m = messageLines(entry.state)
                Message(line1: m.0, line2: m.1, compact: true)
            }
            Text(updated).font(.system(size: 9)).foregroundColor(.inkSoft).lineLimit(1)
        }
        .padding(L.sPad)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .widgetURL(lead.map { storyURL($0.id) } ?? readURL)
    }

    @ViewBuilder var body: some View {
        let lead = entry.state == .stories ? entry.snapshot.stories.first : nil
        if let st = lead, !isLogoFile(st.imageFile), let f = st.imageFile, let img = entry.images[f] {
            photoCard(st, img)
        } else {
            textCard(lead)
        }
    }
}

// MARK: Extra Large portrait (iOS 27 full-page size)
// Needs the iOS 27 SDK (Xcode 27 or later). The size is only offered on iOS 27 or later.
private func isXLPortrait(_ f: WidgetFamily) -> Bool {
    if #available(iOS 27.0, *) { return f == .systemExtraLargePortrait }
    return false
}

private func widgetFamilies() -> [WidgetFamily] {
    var f: [WidgetFamily] = [.systemSmall, .systemMedium, .systemLarge]
    if #available(iOS 27.0, *) { f.append(.systemExtraLargePortrait) }
    return f
}

// MARK: Entry view

struct EntryView: View {
    @Environment(\.widgetFamily) private var family
    let entry: SourceEntry
    var body: some View {
        Group {
            if isXLPortrait(family) {
                LargeView(entry: entry, maxStories: 4, xl: true)     // iOS 27 full-page size
            } else {
                switch family {
                case .systemSmall: SmallView(entry: entry)
                case .systemMedium: MediumView(entry: entry)
                default: LargeView(entry: entry)
                }
            }
        }
        .redacted(reason: entry.isPlaceholder ? .placeholder : [])
        .widgetBackground()
    }
}

private extension View {
    // White in light mode, ink in dark mode.
    @ViewBuilder func widgetBackground() -> some View {
        if #available(iOS 17.0, *) {
            self.containerBackground(for: .widget) { Color.surface }
        } else {
            self.background(Color.surface)
        }
    }
}

// MARK: - Widget

@main
struct SourceWidgetBundle: WidgetBundle {
    var body: some Widget { SourceTopStoriesWidget() }
}

extension WidgetConfiguration {
    // iOS 17 adds 16 pt of margin by default. Padding is set explicitly.
    func marginsOffIfAvailable() -> some WidgetConfiguration {
        if #available(iOSApplicationExtension 17.0, *) { return self.contentMarginsDisabled() }
        return self
    }
}

struct SourceTopStoriesWidget: Widget {
    // New kind (has an Edit Widget setting now): remove the old test widget and add this one.
    let kind = "SourceTopStories3"
    var body: some WidgetConfiguration {
        AppIntentConfiguration(kind: kind, intent: TopStoriesIntent.self, provider: Provider()) { entry in
            EntryView(entry: entry)
        }
        .configurationDisplayName("Top Stories")
        .description("The day's top stories, one per source. Tap a story to open it in the app.")
        .supportedFamilies(widgetFamilies())
        .marginsOffIfAvailable()
    }
}
