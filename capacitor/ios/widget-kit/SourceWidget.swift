// SOURCE! Top Stories widget, LARGE only. Built from scratch from spec v7 (Dec 20, 2026).
// SwiftUI, iOS 16+. Fetches the public list itself; no account, no shared storage.
// Layout: 14 header-top, 30 header, 144 featured, 81 row, 81 row, 17 footer, 14 bottom.
// Side padding 16. Whole rows only: a row that does not fit is dropped, never clipped.

import WidgetKit
import SwiftUI

private let endpoint = URL(string: "https://news-for-38-year-olds.onrender.com/api/widget/top?n=8")!

// MARK: - Layout constants (change here, nowhere else)

private enum L {
    static let side: CGFloat = 16
    static let top: CGFloat = 14
    static let bottom: CGFloat = 14
    static let header: CGFloat = 30
    static let featured: CGFloat = 144
    static let row: CGFloat = 81
    static let footer: CGFloat = 17
    static let featuredPic: CGFloat = 120
    static let rowPic: CGFloat = 68
    static let picRadius: CGFloat = 10
    static let picGap: CGFloat = 12
    static let featuredMin: CGFloat = 124   // 4-line headline + outlet line still fits
    static let rowMin: CGFloat = 72
    static let textVPad: CGFloat = 3        // text may use the row height minus this, top and bottom
    static var chrome: CGFloat { top + header + footer + bottom }
}

// MARK: - Look

