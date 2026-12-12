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
    let thumb: UIImage?
}

struct SourceEntry: TimelineEntry {
    let date: Date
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

private func fetchEntry() async -> SourceEntry? {
    do {
        var req = URLRequest(url: endpoint)
        req.timeoutInterval = 15
        let (data, _) = try await URLSession.shared.data(for: req)
        let top = try JSONDecoder().decode(APITop.self, from: data)
        var items: [StoryItem] = []
        // One story per source: take stories in the app\u2019s Top Stories order and skip any
        // whose source is already on the widget, until there are three.
        var seen = Set<String>()
        let picks = top.stories.filter { seen.insert($0.outlet.lowercased()).inserted }.prefix(3)
        for s in picks {
            var img: UIImage? = nil
            if let t = s.thumb, let u = URL(string: t) {
                var r = URLRequest(url: u); r.timeoutInterval = 10
                if let (d, _) = try? await URLSession.shared.data(for: r) { img = UIImage(data: d) }
            }
            items.append(StoryItem(id: s.id, headline: s.headline, outlet: s.outlet, date: parseDate(s.date), thumb: img))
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
        date: Date(), title: "Top Stories", subtitle: "Covered by most sources today", empty: "",
        stories: [
            StoryItem(id: "1", headline: "Spain election live: mass turnout in pivotal vote", outlet: "France 24", date: Date().addingTimeInterval(-3600), thumb: nil),
            StoryItem(id: "2", headline: "Israel: unity government talks", outlet: "DW English", date: Date().addingTimeInterval(-10800), thumb: nil),
            StoryItem(id: "3", headline: "Human rights groups sue ICE", outlet: "Daily Kos", date: Date().addingTimeInterval(-11000), thumb: nil),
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
                // Keep it quiet when offline: try again sooner, show the sample shape with no stories.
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
    var body: some View {
        (Text("SOURCE").fontWeight(.heavy) + Text("!").fontWeight(.heavy).foregroundColor(.signal))
            .font(.system(size: 13))
            .foregroundColor(.fg)
    }
}

struct Initials: View {
    let name: String
    var body: some View {
        ZStack {
            RoundedRectangle(cornerRadius: 8).fill(Color.fg.opacity(0.12))
            Text(String(name.prefix(2)).uppercased())
                .font(.system(size: 11, weight: .heavy))
                .foregroundColor(Color.fg.opacity(0.6))
        }
    }
}

struct Thumb: View {
    let item: StoryItem
    var body: some View {
        Group {
            if let img = item.thumb {
                Image(uiImage: img).resizable().scaledToFill()
            } else {
                Initials(name: item.outlet)
            }
        }
        .frame(width: 44, height: 44)
        .clipShape(RoundedRectangle(cornerRadius: 8))
    }
}

struct Meta: View {
    let item: StoryItem
    var body: some View {
        HStack(spacing: 4) {
            Text(item.outlet).fontWeight(.semibold)
            if let d = item.date {
                Text("·")
                Text(d, format: .relative(presentation: .numeric, unitsStyle: .abbreviated))
            }
        }
        .font(.system(size: 10))
        .foregroundColor(Color.fg.opacity(0.6))
        .lineLimit(1)
    }
}

struct SmallView: View {
    let entry: SourceEntry

    // Headline first, then the source underneath. Shows three stories if they fit, otherwise two.
    private func list(_ limits: [Int]) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            ForEach(Array(entry.stories.prefix(limits.count).enumerated()), id: \.element.id) { pair in
                VStack(alignment: .leading, spacing: 1) {
                    Text(pair.element.headline)
                        .font(.system(size: 10.5, weight: .bold))
                        .foregroundColor(.fg)
                        .lineLimit(limits[pair.offset])
                    Text(pair.element.outlet)
                        .font(.system(size: 8.5, weight: .semibold))
                        .foregroundColor(Color.fg.opacity(0.55))
                        .lineLimit(1)
                }
            }
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Wordmark()
            if entry.stories.isEmpty {
                Text(entry.empty).font(.system(size: 11)).foregroundColor(Color.fg.opacity(0.7))
            } else {
                // Three short headlines if they fit; otherwise the lead story gets up to three lines
                // and the second up to two; otherwise just the lead story.
                ViewThatFits(in: .vertical) {
                    list([2, 2, 2])
                    list([2, 2, 1])
                    list([2, 2])
                    list([3])
                }
            }
            Spacer(minLength: 0)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, -2)
        .padding(.vertical, -6)
        .widgetURL(URL(string: "source://read?top=1"))
        .sourceBackground()
    }
}

struct MediumView: View {
    let entry: SourceEntry
    var body: some View {
        VStack(alignment: .leading, spacing: 5) {
            HStack(alignment: .firstTextBaseline) {
                Wordmark()
                Spacer()
                Text(entry.subtitle.isEmpty ? entry.title : entry.title + " · " + entry.subtitle)
                    .font(.system(size: 9)).foregroundColor(Color.fg.opacity(0.55)).lineLimit(1)
            }
            if entry.stories.isEmpty {
                Text(entry.empty).font(.system(size: 12)).foregroundColor(Color.fg.opacity(0.7))
                Spacer(minLength: 0)
            } else {
                ForEach(entry.stories.prefix(3)) { s in
                    Link(destination: URL(string: "source://story?id=\(s.id)") ?? URL(string: "source://read?top=1")!) {
                        HStack(spacing: 8) {
                            VStack(alignment: .leading, spacing: 1) {
                                Text(s.headline).font(.system(size: 12, weight: .bold)).foregroundColor(.fg).lineLimit(2)
                                Meta(item: s)
                            }
                            Spacer(minLength: 0)
                            Thumb(item: s)
                        }
                    }
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, -2)
        .padding(.vertical, -6)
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
        .description("The topics most of your sources are covering, before you open anything.")
        .supportedFamilies([.systemSmall, .systemMedium, .accessoryRectangular, .accessoryInline])
    }
}
