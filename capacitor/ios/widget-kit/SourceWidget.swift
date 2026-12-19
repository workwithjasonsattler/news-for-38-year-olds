// SOURCE! Top Stories widget (SwiftUI, iOS 16+).
// Fetches https://news-for-38-year-olds.onrender.com/api/widget/top itself, so it is fresh
// every morning without the app being opened. No sign-in, no shared storage, no counts.
// Taps open the app through the source:// scheme the app registers in Info.plist.

import WidgetKit
import SwiftUI

private let endpoint = URL(string: "https://news-for-38-year-olds.onrender.com/api/widget/top?n=8")!

// MARK: - Data

struct APIStory: Decodable {
    let id: String
    let headline: String
    let outlet: String
    let date: String?
    let thumb: String?
    let hero: String?   // wide picture, used for the lead story
    let group_id: String?      // lead item id; the app opens Full coverage by story id
    let other_sources: Int?    // how many other outlets cover this story
}
struct APILabels: Decodable {
    let title: String
    let normal: String
    let fallback_title: String
    let fallback_sub: String
    let empty: String
}
struct APITop: Decodable {
    let fallback: Bool
    let labels: APILabels
    let stories: [APIStory]
}

struct StoryItem: Identifiable {
    let id: String
    let headline: String
    let outlet: String
    let date: Date?
    let image: UIImage?   // fixed square thumbnail, nil when missing or not a photo
    let others: Int       // other outlets covering this story
}

struct SourceEntry: TimelineEntry {
    let date: Date          // when the widget last fetched, shown as "Updated"
    let title: String
    let subtitle: String
    let empty: String
    let stories: [StoryItem]
}

private func parseDate(_ s: String?) -> Date? {
    guard let s = s else { return nil }
    let f = ISO8601DateFormatter()
    f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    if let d = f.date(from: s) { return d }
    f.formatOptions = [.withInternetDateTime]
    return f.date(from: s)
}

private func fetchImage(_ urlString: String?) async -> UIImage? {
    guard let t = urlString, let u = URL(string: t) else { return nil }
    var r = URLRequest(url: u)
    r.timeoutInterval = 10
    guard let (d, _) = try? await URLSession.shared.data(for: r) else { return nil }
    return UIImage(data: d)
}

private func fetchEntry() async -> SourceEntry? {
    do {
        var req = URLRequest(url: endpoint)
        req.timeoutInterval = 15
        let (data, _) = try await URLSession.shared.data(for: req)
        let top = try JSONDecoder().decode(APITop.self, from: data)
        var items: [StoryItem] = []
        // One story per source: take stories in Top Stories order and skip any whose
        // source is already on the widget, until there are four (extra-large shows four).
        var seen = Set<String>()
        let picks = top.stories.filter { seen.insert($0.outlet.lowercased()).inserted }.prefix(4)
        for (i, s) in picks.enumerated() {
            // The server decides if a story gets a picture (it rejects logos, app icons,
            // tiny or banner images). A missing picture means the row has none: no logo,
            // no tile, no placeholder.
            _ = i
            let img = await fetchImage(s.thumb)
            items.append(StoryItem(id: s.group_id ?? s.id, headline: s.headline, outlet: s.outlet, date: parseDate(s.date), image: img, others: s.other_sources ?? 0))
        }
        return SourceEntry(
            date: Date(),
            title: top.fallback ? top.labels.fallback_title : top.labels.title,
            subtitle: top.fallback ? top.labels.fallback_sub : top.labels.normal,
            empty: top.labels.empty,
            stories: items)
    } catch {
        return nil
    }
}

