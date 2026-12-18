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
    let logo: String?   // outlet logo, used only when a story has no photo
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
    let logo: UIImage?    // outlet logo, only fetched when there is no photo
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
            // Every story uses the same square thumbnail. The server returns 404 for
            // anything that is not a photo (document scans). With no photo we use the
            // outlet's logo if one is on file; with neither, the row has no picture.
            _ = i
            let img = await fetchImage(s.thumb)
            let logo: UIImage? = img == nil ? await fetchImage(s.logo) : nil
            items.append(StoryItem(id: s.group_id ?? s.id, headline: s.headline, outlet: s.outlet, date: parseDate(s.date), image: img, logo: logo, others: s.other_sources ?? 0))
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
            StoryItem(id: "s1", headline: "Sample headline: city council votes to reopen the closed library branch after a two-year push by residents", outlet: "Example Gazette", date: Date().addingTimeInterval(-3600), image: sampleArt(0), logo: nil, others: 16),
            StoryItem(id: "s2", headline: "Sample headline: state regulators approve a new rule on rural clinic funding", outlet: "Sample Public Radio", date: Date().addingTimeInterval(-18000), image: sampleArt(1), logo: nil, others: 5),
            StoryItem(id: "s3", headline: "Sample headline: school board delays a vote on the new calendar as parents and teachers ask for more time", outlet: "Example Tribune", date: Date().addingTimeInterval(-14400), image: sampleArt(2), logo: nil, others: 3),
            StoryItem(id: "s4", headline: "Sample headline: a small county newsroom adds a second reporter", outlet: "Sample Weekly", date: Date().addingTimeInterval(-7200), image: sampleArt(3), logo: nil, others: 2),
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
    static let ink = Color(red: 0.078, green: 0.086, blue: 0.106)
    static let paper = Color(red: 0.953, green: 0.941, blue: 0.910)
    static let signal = Color(red: 1.0, green: 0.243, blue: 0.114)
    static let bg = Color(UIColor { $0.userInterfaceStyle == .dark
        ? UIColor(red: 0.078, green: 0.086, blue: 0.106, alpha: 1)
        : UIColor(red: 0.953, green: 0.941, blue: 0.910, alpha: 1) })
    static let fg = Color(UIColor { $0.userInterfaceStyle == .dark
        ? UIColor(red: 0.953, green: 0.941, blue: 0.910, alpha: 1)
        : UIColor(red: 0.078, green: 0.086, blue: 0.106, alpha: 1) })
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

// Shortest possible age: 27m, 2h, 1d. No "ago", no "min.".
private func shortAge(_ d: Date?, now: Date) -> String? {
    guard let d = d else { return nil }
    let secs = max(0, now.timeIntervalSince(d))
    if secs < 3600 { return "\(max(1, Int(secs / 60)))m" }
    if secs < 86400 { return "\(Int(secs / 3600))h" }
    return "\(Int(secs / 86400))d"
}

