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
    let logo: String?   // outlet logo (small square), when we have one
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
    let image: UIImage?   // lead story: the wide picture; others: the small square
    let logo: UIImage?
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
        // source is already on the widget, until there are three.
        var seen = Set<String>()
        let picks = top.stories.filter { seen.insert($0.outlet.lowercased()).inserted }.prefix(3)
        for (i, s) in picks.enumerated() {
            // The lead story gets the wide picture; the rest get the small square.
            var img: UIImage? = nil
            if i == 0 { img = await fetchImage(s.hero) }
            if img == nil { img = await fetchImage(s.thumb) }
            let logo = await fetchImage(s.logo)
            items.append(StoryItem(id: s.id, headline: s.headline, outlet: s.outlet, date: parseDate(s.date), image: img, logo: logo))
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

// MARK: - Provider

struct Provider: TimelineProvider {
    private let sample = SourceEntry(
        date: Date(), title: "Top Stories", subtitle: "Most covered today, one per source", empty: "",
        stories: [
            StoryItem(id: "1", headline: "Spain election live: mass turnout in pivotal vote", outlet: "France 24", date: Date().addingTimeInterval(-3600), image: nil, logo: nil),
            StoryItem(id: "2", headline: "Israel: unity government talks", outlet: "DW English", date: Date().addingTimeInterval(-10800), image: nil, logo: nil),
            StoryItem(id: "3", headline: "Human rights groups sue ICE", outlet: "Daily Kos", date: Date().addingTimeInterval(-11000), image: nil, logo: nil),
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

// The rule the widget follows, and when it last fetched. Quiet on purpose.
struct RuleLine: View {
    let entry: SourceEntry
    var body: some View {
        HStack(spacing: 3) {
            Text(entry.subtitle.isEmpty ? entry.title : entry.subtitle)
            Text("·")
            Text("Updated")
            Text(entry.date, style: .time)
        }
        .font(.system(size: 9))
        .foregroundColor(Color.fg.opacity(0.55))
        .lineLimit(1)
        .minimumScaleFactor(0.8)
    }
}

// Outlet icon (when we have one), outlet name and how old the story is.
struct SourceLine: View {
    let item: StoryItem
    var onDark: Bool = false
    var body: some View {
        HStack(spacing: 5) {
            if let l = item.logo {
                Image(uiImage: l).resizable().scaledToFill()
                    .frame(width: 15, height: 15)
                    .clipShape(RoundedRectangle(cornerRadius: 4))
            }
            Text(item.outlet).fontWeight(.bold).lineLimit(1)
            if let d = item.date {
                Text("·")
                Text(d, format: .relative(presentation: .numeric, unitsStyle: .abbreviated)).lineLimit(1)
            }
        }
        .font(.system(size: 11))
        .foregroundColor(onDark ? Color.white.opacity(0.85) : Color.fg.opacity(0.6))
    }
}

// A story picture, or nothing. No placeholder tile: a gray box looks broken.
struct Picture: View {
    let item: StoryItem
    var body: some View {
        if let img = item.image {
            Image(uiImage: img).resizable().scaledToFill()
        } else if let l = item.logo {
            ZStack {
                Color.white
                Image(uiImage: l).resizable().scaledToFit().padding(18)
            }
        } else {
            EmptyView()
        }
    }
    var hasPicture: Bool { item.image != nil || item.logo != nil }
}

private func leadURL(_ entry: SourceEntry) -> URL? {
    if let s = entry.stories.first { return URL(string: "source://story?id=\(s.id)") }
    return URL(string: "source://read?top=1")
}

struct SmallView: View {
    let entry: SourceEntry
    var body: some View {
        Group {
            if let s = entry.stories.first {
                if s.image != nil {
                    // Picture behind the lead story, headline over a dark fade.
                    ZStack(alignment: .bottomLeading) {
                        Picture(item: s).frame(maxWidth: .infinity, maxHeight: .infinity).clipped()
                        LinearGradient(colors: [Color.black.opacity(0.0), Color.black.opacity(0.78)], startPoint: .center, endPoint: .bottom)
                        VStack(alignment: .leading, spacing: 3) {
                            SourceLine(item: s, onDark: true)
                            Text(s.headline)
                                .font(.system(size: 14, weight: .heavy))
                                .foregroundColor(.white)
                                .lineLimit(4)
                                .minimumScaleFactor(0.85)
                        }
                        .padding(12)
                    }
                } else {
                    VStack(alignment: .leading, spacing: 6) {
                        Wordmark()
                        SourceLine(item: s)
                        Text(s.headline)
                            .font(.system(size: 15, weight: .heavy))
                            .foregroundColor(.fg)
                            .lineLimit(5)
                            .minimumScaleFactor(0.85)
                        Spacer(minLength: 0)
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
            } else {
                VStack(alignment: .leading, spacing: 6) {
                    Wordmark()
                    Text(entry.empty).font(.system(size: 12)).foregroundColor(Color.fg.opacity(0.7))
                    Spacer(minLength: 0)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
        .widgetURL(leadURL(entry))
        .sourceBackground()
    }
}

// Medium: one story, told big. Picture on the right, headline up to four lines.
struct MediumView: View {
    let entry: SourceEntry
    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack {
                Wordmark(size: 12)
                Spacer(minLength: 0)
            }
            if let s = entry.stories.first {
                HStack(alignment: .top, spacing: 12) {
                    VStack(alignment: .leading, spacing: 5) {
                        SourceLine(item: s)
                        Text(s.headline)
                            .font(.system(size: 17, weight: .heavy))
                            .foregroundColor(.fg)
                            .lineLimit(4)
                            .minimumScaleFactor(0.85)
                        Spacer(minLength: 0)
                    }
                    if s.image != nil || s.logo != nil {
                        Picture(item: s)
                            .frame(width: 112)
                            .frame(maxHeight: .infinity)
                            .clipShape(RoundedRectangle(cornerRadius: 12))
                    }
                }
                RuleLine(entry: entry)
            } else {
                Text(entry.empty).font(.system(size: 12)).foregroundColor(Color.fg.opacity(0.7))
                Spacer(minLength: 0)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .widgetURL(leadURL(entry))
        .sourceBackground()
    }
}

// Large: three stories, each with its source, a real headline and a picture.
struct LargeView: View {
    let entry: SourceEntry
    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .firstTextBaseline) {
                Wordmark(size: 13)
                Spacer(minLength: 8)
                Text("Top Stories")
                    .font(.system(size: 11, weight: .heavy))
                    .foregroundColor(.signal)
            }
            if entry.stories.isEmpty {
                Text(entry.empty).font(.system(size: 13)).foregroundColor(Color.fg.opacity(0.7))
                Spacer(minLength: 0)
            } else {
                ForEach(Array(entry.stories.prefix(3).enumerated()), id: \.element.id) { pair in
                    let s = pair.element
                    Link(destination: URL(string: "source://story?id=\(s.id)") ?? URL(string: "source://read?top=1")!) {
                        HStack(alignment: .top, spacing: 12) {
                            VStack(alignment: .leading, spacing: 4) {
                                SourceLine(item: s)
                                Text(s.headline)
                                    .font(.system(size: 15, weight: .heavy))
                                    .foregroundColor(.fg)
                                    .lineLimit(3)
                                    .minimumScaleFactor(0.85)
                                Spacer(minLength: 0)
                            }
                            if s.image != nil || s.logo != nil {
                                Picture(item: s)
                                    .frame(width: 88, height: 88)
                                    .clipShape(RoundedRectangle(cornerRadius: 10))
                            }
                        }
                        .frame(maxWidth: .infinity, minHeight: 88, alignment: .leading)
                    }
                    if pair.offset < min(3, entry.stories.count) - 1 {
                        Divider().opacity(0.5)
                    }
                }
                Spacer(minLength: 0)
                RuleLine(entry: entry)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .widgetURL(URL(string: "source://read?top=1"))
        .sourceBackground()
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
        case .systemSmall: SmallView(entry: entry)
        case .systemLarge: LargeView(entry: entry)
        case .accessoryRectangular: RectangularView(entry: entry)
        case .accessoryInline: InlineView(entry: entry)
        default: MediumView(entry: entry)
        }
    }
}

// MARK: - Widget

@main
struct SourceWidgetBundle: WidgetBundle {
    var body: some Widget { SourceTopWidget() }
}

struct SourceTopWidget: Widget {
    let kind = "SourceTopWidget"
    var body: some WidgetConfiguration {
        StaticConfiguration(kind: kind, provider: Provider()) { entry in
            SourceWidgetView(entry: entry)
        }
        .configurationDisplayName("Top Stories")
        .description("The day's top stories, one per source.")
        .supportedFamilies([.systemSmall, .systemMedium, .systemLarge, .accessoryRectangular, .accessoryInline])
    }
}