// Abstract sample art for the widget gallery: a soft gradient with a simple horizon and sun.
private func sampleArt(_ i: Int) -> UIImage {
    let palettes: [(UIColor, UIColor)] = [
        (UIColor(red: 0.80, green: 0.77, blue: 0.67, alpha: 1), UIColor(red: 0.62, green: 0.58, blue: 0.47, alpha: 1)),
        (UIColor(red: 0.72, green: 0.78, blue: 0.82, alpha: 1), UIColor(red: 0.50, green: 0.60, blue: 0.67, alpha: 1)),
        (UIColor(red: 0.82, green: 0.74, blue: 0.68, alpha: 1), UIColor(red: 0.66, green: 0.52, blue: 0.45, alpha: 1)),
        (UIColor(red: 0.73, green: 0.78, blue: 0.69, alpha: 1), UIColor(red: 0.52, green: 0.62, blue: 0.48, alpha: 1)),
    ]
    let pal = palettes[i % palettes.count]
    let size = CGSize(width: 240, height: 240)
    return UIGraphicsImageRenderer(size: size).image { ctx in
        let c = ctx.cgContext
        let colors = [pal.0.cgColor, pal.1.cgColor] as CFArray
        if let g = CGGradient(colorsSpace: CGColorSpaceCreateDeviceRGB(), colors: colors, locations: [0, 1]) {
            c.drawLinearGradient(g, start: .zero, end: CGPoint(x: size.width, y: size.height), options: [])
        }
        UIColor.white.withAlphaComponent(0.35).setFill()
        c.fillEllipse(in: CGRect(x: 138 - CGFloat(i) * 14, y: 52, width: 54, height: 54))
        pal.1.withAlphaComponent(0.85).setFill()
        c.fill(CGRect(x: 0, y: 160 + CGFloat(i % 2) * 14, width: size.width, height: 100))
    }
}

// MARK: - Provider

struct Provider: TimelineProvider {
    // Gallery and placeholder preview. Plainly sample text, and art drawn in code (our own,
    // no publisher photos, nothing to import into Xcode).
    private let sample = SourceEntry(
        date: Date(), title: "Top Stories", subtitle: "Most covered today, one per source", empty: "",
        stories: [
            StoryItem(id: "s1", headline: "Sample headline: city council votes to reopen the closed library branch after a two-year push by residents and a last-minute budget fix", outlet: "Example Gazette", date: Date().addingTimeInterval(-3600), image: sampleArt(0), others: 16),
            StoryItem(id: "s2", headline: "Sample headline: state regulators approve a new rule on rural clinic funding, and clinics in three counties say they can keep their doors open", outlet: "Sample Public Radio", date: Date().addingTimeInterval(-18000), image: sampleArt(1), others: 5),
            StoryItem(id: "s3", headline: "Sample headline: school board delays a vote on the new calendar as parents and teachers ask for more time to review the plan", outlet: "Example Tribune", date: Date().addingTimeInterval(-14400), image: sampleArt(2), others: 3),
            StoryItem(id: "s4", headline: "Sample headline: a small county newsroom adds a second reporter", outlet: "Sample Weekly", date: Date().addingTimeInterval(-7200), image: sampleArt(3), others: 2),
        ])

    func placeholder(in context: Context) -> SourceEntry { sample }

    func getSnapshot(in context: Context, completion: @escaping (SourceEntry) -> Void) {
        if context.isPreview { completion(sample); return }
        Task { completion(await fetchEntry() ?? sample) }
    }

    func getTimeline(in context: Context, completion: @escaping (Timeline<SourceEntry>) -> Void) {
        Task {
            let next = Date().addingTimeInterval(30 * 60)
            if let entry = await fetchEntry() {
                completion(Timeline(entries: [entry], policy: .after(next)))
            } else {
                // Keep it quiet when offline: try again sooner.
                let empty = SourceEntry(date: Date(), title: "Top Stories", subtitle: "", empty: "Can't reach SOURCE! right now.", stories: [])
                completion(Timeline(entries: [empty], policy: .after(Date().addingTimeInterval(10 * 60))))
            }
        }
    }
}

// MARK: - Look

private extension Color {
    static let ink = Color(red: 0.078, green: 0.086, blue: 0.106)        // #14161B
    static let inkSoft = Color(red: 0.333, green: 0.341, blue: 0.369)     // #55575E
    static let paper = Color(red: 0.953, green: 0.941, blue: 0.910)       // #F3F0E8
    static let signal = Color(red: 1.0, green: 0.243, blue: 0.114)        // #FF3E1D
    // The widget keeps its paper background and ink text in light and dark mode.
    static let bg = Color.paper
    static let fg = Color.ink
}

