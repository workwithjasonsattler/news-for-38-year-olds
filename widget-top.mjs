// Top Stories for the Home Screen / Lock Screen widget.
//
// The grouping below is a straight copy of the RELEVANCE block in
// public/source/source.js (relTerms / relCluster and their stoplists). KEEP THE
// TWO IN STEP: if the app's rule changes, change it here too, because the widget
// prints the same rule. Nothing here scores by engagement; groups are ordered by
// how many different outlets cover them, then by newest story, and the widget
// shows names and times only, never counts.

const REL_STOP = new Set(("a an and are as at be been but by for from has have had he her his how if in into is it its more new not of on or our out over " +
  "says say said she that the their them they this to up us was we were what when who why will with you your after about amid against can could would " +
  "should may might than then there these those just also now one two get gets got make makes first last year years day days week report reports " +
  "according could here still very much many most some any all off down back says-it " +
  "tells tell told claims claim asks ask wants want calls call urges urge pushes push gets keeps keep").split(" "));
const REL_GENERIC = new Set(("trump doj justice department republican democrat democratic gop congress senate house " +
  "court judge ruling federal president white administration government state law bill lawsuit election vote voter ballot " +
  "campaign party political politics american america national russia russian ukraine ukrainian israel israeli gaza iran china chinese").split(" "));