// Metadata line: "Outlet · +N · 27m". Truncation order: drop "+N" first, then cut the
// outlet name with an ellipsis. The time is never cut.
struct SourceLine: View {
    let item: StoryItem
    let now: Date
    private var age: String? { shortAge(item.date, now: now) }
    var body: some View {
        ViewThatFits(in: .horizontal) {
            line(showOthers: true, cutName: false)
            line(showOthers: false, cutName: false)
            line(showOthers: false, cutName: true)
        }
        .font(.system(size: 12))
        .foregroundColor(Color.fg.opacity(0.6))
    }
    @ViewBuilder
    private func line(showOthers: Bool, cutName: Bool) -> some View {
        HStack(spacing: 4) {
            if cutName {
                Text(item.outlet).fontWeight(.bold).lineLimit(1).truncationMode(.tail)
            } else {
                Text(item.outlet).fontWeight(.bold).lineLimit(1).fixedSize(horizontal: true, vertical: false)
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

// A real photo fills the square. With no photo, the outlet's logo sits centered with
// padding on a paper tile (never stretched). With neither, nothing is drawn: no letter
// tile, no placeholder, and the headline runs the full width of the row.
struct Thumb: View {
    let item: StoryItem
    let size: CGFloat
    var radius: CGFloat = 12
    var body: some View {
        if let img = item.image {
            Image(uiImage: img).resizable().scaledToFill()
                .frame(width: size, height: size)
                .clipShape(RoundedRectangle(cornerRadius: radius))
        } else if let logo = item.logo {
            ZStack {
                Color.paper
                Image(uiImage: logo).resizable().scaledToFit()
                    .frame(width: size * 0.62, height: size * 0.62)
            }
            .frame(width: size, height: size)
            .clipShape(RoundedRectangle(cornerRadius: radius))
            .overlay(RoundedRectangle(cornerRadius: radius).stroke(Color.ink.opacity(0.12), lineWidth: 0.5))
        }
    }
}

// "Top Stories" large in SOURCE! orange on the left (orange only because it is large text),
// small ink SOURCE! mark on the right.
struct Header: View {
    let size: CGFloat
    var body: some View {
        HStack(alignment: .firstTextBaseline) {
            Text("Top Stories")
                .font(.system(size: size, weight: .semibold))
                .foregroundColor(.signal)
            Spacer(minLength: 8)
            Wordmark(size: size >= 28 ? 13 : 11)
        }
    }
}

// One footer line, 11 pt, never wraps. If the full rule does not fit it shortens to
// "Most covered today, one per source · Updated 3:12 PM" and cuts nothing else.
struct Footer: View {
    let entry: SourceEntry
    var body: some View {
        ViewThatFits(in: .horizontal) {
            HStack(spacing: 3) {
                Text(entry.subtitle.isEmpty ? entry.title : entry.subtitle).lineLimit(1).fixedSize()
                Text("·")
                Text("Updated")
                Text(entry.date, style: .time)
            }
            HStack(spacing: 3) {
                Text("Most covered today, one per source").lineLimit(1).fixedSize()
                Text("·")
                Text("Updated")
                Text(entry.date, style: .time)
            }
        }
        .font(.system(size: 11))
        .foregroundColor(Color.fg.opacity(0.55))
        .lineLimit(1)
    }
}

private func storyURL(_ s: StoryItem) -> URL {
    URL(string: "source://story?id=\(s.id)") ?? URL(string: "source://read?top=1")!
}

// One story row: metadata line over a medium-weight headline (not bold, no shrinking),
// with a fixed square thumbnail on the right only when there is a real image or logo.
struct StoryRow: View {
    let item: StoryItem
    let now: Date
    let headlineSize: CGFloat
    let lines: Int
    let thumbSize: CGFloat
    var body: some View {
        Link(destination: storyURL(item)) {
            HStack(alignment: .top, spacing: 12) {
                VStack(alignment: .leading, spacing: 4) {
                    SourceLine(item: item, now: now)
                    Text(item.headline)
                        .font(.system(size: headlineSize, weight: .medium))
                        .foregroundColor(.fg)
                        .lineLimit(lines)
                        .multilineTextAlignment(.leading)
                        .fixedSize(horizontal: false, vertical: true)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                Thumb(item: item, size: thumbSize)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
    }
}

// One layout for every size, so medium, large and extra-large cannot drift apart.
struct StackView: View {
    let entry: SourceEntry
    let count: Int
    let headerSize: CGFloat
    let headlineSize: CGFloat
    let lines: Int
    let thumbSize: CGFloat
    let rowPad: CGFloat
    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Header(size: headerSize).padding(.bottom, 4)
            if entry.stories.isEmpty {
                Text(entry.empty).font(.system(size: 13)).foregroundColor(Color.fg.opacity(0.7))
                Spacer(minLength: 0)
            } else {
                let rows = Array(entry.stories.prefix(count))
                ForEach(Array(rows.enumerated()), id: \.element.id) { pair in
                    Rectangle().fill(Color.fg.opacity(0.18)).frame(height: 0.5)
                    StoryRow(item: pair.element, now: entry.date, headlineSize: headlineSize, lines: lines, thumbSize: thumbSize)
                        .padding(.vertical, rowPad)
                }
                Spacer(minLength: 0)
                Footer(entry: entry)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .widgetURL(URL(string: "source://read?top=1"))
        .sourceBackground()
    }
}

// Extra-large (iOS 27+, a full Home Screen page): the primary design. Four stories,
// 20 pt headlines up to 4 lines, 100 pt pictures.
struct ExtraLargeView: View {
    let entry: SourceEntry
    var body: some View {
        StackView(entry: entry, count: 4, headerSize: 30, headlineSize: 20, lines: 4, thumbSize: 100, rowPad: 6)
    }
}

// Large: three stories, same rows at a smaller scale. Three-line headlines so the
// third row is not clipped.
struct LargeView: View {
    let entry: SourceEntry
    var body: some View {
        StackView(entry: entry, count: 3, headerSize: 24, headlineSize: 17, lines: 3, thumbSize: 76, rowPad: 4)
    }
}

// Medium: one story.
struct MediumView: View {
    let entry: SourceEntry
    var body: some View {
        StackView(entry: entry, count: 1, headerSize: 22, headlineSize: 17, lines: 3, thumbSize: 72, rowPad: 4)
    }
}

struct RectangularView: View {
    let entry: SourceEntry
    var body: some View {
        VStack(alignment: .leading, spacing: 1) {
            Text(entry.title).font(.system(size: 10, weight: .heavy))
            if let s = entry.stories.first {
                Text(s.headline).font(.system(size: 12, weight: .semibold)).lineLimit(2)
                Text(s.outlet).font(.system(size: 10)).opacity(0.7).lineLimit(1)
            } else {
                Text(entry.empty).font(.system(size: 11)).lineLimit(2)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .widgetURL(URL(string: "source://read?top=1"))
        .sourceAccessoryBackground()
    }
}

struct InlineView: View {
    let entry: SourceEntry
    var body: some View {
        if let s = entry.stories.first {
            Text("\(s.headline) · \(s.outlet)").widgetURL(URL(string: "source://read?top=1"))
        } else {
            Text("SOURCE! Top Stories").widgetURL(URL(string: "source://read?top=1"))
        }
    }
}

private extension View {
    @ViewBuilder func sourceAccessoryBackground() -> some View {
        if #available(iOS 17.0, *) { self.containerBackground(for: .widget) { Color.clear } } else { self }
    }
}

struct SourceWidgetView: View {
    @Environment(\.widgetFamily) private var family
    let entry: SourceEntry
    var body: some View {
        switch family {
        case .systemLarge: LargeView(entry: entry)
        case .accessoryRectangular: RectangularView(entry: entry)
        case .accessoryInline: InlineView(entry: entry)
        default:
            // Extra-large needs the Xcode 27 SDK. It is behind the XL27 build flag so the
            // widget still builds on older Xcode. Older phones keep large and medium.
            #if XL27
            if #available(iOS 27.0, *), family == .systemExtraLargePortrait {
                ExtraLargeView(entry: entry)
            } else {
                MediumView(entry: entry)
            }
            #else
            MediumView(entry: entry)
            #endif
        }
    }
}

// MARK: - Widget

@main
struct SourceWidgetBundle: WidgetBundle {
    var body: some Widget { SourceTopWidget() }
}

// Extra-large first on iOS 27+; medium, large and the Lock Screen sizes everywhere.
private func widgetFamilies() -> [WidgetFamily] {
    var f: [WidgetFamily] = [.systemMedium, .systemLarge, .accessoryRectangular, .accessoryInline]
    #if XL27
    if #available(iOS 27.0, *) { f.insert(.systemExtraLargePortrait, at: 0) }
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
        .description("The day's top stories, one per source.")
        .supportedFamilies(widgetFamilies())
    }
}