private extension View {
    @ViewBuilder func sourceBackground() -> some View {
        if #available(iOS 17.0, *) {
            self.containerBackground(for: .widget) { Color.bg }
        } else {
            self.padding().background(Color.bg)
        }
    }
}

struct Wordmark: View {
    var size: CGFloat = 13
    var onDark: Bool = false
    var body: some View {
        (Text("SOURCE").fontWeight(.heavy) + Text("!").fontWeight(.heavy).foregroundColor(.signal))
            .font(.system(size: size))
            .foregroundColor(onDark ? Color.white : Color.fg)
    }
}

// Shortest possible age: 52m, 3h, 1d. No "ago", no "min.".
private func shortAge(_ d: Date?, now: Date) -> String? {
    guard let d = d else { return nil }
    let secs = max(0, now.timeIntervalSince(d))
    if secs < 3600 { return "\(max(1, Int(secs / 60)))m" }
    if secs < 86400 { return "\(Int(secs / 3600))h" }
    return "\(Int(secs / 86400))d"
}

// For VoiceOver: "52 minutes ago".
private func spokenAge(_ d: Date?, now: Date) -> String {
    guard let d = d else { return "" }
    let secs = max(0, now.timeIntervalSince(d))
    if secs < 3600 { let n = max(1, Int(secs / 60)); return "\(n) minute\(n == 1 ? "" : "s") ago" }
    if secs < 86400 { let n = Int(secs / 3600); return "\(n) hour\(n == 1 ? "" : "s") ago" }
    let n = Int(secs / 86400); return "\(n) day\(n == 1 ? "" : "s") ago"
}

// MARK: - Sizes (from the comps; the comps win over any number in the spec)

struct Metrics {
    let rows: Int            // most stories this size shows
    let title: CGFloat       // "Top Stories" in orange
    let mark: CGFloat        // SOURCE! at the right
    let headline: CGFloat    // medium weight, never bold, never shrunk
    let meta: CGFloat        // outlet line
    let thumb: CGFloat       // square picture, 0 = none on this size
    let rowPad: CGFloat      // space above and below each row
    let footer: CGFloat
    let twoLineFooter: Bool
    let dividers: Bool
    // The system adds about 16 pt of margin. The comps are tighter, so pull in by these amounts.
    let pullTop: CGFloat
    let pullBottom: CGFloat
    let pullSide: CGFloat

    static let extraLarge = Metrics(rows: 4, title: 30, mark: 13, headline: 18, meta: 12, thumb: 100, rowPad: 10, footer: 11, twoLineFooter: false, dividers: true, pullTop: 2, pullBottom: 4, pullSide: 0)
    static let large      = Metrics(rows: 2, title: 26, mark: 13, headline: 18, meta: 12, thumb: 96,  rowPad: 10, footer: 11, twoLineFooter: false, dividers: true, pullTop: 4, pullBottom: 6, pullSide: 0)
    static let medium     = Metrics(rows: 1, title: 14, mark: 11, headline: 17, meta: 12, thumb: 76,  rowPad: 3,  footer: 10, twoLineFooter: false, dividers: true, pullTop: 6, pullBottom: 8, pullSide: 0)
    static let small      = Metrics(rows: 1, title: 14, mark: 10, headline: 14, meta: 11, thumb: 0,   rowPad: 0,  footer: 10, twoLineFooter: true,  dividers: false, pullTop: 4, pullBottom: 6, pullSide: 4)
}