private extension Color {
    static let ink = Color(red: 0.078, green: 0.086, blue: 0.106)      // #14161B
    static let inkSoft = Color(red: 0.333, green: 0.341, blue: 0.369)   // #55575E
    static let paper = Color(red: 0.953, green: 0.941, blue: 0.910)     // #F3F0E8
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
    static var dir: URL {
        let base = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0]
        let d = base.appendingPathComponent("top-stories-widget", isDirectory: true)
        try? FileManager.default.createDirectory(at: d, withIntermediateDirectories: true)
        return d
    }
    static var json: URL { dir.appendingPathComponent("last.json") }

    static func save(_ s: Snapshot, images: [String: Data]) {
        // Replace the old pictures with the new ones.
        if let old = try? FileManager.default.contentsOfDirectory(atPath: dir.path) {
            for f in old where f.hasSuffix(".jpg") { try? FileManager.default.removeItem(at: dir.appendingPathComponent(f)) }
        }
        for (name, data) in images { try? data.write(to: dir.appendingPathComponent(name)) }
        if let data = try? JSONEncoder().encode(s) { try? data.write(to: json) }
    }

    static func load() -> (Snapshot, [String: UIImage])? {
        guard let data = try? Data(contentsOf: json), let s = try? JSONDecoder().decode(Snapshot.self, from: data) else { return nil }
        var imgs: [String: UIImage] = [:]
        for st in s.stories {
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

private func fetchImageData(_ urlString: String?, timeout: TimeInterval = 10) async -> Data? {
    guard let t = urlString, let u = URL(string: t) else { return nil }
    var r = URLRequest(url: u)
    r.timeoutInterval = timeout
    guard let (d, resp) = try? await URLSession.shared.data(for: r),
          (resp as? HTTPURLResponse)?.statusCode == 200,
          UIImage(data: d) != nil else { return nil }
    return d
}

/// Returns a fresh snapshot (and its picture data), or nil if the list could not be fetched.
private func fetchFresh(timeout: TimeInterval = 15) async -> (Snapshot, [String: Data])? {
    do {
        var req = URLRequest(url: endpoint)
        req.timeoutInterval = timeout
        let (data, resp) = try await URLSession.shared.data(for: req)
        guard (resp as? HTTPURLResponse)?.statusCode == 200 else { return nil }
        let top = try JSONDecoder().decode(APITop.self, from: data)

        // One story per source: first three distinct outlets, in the server's order.
        var seen = Set<String>()
        let picks = top.stories.filter { seen.insert($0.outlet.lowercased()).inserted }.prefix(3)

        // Pictures are fetched side by side so a slow one does not hold up the others.
        let list = Array(picks)
        var fetched: [Int: Data] = [:]
        await withTaskGroup(of: (Int, Data?).self) { group in
            for (i, s) in list.enumerated() {
                group.addTask { (i, await fetchImageData(s.thumb, timeout: min(timeout, 10))) }
            }
            for await (i, d) in group { if let d = d { fetched[i] = d } }
        }
        var stories: [Story] = []
        var imgs: [String: Data] = [:]
        for (i, s) in list.enumerated() {
            // The server only sends a picture it trusts (it rejects logos, icons, Google News art).
            var file: String? = nil
            if let d = fetched[i] { file = "p\(i).jpg"; imgs["p\(i).jpg"] = d }
            stories.append(Story(id: s.group_id ?? s.id, headline: s.headline, outlet: s.outlet,
                                 published: parseDate(s.date), others: max(0, s.other_sources ?? 0), imageFile: file))
        }
        let fb = top.fallback ?? false
        let title = clean(fb ? top.labels?.fallback_title : top.labels?.title, bundledTitle)
        let rule = clean(fb ? top.labels?.fallback_sub : top.labels?.normal, bundledRule)
        return (Snapshot(fetchedAt: Date(), title: title, rule: rule, stories: stories), imgs)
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
        Story(id: "s1", headline: "The story the most sources cover goes first, with a bigger picture",
              outlet: "The lead outlet", published: now.addingTimeInterval(-33 * 60), others: 4, imageFile: "s1"),
        Story(id: "s2", headline: "Each story appears once, from one source, with a count of the others covering it",
              outlet: "Next outlet", published: now.addingTimeInterval(-2 * 3600), others: 3, imageFile: "s2"),
        Story(id: "s3", headline: "Tap any story to open it in the app, newest coverage first",
              outlet: "Third outlet", published: now.addingTimeInterval(-5 * 3600), others: 2, imageFile: "s3"),
    ]
    let snap = Snapshot(fetchedAt: now, title: bundledTitle, rule: bundledRule, stories: stories)
    return SourceEntry(date: now, snapshot: snap, images: ["s1": inkTile(0), "s2": inkTile(1), "s3": inkTile(2)],
                       state: .stories, isPlaceholder: placeholder)
}

// MARK: - Provider

struct Provider: TimelineProvider {
    func placeholder(in context: Context) -> SourceEntry { sampleEntry(placeholder: true) }

    func getSnapshot(in context: Context, completion: @escaping (SourceEntry) -> Void) {
        if context.isPreview {
            // Add Widget gallery: show what the widget really shows today. Short timeout, then the last
            // saved list, and only then the bundled sample.
            Task {
                let now = Date()
                if let (fresh, data) = await fetchFresh(timeout: 3), !fresh.stories.isEmpty {
                    completion(SourceEntry(date: now, snapshot: fresh, images: uiImages(data), state: .stories))
                } else if let (cached, imgs) = Store.load(), !cached.stories.isEmpty {
                    completion(SourceEntry(date: now, snapshot: cached, images: imgs, state: .stories))
                } else {
                    completion(sampleEntry())
                }
            }
            return
        }
        Task { completion(await makeEntries(at: Date()).first ?? sampleEntry()) }
    }

    func getTimeline(in context: Context, completion: @escaping (Timeline<SourceEntry>) -> Void) {
        Task {
            let now = Date()
            let entries = await makeEntries(at: now)
            // Reload in 30 minutes when it worked, sooner when offline with nothing to show.
            let failed = entries.first?.state == .offlineNoCache
            completion(Timeline(entries: entries, policy: .after(now.addingTimeInterval(failed ? 10 * 60 : 30 * 60))))
        }
    }

    /// Several entries 10 minutes apart so the ages ("33m") stay right between fetches.
    private func makeEntries(at now: Date) async -> [SourceEntry] {
        var snap: Snapshot
        var images: [String: UIImage]
        var state: EntryState = .stories

        if let (fresh, data) = await fetchFresh() {
            Store.save(fresh, images: data)
            snap = fresh
            images = uiImages(data)
        } else if let (cached, imgs) = Store.load() {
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

private struct Meta: View {
    let story: Story
    let now: Date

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
                .foregroundColor(.ink)
                .lineLimit(1)
            if !rest.isEmpty {
                Text(rest)
                    .font(.system(size: 12, weight: .regular))
                    .foregroundColor(.inkSoft)
                    .lineLimit(1)
                    .fixedSize()
            }
        }
    }
}

private struct Pic: View {
    let image: UIImage
    let size: CGFloat
    var body: some View {
        Image(uiImage: image)
            .resizable()
            .aspectRatio(contentMode: .fill)
            .frame(width: size, height: size)
            .clipShape(RoundedRectangle(cornerRadius: L.picRadius, style: .continuous))
    }
}

private struct StoryRow: View {
    let story: Story
    let image: UIImage?
    let now: Date
    let featured: Bool
    let height: CGFloat
    let picSize: CGFloat
    private var fontSize: CGFloat { featured ? 22 : 16 }

    // Headline limited to n lines, text block measured at its natural height.
    private func block(_ n: Int) -> some View {
        VStack(alignment: .leading, spacing: 3) {
            Meta(story: story, now: now)
            Text(story.headline)
                .font(.system(size: fontSize, weight: .medium))
                .foregroundColor(.ink)
                .lineLimit(n)
                .fixedSize(horizontal: false, vertical: true)
        }
        .frame(maxWidth: .infinity, alignment: .topLeading)
    }

    // Try the most lines first; fall to fewer so the row is never clipped.
    @ViewBuilder private var fitted: some View {
        if featured {
            ViewThatFits(in: .vertical) { block(5); block(4); block(3); block(2) }
        } else {
            ViewThatFits(in: .vertical) { block(3); block(2) }
        }
    }

    private var text: some View {
        fitted
            .padding(.vertical, L.textVPad)
            .frame(maxHeight: .infinity, alignment: .top)
    }

    var body: some View {
        HStack(alignment: .center, spacing: L.picGap) {
            text
            if let img = image { Pic(image: img, size: picSize) }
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
    var body: some View {
        HStack(alignment: .center) {
            Text(title)
                .font(.system(size: 24, weight: .bold))
                .foregroundColor(.signal)       // large bold only: orange is 3.1:1 on paper
                .lineLimit(1)
                .minimumScaleFactor(0.9)
            Spacer(minLength: 8)
            (Text("SOURCE").font(.system(size: 12, weight: .semibold)).foregroundColor(.ink)
             + Text("!").font(.system(size: 12, weight: .semibold)).foregroundColor(.signal))
                .accessibilityLabel("SOURCE!")
        }
        .frame(height: L.header)
    }
}

private struct Footer: View {
    let text: String
    var body: some View {
        Text(text)
            .font(.system(size: 10))
            .foregroundColor(.inkSoft)
            .lineLimit(1)
            .minimumScaleFactor(0.85)
            .frame(height: L.footer, alignment: .center)
            .frame(maxWidth: .infinity, alignment: .leading)
    }
}

private struct Message: View {
    let line1: String
    let line2: String
    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(line1).font(.system(size: 17, weight: .semibold)).foregroundColor(.ink)
            Text(line2).font(.system(size: 13)).foregroundColor(.inkSoft)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .padding(.top, 14)
    }
}

struct LargeView: View {
    let entry: SourceEntry

    var body: some View {
        GeometryReader { geo in
            let avail = geo.size.height - L.chrome
            let s = entry.snapshot
            let now = entry.date
            // Plan the heights to the real widget size. Shrink the featured row first (down to featuredMin),
            // then the other rows (down to rowMin). Drop a row only if even that does not fit. Never clip.
            let plan = Self.plan(count: min(3, s.stories.count), space: avail)
            let shown = Array(s.stories.prefix(plan.n))

            VStack(spacing: 0) {
                Link(destination: readURL) { Header(title: s.title) }
                    .padding(.top, L.top)

                if entry.state == .stories {
                    ForEach(Array(shown.enumerated()), id: \.element.id) { i, st in
                        Link(destination: storyURL(st.id)) {
                            StoryRow(story: st, image: st.imageFile.flatMap { entry.images[$0] }, now: now, featured: i == 0,
                                     height: i == 0 ? plan.f : plan.r,
                                     picSize: i == 0 ? min(L.featuredPic, plan.f - 8) : min(L.rowPic, plan.r - 8))
                        }
                        .overlay(alignment: .top) { Hairline() }
                    }
                } else if entry.state == .empty {
                    Message(line1: "No top stories yet.", line2: "Open SOURCE! to choose sources.")
                } else {
                    Message(line1: "Can't reach SOURCE! right now.", line2: "Open SOURCE! to try again.")
                }

                Spacer(minLength: 0)
                Footer(text: footerText(s, now: now))
                    .padding(.bottom, L.bottom)
            }
            .padding(.horizontal, L.side)
        }
        .redacted(reason: entry.isPlaceholder ? .placeholder : [])
        .widgetBackground()
        .widgetURL(readURL)
    }

    static func plan(count: Int, space: CGFloat) -> (n: Int, f: CGFloat, r: CGFloat) {
        var n = max(1, count)
        while n >= 1 {
            if n == 1 {
                if space >= L.featuredMin { return (1, min(L.featured, space), L.row) }
            } else {
                let rows = CGFloat(n - 1)
                let f = min(L.featured, space - rows * L.row)
                if f >= L.featuredMin { return (n, f, L.row) }
                let r = (space - L.featuredMin) / rows
                if r >= L.rowMin { return (n, L.featuredMin, min(L.row, r)) }
            }
            n -= 1
        }
        return (1, L.featuredMin, L.row)
    }

    private func footerText(_ s: Snapshot, now: Date) -> String {
        if entry.state == .offlineNoCache { return "Not updated yet" }
        return "\(s.rule) \u{00B7} \(updatedText(s.fetchedAt, now: now))"
    }
}

private extension View {
    // Paper in light and dark (dark mode is not designed yet; see spec section 9).
    @ViewBuilder func widgetBackground() -> some View {
        if #available(iOS 17.0, *) {
            self.containerBackground(for: .widget) { Color.paper }
        } else {
            self.background(Color.paper)
        }
    }
}

// MARK: - Widget

@main
struct SourceWidgetBundle: WidgetBundle {
    var body: some Widget { SourceTopStoriesWidget() }
}

extension WidgetConfiguration {
    // iOS 17 adds 16 pt of margin by default. The spec sets padding explicitly.
    func marginsOffIfAvailable() -> some WidgetConfiguration {
        if #available(iOSApplicationExtension 17.0, *) { return self.contentMarginsDisabled() }
        return self
    }
}

struct SourceTopStoriesWidget: Widget {
    // New kind so an old widget on a test phone does not collide with this one.
    let kind = "SourceTopStoriesLarge"
    var body: some WidgetConfiguration {
        StaticConfiguration(kind: kind, provider: Provider()) { entry in
            LargeView(entry: entry)
        }
        .configurationDisplayName("Top Stories")
        .description("The day's top stories, one per source. Tap a story to open it in the app.")
        .supportedFamilies([.systemLarge])
        .marginsOffIfAvailable()
    }
}