function relTerms(text) {
  const out = new Map();
  const raw = String(text || "").replace(/['\u2019]s\b/g, "").match(/[A-Za-z0-9][A-Za-z0-9-]*/g) || [];
  for (const w of raw) {
    let k = w.toLowerCase();
    if (k.length < 3 || REL_STOP.has(k) || /^\d+$/.test(k)) continue;
    if (k.length > 4 && k.endsWith("s") && !k.endsWith("ss")) k = k.slice(0, -1);
    if (!out.has(k)) out.set(k, w);
  }
  return out;
}

export function relCluster(items) {
  const n = items.length;
  const out = { clusters: [], inCluster: new Set() };
  if (n < 6) return out;
  const terms = items.map(d => relTerms(d.title || d.headline || ""));
  const df = new Map();
  terms.forEach(m => m.forEach((_, k) => df.set(k, (df.get(k) || 0) + 1)));
  const maxDf = Math.max(6, Math.floor(n * 0.4));
  const idf = k => Math.log(n / df.get(k));
  const info = terms.map(m => { const s = new Set(); m.forEach((_, k) => { const c = df.get(k); if (c >= 2 && c <= maxDf) s.add(k); }); return s; });
  const MIN_SCORE = 3.0;
  function linked(i, j) {
    let shared = 0, score = 0, specific = 0;
    for (const k of info[i]) if (info[j].has(k)) { shared++; score += idf(k); if (!REL_GENERIC.has(k)) specific++; }
    return shared >= 2 && specific >= 1 && score >= MIN_SCORE;
  }
  const groups = [];
  for (let i = 0; i < n; i++) {
    let best = null, bestHits = 0;
    for (const g of groups) {
      let hits = 0;
      for (const j of g) if (linked(i, j)) hits++;
      if (hits >= Math.max(1, Math.ceil(g.length / 2)) && hits > bestHits) { best = g; bestHits = hits; }
    }
    if (best) best.push(i); else groups.push([i]);
  }
  const outletOf = d => (d.outlet || d.source || "").trim();
  for (const g of groups) {
    if (g.length < 2) continue;
    const outlets = [];
    g.forEach(i => { const o = outletOf(items[i]); if (o && !outlets.includes(o)) outlets.push(o); });
    if (outlets.length < 2) continue;
    const count = new Map();
    g.forEach(i => info[i].forEach(k => count.set(k, (count.get(k) || 0) + 1)));
    const need = Math.max(2, Math.ceil(g.length / 2));
    const words = Array.from(count.entries()).filter(([k, c]) => c >= need && !REL_GENERIC.has(k))
      .sort((a, b) => b[1] - a[1] || idf(b[0]) - idf(a[0])).slice(0, 3)
      .map(([k]) => { for (const i of g) if (terms[i].has(k)) return terms[i].get(k); return k; });
    if (!words.length) continue;
    out.clusters.push({ label: words.join(" · "), outlets, items: g.map(i => items[i]) });
    g.forEach(i => out.inCluster.add(items[i]));
  }
  out.clusters.sort((a, b) => b.outlets.length - a.outlets.length ||
    new Date(b.items[0].date || 0) - new Date(a.items[0].date || 0));
  return out;
}

export const WIDGET_RULE = "Stories several of your sources cover, newest first.";
export const WIDGET_FALLBACK_RULE = "Newest stories. Nothing is covered by two or more sources right now.";

export function isClusterable(d) { return !/^(bsky|yt)-/.test(String(d.id)); }
export function mutedBy(words, d) {
  if (!words.length) return false;
  const text = `${d.headline || d.title || ""} ${d.excerpt || ""}`.toLowerCase();
  return words.some(w => new RegExp(`(^|[^a-z0-9])${w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}([^a-z0-9]|$)`).test(text));
}

// rows: wire rows (any order). Returns up to `max` stories, one per topic.
// Only the default mutes apply here (the same list the app applies to everyone).
export function buildWidgetTop(rows, { now = Date.now(), max = 5, defaultMutes = [], windowMs = 24 * 3600 * 1000 } = {}) {
  const cutoff = now - windowMs;
  const pool = rows
    .filter(d => isClusterable(d) && new Date(d.date || 0).getTime() >= cutoff && !mutedBy(defaultMutes, d))
    .sort((a, b) => new Date(b.date || 0) - new Date(a.date || 0) || (b.id > a.id ? 1 : -1))
    .slice(0, 400);
  const shape = (d, also, others) => ({
    id: String(d.id),
    group_id: String(d.id), // the lead item's id; the app opens Full coverage by story id
    other_sources: others || 0, // true count of other outlets covering this story (not capped)
    headline: String(d.headline || d.title || ""),
    outlet: String(d.outlet || d.source || "").trim(),
    also: also || [],
    link: d.link || null,
    date: d.date || null,
    image: d.image_url || null, // server turns this into a thumb URL for the lead story, then drops it
  });
  const res = relCluster(pool);
  const stories = res.clusters.slice(0, max).map(c => {
    const lead = c.items.slice().sort((a, b) => new Date(b.date || 0) - new Date(a.date || 0))[0];
    const leadOutlet = String(lead.outlet || lead.source || "").trim();
    const others = (c.outlets || []).filter(o => o && o !== leadOutlet);
    return shape(lead, others.slice(0, 3), others.length);
  });
  if (stories.length) return { rule: WIDGET_RULE, fallback: false, stories };
  // Nothing grouped: fall back to the newest story from each of the newest outlets.
  const seen = new Set();
  const newest = [];
  for (const d of pool) {
    const o = String(d.outlet || d.source || "").trim();
    if (!o || seen.has(o)) continue;
    seen.add(o); newest.push(shape(d, [], 0));
    if (newest.length >= max) break;
  }
  return { rule: WIDGET_FALLBACK_RULE, fallback: true, stories: newest };
}

// "Always include": the newest story from one source the reader picked, from the
// same pool and time window as Top Stories. "ProPublica" also matches desks named
// "ProPublica — Health Care". Returns null when there is nothing new enough.
export function pickAlwaysStory(rows, name, { now = Date.now(), defaultMutes = [], windowMs = 24 * 3600 * 1000 } = {}) {
  const want = String(name || "").trim().toLowerCase();
  if (!want) return null;
  const cutoff = now - windowMs;
  let best = null;
  for (const d of rows) {
    const outlet = String(d.outlet || d.source || "").trim().toLowerCase();
    if (outlet !== want && !outlet.startsWith(want + " \u2014 ")) continue;
    if (!isClusterable(d) || mutedBy(defaultMutes, d)) continue;
    const t = new Date(d.date || 0).getTime();
    if (t < cutoff) continue;
    if (!best || t > new Date(best.date).getTime()) best = d;
  }
  return best && {
    id: String(best.id), group_id: String(best.id), other_sources: 0, also: [],
    headline: String(best.headline || best.title || ""),
    outlet: String(best.outlet || best.source || "").trim(),
    link: best.link || null, date: best.date || null, image: best.image_url || null,
  };
}

// Count of stories newer than `since` (ms since epoch) for the Lock Screen glass.
// Same pool rules as the list: not Bluesky/YouTube, default mutes applied, last 48
// hours at most. Capped at 99 for display; the real number is never shown.
export function countWidgetNew(rows, { since, now = Date.now(), defaultMutes = [] } = {}) {
  const floor = now - 48 * 3600 * 1000;
  const from = Math.max(floor, Number.isFinite(since) ? since : now - 24 * 3600 * 1000);
  let n = 0;
  for (const d of rows) {
    if (!isClusterable(d) || mutedBy(defaultMutes, d)) continue;
    if (new Date(d.date || 0).getTime() > from) n++;
  }
  return { count: Math.min(n, 99), capped: n > 99 };
}

// Strings the widget prints, kept on the server so wording changes need no app build.
export const WIDGET_LABELS = {
  title: "Top Stories",
  normal: "Most covered today, one per source",
  fallback_title: "Newest first",
  fallback_sub: "by time",
  caught_up: "You are caught up. See you tomorrow.",
  empty: "Nothing new yet. Pull to refresh in the app.",
};