// Metadata line: "Outlet · +N · 52m". Truncation order: drop "+N" first, then cut the
// outlet name with an ellipsis. The time is never cut.
struct SourceLine: View {
    let item: StoryItem
    let now: Date
    let size: CGFloat
    private var age: String? { shortAge(item.date, now: now) }
    var body: some View {
        ViewThatFits(in: .horizontal) {
            line(showOthers: true, cutName: false)
            line(showOthers: false, cutName: false)
            line(showOthers: false, cutName: true)
        }
        .font(.system(size: size))
        .foregroundColor(Color.inkSoft)
    }
    @ViewBuilder
    private func line(showOthers: Bool, cutName: Bool) -> some View {
        HStack(spacing: 4) {
            if cutName {
                Text(item.outlet).lineLimit(1).truncationMode(.tail)
            } else {
                Text(item.outlet).lineLimit(1).fixedSize(horizontal: true, vertical: false)
            }
            if showOthers && item.others > 0 {
                Text("·").fixedSize()
                Text("+\(item.others)").lineLimit(1).fixedSize()
            }
            if let a = age {
                Text("·").fixedSize()
                Text(a).lineLimit(1).fixedSize().layoutPriority(2)
            }
        }
    }
}

// A real picture only. No picture means nothing is drawn: no tile, no logo, no letter,
// and the headline runs the full width of the row.
struct Thumb: View {
    let item: StoryItem
    let size: CGFloat
    var body: some View {
        if size > 0, let img = item.image {
            Image(uiImage: img).resizable().scaledToFill()
                .frame(width: size, height: size)
                .clipShape(RoundedRectangle(cornerRadius: 12))
                .accessibilityHidden(true)
        }
    }
}

// "Top Stories" in orange (large text only), small SOURCE! mark with the orange ! at right.
struct Header: View {
    let title: String
    let m: Metrics
    var body: some View {
        HStack(alignment: .firstTextBaseline) {
            Text(title)
                .font(.system(size: m.title, weight: .semibold))
                .foregroundColor(.signal)
                .lineLimit(1)
            Spacer(minLength: 8)
            Wordmark(size: m.mark)
        }
        .padding(.bottom, m.title >= 26 ? 8 : 2)
    }
}

// One footer line, secondary ink, never wraps. If the rule does not fit it shortens to
// "Most covered today, one per source · Updated 1:52 PM". Small uses two short lines.
struct Footer: View {
    let entry: SourceEntry
    let m: Metrics
    var body: some View {
        Group {
            if m.twoLineFooter {
                VStack(alignment: .leading, spacing: 0) {
                    Text("Most covered today").lineLimit(1)
                    HStack(spacing: 3) { Text("Updated"); Text(entry.date, style: .time) }.lineLimit(1)
                }
            } else {
                ViewThatFits(in: .horizontal) {
                    HStack(spacing: 3) {
                        Text(entry.subtitle.isEmpty ? entry.title : entry.subtitle).lineLimit(1).fixedSize()
                        Text("·"); Text("Updated"); Text(entry.date, style: .time)
                    }
                    HStack(spacing: 3) {
                        Text("Most covered today, one per source").lineLimit(1).fixedSize()
                        Text("·"); Text("Updated"); Text(entry.date, style: .time)
                    }
                }
                .lineLimit(1)
            }
        }
        .font(.system(size: m.footer))
        .foregroundColor(Color.inkSoft)
    }
}

private func storyURL(_ s: StoryItem) -> URL {
    URL(string: "source://story?id=\(s.id)") ?? URL(string: "source://read?top=1")!
}

// One story row: outlet line over a medium-weight headline, picture on the right only
// when there is a real one. VoiceOver reads the whole row as one item.
struct StoryRow: View {
    let item: StoryItem
    let now: Date
    let m: Metrics
    let lines: Int
    private var label: String {
        var parts = [item.outlet]
        if item.others > 0 { parts.append("plus \(item.others) source\(item.others == 1 ? "" : "s")") }
        let age = spokenAge(item.date, now: now)
        if !age.isEmpty { parts.append(age) }
        return parts.joined(separator: ", ") + ". " + item.headline
    }
    var body: some View {
        Link(destination: storyURL(item)) {
            HStack(alignment: .top, spacing: 12) {
                VStack(alignment: .leading, spacing: 2) {
                    SourceLine(item: item, now: now, size: m.meta)
                    Text(item.headline)
                        .font(.system(size: m.headline, weight: .medium))
                        .foregroundColor(.ink)
                        .lineLimit(lines)
                        .multilineTextAlignment(.leading)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                Thumb(item: item, size: m.thumb)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(label)
    }
}

// One layout for every size. It offers several versions (most rows at 4 lines first, then
// fewer rows, then fewer lines) and SwiftUI uses the first that fits, so a row is never
// cut off: it shows fewer rows instead.
struct WidgetBody: View {
    let entry: SourceEntry
    let m: Metrics

    @ViewBuilder
    private func version(rows: Int, lines: Int) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            Header(title: entry.title, m: m)
            if entry.stories.isEmpty {
                Text(entry.empty).font(.system(size: 13)).foregroundColor(Color.inkSoft)
            } else {
                ForEach(Array(entry.stories.prefix(rows).enumerated()), id: \.element.id) { pair in
                    if m.dividers { Rectangle().fill(Color.ink.opacity(0.2)).frame(height: 0.5) }
                    StoryRow(item: pair.element, now: entry.date, m: m, lines: lines)
                        .padding(.vertical, m.rowPad)
                }
            }
            Spacer(minLength: 0)
            Footer(entry: entry, m: m).padding(.top, 4)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
    }

    var body: some View {
        // Each size lists its versions explicitly (no `if` inside ViewThatFits, which would
        // make SwiftUI treat them as one child).
        Group {
            switch m.rows {
            case 4:
                ViewThatFits(in: .vertical) {
                    version(rows: 4, lines: 4)
                    version(rows: 3, lines: 4)
                    version(rows: 2, lines: 4)
                    version(rows: 1, lines: 4)
                    version(rows: 1, lines: 3)
                    version(rows: 1, lines: 2)
                }
            case 2:
                ViewThatFits(in: .vertical) {
                    version(rows: 2, lines: 4)
                    version(rows: 1, lines: 4)
                    version(rows: 1, lines: 3)
                    version(rows: 1, lines: 2)
                }
            default:
                ViewThatFits(in: .vertical) {
                    version(rows: 1, lines: 4)
                    version(rows: 1, lines: 3)
                    version(rows: 1, lines: 2)
                }
            }
        }
        .padding(EdgeInsets(top: -m.pullTop, leading: -m.pullSide, bottom: -m.pullBottom, trailing: -m.pullSide))
        .widgetURL(URL(string: "source://read?top=1"))
        .sourceBackground()
    }
}

struct SourceWidgetView: View {
    @Environment(\.widgetFamily) private var family
    let entry: SourceEntry
    var body: some View {
        switch family {
        case .systemSmall: WidgetBody(entry: entry, m: .small)
        case .systemMedium: WidgetBody(entry: entry, m: .medium)
        case .systemLarge: WidgetBody(entry: entry, m: .large)
        default:
            // Extra-large needs the Xcode 27 SDK. It is behind the XL27 build flag so the
            // widget still builds on older Xcode. Older phones keep small, medium and large.
            #if XL27
            if #available(iOS 27.0, *), family == .systemExtraLargePortrait {
                WidgetBody(entry: entry, m: .extraLarge)
            } else {
                WidgetBody(entry: entry, m: .medium)
            }
            #else
            WidgetBody(entry: entry, m: .medium)
            #endif
        }
    }
}

// MARK: - Widget

@main
struct SourceWidgetBundle: WidgetBundle {
    var body: some Widget { SourceTopWidget() }
}

// Small, medium, large everywhere; extra-large on iOS 27+. No Lock Screen sizes.
private func widgetFamilies() -> [WidgetFamily] {
    var f: [WidgetFamily] = [.systemSmall, .systemMedium, .systemLarge]
    #if XL27
    if #available(iOS 27.0, *) { f.append(.systemExtraLargePortrait) }
    #endif
    return f
}

struct SourceTopWidget: Widget {
    let kind = "SourceTopWidget"
    var body: some WidgetConfiguration {
        StaticConfiguration(kind: kind, provider: Provider()) { entry in
            SourceWidgetView(entry: entry)
        }
        .configurationDisplayName("Top Stories")
        .description("The day's top stories, one per source. Tap a story to open it in the app.")
        .supportedFamilies(widgetFamilies())
    }
}
