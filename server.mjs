// server.mjs — News for 38 Year Olds: minimal CMS + stats + wire feed
// Uses libSQL (Turso's client) instead of better-sqlite3 so the database
// lives outside the app's disk — survives redeploys, restarts, and Render's
// free-tier ephemeral filesystem. Falls back to a local file automatically
// when no TURSO_DATABASE_URL is set, so local dev needs no extra setup.
import express from "express";
import compression from "compression";
import { createClient } from "@libsql/client";
import { XMLParser } from "fast-xml-parser";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes, randomInt, createHash, timingSafeEqual } from "node:crypto";

// Stable per-article id suffix for items that have no database row (custom-source
// items). Hash the WHOLE link: the old base64 prefix only covered the first 12
// bytes of the URL ("https://www."), so every article from one site got the same
// id and the reader pane always opened that feed's first headline.
function linkIdHash(link) {
  return createHash("sha1").update(String(link)).digest("hex").slice(0, 16);
}
import { JSDOM } from "jsdom";
import { Readability } from "@mozilla/readability";
import sanitizeHtml from "sanitize-html";
import { Resvg } from "@resvg/resvg-js";
import dns from "node:dns/promises";
import net from "node:net";
import { buildWidgetTop, countWidgetNew, pickAlwaysStory, WIDGET_LABELS } from "./widget-top.mjs";
import sharp from "sharp";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ADMIN_PASSWORD = (process.env.ADMIN_PASSWORD || "").trim();
if (!ADMIN_PASSWORD) {
  console.error("FATAL: ADMIN_PASSWORD environment variable is required and cannot be blank.");
  process.exit(1);
}
const PORT = process.env.PORT || 3000;

const DB_URL = process.env.TURSO_DATABASE_URL || `file:${path.join(__dirname, "n38.db")}`;
const client = createClient({
  url: DB_URL,
  authToken: process.env.TURSO_AUTH_TOKEN, // ignored/undefined for local file mode
});
console.log(`Database: ${DB_URL.startsWith("file:") ? "local file (dev mode)" : "remote Turso"}`);

// Safety net: a transient Turso hiccup on a single in-flight request
// (a brief 5xx, a dropped connection) shouldn't take the whole server down
// for every reader. Node crashes the process on an unhandled promise
// rejection by default — log it and keep serving everyone else instead.
process.on("unhandledRejection", (err) => {
  console.error("Unhandled rejection (server staying up):", err);
});
process.on("uncaughtException", (err) => {
  console.error("Uncaught exception (server staying up):", err);
});

// ---------- Bluesky handle helper ----------
// Accepts a plain handle ("marisakabas.bsky.social"), an @-prefixed handle,
// or a full profile URL ("https://bsky.app/profile/marisakabas.bsky.social")
// and normalizes to the bare handle the AT Protocol API expects.
function normalizeHandle(input) {
  if (!input) return "";
  let h = String(input).trim();
  const urlMatch = h.match(/bsky\.app\/profile\/([^/?#\s]+)/i);
  if (urlMatch) h = urlMatch[1];
  return h.replace(/^@/, "").trim();
}

// ---------- YouTube channel identifier helper ----------
// Accepts a raw channel ID ("UCxxxxxxxxxxxxxxxxxxxxxx"), an @handle (with or
// without the @ or a full youtube.com URL), or a legacy /user//c/ URL, and
// strips it down to the bare identifier resolveYoutubeUploadsPlaylist() expects.
function normalizeYoutubeChannel(input) {
  if (!input) return "";
  let h = String(input).trim();
  const channelUrlMatch = h.match(/youtube\.com\/channel\/([^/?#\s]+)/i);
  if (channelUrlMatch) return channelUrlMatch[1];
  const handleUrlMatch = h.match(/youtube\.com\/@([^/?#\s]+)/i);
  if (handleUrlMatch) h = handleUrlMatch[1];
  else {
    const legacyUrlMatch = h.match(/youtube\.com\/(?:user|c)\/([^/?#\s]+)/i);
    if (legacyUrlMatch) h = legacyUrlMatch[1];
  }
  return h.replace(/^@/, "").trim();
}

// ---------- thin helpers so the rest of the file reads like sync SQLite ----------
async function dbAll(sql, args = []) {
  const res = await client.execute({ sql, args });
  return res.rows;
}
async function dbGet(sql, args = []) {
  const rows = await dbAll(sql, args);
  return rows[0];
}
async function dbRun(sql, args = []) {
  const res = await client.execute({ sql, args });
  return { lastInsertRowid: Number(res.lastInsertRowid ?? 0), changes: res.rowsAffected ?? 0 };
}

// ---------- schema ----------
async function initSchema() {
  const statements = [
    `CREATE TABLE IF NOT EXISTS dispatches (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      outlet TEXT NOT NULL,
      beat TEXT NOT NULL,
      date TEXT,
      headline TEXT NOT NULL,
      excerpt TEXT,
      link TEXT NOT NULL UNIQUE,
      tip_url TEXT,
      subscribe_url TEXT,
      pinned INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    )`,
    `CREATE TABLE IF NOT EXISTS clicks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      dispatch_id INTEGER NOT NULL,
      ts TEXT NOT NULL DEFAULT (datetime('now'))
    )`,
    `CREATE TABLE IF NOT EXISTS page_views (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      view_type TEXT NOT NULL,
      ts TEXT NOT NULL DEFAULT (datetime('now'))
    )`,
    // Homepage headline A/B test: anonymous daily tallies only (no ids, no cookies).
    `CREATE TABLE IF NOT EXISTS home_ab (
      variant TEXT NOT NULL,
      event TEXT NOT NULL,
      day TEXT NOT NULL,
      n INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (variant, event, day)
    )`,
    `CREATE TABLE IF NOT EXISTS tip_clicks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      dispatch_id INTEGER,
      amount INTEGER,
      ts TEXT NOT NULL DEFAULT (datetime('now'))
    )`,
    `CREATE TABLE IF NOT EXISTS headlines (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      text TEXT NOT NULL,
      link TEXT,
      image_url TEXT,
      sort_order INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    )`,
    `CREATE TABLE IF NOT EXISTS feeds (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      outlet TEXT NOT NULL,
      default_author TEXT,
      feed_url TEXT UNIQUE,
      tip_url TEXT,
      subscribe_url TEXT,
      fallback_beat TEXT NOT NULL DEFAULT 'Indie Media',
      beat_keywords TEXT NOT NULL DEFAULT '{}',
      items_per_feed INTEGER NOT NULL DEFAULT 3,
      feed_type TEXT NOT NULL DEFAULT 'outlet',
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    )`,
    // ---------- reader accounts (Phase 1: customizable feeds / Phase 2: ratings) ----------
    `CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      email TEXT NOT NULL UNIQUE,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    )`,
    `CREATE TABLE IF NOT EXISTS login_tokens (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      email TEXT NOT NULL,
      token TEXT NOT NULL UNIQUE,
      expires_at TEXT NOT NULL,
      used INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    )`,
    `CREATE TABLE IF NOT EXISTS sessions (
      token TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      expires_at TEXT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS user_feed_prefs (
      user_id INTEGER NOT NULL,
      outlet TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      PRIMARY KEY (user_id, outlet)
    )`,
    // Phase 2: "conscious filtering" — readers set an explicit tier per
    // source (pinned/normal/less/hidden) rather than an algorithm inferring
    // a score. `rating` stores the tier as TEXT (SQLite has no strict
    // column typing, so re-using this pre-existing column is safe).
    `CREATE TABLE IF NOT EXISTS user_source_ratings (
      user_id INTEGER NOT NULL,
      outlet TEXT NOT NULL,
      rating TEXT NOT NULL DEFAULT 'normal',
      PRIMARY KEY (user_id, outlet)
    )`,
    // ---------- Super RSS Reader: reader-submitted custom sources ----------
    // A signed-in reader's own "bring your own RSS" list. Deliberately
    // separate from the curated `feeds` table and NOT touched by the 20-min
    // import job — an unvetted feed (malformed XML, redirect loop, hostile
    // content) must never be able to degrade the pipeline that powers the
    // main curated wire. `submission_status` gates visibility in a public,
    // shareable mix (future work) — it does NOT gate a reader's own wire;
    // an unapproved custom source still powers the reader's own view
    // immediately, same as it's their own reading list.
    `CREATE TABLE IF NOT EXISTS user_custom_sources (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      name TEXT NOT NULL,
      feed_url TEXT NOT NULL,
      validated INTEGER NOT NULL DEFAULT 0,
      submission_status TEXT NOT NULL DEFAULT 'pending',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(user_id, feed_url)
    )`,
    // ---------- Super RSS Reader, Session 2: Mixes ----------
    // A reader's named, shareable snapshot of curated + custom sources.
    // Public directory + view + clone, per SCOPING-super-rss-reader doc.
    `CREATE TABLE IF NOT EXISTS feed_mixes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      slug TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      creator_user_id INTEGER NOT NULL,
      location_label TEXT,
      is_public INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    )`,
    `CREATE TABLE IF NOT EXISTS feed_mix_sources (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      mix_id INTEGER NOT NULL,
      source_type TEXT NOT NULL,
      outlet TEXT,
      custom_source_id INTEGER,
      sort_order INTEGER NOT NULL DEFAULT 0
    )`,
    // ---------- RSS Packs: curated Topics taxonomy ----------
    // A real, growing, named taxonomy (like Indie Media/Data Centers/People
    // Power) — NOT a free-text tag. Readers can propose new topics; proposals
    // land as 'pending' and aren't selectable/browsable until an admin
    // approves, same queue-and-approve pattern as YouTube channels and
    // custom RSS sources.
    // `category` groups every topic into one of the four RSS Pack-building
    // branches (news/fun/work/local), or 'other' as the escape hatch for
    // anything that doesn't cleanly fit. The branch itself is never a
    // followable tag — only the leaves under it are, so the category is
    // purely for browsing/navigation, not something an RSS Pack can carry.
    `CREATE TABLE IF NOT EXISTS topics (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      slug TEXT NOT NULL UNIQUE,
      status TEXT NOT NULL DEFAULT 'pending',
      category TEXT,
      suggested_by_user_id INTEGER,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    )`,
    // An RSS Pack can carry several topics at once (a tag cloud, not a single
    // classification) — this join table replaces feed_mixes.topic_id as
    // the live source of truth going forward. The old column is left in
    // place (migrated into this table on startup, see
    // migrateTopicIdToJoinTable()) rather than dropped, since SQLite can't
    // cleanly drop a column and nothing else needs it gone.
    `CREATE TABLE IF NOT EXISTS feed_mix_topics (
      mix_id INTEGER NOT NULL,
      topic_id INTEGER NOT NULL,
      PRIMARY KEY (mix_id, topic_id)
    )`,
    // ---------- View & layout preferences ----------
    // Which visual skin (Drudge-ish/BBS/RSS Reader/Right Wing) and which
    // homepage sections a signed-in reader wants to see. Anonymous readers
    // still get this via localStorage only (frontend-only, no row here) —
    // this table is just the cross-device save for registered readers.
    `CREATE TABLE IF NOT EXISTS user_layout_prefs (
      user_id INTEGER PRIMARY KEY,
      view TEXT NOT NULL DEFAULT 'drudge',
      hidden_components TEXT NOT NULL DEFAULT '[]',
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    )`,
    // ---------- SOURCE! Read-tab RSS Pack bar ----------
    // Which RSS Packs show up as toggle pills in the Read tab (All | News |
    // <your sprays> | Create), and their order. A reader adds/removes via
    // a checkbox at RSS Pack-creation time or later from the Sources tab —
    // this table is just the saved list + position, same shape as
    // user_layout_prefs' order concept but scoped to RSS Packs instead of
    // homepage sections. "All" and "Create" are NOT stored here — they're
    // permanent, computed slots the frontend always renders (All first,
    // Create last).
    `CREATE TABLE IF NOT EXISTS user_spray_bar (
      user_id INTEGER NOT NULL,
      mix_slug TEXT NOT NULL,
      sort_order INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (user_id, mix_slug)
    )`,
    // A reader's personal override for what "News" resolves to. Defaults
    // to the shared official flagship RSS Pack (OFFICIAL_HEADLINES_SPRAY_SLUG)
    // when no row exists — a reader can point "News" at any public RSS Pack
    // instead (including one of their own), and can reset back to the
    // default by deleting their row.
    // Words a reader mutes in My Feed (slice 2). Matching happens on the device;
    // this table only stores the reader's own list so it follows them.
    `CREATE TABLE IF NOT EXISTS user_mutes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      word TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(user_id, word)
    )`,
    // Did Read: a reader's private notes on stories, kept only when they choose
    // "Just me, all my devices". One note per story link per reader.
    `CREATE TABLE IF NOT EXISTS user_notes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      link TEXT NOT NULL,
      headline TEXT,
      outlet TEXT,
      body TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(user_id, link)
    )`,
    // A reader's shareable "top publications" list: a stored snapshot (names only),
    // public only when the reader shares it. One row per reader.
    `CREATE TABLE IF NOT EXISTS user_top_lists (
      user_id INTEGER PRIMARY KEY,
      slug TEXT NOT NULL UNIQUE,
      names_json TEXT NOT NULL DEFAULT '[]',
      byline TEXT,
      is_public INTEGER NOT NULL DEFAULT 0,
      admin_hidden INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    )`,
    // Default mutes (e.g. "yglesias") apply to every reader until they turn one
    // off. Only the turned-off ones are stored.
    `CREATE TABLE IF NOT EXISTS user_mute_defaults_off (
      user_id INTEGER NOT NULL,
      word TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(user_id, word)
    )`,
    `CREATE TABLE IF NOT EXISTS user_news_pref (
      user_id INTEGER PRIMARY KEY,
      mix_slug TEXT NOT NULL
    )`,
    // ---------- Thumbs-up (personal ranking, Feature B) ----------
    // A reader thumbs-up a source; togglable (thumbs again = remove). Only
    // ever affects THAT reader's own wire ordering (as a same-day tiebreak
    // ahead of recency, never a full re-sort) — the shared/default Wire for
    // everyone else is completely untouched. Aggregate counts across all
    // readers are surfaced as a transparent, read-only leaderboard in the
    // Sources box; seeing the leaderboard never changes anyone's own order.
    `CREATE TABLE IF NOT EXISTS feed_thumbs (
      user_id INTEGER NOT NULL,
      outlet TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (user_id, outlet)
    )`,
    // ---------- Bluesky bot posting log ----------
    // Tracks what the headlines bot has already posted so nothing double-
    // posts across restarts/cache misses — same "just a tracking table"
    // philosophy as feed_thumbs/clone_count elsewhere in this codebase.
    `CREATE TABLE IF NOT EXISTS bluesky_bot_posts (
      dispatch_id INTEGER PRIMARY KEY,
      posted_at TEXT NOT NULL DEFAULT (datetime('now')),
      bluesky_post_uri TEXT
    )`,
    // Small reusable key/value table for single-value bot state that needs
    // to survive restarts (e.g. "what was the last roundup post's URL") —
    // deliberately generic so future single-value bot state doesn't need
    // its own one-off table each time.
    `CREATE TABLE IF NOT EXISTS feed_mix_listed (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      mix_id INTEGER NOT NULL,
      name TEXT NOT NULL,
      url TEXT NOT NULL,
      support_url TEXT,
      sort_order INTEGER DEFAULT 0
    )`,
    `CREATE INDEX IF NOT EXISTS idx_feed_mix_listed_mix ON feed_mix_listed (mix_id)`,
    `CREATE TABLE IF NOT EXISTS outlet_logos (
      outlet TEXT PRIMARY KEY,
      png BLOB,
      source_url TEXT,
      fetched_at TEXT,
      last_try_at TEXT,
      fail_count INTEGER DEFAULT 0
    )`,
    `CREATE TABLE IF NOT EXISTS feed_health (
      feed_id INTEGER PRIMARY KEY,
      last_status INTEGER,
      bucket TEXT,
      last_checked_at TEXT,
      fail_count INTEGER DEFAULT 0,
      newest_item_at TEXT,
      note TEXT,
      domain TEXT,
      platform TEXT,
      site_title TEXT,
      site_description TEXT
    )`,
    `CREATE TABLE IF NOT EXISTS feed_proposals (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      feed_id INTEGER NOT NULL,
      kind TEXT NOT NULL,
      value TEXT NOT NULL,
      found_at TEXT,
      status TEXT NOT NULL DEFAULT 'pending',
      created_at TEXT,
      UNIQUE(feed_id, kind, value)
    )`,
    `CREATE TABLE IF NOT EXISTS bot_state (
      key TEXT PRIMARY KEY,
      value TEXT
    )`,
    // ---------- SOURCE! Desktop side panel prefs ----------
    // Which stat/module rows a signed-in reader has hidden from the
    // Desktop right-side panel, plus whether they've hidden the whole
    // panel. Anonymous readers get this via localStorage only (frontend-
    // only, no row here) — same "hide is always local, sync only if
    // signed in" pattern as user_layout_prefs.
    `CREATE TABLE IF NOT EXISTS user_panel_prefs (
      user_id INTEGER PRIMARY KEY,
      panel_hidden INTEGER NOT NULL DEFAULT 0,
      hidden_modules TEXT NOT NULL DEFAULT '[]',
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    )`,
    // ---------- Save / Reading List (SOURCE!) ----------
    // A reader's personal "My Saves" tray. Deliberately a SNAPSHOT, not a
    // live reference: dispatches age out of the wire (and custom-source /
    // RSS Pack / video items are synthetic and can vanish entirely once
    // re-fetched), so the only reliable way for a saved item to survive is
    // to freeze its display fields at save time. One running list per
    // reader for v1 — no named/multiple lists, matches the "lightweight
    // bookmark tray" framing Jason confirmed over RSS Packs'-style CRUD.
    `CREATE TABLE IF NOT EXISTS user_saves (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      link TEXT NOT NULL,
      title TEXT NOT NULL,
      excerpt TEXT,
      image_url TEXT,
      outlet TEXT,
      published_at TEXT,
      saved_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(user_id, link)
    )`,
    // Sharing settings for a reader's save list — separate 1:1 table
    // (same shape/reasoning as user_layout_prefs/user_panel_prefs) rather
    // than columns on `users`, so this stays purely opt-in additive state.
    // No row means private with no share link yet, same as those tables.
    `CREATE TABLE IF NOT EXISTS user_save_lists (
      user_id INTEGER PRIMARY KEY,
      is_public INTEGER NOT NULL DEFAULT 0,
      share_slug TEXT UNIQUE,
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    )`,
  ];
  for (const sql of statements) await dbRun(sql);

  // migrate existing tables if they predate newer columns
  for (const stmt of [
    `ALTER TABLE dispatches ADD COLUMN tip_url TEXT`,
    `ALTER TABLE dispatches ADD COLUMN subscribe_url TEXT`,
    `ALTER TABLE dispatches ADD COLUMN image_url TEXT`,
    `ALTER TABLE dispatches ADD COLUMN audio_url TEXT`,
    `ALTER TABLE dispatches ADD COLUMN duration INTEGER`,
    `ALTER TABLE feeds ADD COLUMN subscribe_url TEXT`,
    `ALTER TABLE feeds ADD COLUMN bluesky_handle TEXT`,
    `ALTER TABLE feeds ADD COLUMN feed_type TEXT NOT NULL DEFAULT 'outlet'`,
    `ALTER TABLE feeds ADD COLUMN youtube_channel_id TEXT`,
    `ALTER TABLE feeds ADD COLUMN submission_status TEXT NOT NULL DEFAULT 'approved'`,
    `ALTER TABLE headlines ADD COLUMN subhead TEXT`,
    `ALTER TABLE feed_mixes ADD COLUMN topic_id INTEGER`,
    `ALTER TABLE feed_mixes ADD COLUMN clone_count INTEGER NOT NULL DEFAULT 0`,
    `ALTER TABLE feed_mixes ADD COLUMN forked_from_id INTEGER`,
    `ALTER TABLE feed_mixes ADD COLUMN description TEXT`,
    `ALTER TABLE user_top_lists ADD COLUMN admin_hidden INTEGER NOT NULL DEFAULT 0`,
    `ALTER TABLE user_custom_sources ADD COLUMN is_podcast INTEGER NOT NULL DEFAULT 0`,
    `ALTER TABLE feed_mixes ADD COLUMN is_official INTEGER NOT NULL DEFAULT 0`,
    // auto_sync is split out from is_official (see the note above
    // seedOfficialHeadlinesSpray()) so a real, editor-curated official Pack
    // (its own stored feed_mix_sources) can coexist with the one true
    // auto-syncing flagship, which alone pulls its sources live from
    // `dispatches` instead of a stored list.
    `ALTER TABLE feed_mixes ADD COLUMN auto_sync INTEGER NOT NULL DEFAULT 0`,
    // admin_hidden lets a moderator unlist a reader-made public Pack from
    // every public surface (directory, RSS, view, clone) without deleting
    // it outright — a softer takedown than DELETE /api/admin/mixes/:slug.
    `ALTER TABLE feed_mixes ADD COLUMN admin_hidden INTEGER NOT NULL DEFAULT 0`,
    // featured/featured_order power editorial curation of "Top RSS Packs"
    // (the public directory of OTHER readers' Packs) — distinct from
    // is_official, which is for Packs pinned to the front of a reader's
    // OWN shelf. A featured Pack sorts first in both the directory
    // (GET /api/mixes) and the Sources tab teaser, in featured_order,
    // before the normal clone-count ranking takes over for the rest.
    `ALTER TABLE feed_mixes ADD COLUMN featured INTEGER NOT NULL DEFAULT 0`,
    `ALTER TABLE feed_mixes ADD COLUMN featured_order INTEGER`,
    `ALTER TABLE topics ADD COLUMN category TEXT`,
    `ALTER TABLE users ADD COLUMN last_active_at TEXT`,
    // Emailed 6-digit sign-in code (Oct 2026), stored HASHED alongside the
    // magic-link token on the same login_tokens row. code_expires_at is a
    // shorter window than the link (10 min vs 15); attempts caps guessing.
    `ALTER TABLE login_tokens ADD COLUMN code_hash TEXT`,
    `ALTER TABLE login_tokens ADD COLUMN code_expires_at TEXT`,
    `ALTER TABLE login_tokens ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0`,
    // is_corporate/parent_company: an admin-curated transparency marker
    // ("no algorithm you can't see" extends to ownership, not just
    // ordering) — shown as a small marker next to an outlet's name
    // wherever it appears, with parent_company available for a tooltip.
    // Purely informational, never affects ordering or eligibility for
    // any Pack/Sources surface.
    `ALTER TABLE feeds ADD COLUMN is_corporate INTEGER NOT NULL DEFAULT 0`,
    `ALTER TABLE feeds ADD COLUMN parent_company TEXT`,
    // official_order: manual placement among a reader's OWN official-Pack
    // shelf (distinct from featured_order, which orders OTHER readers'
    // Packs in Top RSS Packs). Null = falls back to created_at order.
    // Set via the Pack Builder's up/down arrows or "Suggest order".
    `ALTER TABLE feed_mixes ADD COLUMN official_order INTEGER`,
    // byline: optional public curator name a reader can put on their own
    // PUBLIC Pack (null = anonymous, the default). Shown on the Pack page and
    // share card only while the Pack is public.
    `ALTER TABLE feed_mixes ADD COLUMN byline TEXT`,
    // My Feed: the reader's own editable main feed (see SCOPING-feed-editing).
    // is_my_feed marks the one Pack per reader that is it; it is private and
    // exempt from the per-Pack source cap. mode is per source: 'on' (normal),
    // 'fold' (Show less: a day's older items from that source fold into one
    // row) or 'hidden' (never shown, still listed so it can be restored).
    `ALTER TABLE feed_mixes ADD COLUMN is_my_feed INTEGER NOT NULL DEFAULT 0`,
    `ALTER TABLE feed_mixes ADD COLUMN started_from_headlines_at TEXT`,
    `ALTER TABLE feed_mix_sources ADD COLUMN mode TEXT NOT NULL DEFAULT 'on'`,
    // wire_eligible: gates whether a feed's imported items can appear in
    // the SHARED, unfiltered wire (N38YO's main feed, GET /api/dispatches
    // with no outlet filter, and "Headlines: Best in the World"'s
    // auto-sync top-60) — see WIRE_ELIGIBLE_FALSE_BEATS below. Defaults to
    // 1 (eligible) so every pre-existing feed keeps behaving exactly as it
    // always has; a feed only gets set to 0 deliberately (e.g. Pop Culture
    // outlets, which still need real dispatches rows so their OWN Packs
    // and RSS export work, just never mixed into the political wire).
    // Outlet-scoped queries (a specific Pack's own items, that Pack's RSS
    // feed) are never filtered by this — a reader who explicitly picked a
    // Pack should always see everything in it.
    `ALTER TABLE feeds ADD COLUMN wire_eligible INTEGER NOT NULL DEFAULT 1`,
    // Read-limit fix (Oct 2026): without these, every wire query did a full
    // scan + sort of ~64K dispatches rows even with LIMIT 1. The wire index
    // matches ORDER BY pinned DESC, date DESC, id DESC so SQLite can walk it
    // in order and stop early.
    `CREATE INDEX IF NOT EXISTS idx_dispatches_wire ON dispatches(pinned, date, id)`,
    `CREATE INDEX IF NOT EXISTS idx_dispatches_beat_wire ON dispatches(beat, pinned, date, id)`,
    `CREATE INDEX IF NOT EXISTS idx_dispatches_outlet ON dispatches(outlet)`,
    `CREATE INDEX IF NOT EXISTS idx_dispatches_date ON dispatches(date, id)`,
  ]) {
    try { await dbRun(stmt); } catch { /* column already exists */ }
  }
}

// one-time migration: older deployments have `feed_url TEXT NOT NULL UNIQUE`,
// which blocks adding an outlet with only a Bluesky handle and no RSS feed.
// SQLite/libSQL can't drop a NOT NULL constraint with ALTER TABLE, so rebuild
// the table. Uses explicit column names on both sides so it's safe regardless
// of the physical column order any past ALTER TABLE ADD COLUMN left behind.
async function migrateFeedUrlNullable() {
  const cols = await dbAll(`PRAGMA table_info(feeds)`);
  const feedUrlCol = cols.find(c => c.name === "feed_url");
  if (!feedUrlCol || feedUrlCol.notnull === 0) return; // already nullable (or fresh install)
  console.log("Migrating feeds table: making feed_url nullable so Bluesky-only outlets can be added...");
  await dbRun(`ALTER TABLE feeds RENAME TO feeds_old`);
  await dbRun(`CREATE TABLE feeds (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    outlet TEXT NOT NULL,
    default_author TEXT,
    feed_url TEXT UNIQUE,
    tip_url TEXT,
    subscribe_url TEXT,
    bluesky_handle TEXT,
    youtube_channel_id TEXT,
    submission_status TEXT NOT NULL DEFAULT 'approved',
    fallback_beat TEXT NOT NULL DEFAULT 'Indie Media',
    beat_keywords TEXT NOT NULL DEFAULT '{}',
    items_per_feed INTEGER NOT NULL DEFAULT 3,
    feed_type TEXT NOT NULL DEFAULT 'outlet',
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`);
  await dbRun(`
    INSERT INTO feeds (id, outlet, default_author, feed_url, tip_url, subscribe_url, bluesky_handle, fallback_beat, beat_keywords, items_per_feed, feed_type, created_at)
    SELECT id, outlet, default_author, feed_url, tip_url, subscribe_url, bluesky_handle, fallback_beat, beat_keywords, items_per_feed, feed_type, created_at FROM feeds_old
  `);
  await dbRun(`DROP TABLE feeds_old`);
  console.log("feeds table migration complete.");
}

// one-time migration: if feeds.json exists and the feeds table is empty, import it
async function migrateFeedsJsonIfNeeded() {
  const existing = (await dbGet(`SELECT COUNT(*) AS n FROM feeds`)).n;
  if (existing > 0) return;
  try {
    const feeds = JSON.parse(await readFile(path.join(__dirname, "feeds.json"), "utf8"));
    for (const f of feeds) {
      await dbRun(
        `INSERT OR IGNORE INTO feeds (outlet, default_author, feed_url, fallback_beat, beat_keywords, items_per_feed)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [f.outlet, f.defaultAuthor || "", f.feedUrl, f.fallbackBeat || "Indie Media", JSON.stringify(f.beatKeywords || {}), f.itemsPerFeed || 3]
      );
    }
    console.log(`Migrated ${feeds.length} feed(s) from feeds.json into the database.`);
  } catch { /* no feeds.json, nothing to migrate */ }
}

// Wire-eligibility gate, as a subquery against the small feeds table instead
// of a LEFT JOIN (the join defeated index-ordered early stopping). Outlets
// with no feeds row still count as eligible, same as the old COALESCE.
const WIRE_OK_SQL = `d.outlet NOT IN (SELECT outlet FROM feeds WHERE wire_eligible = 0 AND outlet IS NOT NULL)`;
// Max rows GET /api/dispatches returns. It used to return the entire table.
const WIRE_MAX_ROWS = Math.min(Math.max(Number(process.env.WIRE_MAX_ROWS) || 1500, 200), 1500); // env lets the cap be lowered on Render without a deploy
// Eligible outlets that actually have dispatches, driven from the ~255-row
// feeds table with an index probe each, instead of SELECT DISTINCT over 64K rows.
const WIRE_OUTLETS_SQL = `SELECT f.outlet FROM feeds f
  WHERE f.outlet IS NOT NULL AND COALESCE(f.wire_eligible, 1) != 0
    AND EXISTS (SELECT 1 FROM dispatches d WHERE d.outlet = f.outlet)
  ORDER BY f.outlet ASC`;

// one-time migration: old rows stored "Jul 18" style text which sorts
// alphabetically, not chronologically (e.g. "Jun" < "Jul" as text but
// scrambles once months mix). Convert those to sortable ISO dates.
async function migrateDateFormats() {
  // Gated: this used to scan all of dispatches on EVERY boot. Once it has run
  // clean, the importer only writes ISO dates, so it never needs to again.
  const done = await dbGet(`SELECT value FROM bot_state WHERE key = 'date_formats_migrated'`);
  if (done) return;
  const rows = await dbAll(`SELECT id, date FROM dispatches WHERE date IS NOT NULL AND date != ''`);
  let fixed = 0;
  for (const row of rows) {
    if (/^\d{4}-\d{2}-\d{2}/.test(row.date)) continue; // already ISO (date-only or full timestamp)
    const parsed = new Date(`${row.date}, 2026`);
    if (!isNaN(parsed)) {
      await dbRun(`UPDATE dispatches SET date = ? WHERE id = ?`, [parsed.toISOString().slice(0, 10), row.id]);
      fixed++;
    }
  }
  if (fixed) console.log(`Migrated ${fixed} dispatch date(s) to sortable ISO format.`);
  await dbRun(`INSERT INTO bot_state (key, value) VALUES ('date_formats_migrated', '1') ON CONFLICT(key) DO UPDATE SET value = excluded.value`);
}


// One-time repair: recent headlines/excerpts saved with undecoded entities
// (e.g. "Fl&aacute;vio"). Limited to the last 30 days so it stays cheap.
// One-time: keep the People-style shopping/celebrity feed (feeds-api.dotdashmeredith.com) off the
// shared news wire and out of Top Stories. Sets wire_eligible = 0 on matching registry rows; nothing
// is deleted, and an admin can flip it back. Guarded by bot_state so it never runs twice.
async function isolateDotdashFeeds() {
  const done = await dbGet(`SELECT value FROM bot_state WHERE key = 'dotdash_isolated'`);
  if (done) return;
  const r = await dbRun(`UPDATE feeds SET wire_eligible = 0 WHERE feed_url LIKE '%dotdashmeredith.com%' OR outlet LIKE '%dotdashmeredith%'`);
  console.log(`Isolated dotdashmeredith feeds from the wire (${r && r.rowsAffected != null ? r.rowsAffected : "?"} row(s)).`);
  await dbRun(`INSERT OR REPLACE INTO bot_state (key, value) VALUES ('dotdash_isolated', '1')`);
}

async function migrateEntityHeadlines() {
  const done = await dbGet(`SELECT value FROM bot_state WHERE key = 'entity_headlines_migrated'`);
  if (done) return;
  const cutoff = new Date(Date.now() - 30 * 86400000).toISOString().slice(0, 10);
  const rows = await dbAll(`SELECT id, headline, excerpt FROM dispatches WHERE date >= ?`, [cutoff]);
  let fixed = 0;
  for (const r of rows) {
    const h = r.headline && /&[#A-Za-z0-9]+;/.test(r.headline) ? stripHtml(r.headline) : r.headline;
    const e = r.excerpt && /&[#A-Za-z0-9]+;/.test(r.excerpt) ? stripHtml(r.excerpt) : r.excerpt;
    if (h !== r.headline || e !== r.excerpt) {
      await dbRun(`UPDATE dispatches SET headline = ?, excerpt = ? WHERE id = ?`, [h, e, r.id]);
      fixed++;
    }
  }
  if (fixed) console.log(`Repaired entities in ${fixed} recent dispatch(es).`);
  await dbRun(`INSERT INTO bot_state (key, value) VALUES ('entity_headlines_migrated', '1') ON CONFLICT(key) DO UPDATE SET value = excluded.value`);
}

// ---------- auto-seed on startup if the database is empty ----------
const STARTER_DISPATCHES = [
  { name:"Marisa Kabas", outlet:"The Handbasket", beat:"Politics", date:"2026-07-08",
    headline:"The warning signs on a Maine Senate candidate were there long before the headline-grabbing allegation",
    excerpt:"A look at how a candidate's allies kept building him up as a model of positive masculinity while brushing off months of red flags.",
    link:"https://www.thehandbasket.co/p/graham-platner-rape-accusation-maine-senate", pinned:1 },
  { name:"Marisa Kabas", outlet:"The Handbasket", beat:"Courts & Rights", date:"2026-06-29",
    headline:"An exclusive excerpt on a former HUD attorney's fight against the administration",
    excerpt:"A book excerpt following one civil rights lawyer's decision to push back from inside the system.",
    link:"https://www.thehandbasket.co/p/on-courage-excerpt-paul-osadebe-julia-angwin-ami-fields-meyer" },
  { name:"Kim Kelly", outlet:"The Handbasket", beat:"Labor", date:"2026-06-26",
    headline:"A 19th-century labor massacre and a present-day prison sentence, read side by side",
    excerpt:"A guest essay drawing a line from the Haymarket affair to a recent, unusually harsh sentencing.",
    link:"https://www.thehandbasket.co/p/haymarket-prairieland-sentencing-kim-kelly" },
  { name:"Marisa Kabas", outlet:"The Handbasket", beat:"Politics", date:"2026-06-24",
    headline:"How some progressive Jewish New Yorkers are decoupling their faith from Zionism at the ballot box",
    excerpt:"A dispatch on a shifting political identity taking shape in New York City primaries.",
    link:"https://www.thehandbasket.co/p/progressive-jewish-new-yorkers-brad-lander-primary" },
  { name:"Marisa Kabas", outlet:"The Handbasket", beat:"Immigration", date:"2026-06-18",
    headline:"What it actually means that ICE is getting rid of seven detention warehouses",
    excerpt:"A Q&A digging into the real significance behind the agency shedding a batch of facilities.",
    link:"https://www.thehandbasket.co/p/ice-warehouses-offloading-project-salt-box-q-and-a" },
  { name:"Lee Hurley", outlet:"The Handbasket", beat:"Foreign Policy", date:"2026-06-16",
    headline:"Pinning Belfast's racist violence on one billionaire lets everyone else off the hook",
    excerpt:"A guest essay arguing a single online figure makes for a convenient scapegoat, but the causes run deeper.",
    link:"https://www.thehandbasket.co/p/elon-musk-belfast-pogrom-lee-hurley" },
  { name:"Marisa Kabas", outlet:"The Handbasket", beat:"Media", date:"2026-06-03",
    headline:"Two very different paths for women in media, and what journalists actually owe people",
    excerpt:"A personal reflection comparing two contrasting career paths in journalism right now.",
    link:"https://www.thehandbasket.co/p/bari-weiss-cbs-scott-pelley-marisa-kabas" },
  { name:"Marisa Kabas", outlet:"The Handbasket", beat:"Immigration", date:"2026-05-29",
    headline:"On the ground reporting from inside a violent ICE detention standoff in New Jersey",
    excerpt:"First-hand, on-site reporting on conditions and clashes at a New Jersey detention facility.",
    link:"https://www.thehandbasket.co/p/delaney-hall-hunger-strike-newark-new-jersey-ice-violence-protests" },
  { name:"Marisa Kabas", outlet:"The Handbasket", beat:"Courts & Rights", date:"2026-05-25",
    headline:"A conversation with one of the activists cleared after a grand jury misconduct finding",
    excerpt:"A Q&A with a member of a group of activists who had charges against them dropped.",
    link:"https://www.thehandbasket.co/p/kat-abughazaleh-broadview-six-grand-jury-charges-dropped" },
];

async function autoSeedIfEmpty() {
  const anyRow = await dbGet(`SELECT 1 AS n FROM dispatches LIMIT 1`);
  if (anyRow) return;
  let added = 0;
  for (const d of STARTER_DISPATCHES) {
    const info = await dbRun(
      `INSERT OR IGNORE INTO dispatches (name, outlet, beat, date, headline, excerpt, link, pinned)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [d.name, d.outlet, d.beat, d.date, d.headline, d.excerpt || "", d.link, d.pinned ? 1 : 0]
    );
    if (info.changes) added++;
  }
  console.log(`Auto-seeded ${added} starter dispatch(es) (database was empty).`);
}

// ---------- curated starting YouTube channel list ----------
// Jason's confirmed list. Two entries (Democracy Now!, Degenerate Art) have
// no @handle on YouTube, so they're stored as their legacy username / raw
// channel ID instead — see SESSION-NOTES-youtube-video-feed for how each
// was resolved.
const STARTER_YOUTUBE_CHANNELS = [
  { outlet: "More Perfect Union", youtube_channel_id: "moreperfectunion" },
  { outlet: "Democracy Now!", youtube_channel_id: "democracynow" },
  { outlet: "Degenerate Art", youtube_channel_id: "UCGbfp7gMn8nk0SUTb9ooCuw" },
  { outlet: "PBS NewsHour", youtube_channel_id: "PBSNewsHour" },
  { outlet: "MS NOW", youtube_channel_id: "msnow" },
  { outlet: "Second Thought", youtube_channel_id: "SecondThought" },
  { outlet: "emptywheel", youtube_channel_id: "emptywheel" },
  { outlet: "The Daily Show", youtube_channel_id: "TheDailyShow" },
  { outlet: "Last Week Tonight", youtube_channel_id: "LastWeekTonight" },
  { outlet: "Majority Report", youtube_channel_id: "TheMajorityReport" },
];

// Idempotent: matches an existing outlet by name (case-insensitive) first
// and just attaches a channel id if it's missing one, rather than creating
// ---------- RSS Packs® Branding: official "Headlines: Best in the World" ----------
// The flagship RSS Pack. Per the locked decision, this is NOT a hand-picked
// subset — it IS the existing default blend of curated outlets already
// powering the unfiltered Wire, auto-synced rather than a separately
// maintained source list that could drift out of sync. It's implemented as
// a single seeded, unchanging feed_mixes row (is_official=1, auto_sync=1)
// whose actual sources/items are resolved LIVE at request time in
// resolveMixSources() (see below) rather than stored in feed_mix_sources —
// so there is nothing to keep in sync, it always reflects whatever outlets
// currently have dispatches live.
//
// is_official vs. auto_sync: is_official just means "admin-curated/
// featured," used to exclude a Pack from the general reader-made directory
// and reader self-edit surfaces. auto_sync means "no stored source list —
// pull live from dispatches instead," which is true ONLY of this one
// flagship row. An admin can create other real, editor-picked official
// Packs (see POST /api/admin/mixes below) that are is_official=1 but
// auto_sync=0 — those have a genuine, editable feed_mix_sources list like
// any reader-made Pack, just admin-owned and featured.
const OFFICIAL_HEADLINES_SPRAY_SLUG = "headlines-best-in-the-world";
// One-time backfill: copy any existing feed_mixes.topic_id values into the
// new feed_mix_topics join table, so mixes tagged before the multi-tag
// change keep their topic. Idempotent — INSERT OR IGNORE means a mix
// already present in the join table (e.g. re-run on restart) is a no-op.
// The old topic_id column is left in place afterward, just no longer the
// live source of truth.
async function migrateTopicIdToJoinTable() {
  const rows = await dbAll(`SELECT id, topic_id FROM feed_mixes WHERE topic_id IS NOT NULL`);
  for (const row of rows) {
    try {
      await dbRun(`INSERT OR IGNORE INTO feed_mix_topics (mix_id, topic_id) VALUES (?, ?)`, [row.id, row.topic_id]);
    } catch { /* already migrated */ }
  }
}

async function seedOfficialHeadlinesSpray() {
  const existing = await dbGet(`SELECT id, auto_sync FROM feed_mixes WHERE slug = ?`, [OFFICIAL_HEADLINES_SPRAY_SLUG]);
  if (existing) {
    // Backfill for a row created before auto_sync existed as its own
    // column (see the is_official/auto_sync split note above) — makes
    // sure the flagship's live-dispatch behavior survives the migration.
    if (!existing.auto_sync) await dbRun(`UPDATE feed_mixes SET auto_sync = 1 WHERE id = ?`, [existing.id]);
    return;
  }
  // creator_user_id has no FK constraint; 0 is a safe "system" sentinel since
  // real users.id starts at 1 (AUTOINCREMENT) and never reaches 0.
  await dbRun(
    `INSERT INTO feed_mixes (slug, name, creator_user_id, location_label, is_public, is_official, auto_sync)
     VALUES (?, 'Headlines: Best in the World', 0, NULL, 1, 1, 1)`,
    [OFFICIAL_HEADLINES_SPRAY_SLUG]
  );
}

// Idempotent starter set for the News/Fun/Work leaf topics under the
// four-branch taxonomy (News/Fun/Work/Local). Local has NO fixed leaves —
// it uses the existing free-text location_label field on an RSS Pack instead
// of a topic tag. Matches by slug first (INSERT OR IGNORE), so this is
// safe to run on every boot and safe if Jason later renames/removes one
// via admin — it will never resurrect a deleted topic under a different
// row, only skip re-inserting a slug that already exists.
const STARTER_LEAF_TOPICS = [
  ["Politics", "news"], ["Climate Change", "news"], ["Workers' Rights", "news"],
  ["Voting Rights", "news"], ["Data Centers", "news"], ["Indie Media", "news"],
  ["Online Disinformation", "news"], ["Healthcare", "news"],
  ["Sports", "fun"], ["Music", "fun"], ["Movies", "fun"], ["Travel", "fun"], ["Fandom", "fun"],
  ["Literature", "fun"], ["History", "fun"], ["Science", "fun"],
  ["Productivity", "work"], ["Stocks & Investing", "work"], ["Social Investing", "work"],
  ["Journalist Profile-Building", "work"], ["Individual Brand-Building", "work"],
];
async function seedLeafTopics() {
  for (const [name, category] of STARTER_LEAF_TOPICS) {
    const slug = slugify(name);
    const existing = await dbGet(`SELECT id FROM topics WHERE slug = ?`, [slug]);
    if (existing) continue;
    await dbRun(
      `INSERT INTO topics (name, slug, status, category, suggested_by_user_id) VALUES (?, ?, 'approved', ?, NULL)`,
      [name, slug, category]
    );
  }
}

// Idempotent starter set for three core topical RSS Packs (Climate,
// Online Disinformation, Healthcare) — matches by outlet name first
// (INSERT OR IGNORE-equivalent skip), same pattern as STARTER_YOUTUBE_CHANNELS
// above. Feed URLs are researched, real-outlet best-guesses (same caveat as
// every other outlet in this codebase's seed lists) — the existing feed
// import job will fail soft on any that are stale, and Jason can fix a URL
// later in admin without touching this list.
const STARTER_CORE_PACKS = [
  {
    name: "Climate Watch",
    topicSlug: "climate-change",
    outlets: [
      { outlet: "Inside Climate News", feed_url: "https://insideclimatenews.org/feed/" },
      { outlet: "Grist", feed_url: "https://grist.org/feed/" },
      { outlet: "DeSmog", feed_url: "https://www.desmog.com/feed/" },
      { outlet: "The Narwhal", feed_url: "https://thenarwhal.ca/feed/" },
      { outlet: "Heated", feed_url: "https://heated.world/feed" },
      { outlet: "Earth.Org", feed_url: "https://earth.org/feed/" },
    ],
  },
  {
    name: "Online Disinformation",
    topicSlug: "online-disinformation",
    outlets: [
      { outlet: "Popular Information", feed_url: "https://popular.info/feed" },
      { outlet: "Tech Policy Press", feed_url: "https://www.techpolicy.press/feed" },
      { outlet: "Media Matters for America", feed_url: "https://www.mediamatters.org/rss" },
      { outlet: "Poynter", feed_url: "https://www.poynter.org/feed/" },
      { outlet: "Columbia Journalism Review", feed_url: "https://www.cjr.org/feed" },
    ],
  },
  {
    name: "Healthcare",
    topicSlug: "healthcare",
    outlets: [
      { outlet: "KFF Health News", feed_url: "https://kffhealthnews.org/feed/" },
      { outlet: "STAT News", feed_url: "https://www.statnews.com/feed/" },
      { outlet: "The Incidental Economist", feed_url: "https://theincidentaleconomist.com/feed" },
      { outlet: "ProPublica — Health Care", feed_url: "https://www.propublica.org/topics/health-care/feed" },
      { outlet: "Modern Healthcare", feed_url: "https://www.modernhealthcare.com/rss" },
    ],
  },
];

async function seedCorePacks() {
  const existingFeeds = await dbAll(`SELECT id, outlet, feed_url FROM feeds`);
  const byOutletLower = new Map(existingFeeds.map(f => [f.outlet.toLowerCase(), f]));
  // Also index by feed_url: a researched outlet in STARTER_CORE_PACKS can
  // share a feed_url with an already-seeded outlet under a DIFFERENT name
  // (e.g. an earlier session's outlet-seed list already added the same
  // publication under slightly different wording). Matching on outlet name
  // alone missed this and crashed the whole boot sequence on feeds.feed_url's
  // UNIQUE constraint the first time it happened in production.
  const byFeedUrl = new Map(existingFeeds.filter(f => f.feed_url).map(f => [f.feed_url.trim(), f]));
  let feedsInserted = 0, packsCreated = 0, feedUrlReused = 0;

  for (const pack of STARTER_CORE_PACKS) {
    const resolvedOutlets = [];
    for (const o of pack.outlets) {
      const byName = byOutletLower.get(o.outlet.toLowerCase());
      let match = byName || byFeedUrl.get(o.feed_url.trim());
      if (match && !byName) {
        feedUrlReused++;
        console.warn(`Core Pack seed: "${o.outlet}"'s feed_url already exists under outlet "${match.outlet}" — reusing that row instead of inserting a duplicate.`);
      }
      if (!match) {
        const info = await dbRun(
          `INSERT INTO feeds (outlet, default_author, feed_url, tip_url, subscribe_url, fallback_beat, beat_keywords, items_per_feed, bluesky_handle, feed_type, youtube_channel_id, submission_status)
           VALUES (?, '', ?, '', '', 'Indie Media', '{}', 3, '', 'outlet', NULL, 'approved')`,
          [o.outlet, o.feed_url]
        );
        match = { id: info.lastInsertRowid, outlet: o.outlet, feed_url: o.feed_url };
        byOutletLower.set(o.outlet.toLowerCase(), match);
        byFeedUrl.set(o.feed_url.trim(), match);
        feedsInserted++;
      }
      if (byName && match.fallback_beat === "Podcast" && (o.tip_url || o.subscribe_url)) {
        const row = await dbGet(`SELECT tip_url, subscribe_url FROM feeds WHERE id = ?`, [match.id]);
        if (row && !(row.tip_url || "").trim() && !(row.subscribe_url || "").trim()) {
          await dbRun(`UPDATE feeds SET tip_url = ?, subscribe_url = ? WHERE id = ?`, [o.tip_url || "", o.subscribe_url || "", match.id]);
        }
      }
      resolvedOutlets.push(match.outlet);
    }

    const slug = slugify(pack.name);
    const existingPack = await dbGet(`SELECT id FROM feed_mixes WHERE slug = ?`, [slug]);
    if (existingPack) continue; // idempotent — don't touch a Pack that already exists

    const info = await dbRun(
      `INSERT INTO feed_mixes (slug, name, creator_user_id, location_label, is_public, is_official, auto_sync)
       VALUES (?, ?, 0, NULL, 1, 1, 0)`,
      [slug, pack.name]
    );
    for (let i = 0; i < resolvedOutlets.length; i++) {
      await dbRun(
        `INSERT INTO feed_mix_sources (mix_id, source_type, outlet, custom_source_id, sort_order) VALUES (?, 'admin_outlet', ?, NULL, ?)`,
        [info.lastInsertRowid, resolvedOutlets[i], i]
      );
    }
    const topic = await dbGet(`SELECT id FROM topics WHERE slug = ?`, [pack.topicSlug]);
    if (topic) {
      await dbRun(`INSERT OR IGNORE INTO feed_mix_topics (mix_id, topic_id) VALUES (?, ?)`, [info.lastInsertRowid, topic.id]);
    }
    packsCreated++;
  }
  if (feedsInserted || packsCreated || feedUrlReused) {
    console.log(`Core Pack seed: inserted ${feedsInserted} feed(s), created ${packsCreated} Pack(s)${feedUrlReused ? `, reused ${feedUrlReused} existing feed_url(s)` : ""}.`);
  }
}

// Pop Culture RSS Packs — researched in POP-CULTURE-PACKS-DRAFT.md, seeded
// here for the first time, then VERIFIED via live web search in a follow-up
// session (the sandbox itself still can't reach these domains directly, but
// web_search/web_fetch on FeedSpot/Wikipedia/GitHub listings let real URLs
// be confirmed instead of guessed). Verification results:
// - CORRECTED (original guess was wrong): The A.V. Club (avclub.com/rss,
//   not /feed/rss), Complex Music (assets.complex.com/feeds/channels/
//   music.xml, a completely different domain), PopCrush (category slug is
//   music-news, not music), BrooklynVegan (plain /feed/, not the category
//   path), Aquarium Drunkard (a Feedburner URL, not the bare domain),
//   RealGM (/rss/wiretap.xml, not a generic /feed).
// - DROPPED, confirmed dead/feedless: HotNewHipHop (no native feed found,
//   only third-party-generated ones), HipHopDX (Wikipedia: the domain
//   itself now redirects to Instagram as of 2026), Bandcamp Daily (native
//   feed was removed site-wide per a public bridge-request thread), The
//   Ringer NFL/NBA (FeedSpot itself has to "Generate" a feed for it — no
//   native one found), 247Sports/On3/College Football News (same —
//   "Generate RSS" only, no confirmed native URL for any of the three,
//   which is why the College Sports pack is gone entirely below).
// - CONFIRMED CORRECT as originally guessed: everything else, including
//   Rue Morgue, THR, ComingSoon.net, Film Comment, TVLine, Consequence,
//   Saving Country Music, Obscure Sound, Billboard, HoopsHype, SLAM,
//   Baseball Prospectus, and The Athletic's /athletic/rss/<section>
//   pattern (confirmed via a live MLB-section example).
const STARTER_POP_CULTURE_PACKS = [
  {
    name: "Horror", topicSlug: "movies",
    outlets: [
      { outlet: "Bloody Disgusting", feed_url: "https://bloody-disgusting.com/feed" },
      { outlet: "Dread Central", feed_url: "https://dreadcentral.com/feed" },
      { outlet: "Fangoria", feed_url: "https://fangoria.com/feed" },
      { outlet: "Rue Morgue", feed_url: "https://rue-morgue.com/feed/" },
      { outlet: "iHorror", feed_url: "https://ihorror.com/feed" },
    ],
  },
  {
    name: "Awards / Oscars-Prestige", topicSlug: "movies",
    outlets: [
      { outlet: "IndieWire", feed_url: "https://www.indiewire.com/feed/" },
      { outlet: "Variety", feed_url: "https://variety.com/feed/", is_corporate: true, parent_company: "Penske Media Corporation" },
      { outlet: "Deadline", feed_url: "https://deadline.com/feed/", is_corporate: true, parent_company: "Penske Media Corporation" },
      { outlet: "The Hollywood Reporter", feed_url: "https://www.hollywoodreporter.com/c/movies/feed/" },
    ],
  },
  {
    name: "Blockbusters / Franchise", topicSlug: "movies",
    outlets: [
      { outlet: "ScreenRant", feed_url: "https://screenrant.com/feed/" },
      { outlet: "Collider", feed_url: "https://collider.com/feed/" },
      { outlet: "MovieWeb", feed_url: "https://movieweb.com/feed/" },
      { outlet: "ComingSoon.net", feed_url: "https://www.comingsoon.net/feed" },
    ],
  },
  {
    name: "Indie / A24-type", topicSlug: "movies",
    outlets: [
      { outlet: "Film Comment", feed_url: "https://www.filmcomment.com/feed/" },
      { outlet: "Filmmaker Magazine", feed_url: "https://filmmakermagazine.com/feed/" },
      { outlet: "Film Threat", feed_url: "https://filmthreat.com/feed/" },
      { outlet: "IndieWire", feed_url: "https://www.indiewire.com/feed/" }, // same row as Awards pack, reused
    ],
  },
  {
    name: "Streaming & TV", topicSlug: "movies",
    outlets: [
      { outlet: "TVLine", feed_url: "https://tvline.com/feed/" },
      { outlet: "Decider", feed_url: "https://decider.com/feed/" },
      { outlet: "TV Insider", feed_url: "https://www.tvinsider.com/feed/" },
      { outlet: "The A.V. Club", feed_url: "https://www.avclub.com/rss" }, // corrected — see header comment
    ],
  },
  {
    name: "Hip-Hop/R&B", topicSlug: "music",
    outlets: [
      // HotNewHipHop and HipHopDX dropped — see header comment
      { outlet: "Complex Music", feed_url: "https://assets.complex.com/feeds/channels/music.xml" }, // corrected
      { outlet: "Rap Radar", feed_url: "https://rapradar.com/feed" },
      { outlet: "HipHopWired", feed_url: "https://hiphopwired.com/feed" },
    ],
  },
  {
    name: "Pop", topicSlug: "music",
    outlets: [
      { outlet: "Billboard", feed_url: "https://www.billboard.com/feed/", is_corporate: true, parent_company: "Penske Media Corporation" },
      { outlet: "Idolator", feed_url: "https://idolator.com/feed" },
      { outlet: "PopCrush", feed_url: "https://popcrush.com/category/music-news/feed/" }, // corrected
    ],
  },
  {
    name: "Rock/Alternative", topicSlug: "music",
    outlets: [
      { outlet: "Stereogum", feed_url: "https://www.stereogum.com/feed/" },
      { outlet: "Consequence", feed_url: "https://consequence.net/feed/" },
      { outlet: "Loudwire", feed_url: "https://loudwire.com/feed" },
      { outlet: "BrooklynVegan", feed_url: "https://www.brooklynvegan.com/feed/" }, // corrected
    ],
  },
  {
    name: "Country", topicSlug: "music",
    outlets: [
      { outlet: "Taste of Country", feed_url: "https://tasteofcountry.com/feed" },
      { outlet: "Whiskey Riff", feed_url: "https://whiskeyriff.com/feed" },
      { outlet: "Saving Country Music", feed_url: "https://www.savingcountrymusic.com/feed/" },
    ],
  },
  {
    name: "Indie/Underground", topicSlug: "music",
    outlets: [
      // Bandcamp Daily dropped — see header comment
      { outlet: "Gorilla vs. Bear", feed_url: "https://gorillavsbear.net/feed" },
      { outlet: "Aquarium Drunkard", feed_url: "https://feeds.feedburner.com/AnAquariumDrunkard" }, // corrected
      { outlet: "Obscure Sound", feed_url: "https://www.obscuresound.com/feed" },
    ],
  },
  {
    name: "NFL", topicSlug: "sports",
    outlets: [
      // The Ringer (NFL) dropped — see header comment
      { outlet: "Pro Football Focus", feed_url: "https://www.pff.com/feed" },
      { outlet: "ESPN NFL", feed_url: "https://www.espn.com/espn/rss/nfl/news", is_corporate: true, parent_company: "The Walt Disney Company" },
      { outlet: "Pro Football Talk", feed_url: "https://profootballtalk.nbcsports.com/feed/", is_corporate: true, parent_company: "NBCUniversal" },
    ],
  },
  {
    name: "NBA", topicSlug: "sports",
    outlets: [
      // The Ringer (NBA) dropped — see header comment
      { outlet: "HoopsHype", feed_url: "https://hoopshype.com/feed/" },
      { outlet: "RealGM", feed_url: "https://basketball.realgm.com/rss/wiretap.xml" }, // corrected
      { outlet: "SLAM", feed_url: "https://www.slamonline.com/feed/" },
    ],
  },
  {
    name: "MLB", topicSlug: "sports",
    outlets: [
      { outlet: "MLB Trade Rumors", feed_url: "https://www.mlbtraderumors.com/feed" },
      { outlet: "FanGraphs", feed_url: "https://blogs.fangraphs.com/feed/" },
      { outlet: "Baseball Prospectus", feed_url: "https://www.baseballprospectus.com/feed/" },
    ],
  },
  {
    name: "Soccer (Premier League/global)", topicSlug: "sports",
    outlets: [
      { outlet: "The Guardian Football", feed_url: "https://www.theguardian.com/football/rss" },
      { outlet: "The Athletic Football", feed_url: "https://www.nytimes.com/athletic/rss/football", is_corporate: true, parent_company: "The New York Times Company" },
      { outlet: "90min", feed_url: "https://www.90min.com/posts.rss" },
    ],
  },
  // College Sports pack REMOVED — 247Sports, On3, and College Football
  // News all turned out to have no confirmed native RSS feed (FeedSpot
  // itself only offers a "Generate RSS" third-party proxy for each), so
  // the pack would have shipped completely empty. Needs different outlet
  // picks entirely if Jason wants a college sports pack.
];

// NOT wired into boot anymore — the wire-leak that made this necessary
// is fixed via wire_eligible (see the migration and seedPopCulturePacks()
// comments above); seedPopCulturePacks() is back in the boot sequence.
// Left defined as a manual escape hatch (e.g. call it once from a
// one-off script) if these ever need pulling entirely again for some
// other reason. Deletes, idempotently: the 15 Pack rows + their source/
// topic links, the feeds themselves, and any `dispatches` rows already
// pulled from those outlets. The `fallback_beat = 'Entertainment'` guard
// on the feeds delete is deliberate — that value is unique to
// seedPopCulturePacks()'s own INSERT, so this can never touch a
// pre-existing feed that happens to share an outlet name for an
// unrelated reason. Safe to run more than once — no-ops once already
// clean.
const POP_CULTURE_OUTLETS_TO_REVERT = STARTER_POP_CULTURE_PACKS.flatMap(p => p.outlets.map(o => o.outlet));
const POP_CULTURE_PACK_SLUGS_TO_REVERT = STARTER_POP_CULTURE_PACKS.map(p => slugify(p.name));

async function revertPopCulturePacks() {
  if (POP_CULTURE_OUTLETS_TO_REVERT.length === 0) return;
  const outletPlaceholders = POP_CULTURE_OUTLETS_TO_REVERT.map(() => "?").join(",");
  const slugPlaceholders = POP_CULTURE_PACK_SLUGS_TO_REVERT.map(() => "?").join(",");

  const mixRows = await dbAll(`SELECT id FROM feed_mixes WHERE slug IN (${slugPlaceholders})`, POP_CULTURE_PACK_SLUGS_TO_REVERT);
  const mixIds = mixRows.map(r => r.id);
  let removedPacks = 0;
  if (mixIds.length) {
    const mixIdPlaceholders = mixIds.map(() => "?").join(",");
    await dbRun(`DELETE FROM feed_mix_topics WHERE mix_id IN (${mixIdPlaceholders})`, mixIds);
    await dbRun(`DELETE FROM feed_mix_sources WHERE mix_id IN (${mixIdPlaceholders})`, mixIds);
    const r = await dbRun(`DELETE FROM feed_mixes WHERE id IN (${mixIdPlaceholders})`, mixIds);
    removedPacks = r.changes || 0;
  }

  const dRes = await dbRun(`DELETE FROM dispatches WHERE outlet IN (${outletPlaceholders})`, POP_CULTURE_OUTLETS_TO_REVERT);
  const fRes = await dbRun(
    `DELETE FROM feeds WHERE fallback_beat = 'Entertainment' AND outlet IN (${outletPlaceholders})`,
    POP_CULTURE_OUTLETS_TO_REVERT
  );
  await dbRun(`DELETE FROM topics WHERE slug = 'movies' AND id NOT IN (SELECT topic_id FROM feed_mix_topics)`);

  if (removedPacks || fRes.changes || dRes.changes) {
    console.log(`Pop Culture Pack REVERT: removed ${removedPacks} Pack(s), ${fRes.changes || 0} feed(s), ${dRes.changes || 0} dispatch item(s) that had leaked into the shared wire.`);
  }
}

// Re-enabled — see the wire_eligible migration and boot-sequence comment
// above. Every inserted feed here gets wire_eligible=0 (last column in
// the INSERT below), which is what actually keeps these out of the
// shared political wire now — not a boot-sequence toggle.
// Outlets and Packs that existed in the FIRST version of this seed
// (deployed as commit 79dc06b) but were removed after this session's
// verification pass. Because the loop below only INSERTS missing rows —
// it never touches a row that already matches by name — a plain redeploy
// of the corrected STARTER_POP_CULTURE_PACKS would silently leave these
// stale rows (and their stale feed_url values) sitting in production.
// This list drives an explicit cleanup pass at the end of
// seedPopCulturePacks() so a redeploy actually converges to the corrected
// state instead of just not re-breaking it going forward.
const RETIRED_POP_CULTURE_OUTLETS = [
  "HotNewHipHop", "HipHopDX", "Bandcamp Daily",
  "The Ringer (NFL)", "The Ringer (NBA)",
  "247Sports", "On3", "College Football News",
];
const RETIRED_POP_CULTURE_PACK_SLUGS = ["college-sports"];

// "Public Media Around the World" — the basic-news pack offered in
// SOURCE!'s "Customize a bit" onboarding. Public/non-profit broadcasters
// only (no state-run outlets). wire_eligible=0 on every NEW feed row so
// these never leak into the shared political wire (same lesson as the
// Pop Culture Packs). Existing registry rows with the same outlet name or
// feed_url (e.g. NPR, PBS) are reused untouched. Idempotent.
const PUBLIC_MEDIA_PACK = {
  name: "Public Media Around the World",
  outlets: [
    { outlet: "BBC News", feed_url: "https://feeds.bbci.co.uk/news/world/rss.xml" },
    { outlet: "NPR News", feed_url: "https://feeds.npr.org/1004/rss.xml" },
    { outlet: "PBS NewsHour", feed_url: "https://www.pbs.org/newshour/feeds/rss/headlines" },
    { outlet: "Deutsche Welle", feed_url: "https://rss.dw.com/xml/rss-en-all" },
    { outlet: "ABC News Australia", feed_url: "https://www.abc.net.au/news/feed/51120/rss.xml" },
    { outlet: "CBC News", feed_url: "https://www.cbc.ca/webfeed/rss/rss-world" },
    { outlet: "RNZ", feed_url: "https://www.rnz.co.nz/rss/world.xml" },
    { outlet: "France 24", feed_url: "https://www.france24.com/en/rss" },
  ],
};

// House Pack descriptions. Fills a description ONLY where a house Pack's is
// empty, matched by exact name, so it never overwrites copy edited in admin.
// Safe to leave in the boot sequence. Outlet names appear only where the
// outlet is stable; counts are left out so the copy does not go stale.
const HOUSE_PACK_DESCRIPTIONS = [
  ["Headlines: Best in the World", "The reporting we would read first today, pulled live from independent outlets across the site and listed newest first."],
  ["Public Media Around the World", "News from public broadcasters in several countries, including the BBC, NPR, PBS NewsHour, DW and CBC. See how the rest of the world covers the day."],
  ["Progressive Podcasts", "Progressive podcasts in one list. New episodes appear as they are published."],
  ["Horror", "Horror news, reviews and interviews from the genre's own outlets."],
  ["Awards / Oscars-Prestige", "Awards-season and prestige film coverage from IndieWire, Variety, Deadline and The Hollywood Reporter."],
  ["Blockbusters / Franchise", "What is opening, what is coming and what fans are arguing about, from ScreenRant, Collider, MovieWeb and ComingSoon.net."],
  ["Indie / A24-type", "Independent and festival film coverage from Film Comment, Filmmaker Magazine, Film Threat and IndieWire."],
  ["Streaming & TV", "TV and streaming news, recaps and what to watch next, from TVLine, Decider, TV Insider and The A.V. Club."],
  ["Hip-Hop/R&B", "Rap and R&B news, interviews and releases."],
  ["Pop", "Pop music news, charts and releases from the outlets that cover them every day."],
  ["Rock/Alternative", "Rock, metal and alternative music news and reviews from Stereogum, Consequence, Loudwire and BrooklynVegan."],
  ["Country", "Country music news and reviews from Taste of Country, Whiskey Riff and Saving Country Music."],
  ["Indie/Underground", "Independent and underground music from Gorilla vs. Bear, Aquarium Drunkard and Obscure Sound."],
  ["NFL", "NFL news, analysis and transactions as they happen."],
  ["NBA", "NBA news, analysis and transactions as they happen."],
  ["MLB", "Baseball news, trade rumors and analysis from MLB Trade Rumors, FanGraphs and Baseball Prospectus."],
  ["Soccer (Premier League/global)", "Premier League and global soccer coverage, including The Guardian and The Athletic."],
];
async function seedPackDescriptions() {
  let filled = 0;
  for (const [name, desc] of HOUSE_PACK_DESCRIPTIONS) {
    const r = await dbRun(
      `UPDATE feed_mixes SET description = ? WHERE name = ? AND creator_user_id = 0 AND (description IS NULL OR description = '')`,
      [desc, name]
    );
    filled += Number(r.rowsAffected || 0);
  }
  if (filled) console.log(`Pack descriptions: filled ${filled} house Pack(s).`);
}

// Tags SOURCE!'s own house Packs with the news topics they belong to, so the
// Browse store's News > Politics chip has something to show. Idempotent
// (INSERT OR IGNORE) and matched by exact Pack name; never removes a tag.
const HOUSE_PACK_TOPICS = [
  ["Headlines: Best in the World", ["politics"]],
  ["Public Media Around the World", ["politics"]],
  ["Progressive Podcasts", ["politics", "indie-media"]],
];
async function seedHouseTopics() {
  for (const [name, slugs] of HOUSE_PACK_TOPICS) {
    const mix = await dbGet(`SELECT id FROM feed_mixes WHERE name = ? AND creator_user_id = 0`, [name]);
    if (!mix) continue;
    for (const slug of slugs) {
      const topic = await dbGet(`SELECT id FROM topics WHERE slug = ?`, [slug]);
      if (topic) await dbRun(`INSERT OR IGNORE INTO feed_mix_topics (mix_id, topic_id) VALUES (?, ?)`, [mix.id, topic.id]);
    }
  }
}

async function seedPublicMediaPack() {
  const existingFeeds = await dbAll(`SELECT id, outlet, feed_url FROM feeds`);
  const byOutletLower = new Map(existingFeeds.map(f => [f.outlet.toLowerCase(), f]));
  const byFeedUrl = new Map(existingFeeds.filter(f => f.feed_url).map(f => [f.feed_url.trim(), f]));
  const resolved = [];
  for (const o of PUBLIC_MEDIA_PACK.outlets) {
    let match = byOutletLower.get(o.outlet.toLowerCase()) || byFeedUrl.get(o.feed_url.trim());
    if (!match) {
      const info = await dbRun(
        `INSERT INTO feeds (outlet, default_author, feed_url, tip_url, subscribe_url, fallback_beat, beat_keywords, items_per_feed, bluesky_handle, feed_type, youtube_channel_id, submission_status, is_corporate, parent_company, wire_eligible)
         VALUES (?, '', ?, '', '', 'World', '{}', 3, '', 'outlet', NULL, 'approved', 0, NULL, 0)`,
        [o.outlet, o.feed_url]
      );
      match = { id: info.lastInsertRowid, outlet: o.outlet, feed_url: o.feed_url };
      byOutletLower.set(o.outlet.toLowerCase(), match);
      byFeedUrl.set(o.feed_url.trim(), match);
    }
    resolved.push(match.outlet);
  }
  const slug = slugify(PUBLIC_MEDIA_PACK.name);
  const existing = await dbGet(`SELECT id FROM feed_mixes WHERE slug = ?`, [slug]);
  if (existing) return;
  const info = await dbRun(
    `INSERT INTO feed_mixes (slug, name, creator_user_id, location_label, is_public, is_official, auto_sync)
     VALUES (?, ?, 0, NULL, 1, 1, 0)`,
    [slug, PUBLIC_MEDIA_PACK.name]
  );
  for (let i = 0; i < resolved.length; i++) {
    await dbRun(
      `INSERT INTO feed_mix_sources (mix_id, source_type, outlet, custom_source_id, sort_order) VALUES (?, 'admin_outlet', ?, NULL, ?)`,
      [info.lastInsertRowid, resolved[i], i]
    );
  }
}

async function seedPopCulturePacks() {
  const existingFeeds = await dbAll(`SELECT id, outlet, feed_url, fallback_beat, is_corporate, parent_company FROM feeds`);
  const byOutletLower = new Map(existingFeeds.map(f => [f.outlet.toLowerCase(), f]));
  const byFeedUrl = new Map(existingFeeds.filter(f => f.feed_url).map(f => [f.feed_url.trim(), f]));
  let feedsInserted = 0, feedsUpdated = 0, packsCreated = 0, feedUrlReused = 0;

  for (const pack of STARTER_POP_CULTURE_PACKS) {
    const resolvedOutlets = [];
    for (const o of pack.outlets) {
      const byName = byOutletLower.get(o.outlet.toLowerCase());
      let match = byName || byFeedUrl.get(o.feed_url.trim());
      if (match && !byName) {
        feedUrlReused++;
        console.warn(`Pop Culture Pack seed: "${o.outlet}"'s feed_url already exists under outlet "${match.outlet}" — reusing that row instead of inserting a duplicate.`);
      }
      if (!match) {
        const info = await dbRun(
          `INSERT INTO feeds (outlet, default_author, feed_url, tip_url, subscribe_url, fallback_beat, beat_keywords, items_per_feed, bluesky_handle, feed_type, youtube_channel_id, submission_status, is_corporate, parent_company, wire_eligible)
           VALUES (?, '', ?, '', '', 'Entertainment', '{}', 3, '', 'outlet', NULL, 'approved', ?, ?, 0)`,
          [o.outlet, o.feed_url, o.is_corporate ? 1 : 0, o.parent_company || null]
        );
        match = { id: info.lastInsertRowid, outlet: o.outlet, feed_url: o.feed_url, fallback_beat: "Entertainment" };
        byOutletLower.set(o.outlet.toLowerCase(), match);
        byFeedUrl.set(o.feed_url.trim(), match);
        feedsInserted++;
      } else if (
        byName && match.fallback_beat === "Entertainment" &&
        (match.feed_url !== o.feed_url || !!match.is_corporate !== !!o.is_corporate || (match.parent_company || null) !== (o.parent_company || null))
      ) {
        // Reconcile a row this same seeder created earlier with a since-
        // corrected feed_url/is_corporate/parent_company. Guarded by the
        // fallback_beat marker so this never touches a pre-existing feed
        // that happens to share an outlet name for an unrelated reason.
        await dbRun(
          `UPDATE feeds SET feed_url = ?, is_corporate = ?, parent_company = ? WHERE id = ?`,
          [o.feed_url, o.is_corporate ? 1 : 0, o.parent_company || null, match.id]
        );
        feedsUpdated++;
      }
      if (byName && match.fallback_beat === "Podcast" && (o.tip_url || o.subscribe_url)) {
        const row = await dbGet(`SELECT tip_url, subscribe_url FROM feeds WHERE id = ?`, [match.id]);
        if (row && !(row.tip_url || "").trim() && !(row.subscribe_url || "").trim()) {
          await dbRun(`UPDATE feeds SET tip_url = ?, subscribe_url = ? WHERE id = ?`, [o.tip_url || "", o.subscribe_url || "", match.id]);
        }
      }
      resolvedOutlets.push(match.outlet);
    }

    const slug = slugify(pack.name);
    const existingPack = await dbGet(`SELECT id FROM feed_mixes WHERE slug = ?`, [slug]);
    if (existingPack) continue; // idempotent — pack's own source list isn't re-synced once created

    const info = await dbRun(
      `INSERT INTO feed_mixes (slug, name, creator_user_id, location_label, is_public, is_official, auto_sync)
       VALUES (?, ?, 0, NULL, 1, 0, 0)`,
      [slug, pack.name]
    );
    for (let i = 0; i < resolvedOutlets.length; i++) {
      await dbRun(
        `INSERT INTO feed_mix_sources (mix_id, source_type, outlet, custom_source_id, sort_order) VALUES (?, 'admin_outlet', ?, NULL, ?)`,
        [info.lastInsertRowid, resolvedOutlets[i], i]
      );
    }
    const topic = await dbGet(`SELECT id FROM topics WHERE slug = ?`, [pack.topicSlug]);
    if (topic) {
      await dbRun(`INSERT OR IGNORE INTO feed_mix_topics (mix_id, topic_id) VALUES (?, ?)`, [info.lastInsertRowid, topic.id]);
    }
    packsCreated++;
  }

  // Clean up outlets/packs retired from an earlier version of this seed
  // (see RETIRED_POP_CULTURE_OUTLETS/_PACK_SLUGS comment above) — makes a
  // redeploy over already-seeded data actually converge, not just stop
  // re-adding what it no longer defines.
  let retiredOutletsRemoved = 0, retiredPacksRemoved = 0;
  if (RETIRED_POP_CULTURE_OUTLETS.length) {
    const placeholders = RETIRED_POP_CULTURE_OUTLETS.map(() => "?").join(",");
    await dbRun(`DELETE FROM feed_mix_sources WHERE outlet IN (${placeholders})`, RETIRED_POP_CULTURE_OUTLETS);
    await dbRun(`DELETE FROM dispatches WHERE outlet IN (${placeholders})`, RETIRED_POP_CULTURE_OUTLETS);
    const r = await dbRun(
      `DELETE FROM feeds WHERE fallback_beat = 'Entertainment' AND outlet IN (${placeholders})`,
      RETIRED_POP_CULTURE_OUTLETS
    );
    retiredOutletsRemoved = r.changes || 0;
  }
  if (RETIRED_POP_CULTURE_PACK_SLUGS.length) {
    const slugPlaceholders = RETIRED_POP_CULTURE_PACK_SLUGS.map(() => "?").join(",");
    const mixRows = await dbAll(`SELECT id FROM feed_mixes WHERE slug IN (${slugPlaceholders})`, RETIRED_POP_CULTURE_PACK_SLUGS);
    if (mixRows.length) {
      const mixIds = mixRows.map((r) => r.id);
      const idPlaceholders = mixIds.map(() => "?").join(",");
      await dbRun(`DELETE FROM feed_mix_topics WHERE mix_id IN (${idPlaceholders})`, mixIds);
      await dbRun(`DELETE FROM feed_mix_sources WHERE mix_id IN (${idPlaceholders})`, mixIds);
      await dbRun(`DELETE FROM feed_mixes WHERE id IN (${idPlaceholders})`, mixIds);
      retiredPacksRemoved = mixIds.length;
    }
  }

  if (feedsInserted || feedsUpdated || packsCreated || feedUrlReused || retiredOutletsRemoved || retiredPacksRemoved) {
    console.log(
      `Pop Culture Pack seed: inserted ${feedsInserted} feed(s), updated ${feedsUpdated} feed(s), created ${packsCreated} Pack(s)` +
      `${feedUrlReused ? `, reused ${feedUrlReused} existing feed_url(s)` : ""}` +
      `${retiredOutletsRemoved ? `, removed ${retiredOutletsRemoved} retired outlet(s)` : ""}` +
      `${retiredPacksRemoved ? `, removed ${retiredPacksRemoved} retired Pack(s)` : ""}.`
    );
  }
}

// Progressive Podcasts — Jason's list, all 13. 11 verified via live web
// search (FeedSpot/Podnews/Wikidata/official-site listings), same
// diligence as the Pop Culture Pack correction pass; Next Comes What and
// Ball of Thread are Jason's own shows, feed URLs given directly by him.
// wire_eligible defaults to 0 (isolated to this Pack, not mixed into
// the shared political wire) — a deliberate choice given the earlier
// Pop Culture wire-leak lesson this session, even though these are
// topically aligned; Jason can flip this per-outlet in admin if he
// wants them blended into Headlines instead.
// fallback_beat = 'Podcast' (distinct from Pop Culture's 'Entertainment')
// so future reconciliation can target these rows specifically.
const STARTER_PROGRESSIVE_PODCASTS = [
  {
    name: "Progressive Podcasts", topicSlug: "indie-media",
    outlets: [
      { outlet: "Behind the Bastards", feed_url: "https://www.omnycontent.com/d/playlist/e73c998e-6e60-432f-8610-ae210140c5b1/E5F91208-CC7E-4726-A312-AE280140AD11/D64F756D-6D5E-4FAE-B24F-AE280140AD36/podcast.rss", is_corporate: true, parent_company: "iHeartMedia" },
      { outlet: "Why Is This Happening? The Chris Hayes Podcast", feed_url: "https://podcastfeeds.nbcnews.com/why-is-this-happening-with-chris-hayes", is_corporate: true, parent_company: "NBCUniversal" },
      { outlet: "Pod Save America", feed_url: "https://feeds.simplecast.com/dxZsm5kX" },
      { outlet: "Citations Needed", feed_url: "https://citationsneeded.libsyn.com/rss" },
      { outlet: "The Majority Report", feed_url: "https://majorityfm.libsyn.com/rss" },
      { outlet: "5-4", feed_url: "https://feeds.acast.com/public/shows/fivefourpod" },
      { outlet: "Volts", feed_url: "https://api.substack.com/feed/podcast/193024.rss" },
      { outlet: "Daily Blast", feed_url: "https://feeds.megaphone.fm/dailyblast2024" },
      { outlet: "Kagro In the Morning", feed_url: "https://kagrox.libsyn.com/rss" },
      { outlet: "Democracy Now! Audio", feed_url: "https://www.democracynow.org/podcast.xml" },
      { outlet: "The Daily Beans", feed_url: "https://feeds.simplecast.com/bOogzwqU" },
      { outlet: "Next Comes What", feed_url: "https://feeds.libsyn.com/555737/rss" },
      { outlet: "Ball of Thread", feed_url: "https://feeds.libsyn.com/528757/rss" },
      // Added Dec 2026 (feeds found via Apple's lookup, Support pages only where
      // the show's own page was found; blank = none approved yet).
      { outlet: "Native Land Pod", feed_url: "https://www.omnycontent.com/d/playlist/e73c998e-6e60-432f-8610-ae210140c5b1/2ff2787c-f4fa-44c3-901e-b0df01400acb/14e7fc6c-fcbf-4b34-98bc-b0df0140ae06/podcast.rss" },
      { outlet: "Movement Memos", feed_url: "https://feeds.megaphone.fm/movementmemos" },
      { outlet: "Strict Scrutiny", feed_url: "https://audioboom.com/channels/5166629.rss" },
      { outlet: "Intersectionality Matters!", feed_url: "https://feeds.megaphone.fm/RUPRI9984169022" },
      { outlet: "The Red Nation Podcast", feed_url: "https://rss.libsyn.com/shows/219962/destinations/1602425.xml" },
      { outlet: "All My Relations Podcast", feed_url: "https://rss.buzzsprout.com/262196.rss", tip_url: "https://www.patreon.com/allmyrelationspodcast" },
      { outlet: "Hysteria", feed_url: "https://audioboom.com/channels/5166619.rss" },
      { outlet: "Rising Up With Sonali", feed_url: "https://risingupwithsonali.com/feed/podcast/", tip_url: "https://www.risingupwithsonali.com/membership" },
      { outlet: "Our Body Politic", feed_url: "https://feeds.simplecast.com/_xaPhs1s" },
      { outlet: "Pod Save the People", feed_url: "https://audioboom.com/channels/5166625.rss" },
      { outlet: "Latino USA", feed_url: "https://www.omnycontent.com/d/playlist/e73c998e-6e60-432f-8610-ae210140c5b1/eba15fe4-c3fd-4e63-a8f9-b2dc01092685/a324c6a1-2e41-486b-b538-b2dc010926c5/podcast.rss", tip_url: "http://futuromediagroup.org/donate/" },
      { outlet: "Amicus", feed_url: "https://my.slate.com/podcasts/feeds/amicus/" },
      { outlet: "Code Switch", feed_url: "https://feeds.npr.org/510312/podcast.xml" },
    ],
  },
];

// Same idempotent, reconcile-on-change, safety-marker-guarded pattern as
// seedPopCulturePacks() above — see that function's comments for the
// reasoning behind each piece (fallback_beat guard on the UPDATE/DELETE,
// LEFT JOIN reasoning is in the wire_eligible query sites, etc.).
async function seedProgressivePodcasts() {
  const existingFeeds = await dbAll(`SELECT id, outlet, feed_url, fallback_beat, is_corporate, parent_company FROM feeds`);
  const byOutletLower = new Map(existingFeeds.map(f => [f.outlet.toLowerCase(), f]));
  const byFeedUrl = new Map(existingFeeds.filter(f => f.feed_url).map(f => [f.feed_url.trim(), f]));
  let feedsInserted = 0, feedsUpdated = 0, packsCreated = 0, feedUrlReused = 0;

  for (const pack of STARTER_PROGRESSIVE_PODCASTS) {
    const resolvedOutlets = [];
    for (const o of pack.outlets) {
      const byName = byOutletLower.get(o.outlet.toLowerCase());
      let match = byName || byFeedUrl.get(o.feed_url.trim());
      if (match && !byName) {
        feedUrlReused++;
        console.warn(`Progressive Podcasts seed: "${o.outlet}"'s feed_url already exists under outlet "${match.outlet}" — reusing that row instead of inserting a duplicate.`);
      }
      if (!match) {
        const info = await dbRun(
          `INSERT INTO feeds (outlet, default_author, feed_url, tip_url, subscribe_url, fallback_beat, beat_keywords, items_per_feed, bluesky_handle, feed_type, youtube_channel_id, submission_status, is_corporate, parent_company, wire_eligible)
           VALUES (?, '', ?, ?, ?, 'Podcast', '{}', 3, '', 'outlet', NULL, 'approved', ?, ?, 0)`,
          [o.outlet, o.feed_url, o.tip_url || '', o.subscribe_url || '', o.is_corporate ? 1 : 0, o.parent_company || null]
        );
        match = { id: info.lastInsertRowid, outlet: o.outlet, feed_url: o.feed_url, fallback_beat: "Podcast" };
        byOutletLower.set(o.outlet.toLowerCase(), match);
        byFeedUrl.set(o.feed_url.trim(), match);
        feedsInserted++;
      } else if (
        byName && match.fallback_beat === "Podcast" &&
        (match.feed_url !== o.feed_url || !!match.is_corporate !== !!o.is_corporate || (match.parent_company || null) !== (o.parent_company || null))
      ) {
        await dbRun(
          `UPDATE feeds SET feed_url = ?, is_corporate = ?, parent_company = ? WHERE id = ?`,
          [o.feed_url, o.is_corporate ? 1 : 0, o.parent_company || null, match.id]
        );
        feedsUpdated++;
      }
      if (byName && match.fallback_beat === "Podcast" && (o.tip_url || o.subscribe_url)) {
        const row = await dbGet(`SELECT tip_url, subscribe_url FROM feeds WHERE id = ?`, [match.id]);
        if (row && !(row.tip_url || "").trim() && !(row.subscribe_url || "").trim()) {
          await dbRun(`UPDATE feeds SET tip_url = ?, subscribe_url = ? WHERE id = ?`, [o.tip_url || "", o.subscribe_url || "", match.id]);
        }
      }
      resolvedOutlets.push(match.outlet);
    }

    for (const o of pack.outlets) {
      if (!o.tip_url && !o.subscribe_url) continue;
      const nm = o.outlet;
      if (o.tip_url) await dbRun(`UPDATE dispatches SET tip_url = ? WHERE outlet = ? AND (tip_url IS NULL OR tip_url = '')`, [o.tip_url, nm]);
      if (o.subscribe_url) await dbRun(`UPDATE dispatches SET subscribe_url = ? WHERE outlet = ? AND (subscribe_url IS NULL OR subscribe_url = '')`, [o.subscribe_url, nm]);
    }

    const slug = slugify(pack.name);
    const existingPack = await dbGet(`SELECT id FROM feed_mixes WHERE slug = ?`, [slug]);
    if (existingPack) {
      // Unlike a brand-new pack, this one may need new sources added on a
      // later run (e.g. once Next Comes What/Ball of Thread's URLs land).
      // Add any resolved outlet not already in this pack's source list —
      // never removes anything, so a reader's own edits are untouched.
      const existingSources = await dbAll(`SELECT outlet FROM feed_mix_sources WHERE mix_id = ? AND source_type = 'admin_outlet'`, [existingPack.id]);
      const existingOutletSet = new Set(existingSources.map(s => s.outlet));
      const maxOrderRow = await dbGet(`SELECT MAX(sort_order) AS m FROM feed_mix_sources WHERE mix_id = ?`, [existingPack.id]);
      let nextOrder = (maxOrderRow && maxOrderRow.m != null ? maxOrderRow.m : -1) + 1;
      for (const outlet of resolvedOutlets) {
        if (!existingOutletSet.has(outlet)) {
          await dbRun(
            `INSERT INTO feed_mix_sources (mix_id, source_type, outlet, custom_source_id, sort_order) VALUES (?, 'admin_outlet', ?, NULL, ?)`,
            [existingPack.id, outlet, nextOrder++]
          );
        }
      }
      continue;
    }

    const info = await dbRun(
      `INSERT INTO feed_mixes (slug, name, creator_user_id, location_label, is_public, is_official, auto_sync)
       VALUES (?, ?, 0, NULL, 1, 0, 0)`,
      [slug, pack.name]
    );
    for (let i = 0; i < resolvedOutlets.length; i++) {
      await dbRun(
        `INSERT INTO feed_mix_sources (mix_id, source_type, outlet, custom_source_id, sort_order) VALUES (?, 'admin_outlet', ?, NULL, ?)`,
        [info.lastInsertRowid, resolvedOutlets[i], i]
      );
    }
    const topic = await dbGet(`SELECT id FROM topics WHERE slug = ?`, [pack.topicSlug]);
    if (topic) {
      await dbRun(`INSERT OR IGNORE INTO feed_mix_topics (mix_id, topic_id) VALUES (?, ?)`, [info.lastInsertRowid, topic.id]);
    }
    packsCreated++;
  }
  if (feedsInserted || feedsUpdated || packsCreated || feedUrlReused) {
    console.log(`Progressive Podcasts seed: inserted ${feedsInserted} feed(s), updated ${feedsUpdated} feed(s), created ${packsCreated} Pack(s)${feedUrlReused ? `, reused ${feedUrlReused} existing feed_url(s)` : ""}.`);
  }
}

// ONE-TIME step, not a recurring reconciliation — feature every Pack from
// this session's two seeders (Pop Culture + Progressive Podcasts) so they
// aren't buried behind older Packs with real clone counts (see the
// discoverability finding this session — sort order is featured DESC,
// then clone_count DESC, and all of these start at 0 clones). Guarded by
// `featured = 0` so a re-run is a no-op for anything already featured —
// but that same guard means if Jason later un-features one of these
// himself in admin, a later boot would re-feature it right back. This is
// only safe to leave in the boot sequence until that first successful
// run; REMOVE this call from the boot sequence below once confirmed live
// (do not leave it as a permanent step).
const NEWLY_SEEDED_PACK_SLUGS_TO_FEATURE = [
  ...STARTER_POP_CULTURE_PACKS.map(p => slugify(p.name)),
  ...STARTER_PROGRESSIVE_PODCASTS.map(p => slugify(p.name)),
];

async function featureNewlySeededPacks() {
  if (NEWLY_SEEDED_PACK_SLUGS_TO_FEATURE.length === 0) return;
  const placeholders = NEWLY_SEEDED_PACK_SLUGS_TO_FEATURE.map(() => "?").join(",");
  const rows = await dbAll(
    `SELECT id, slug FROM feed_mixes WHERE featured = 0 AND slug IN (${placeholders})`,
    NEWLY_SEEDED_PACK_SLUGS_TO_FEATURE
  );
  if (rows.length === 0) return;
  const maxOrderRow = await dbGet(`SELECT MAX(featured_order) AS m FROM feed_mixes WHERE featured = 1`);
  let nextOrder = (maxOrderRow && maxOrderRow.m != null ? maxOrderRow.m : -1) + 1;
  for (const row of rows) {
    await dbRun(`UPDATE feed_mixes SET featured = 1, featured_order = ? WHERE id = ?`, [nextOrder++, row.id]);
  }
  console.log(`Featured ${rows.length} newly-seeded Pack(s): ${rows.map(r => r.slug).join(", ")}.`);
}

// a duplicate row. Only inserts a new row when no matching outlet exists.
async function seedYoutubeChannels() {
  const existingFeeds = await dbAll(`SELECT id, outlet, youtube_channel_id FROM feeds`);
  const byOutletLower = new Map(existingFeeds.map(f => [f.outlet.toLowerCase(), f]));
  let attached = 0, inserted = 0;
  for (const ch of STARTER_YOUTUBE_CHANNELS) {
    const match = byOutletLower.get(ch.outlet.toLowerCase());
    if (match) {
      if (!match.youtube_channel_id) {
        await dbRun(`UPDATE feeds SET youtube_channel_id = ? WHERE id = ?`, [ch.youtube_channel_id, match.id]);
        attached++;
      }
      continue;
    }
    await dbRun(
      `INSERT INTO feeds (outlet, default_author, feed_url, tip_url, subscribe_url, fallback_beat, beat_keywords, items_per_feed, bluesky_handle, feed_type, youtube_channel_id, submission_status)
       VALUES (?, '', NULL, '', '', 'Indie Media', '{}', 3, '', 'outlet', ?, 'approved')`,
      [ch.outlet, ch.youtube_channel_id]
    );
    inserted++;
  }
  if (attached || inserted) console.log(`YouTube channel seed: attached ${attached} to existing outlets, inserted ${inserted} new row(s).`);
}

// Degenerate Art's beehiiv RSS URL has been stale/erroring since it was
// added and Jason confirmed this is effectively permanent (beehiiv appears
// to be blocking non-browser traffic on this feed) — dropping the RSS pull
// entirely rather than continuing to retry a dead feed. The outlet row and
// its YouTube channel (seeded above) stay intact; this only clears feed_url
// so the 20-min import job stops attempting it. Idempotent: no-ops once
// feed_url is already null.
async function dropDegenerateArtRss() {
  const result = await dbRun(
    `UPDATE feeds SET feed_url = NULL WHERE outlet = 'Degenerate Art' AND feed_url IS NOT NULL`
  );
  if (result.changes) console.log("Dropped Degenerate Art's stale beehiiv RSS feed_url (permanent block, per Jason).");
}

// ---------- express app ----------
const app = express();
app.set("trust proxy", 1);
// gzip/brotli compression, as early in the middleware chain as possible so
// it covers everything downstream: static JS/CSS (source.js/source.css
// are ~90KB+/~65KB+ raw, meaningfully smaller compressed), every JSON API
// response, and RSS/XML output. This was previously entirely absent —
// every response shipped uncompressed over the wire. Express's own
// default filter (respects a Cache-Control: no-transform response header,
// skips already-compressed content types) is used as-is, no need to
// override it.
app.use(compression());
// Browser-cache headers (bandwidth). Conditional requests (ETag) already work
// for every JSON/XML response; these add short freshness windows to the
// public, reader-independent endpoints so repeat loads and polling RSS
// readers don't re-download. Personalized endpoints (/api/dispatches,
// /api/me, /api/my/*) are deliberately left alone.
app.use((req, res, next) => {
  if (req.method !== "GET") return next();
  const p = req.path;
  if (/^\/api\/(mixes|saves)\/[^/]+\/rss$/.test(p)) res.set("Cache-Control", "public, max-age=300");
  else if (p === "/api/sources" || p === "/api/mixes/official" || p === "/api/topics") res.set("Cache-Control", "public, max-age=60");
  next();
});
app.use(express.json());
// sw.js must never be cached by the browser — service workers only
// self-update when the browser fetches a byte-different sw.js, and if
// an intermediary/browser cache is serving a stale copy of THIS file,
// the cache-version bump inside it never gets seen, so the app keeps
// serving old source.css/source.js indefinitely. Force a fresh check
// on every load, independent of express.static's default headers.
app.get("/source/sw.js", (req, res) => {
  res.set("Cache-Control", "no-cache, no-store, must-revalidate");
  res.sendFile(path.join(__dirname, "public", "source", "sw.js"));
});
// Apple's Universal Links config file. Must be served from the domain
// ROOT (not /source/), as plain JSON, with no redirect, and reachable
// without auth — iOS fetches this directly over HTTPS to decide whether
// a tapped link opens Safari or the native app. express.static ignores
// dotfile paths like /.well-known/ by default, so this needs an explicit
// route rather than just dropping the file in public/. Scoped narrowly to
// the sign-in verify link only (not all of /source/*) so this rollout
// can't change how any other shared SOURCE!/mix link behaves — broader
// deep-linking can be added here later once this is confirmed working.
app.get("/.well-known/apple-app-site-association", (req, res) => {
  res.set("Content-Type", "application/json");
  res.json({
    applinks: {
      apps: [],
      details: [
        {
          appID: "2825K5KDF5.com.newsfor38yearolds.source",
          paths: ["/api/auth/verify*"],
        },
      ],
    },
  });
});
// Android's equivalent of the AASA file above (Digital Asset Links /
// "App Links") — same underlying problem: without this, a tapped
// magic-link email opens Chrome instead of the native app, and the
// resulting session never reaches SOURCE!'s webview. Same narrow scope
// as iOS (sign-in verify link only, via the AndroidManifest intent-filter
// added alongside this route).
//
// Real fingerprint wired in below, from the release keystore generated
// and backed up (~/Documents/SOURCE.jks, alias key0, valid until 2051).
// NOTE: once the app is uploaded to Play Console, Google re-signs release
// APKs/AABs by default — if App Links verification ever fails on a real
// Play-distributed build despite this being correct, check Play Console's
// own "App signing" page for Google's re-signed fingerprint and use that
// instead (it's what actually ships to users' devices). For local Android
// Studio / emulator testing, the DEBUG keystore's own SHA-256 (usually
// ~/.android/debug.keystore, same `keytool -list -v` command) also needs
// to be added to the array below, or App Links verification will fail on
// a debug build even with the release fingerprint present.
app.get("/.well-known/assetlinks.json", (req, res) => {
  res.set("Content-Type", "application/json");
  res.json([
    {
      relation: ["delegate_permission/common.handle_all_urls"],
      target: {
        namespace: "android_app",
        package_name: "com.newsfor38yearolds.source",
        sha256_cert_fingerprints: [
          // Play app signing key (Play Console > Protected with Play > Play
          // app signing > App signing key certificate). This is the key
          // phones actually see on apps installed from the Play Store, so
          // it is the one Android App Links verification checks.
          "C8:3C:AA:89:80:B4:C2:09:93:9C:A7:95:4B:8C:81:8D:8E:79:D0:DC:77:81:03:23:DA:8C:61:6E:72:1D:D1:08",
          // Upload key (SOURCE.jks, alias key0) — what we sign bundles with
          // before uploading; kept for builds installed signed with it.
          "FC:66:6D:B8:22:2F:D9:37:21:A2:F6:96:D8:5B:BD:33:12:F8:EA:32:23:23:38:FA:14:A6:91:6A:9F:93:21:37",
          // Debug keystore (~/.android/debug.keystore) — Android Studio's
          // Run/Debug button signs with this by default, so it's needed
          // for App Links to verify on local emulator/device testing.
          // Debug keystores are per-machine, so if App Links testing ever
          // moves to a different dev machine, that machine's own debug
          // fingerprint needs to be added here too.
          "19:1F:61:99:A4:AC:06:7B:9D:86:67:6F:93:5D:96:12:DF:E0:51:AC:3F:C1:1C:BC:FC:75:0A:A4:09:9F:37:4B",
        ],
      },
    },
  ]);
});
// Nerve Center page retired (Oct 2026) — Buzz in SOURCE! replaces it. Keep the
// old URL alive for already-posted bot links and shared links.
app.get("/nerve-center.html", (req, res) => res.redirect(301, "/source/"));
// Pack page share cards. /source/?pack=<slug> is rendered client-side, but
// link-preview crawlers (Bluesky, iMessage, Slack) don't run JS, so inject
// per-Pack og/twitter tags into index.html here. Private or hidden Packs get
// generic tags so a share card never leaks a Pack that isn't public.
function escAttr(str) {
  return String(str ?? "").replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
// Story page share cards: /source/?story=<dispatch id>. Same idea as the Pack
// page: crawlers don't run JS, so put the headline in the og tags here.
async function sendStoryShellWithCard(req, res, next, storyId) {
  try {
    let html = await readFile(path.join(__dirname, "public", "source", "index.html"), "utf8");
    let title = "Story on SOURCE!";
    let desc = "Independent news in the order it's published. No algorithm.";
    const d = await dbGet(`SELECT headline, outlet, excerpt FROM dispatches WHERE id = ?`, [Number(storyId)]);
    if (d) {
      title = `${d.headline} — ${d.outlet}`.slice(0, 200);
      const ex = String(d.excerpt || "").replace(/\s+/g, " ").trim().slice(0, 180);
      desc = ex || `From ${d.outlet}. Shared on SOURCE!`;
    }
    const base = /localhost|127\.0\.0\.1/.test(SITE_URL) && req.get("host") && !/localhost|127\.0\.0\.1/.test(req.get("host"))
      ? `${req.get("x-forwarded-proto") || "https"}://${req.get("host")}`
      : SITE_URL;
    const url = `${base}/source/?story=${encodeURIComponent(storyId)}`;
    const img = `${base}/home/og.png`;
    const t = escAttr(title), dd = escAttr(desc);
    html = html
      .replace(/<title>[^<]*<\/title>/, `<title>${t}</title>`)
      .replace(/(<meta name="description" content=")[^"]*(")/, `$1${dd}$2`)
      .replace(/(<meta property="og:title" content=")[^"]*(")/, `$1${t}$2`)
      .replace(/(<meta property="og:description" content=")[^"]*(")/, `$1${dd}$2`)
      .replace(/(<meta property="og:image" content=")[^"]*(")/, `$1${escAttr(img)}$2`)
      .replace(/(<meta property="og:url" content=")[^"]*(")/, `$1${escAttr(url)}$2`)
      .replace(/(<meta name="twitter:title" content=")[^"]*(")/, `$1${t}$2`)
      .replace(/(<meta name="twitter:description" content=")[^"]*(")/, `$1${dd}$2`)
      .replace(/(<meta name="twitter:image" content=")[^"]*(")/, `$1${escAttr(img)}$2`);
    res.set("Cache-Control", "no-cache");
    res.type("html").send(html);
  } catch (e) {
    next();
  }
}
// One story for the story page. Public, one indexed lookup by primary key.
app.get("/api/story/:id", async (req, res) => {
  if (!/^\d{1,12}$/.test(req.params.id)) return res.status(400).json({ error: "bad id" });
  try {
    const d = await dbGet(`SELECT * FROM dispatches WHERE id = ?`, [Number(req.params.id)]);
    if (!d) return res.status(404).json({ error: "not found" });
    res.set("Cache-Control", "public, max-age=60");
    res.json({
      id: d.id, headline: d.headline, outlet: d.outlet, date: d.date, excerpt: d.excerpt || "",
      link: d.link, image_url: d.image_url || null,
      tip_url: d.tip_url || null, subscribe_url: d.subscribe_url || null,
    });
  } catch (e) {
    res.status(500).json({ error: "lookup failed" });
  }
});
app.get(["/source", "/source/", "/source/index.html"], async (req, res, next) => {
  const slug = typeof req.query.pack === "string" ? req.query.pack.trim().slice(0, 120) : "";
  const storyId = typeof req.query.story === "string" && /^\d{1,12}$/.test(req.query.story.trim()) ? req.query.story.trim() : "";
  if (storyId && !slug) return sendStoryShellWithCard(req, res, next, storyId);
  if (!slug) return next();
  try {
    let html = await readFile(path.join(__dirname, "public", "source", "index.html"), "utf8");
    let title = "RSS Pack on SOURCE!";
    let desc = "Independent outlets in the order they publish. No algorithm.";
    const mix = await dbGet(`SELECT * FROM feed_mixes WHERE slug = ?`, [slug]);
    if (mix && mix.is_public && !mix.admin_hidden) {
      title = `${mix.name} — RSS Pack on SOURCE!`;
      let names = [];
      let total = 0;
      if (!mix.auto_sync) {
        const rows = await dbAll(
          `SELECT outlet FROM feed_mix_sources WHERE mix_id = ? AND source_type = 'admin_outlet' AND outlet IS NOT NULL ORDER BY sort_order ASC, id ASC`,
          [mix.id]
        );
        total = rows.length;
        names = rows.slice(0, 4).map((r) => r.outlet);
        if (/^\s*publications i support\s*$/i.test(mix.name || "")) {
          // Publications listed without a feed count toward "backs N publications" too.
          const extra = await dbAll(`SELECT name FROM feed_mix_listed WHERE mix_id = ? ORDER BY sort_order ASC, id ASC`, [mix.id]);
          total += extra.length;
          names = [...names, ...extra.map((r) => r.name)].slice(0, 4);
        }
      }
      const by = packCurator(mix);
      const parts = [];
      const isSupportList = /^\s*publications i support\s*$/i.test(mix.name || "");
      if (isSupportList && total > 0) {
        // A person's list of who they back: say that, with a source count (not a follower count).
        title = `${by ? `${by} backs` : "A reader backs"} ${total} publication${total === 1 ? "" : "s"} — SOURCE!`;
        if (names.length) parts.push(`${names.join(", ")}${total > names.length ? ` and ${total - names.length} more` : ""}`);
        parts.push("Make your own list on SOURCE!");
      } else {
        if (mix.description) parts.push(mix.description);
        if (by) parts.push(`A Pack from ${by}`);
        if (names.length) parts.push(`${names.join(", ")}${total > names.length ? ` and ${total - names.length} more` : ""}`);
        parts.push("Newest first. No algorithm.");
      }
      desc = parts.join(" · ");
    }
    // SITE_URL falls back to localhost when unset, which would break the
    // share image; derive the public origin from the request in that case.
    const base = /localhost|127\.0\.0\.1/.test(SITE_URL) && req.get("host") && !/localhost|127\.0\.0\.1/.test(req.get("host"))
      ? `${req.get("x-forwarded-proto") || "https"}://${req.get("host")}`
      : SITE_URL;
    const url = `${base}/source/?pack=${encodeURIComponent(slug)}`;
    let img = `${base}/source/pack-og.png`; // brand-orange card (white eye, promise line)
    if (mix && mix.is_public && !mix.admin_hidden && !mix.is_my_feed && !mix.auto_sync) {
      img = `${base}/source/pack-card/${encodeURIComponent(slug)}.png`; // the list's own publication names
    }
    const t = escAttr(title), d = escAttr(desc);
    html = html
      .replace(/<title>[^<]*<\/title>/, `<title>${t}</title>`)
      .replace(/(<meta name="description" content=")[^"]*(")/, `$1${d}$2`)
      .replace(/(<meta property="og:title" content=")[^"]*(")/, `$1${t}$2`)
      .replace(/(<meta property="og:description" content=")[^"]*(")/, `$1${d}$2`)
      .replace(/(<meta property="og:image" content=")[^"]*(")/, `$1${escAttr(img)}$2`)
      .replace(/(<meta property="og:url" content=")[^"]*(")/, `$1${escAttr(url)}$2`)
      .replace(/(<meta name="twitter:title" content=")[^"]*(")/, `$1${t}$2`)
      .replace(/(<meta name="twitter:description" content=")[^"]*(")/, `$1${d}$2`)
      .replace(/(<meta name="twitter:image" content=")[^"]*(")/, `$1${escAttr(img)}$2`);
    res.set("Cache-Control", "no-cache");
    res.type("html").send(html);
  } catch (e) {
    next();
  }
});

// ---------- Pack share image: the list's own publication names ----------
// GET /source/pack-card/<slug>.png renders a 1200x630 orange card for a PUBLIC,
// non-hidden Pack: its title (for "Publications I Support": "<byline> backs N
// publications.") and up to 8 publication names. Names and a source count
// only; no follower counts. Cached 10 minutes per slug. Private, hidden or
// missing Packs get a 404, and the share page keeps the generic card.
const PACK_CARD_FONT = path.join(__dirname, "public", "source", "fonts", "SpaceGrotesk-Bold.ttf");
const packCardCache = new Map();
function xmlEsc(t) {
  return String(t == null ? "" : t).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}
function clipText(t, n) {
  t = String(t || "").trim();
  return t.length > n ? t.slice(0, n - 1).trimEnd() + "\u2026" : t;
}
function wrapTitle(t, perLine, maxLines) {
  const words = String(t || "").split(/\s+/).filter(Boolean);
  const lines = [];
  let cur = "";
  for (const w of words) {
    if ((cur + " " + w).trim().length > perLine && cur) { lines.push(cur); cur = w; } else cur = (cur + " " + w).trim();
  }
  if (cur) lines.push(cur);
  if (lines.length > maxLines) { lines.length = maxLines; lines[maxLines - 1] = clipText(lines[maxLines - 1] + "\u2026", perLine); }
  return lines;
}
function packCardSvg({ title, names, more, footer, light }) {
  const fg = light ? "#14161B" : "#fff";
  const bg = light ? "#FFFFFF" : "#FF3E1D";
  const rule = light ? "#FF3E1D" : "#fff";
  const tl = wrapTitle(title, 28, 2);
  const titleSvg = tl.map((l, i) => `<text x="72" y="${196 + i * 72}" font-size="64" fill="${fg}">${xmlEsc(l)}</text>`).join("");
  const top = 196 + (tl.length - 1) * 72 + 70;
  const col = (arr, x) => arr.map((n, i) => `<text x="${x}" y="${top + i * 52}" font-size="38" fill="${fg}">${xmlEsc(clipText(n, 22))}</text>`).join("");
  const left = names.slice(0, 4), right = names.slice(4, 8);
  const moreSvg = more > 0 ? `<text x="72" y="560" font-size="28" fill="${fg}" fill-opacity="0.9">and ${more} more</text>` : "";
  return `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630" viewBox="0 0 1200 630" font-family="Space Grotesk">
<rect width="1200" height="630" fill="${bg}"/>
<rect x="72" y="60" width="150" height="6" fill="${rule}"/>
<text x="72" y="116" font-size="34" fill="${fg}" letter-spacing="1">SOURCE!</text>
${titleSvg}${col(left, 72)}${col(right, 640)}${moreSvg}
<text x="1128" y="580" font-size="28" fill="${fg}" text-anchor="end">${xmlEsc(footer)}</text>
</svg>`;
}
app.get("/source/pack-card/:file", async (req, res) => {
  try {
    const m = /^([A-Za-z0-9_-]{1,120})\.png$/.exec(req.params.file || "");
    if (!m) return res.status(404).end();
    const slug = m[1];
    const hit = packCardCache.get(slug);
    if (hit && Date.now() - hit.at < 2 * 60 * 1000) {
      res.set("Cache-Control", "public, max-age=600");
      return res.type("png").send(hit.png);
    }
    const mix = await dbGet(`SELECT * FROM feed_mixes WHERE slug = ?`, [slug]);
    if (!mix || !mix.is_public || mix.admin_hidden || mix.is_my_feed) return res.status(404).end();
    const isSupport = /^\s*publications i support\s*$/i.test(mix.name || "");
    let names = [];
    if (!mix.auto_sync) {
      const rows = await dbAll(
        `SELECT outlet FROM feed_mix_sources WHERE mix_id = ? AND source_type = 'admin_outlet' AND outlet IS NOT NULL ORDER BY sort_order ASC, id ASC`,
        [mix.id]
      );
      names = rows.map((r) => r.outlet);
      if (isSupport) {
        const extra = await dbAll(`SELECT name FROM feed_mix_listed WHERE mix_id = ? ORDER BY sort_order ASC, id ASC`, [mix.id]);
        names = names.concat(extra.map((r) => r.name));
      }
    }
    const total = names.length;
    const by = packCurator(mix);
    const title = isSupport && total > 0
      ? `${by ? by + " backs" : "A reader backs"} ${total} publication${total === 1 ? "" : "s"}.`
      : (mix.name || "RSS Pack");
    const svg = packCardSvg({
      title,
      names: names.slice(0, 8),
      more: Math.max(0, total - 8),
      footer: isSupport ? "Make your own list on SOURCE!" : "Newest first. No algorithm.",
    });
    const png = new Resvg(svg, { font: { fontFiles: [PACK_CARD_FONT], loadSystemFonts: false, defaultFontFamily: "Space Grotesk" } }).render().asPng();
    if (packCardCache.size > 200) packCardCache.clear();
    packCardCache.set(slug, { png, at: Date.now() });
    res.set("Cache-Control", "public, max-age=600");
    res.type("png").send(png);
  } catch (e) {
    res.status(404).end();
  }
});

// ---------- Who's talking about this story (Bluesky) ----------
// Reader taps "Who's talking about this"; we ask Bluesky's post search for posts
// linking that exact story URL. Tapped only, never automatic. Returns names and
// words only: no like, repost or reply counts (brand rule 2). Skips authors who
// opted out of logged-out viewing (!no-unauthenticated) and sensitive-labelled
// posts. One post per person, newest first. Public search is blocked from some
// datacenter hosts on public.api.bsky.app, so api.bsky.app is tried first.
const talkCache = new Map();
const talkHits = new Map();
const TALK_HOSTS = ["https://api.bsky.app", "https://public.api.bsky.app"];
const TALK_SKIP_LABELS = new Set(["porn", "sexual", "nudity", "graphic-media", "gore"]);
function talkUrlVariants(link) {
  const out = [link];
  try {
    const u = new URL(link);
    const strip = new URL(u.origin + u.pathname + (u.search ? "" : ""));
    for (const k of [...u.searchParams.keys()]) if (!/^utm_|^fbclid$|^gclid$|^mc_|^ref$/i.test(k)) strip.searchParams.set(k, u.searchParams.get(k));
    if (strip.href !== link) out.push(strip.href);
  } catch (_) {}
  return [...new Set(out)].slice(0, 2);
}
async function bskyPostsLinking(link) {
  let lastErr = null;
  for (const host of TALK_HOSTS) {
    try {
      const url = `${host}/xrpc/app.bsky.feed.searchPosts?q=${encodeURIComponent("*")}&url=${encodeURIComponent(link)}&sort=latest&limit=40`;
      const r = await fetch(url, { headers: { accept: "application/json", "user-agent": "SOURCE-news-reader/1.0 (+https://news-for-38-year-olds.onrender.com)" }, signal: AbortSignal.timeout(8000) });
      if (!r.ok) { lastErr = new Error(`search ${r.status}`); continue; }
      const j = await r.json();
      return Array.isArray(j.posts) ? j.posts : [];
    } catch (e) { lastErr = e; }
  }
  throw lastErr || new Error("search failed");
}
app.get("/api/story-talk", async (req, res) => {
  const link = String(req.query.link || "").trim().slice(0, 1000);
  if (!/^https?:\/\//i.test(link)) return res.status(400).json({ error: "bad link" });
  const ip = String((req.headers["x-forwarded-for"] || req.socket.remoteAddress || "")).split(",")[0].trim();
  const now = Date.now();
  const hits = (talkHits.get(ip) || []).filter((t) => now - t < 60000);
  if (hits.length >= 30) return res.status(429).json({ error: "slow down" });
  hits.push(now); talkHits.set(ip, hits);
  if (talkHits.size > 5000) talkHits.clear();
  const cached = talkCache.get(link);
  if (cached && now - cached.at < 10 * 60 * 1000) return res.json(cached.data);
  try {
    let posts = [];
    for (const v of talkUrlVariants(link)) posts = posts.concat(await bskyPostsLinking(v));
    const seen = new Set();
    const out = [];
    posts.sort((a, b) => String(b.record?.createdAt || "").localeCompare(String(a.record?.createdAt || "")));
    for (const p of posts) {
      const a = p.author || {};
      if (!a.did || !a.handle || seen.has(a.did)) continue;
      // SOURCE!'s own headline bot posts links to new stories; that is not a conversation.
      if (BLUESKY_BOT_HANDLE && normalizeHandle(a.handle).toLowerCase() === BLUESKY_BOT_HANDLE.toLowerCase()) continue;
      if ((a.labels || []).some((l) => l.val === "!no-unauthenticated")) continue;
      if ((p.labels || []).some((l) => TALK_SKIP_LABELS.has(l.val))) continue;
      const rkey = String(p.uri || "").split("/").pop();
      if (!rkey) continue;
      seen.add(a.did);
      out.push({
        name: String(a.displayName || a.handle).slice(0, 80),
        handle: String(a.handle).slice(0, 80),
        text: String(p.record?.text || "").replace(/\s+/g, " ").trim().slice(0, 300),
        url: `https://bsky.app/profile/${a.handle}/post/${rkey}`,
        at: p.record?.createdAt || null,
      });
      if (out.length >= 10) break;
    }
    const data = { posts: out };
    if (talkCache.size > 500) talkCache.clear();
    talkCache.set(link, { at: now, data });
    res.set("Cache-Control", "private, max-age=300");
    res.json(data);
  } catch (e) {
    res.json({ posts: [], unavailable: true });
  }
});

// ---------- Did Read: private notes on stories ----------
// Account-stored notes (the "Just me, all my devices" choice). Always private:
// there is no public read route. Device-only notes never reach the server.
const NOTE_CAP = 500;
const NOTE_MAX_CHARS = 2000;
function cleanNoteText(v, max) {
  return String(v == null ? "" : v).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "").trim().slice(0, max);
}
app.get("/api/my/notes", async (req, res) => {
  const user = await getCurrentUser(req);
  if (!user) return res.status(401).json({ error: "not signed in" });
  const rows = await dbAll(`SELECT link, headline, outlet, body, created_at, updated_at FROM user_notes WHERE user_id = ? ORDER BY updated_at DESC, id DESC LIMIT ?`, [user.id, NOTE_CAP]);
  res.set("Cache-Control", "no-store");
  res.json({ notes: rows });
});
app.put("/api/my/notes", async (req, res) => {
  const user = await getCurrentUser(req);
  if (!user) return res.status(401).json({ error: "not signed in" });
  const link = cleanNoteText(req.body?.link, 1000);
  const body = cleanNoteText(req.body?.body, NOTE_MAX_CHARS);
  if (!/^https?:\/\//i.test(link)) return res.status(400).json({ error: "That story has no link to attach a note to." });
  if (!body) return res.status(400).json({ error: "Write something first." });
  const exists = await dbGet(`SELECT id FROM user_notes WHERE user_id = ? AND link = ?`, [user.id, link]);
  if (!exists) {
    const n = await dbGet(`SELECT COUNT(*) AS n FROM user_notes WHERE user_id = ?`, [user.id]);
    if (Number(n?.n || 0) >= NOTE_CAP) return res.status(400).json({ error: `You can keep up to ${NOTE_CAP} notes in your account.` });
  }
  const headline = cleanNoteText(req.body?.headline, 300) || null;
  const outlet = cleanNoteText(req.body?.outlet, 120) || null;
  await dbRun(
    `INSERT INTO user_notes (user_id, link, headline, outlet, body) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(user_id, link) DO UPDATE SET headline = excluded.headline, outlet = excluded.outlet, body = excluded.body, updated_at = datetime('now')`,
    [user.id, link, headline, outlet, body]
  );
  res.json({ ok: true });
});
app.delete("/api/my/notes", async (req, res) => {
  const user = await getCurrentUser(req);
  if (!user) return res.status(401).json({ error: "not signed in" });
  const link = cleanNoteText(req.query.link, 1000);
  await dbRun(`DELETE FROM user_notes WHERE user_id = ? AND link = ?`, [user.id, link]);
  res.json({ ok: true });
});

// ---------- Shareable "top publications" list ----------
// A reader's top publications (their Top source picks) can be shared as a
// stored snapshot: names only, public only while the reader shares it.
const TOP_LIST_CAP = 10;
// Short Pack description (plain text, one or two sentences). Shown on the Pack page.
function cleanPackDescription(v) {
  return String(v == null ? "" : v).replace(/[\u0000-\u001f\u007f<>]/g, " ").replace(/\s+/g, " ").trim().slice(0, 200);
}
function cleanTopByline(v) {
  const t = String(v == null ? "" : v).replace(/[\u0000-\u001f\u007f<>]/g, "").replace(/\s+/g, " ").trim().slice(0, 40);
  return t;
}
async function topListFor(userId) {
  const r = await dbGet(`SELECT * FROM user_top_lists WHERE user_id = ?`, [userId]);
  if (!r) return null;
  let names = [];
  try { names = JSON.parse(r.names_json || "[]"); } catch (_) {}
  return { slug: r.slug, names, byline: r.byline || "", is_public: !!r.is_public, hidden: !!r.admin_hidden, updated_at: r.updated_at };
}
app.get("/api/my/top-list", async (req, res) => {
  const user = await getCurrentUser(req);
  if (!user) return res.status(401).json({ error: "not signed in" });
  res.json({ list: await topListFor(user.id) });
});
app.put("/api/my/top-list", async (req, res) => {
  const user = await getCurrentUser(req);
  if (!user) return res.status(401).json({ error: "not signed in" });
  const body = req.body || {};
  const existing = await dbGet(`SELECT * FROM user_top_lists WHERE user_id = ?`, [user.id]);
  let names = null;
  if (Array.isArray(body.names)) {
    const wanted = [...new Set(body.names.map((n) => String(n || "").trim()).filter((n) => n && n.length <= 120))].slice(0, TOP_LIST_CAP);
    if (wanted.length) {
      const ph = wanted.map(() => "?").join(",");
      const rows = await dbAll(`SELECT DISTINCT outlet FROM feeds WHERE submission_status = 'approved' AND outlet IN (${ph})`, wanted);
      const ok = new Set(rows.map((r) => r.outlet));
      names = wanted.filter((n) => ok.has(n));
    } else names = [];
  }
  let byline = existing ? existing.byline || "" : "";
  if (typeof body.byline === "string") {
    byline = cleanTopByline(body.byline);
    if (/^source!?$/i.test(byline)) return res.status(400).json({ error: "That name is reserved." });
  }
  const finalNames = names !== null ? names : (existing ? JSON.parse(existing.names_json || "[]") : []);
  const isPublic = typeof body.is_public === "boolean" ? body.is_public : !!(existing && existing.is_public);
  if (isPublic && !finalNames.length) return res.status(400).json({ error: "Add at least one top publication first." });
  if (existing) {
    await dbRun(`UPDATE user_top_lists SET names_json = ?, byline = ?, is_public = ?, updated_at = datetime('now') WHERE user_id = ?`,
      [JSON.stringify(finalNames), byline || null, isPublic ? 1 : 0, user.id]);
  } else {
    await dbRun(`INSERT INTO user_top_lists (user_id, slug, names_json, byline, is_public) VALUES (?, ?, ?, ?, ?)`,
      [user.id, randomBytes(5).toString("hex"), JSON.stringify(finalNames), byline || null, isPublic ? 1 : 0]);
  }
  topCardCache.clear();
  res.json({ list: await topListFor(user.id) });
});
async function publicTopList(slug) {
  if (!/^[a-f0-9]{10}$/.test(slug || "")) return null;
  const r = await dbGet(`SELECT * FROM user_top_lists WHERE slug = ? AND is_public = 1 AND admin_hidden = 0`, [slug]);
  if (!r) return null;
  let names = [];
  try { names = JSON.parse(r.names_json || "[]"); } catch (_) {}
  return { names, byline: r.byline || "", updated_at: r.updated_at };
}
app.get("/api/top-lists/:slug", async (req, res) => {
  const list = await publicTopList(String(req.params.slug || ""));
  if (!list) return res.status(404).json({ error: "not found" });
  let support = {};
  if (list.names.length) {
    const ph = list.names.map(() => "?").join(",");
    const rows = await dbAll(`SELECT outlet, tip_url, subscribe_url, is_corporate FROM feeds WHERE submission_status = 'approved' AND outlet IN (${ph})`, list.names);
    for (const r of rows) {
      if (r.is_corporate) continue;
      const u = [r.tip_url, r.subscribe_url].find((x) => /^https?:\/\//i.test(x || ""));
      if (u && !support[r.outlet]) support[r.outlet] = u;
    }
  }
  res.set("Cache-Control", "no-cache");
  res.json({ byline: list.byline, updated_at: list.updated_at, names: list.names.map((n) => ({ name: n, support_url: support[n] || null })) });
});
// Admin moderation for shared top lists (same idea as hiding a Pack): hide
// unlists the page and its share card without deleting the reader's list.
app.get("/api/admin/top-lists", requireAdmin, async (req, res) => {
  const rows = await dbAll(
    `SELECT t.slug, t.names_json, t.byline, t.admin_hidden, t.updated_at, u.email AS creator_email
     FROM user_top_lists t LEFT JOIN users u ON u.id = t.user_id
     WHERE t.is_public = 1 ORDER BY t.updated_at DESC LIMIT 200`
  );
  res.json(rows.map((r) => {
    let names = [];
    try { names = JSON.parse(r.names_json || "[]"); } catch (_) {}
    return { slug: r.slug, names, byline: r.byline || "", hidden: !!r.admin_hidden, updated_at: r.updated_at, creator_email: r.creator_email || null };
  }));
});
app.post("/api/admin/top-lists/:slug/toggle-hidden", requireAdmin, async (req, res) => {
  const slug = String(req.params.slug || "");
  const row = await dbGet(`SELECT admin_hidden FROM user_top_lists WHERE slug = ?`, [slug]);
  if (!row) return res.status(404).json({ error: "list not found" });
  const next = row.admin_hidden ? 0 : 1;
  await dbRun(`UPDATE user_top_lists SET admin_hidden = ? WHERE slug = ?`, [next, slug]);
  topCardCache.clear();
  res.json({ ok: true, hidden: !!next });
});
const topCardCache = new Map();
app.get("/source/top-card/:file", async (req, res) => {
  try {
    const m = /^([a-f0-9]{10})\.png$/.exec(req.params.file || "");
    if (!m) return res.status(404).end();
    const hit = topCardCache.get(m[1]);
    if (hit && Date.now() - hit.at < 10 * 60 * 1000) {
      res.set("Cache-Control", "public, max-age=600");
      return res.type("png").send(hit.png);
    }
    const list = await publicTopList(m[1]);
    if (!list) return res.status(404).end();
    const svg = packCardSvg({
      title: `${list.byline ? list.byline + " reads" : "A reader reads"} these first.`,
      names: list.names.slice(0, 8), more: Math.max(0, list.names.length - 8),
      footer: "Make your own list on SOURCE!", light: true,
    });
    const png = new Resvg(svg, { font: { fontFiles: [PACK_CARD_FONT], loadSystemFonts: false, defaultFontFamily: "Space Grotesk" } }).render().asPng();
    if (topCardCache.size > 200) topCardCache.clear();
    topCardCache.set(m[1], { png, at: Date.now(), v: 1 });
    res.set("Cache-Control", "public, max-age=600");
    res.type("png").send(png);
  } catch (e) { res.status(404).end(); }
});
// /source/?top=<slug>: the shared top-publications page with its own share tags.
app.get(["/source", "/source/", "/source/index.html"], async (req, res, next) => {
  const slug = typeof req.query.top === "string" ? req.query.top.trim().slice(0, 20) : "";
  if (!slug || req.query.pack || req.query.story) return next();
  try {
    let html = await readFile(path.join(__dirname, "public", "source", "index.html"), "utf8");
    let title = "A reader's top publications on SOURCE!";
    let desc = "The publications they read first. Newest first, no algorithm.";
    let img = "/source/pack-og.png";
    const list = await publicTopList(slug);
    const base = /localhost|127\.0\.0\.1/.test(SITE_URL) && req.get("host") && !/localhost|127\.0\.0\.1/.test(req.get("host"))
      ? `${req.get("x-forwarded-proto") || "https"}://${req.get("host")}`
      : SITE_URL;
    if (list && list.names.length) {
      title = `${list.byline ? list.byline + " reads" : "A reader reads"} these first \u2014 SOURCE!`;
      desc = `${list.names.slice(0, 4).join(", ")}${list.names.length > 4 ? ` and ${list.names.length - 4} more` : ""} \u00b7 Make your own list on SOURCE!`;
      img = `/source/top-card/${slug}.png`;
    }
    const url = `${base}/source/?top=${encodeURIComponent(slug)}`;
    const t = escAttr(title), d = escAttr(desc), im = escAttr(base + img);
    html = html
      .replace(/<title>[^<]*<\/title>/, `<title>${t}</title>`)
      .replace(/(<meta name="description" content=")[^"]*(")/, `$1${d}$2`)
      .replace(/(<meta property="og:title" content=")[^"]*(")/, `$1${t}$2`)
      .replace(/(<meta property="og:description" content=")[^"]*(")/, `$1${d}$2`)
      .replace(/(<meta property="og:image" content=")[^"]*(")/, `$1${im}$2`)
      .replace(/(<meta property="og:url" content=")[^"]*(")/, `$1${escAttr(url)}$2`)
      .replace(/(<meta name="twitter:title" content=")[^"]*(")/, `$1${t}$2`)
      .replace(/(<meta name="twitter:description" content=")[^"]*(")/, `$1${d}$2`)
      .replace(/(<meta name="twitter:image" content=")[^"]*(")/, `$1${im}$2`);
    res.set("Cache-Control", "no-cache");
    res.type("html").send(html);
  } catch (e) { next(); }
});
app.use(express.static(path.join(__dirname, "public"), {
  // Images and video get a 1-day freshness window (promo.mp4 is 2.4 MB and
  // the biggest single file we serve). HTML/JS/CSS keep the default
  // revalidate-every-time behavior so deploys and the service-worker cache
  // bump stay immediate.
  setHeaders(res, filePath) {
    if (/\.(mp4|png|jpe?g|webp|gif|woff2?)$/i.test(filePath)) res.set("Cache-Control", "public, max-age=86400");
  },
}));

function safeSecretEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function requireAdmin(req, res, next) {
  const token = req.headers["x-admin-token"];
  if (!safeSecretEqual(token, ADMIN_PASSWORD)) return res.status(401).json({ error: "unauthorized" });
  next();
}

// ---------- reader accounts (lightweight, no password — email magic link) ----------
const SITE_URL = process.env.SITE_URL || `http://localhost:${PORT}`;
const SESSION_DAYS = 90;

function newToken(bytes = 24) {
  return randomBytes(bytes).toString("hex");
}

function parseCookies(req) {
  const header = req.headers.cookie;
  const out = {};
  if (!header) return out;
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
  }
  return out;
}

function setSessionCookie(res, token) {
  const secure = SITE_URL.startsWith("https") ? "; Secure" : "";
  res.setHeader(
    "Set-Cookie",
    `n38_session=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_DAYS * 24 * 60 * 60}${secure}`
  );
}

function clearSessionCookie(res) {
  res.setHeader("Set-Cookie", `n38_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
}

// Sends via Resend if RESEND_API_KEY is set; otherwise logs the link so local
// dev and early testing never require an email provider to be configured.
// `client` ("source" or undefined) rebrands the sender name/subject/body for
// SOURCE! sign-ins — same verified sending ADDRESS either way (parsed out of
// RESEND_FROM), just a different display name and copy, since Resend only
// has the one domain verified and N38YO/SOURCE! share that infrastructure.
async function sendMagicLink(email, link, client, code) {
  const apiKey = process.env.RESEND_API_KEY;
  if (!apiKey) {
    console.log(`[dev] Magic sign-in link for ${email}: ${link}${code ? ` (code ${code})` : ""}`);
    return;
  }
  const defaultFrom = process.env.RESEND_FROM || "News for 38 Year Olds <login@newsfor38yearolds.com>";
  const addressMatch = defaultFrom.match(/<([^>]+)>/);
  const sendingAddress = addressMatch ? addressMatch[1] : defaultFrom;
  const from = client === "source" ? `SOURCE! <${sendingAddress}>` : defaultFrom;
  const productName = client === "source" ? "SOURCE!" : "News for 38 Year Olds";
  // With a code, the code leads (subject + body) so it can be read from the
  // notification and typed; the link stays as the fallback. Without one
  // (N38YO and other callers), the email is exactly what it always was.
  const subject = code ? `${code} is your ${productName} sign-in code` : "Your sign-in link";
  const text = code
    ? `Your ${productName} sign-in code is:\n\n${code}\n\nEnter it in the app. It expires in 10 minutes.\n\nOr tap this link instead (expires in 15 minutes):\n${link}\n\nIf you didn't request this, ignore this email. Nobody can sign in without the code or the link.`
    : `Click to sign in to ${productName}:\n\n${link}\n\nThis link expires in 15 minutes. If you didn't request it, ignore this email.`;
  const html = code
    ? `<p>Your ${productName} sign-in code is:</p><p style="font-size:34px;font-weight:700;letter-spacing:6px;font-family:Menlo,Consolas,monospace;margin:8px 0 16px">${code}</p><p>Enter it in the app. It expires in 10 minutes.</p><p>Or <a href="${link}">tap here to sign in with a link</a> instead (expires in 15 minutes).</p><p style="color:#666;font-size:13px">If you didn't request this, ignore this email. Nobody can sign in without the code or the link.</p>`
    : `<p>Click to sign in to ${productName}:</p><p><a href="${link}">${link}</a></p><p>This link expires in 15 minutes. If you didn't request it, ignore this email.</p>`;
  try {
    const resp = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      // A plain-text alternative alongside the HTML part is a real
      // spam-filter signal; keep it on every send.
      body: JSON.stringify({ from, to: email, subject, text, html }),
    });
    if (!resp.ok) {
      console.error("Resend error:", await resp.text());
      console.log(`[fallback] Magic sign-in link for ${email}: ${link}`);
    }
  } catch (err) {
    console.error("Failed to send magic link email:", err.message);
    console.log(`[fallback] Magic sign-in link for ${email}: ${link}`);
  }
}

// Resolves a session token from EITHER the existing cookie OR an
// `Authorization: Bearer <token>` header — both paths point at the same
// `sessions` table row, this is not a second auth system, just a second
// way to present the same session token (for the future mobile app shell,
// which can't reliably carry cookie sessions in a native webview).
function getAuthToken(req) {
  const { n38_session } = parseCookies(req);
  if (n38_session) return n38_session;
  const authHeader = req.headers.authorization || "";
  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : null;
}

// Throttle window for touching last_active_at — every authenticated
// request funnels through getCurrentUser(), so writing on every single
// call would be wasteful. Once per day per reader is plenty of
// resolution for a 90-day inactivity window (EMAIL_RETENTION_DAYS below).
const ACTIVITY_TOUCH_THROTTLE_MS = 24 * 60 * 60 * 1000;

async function getCurrentUser(req) {
  const token = getAuthToken(req);
  if (!token) return null;
  const row = await dbGet(
    `SELECT u.id, u.email, u.last_active_at FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.token = ? AND s.expires_at > datetime('now')`,
    [token]
  );
  if (!row) return null;

  const lastTouch = row.last_active_at ? new Date(row.last_active_at).getTime() : 0;
  if (Date.now() - lastTouch > ACTIVITY_TOUCH_THROTTLE_MS) {
    // fire-and-forget — this bookkeeping write should never block or
    // fail the actual request it's riding along with
    dbRun(`UPDATE users SET last_active_at = datetime('now') WHERE id = ?`, [row.id]).catch(() => {});
  }
  return { id: row.id, email: row.email };
}

// ---- sign-in abuse limits (in-memory; single Render instance) ----
// Per-email: 30s between sends, 5 sends/hour (stops inbox-bombing someone).
// Per-IP: 15 sends / 10 min and 30 code attempts / 10 min. The IP key is
// the first X-Forwarded-For hop (Render sits behind a proxy, so req.ip
// alone would be the proxy for everyone). That header is spoofable, so
// the per-IP caps are a speed bump only; the security-critical limit is
// the per-code attempt cap (5) below, which a spoofed IP cannot dodge.
const AUTH_EMAIL_COOLDOWN_MS = 30 * 1000;
const AUTH_EMAIL_HOURLY_MAX = 5;
const AUTH_IP_SEND_MAX = 15;
const AUTH_IP_VERIFY_MAX = 30;
const AUTH_IP_WINDOW_MS = 10 * 60 * 1000;
const CODE_TTL_MS = 10 * 60 * 1000;
const CODE_MAX_ATTEMPTS = 5;
const authEmailSends = new Map(); // email -> [timestamps]
const authIpSends = new Map();    // ip -> [timestamps]
const authIpVerifies = new Map(); // ip -> [timestamps]

function authClientIp(req) {
  const xff = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim();
  return xff || req.ip || "unknown";
}
function recentHits(map, key, windowMs) {
  const now = Date.now();
  const arr = (map.get(key) || []).filter((t) => now - t < windowMs);
  map.set(key, arr);
  return arr;
}
// Keep the maps from growing forever.
setInterval(() => {
  const now = Date.now();
  for (const m of [authEmailSends, authIpSends, authIpVerifies]) {
    for (const [k, arr] of m) {
      const live = arr.filter((t) => now - t < 60 * 60 * 1000);
      if (live.length) m.set(k, live); else m.delete(k);
    }
  }
}, 10 * 60 * 1000).unref();

function hashCode(email, code) {
  return createHash("sha256").update(`${email}:${code}`).digest("hex");
}

// Shared by the magic link and the code path: find-or-create the user,
// stamp activity (resets the 90-day clock), mint a session, set the cookie.
async function completeSignIn(res, email) {
  let user = await dbGet(`SELECT * FROM users WHERE email = ?`, [email]);
  if (!user) {
    const info = await dbRun(`INSERT INTO users (email) VALUES (?)`, [email]);
    user = { id: info.lastInsertRowid, email };
  }
  await dbRun(`UPDATE users SET last_active_at = datetime('now') WHERE id = ?`, [user.id]);
  const sessionToken = newToken();
  const sessionExpires = new Date(Date.now() + SESSION_DAYS * 24 * 60 * 60 * 1000).toISOString();
  await dbRun(`INSERT INTO sessions (token, user_id, expires_at) VALUES (?, ?, ?)`, [sessionToken, user.id, sessionExpires]);
  setSessionCookie(res, sessionToken);
  return { user, sessionToken };
}

app.post("/api/auth/request-link", async (req, res) => {
  const { email, client } = req.body || {};
  const normalized = (email || "").trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalized)) {
    return res.status(400).json({ error: "valid email required" });
  }

  // Rate limits apply to every client of this endpoint.
  const ip = authClientIp(req);
  const emailHits = recentHits(authEmailSends, normalized, 60 * 60 * 1000);
  const lastEmailHit = emailHits.length ? emailHits[emailHits.length - 1] : 0;
  if (Date.now() - lastEmailHit < AUTH_EMAIL_COOLDOWN_MS) {
    return res.status(429).json({ error: "We just sent one. Give it 30 seconds, then ask again." });
  }
  if (emailHits.length >= AUTH_EMAIL_HOURLY_MAX) {
    return res.status(429).json({ error: "Too many sign-in emails for this address. Try again in an hour." });
  }
  const ipHits = recentHits(authIpSends, ip, AUTH_IP_WINDOW_MS);
  if (ipHits.length >= AUTH_IP_SEND_MAX) {
    return res.status(429).json({ error: "Too many sign-in requests. Try again in a few minutes." });
  }
  emailHits.push(Date.now()); authEmailSends.set(normalized, emailHits);
  ipHits.push(Date.now()); authIpSends.set(ip, ipHits);

  const token = newToken();
  const expiresAt = new Date(Date.now() + 15 * 60 * 1000).toISOString();

  // The 6-digit code is SOURCE!-only (other callers keep link-only emails).
  // A new request kills any older still-live code for this address, so only
  // the newest code works; older LINKS keep working until they expire.
  let code = null;
  let codeHash = null;
  let codeExpiresAt = null;
  if (client === "source") {
    code = String(randomInt(0, 1000000)).padStart(6, "0");
    codeHash = hashCode(normalized, code);
    codeExpiresAt = new Date(Date.now() + CODE_TTL_MS).toISOString();
    await dbRun(`UPDATE login_tokens SET code_hash = NULL WHERE email = ? AND code_hash IS NOT NULL`, [normalized]);
  }
  await dbRun(
    `INSERT INTO login_tokens (email, token, expires_at, code_hash, code_expires_at) VALUES (?, ?, ?, ?, ?)`,
    [normalized, token, expiresAt, codeHash, codeExpiresAt]
  );

  // `client` lets a specific frontend (e.g. SOURCE!'s app shell) mark the
  // emailed link so /api/auth/verify knows to hand a bearer token back to
  // THAT app instead of the default site redirect.
  const verifyUrl = client === "source"
    ? `${SITE_URL}/api/auth/verify?token=${token}&app=source`
    : `${SITE_URL}/api/auth/verify?token=${token}`;
  await sendMagicLink(normalized, verifyUrl, client === "source" ? "source" : undefined, code);
  res.json({ ok: true, code: client === "source" });
});

// Exchange the emailed 6-digit code for a session. Same JSON shape as
// /api/auth/verify?format=json. Failure messages are deliberately generic
// (wrong / expired / no such email all read the same).
app.post("/api/auth/verify-code", async (req, res) => {
  const { email, code } = req.body || {};
  const normalized = (email || "").trim().toLowerCase();
  const submitted = String(code || "").replace(/\s+/g, "");
  if (!normalized || !/^\d{6}$/.test(submitted)) {
    return res.status(400).json({ error: "Enter the 6-digit code from the email." });
  }
  const ip = authClientIp(req);
  const ipHits = recentHits(authIpVerifies, ip, AUTH_IP_WINDOW_MS);
  if (ipHits.length >= AUTH_IP_VERIFY_MAX) {
    return res.status(429).json({ error: "Too many attempts. Try again in a few minutes." });
  }
  ipHits.push(Date.now()); authIpVerifies.set(ip, ipHits);

  const GENERIC = "That code didn't work. Check it, or request a new one.";
  const row = await dbGet(
    `SELECT * FROM login_tokens WHERE email = ? AND used = 0 AND code_hash IS NOT NULL
       AND code_expires_at > ? ORDER BY id DESC LIMIT 1`,
    [normalized, new Date().toISOString()]
  );
  if (!row) return res.status(400).json({ error: GENERIC });
  if (row.attempts >= CODE_MAX_ATTEMPTS) {
    return res.status(400).json({ error: "Too many wrong tries on that code. Request a new one." });
  }
  // Count the attempt BEFORE comparing, so parallel guesses can't beat the cap.
  await dbRun(`UPDATE login_tokens SET attempts = attempts + 1 WHERE id = ?`, [row.id]);

  const a = Buffer.from(hashCode(normalized, submitted));
  const b = Buffer.from(row.code_hash);
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    return res.status(400).json({ error: GENERIC });
  }
  // Single use: burn the row (this also kills its magic link) and the code.
  const burned = await dbRun(`UPDATE login_tokens SET used = 1, code_hash = NULL WHERE id = ? AND used = 0`, [row.id]);
  if (burned.changes === 0) return res.status(400).json({ error: GENERIC });

  const { user, sessionToken } = await completeSignIn(res, normalized);
  res.json({ ok: true, token: sessionToken, user: { email: user.email } });
});

app.get("/api/auth/verify", async (req, res) => {
  const { token } = req.query;
  if (!token) return res.status(400).send("Missing token.");
  const row = await dbGet(
    `SELECT * FROM login_tokens WHERE token = ? AND used = 0 AND expires_at > datetime('now')`,
    [token]
  );
  if (!row) return res.status(400).send("This sign-in link is invalid or has expired. Go back and request a new one.");
  await dbRun(`UPDATE login_tokens SET used = 1, code_hash = NULL WHERE id = ?`, [row.id]);

  const { user, sessionToken } = await completeSignIn(res, row.email);

  // Mobile/app-shell clients ask for JSON explicitly via ?format=json.
  const wantsJson = req.query.format === "json" || (req.headers.accept || "").includes("application/json");
  if (wantsJson) {
    return res.json({ ok: true, token: sessionToken, user: { email: user.email } });
  }
  // A real click on the emailed link is a browser navigation; `app=source`
  // redirects back into the app with the session token in the URL (cookies
  // alone don't survive the email client opening a different browser).
  if (req.query.app === "source") {
    return res.redirect(302, `/source/?auth_token=${sessionToken}`);
  }
  res.redirect(302, "/");
});

// App-store review bypass: a single static link that signs a dedicated
// reviewer account straight in, with no email round-trip. Exists because
// SOURCE!'s sign-in is passwordless (magic link only), and neither Apple's
// nor Google's reviewers can be relied on to have access to a live inbox
// mid-review. Gated on REVIEWER_LOGIN_SECRET (set only in Render's env,
// never committed) rather than anything guessable — this is a genuine
// unauthenticated-login endpoint, so treat the secret with the same care
// as a password. Rotate it (change the env var) if it's ever shared
// anywhere it shouldn't be, e.g. pasted into a support ticket. The
// reviewer account itself is a normal `users` row like any other — no
// special privileges, just a fixed email so repeat review passes land on
// the same account instead of creating a fresh one each time.
const REVIEWER_EMAIL = "app-reviewer@newsfor38yearolds.com";

app.get("/api/auth/reviewer-verify", async (req, res) => {
  const secret = process.env.REVIEWER_LOGIN_SECRET;
  const supplied = req.query.secret || "";
  if (!secret) return res.status(503).send("Reviewer login not configured.");
  // constant-time compare so response timing can't leak how much of a
  // guessed secret matched — cheap insurance on an endpoint whose whole
  // job is bypassing normal auth
  const secretBuf = Buffer.from(secret);
  const suppliedBuf = Buffer.from(String(supplied));
  const matches = secretBuf.length === suppliedBuf.length && timingSafeEqual(secretBuf, suppliedBuf);
  if (!matches) return res.status(403).send("Invalid or missing secret.");

  let user = await dbGet(`SELECT * FROM users WHERE email = ?`, [REVIEWER_EMAIL]);
  if (!user) {
    const info = await dbRun(`INSERT INTO users (email) VALUES (?)`, [REVIEWER_EMAIL]);
    user = { id: info.lastInsertRowid, email: REVIEWER_EMAIL };
  }
  await dbRun(`UPDATE users SET last_active_at = datetime('now') WHERE id = ?`, [user.id]);

  const sessionToken = newToken();
  const sessionExpires = new Date(Date.now() + SESSION_DAYS * 24 * 60 * 60 * 1000).toISOString();
  await dbRun(`INSERT INTO sessions (token, user_id, expires_at) VALUES (?, ?, ?)`, [sessionToken, user.id, sessionExpires]);
  setSessionCookie(res, sessionToken);

  // Same app=source handoff the real magic-link flow uses — lands the
  // reviewer signed into SOURCE!'s own UI, not the desktop N38YO site.
  res.redirect(302, `/source/?auth_token=${sessionToken}`);
});

app.post("/api/auth/logout", async (req, res) => {
  const token = getAuthToken(req);
  if (token) await dbRun(`DELETE FROM sessions WHERE token = ?`, [token]);
  clearSessionCookie(res);
  res.json({ ok: true });
});

app.get("/api/me", async (req, res) => {
  const user = await getCurrentUser(req);
  res.json({ user: user ? { email: user.email } : null });
});

// Full, reader-initiated account deletion — distinct from
// sweepInactiveUserEmails()'s automatic 90-day inactivity erasure. The
// automatic sweep deliberately PRESERVES already-public content (a
// shared RSS Pack or Saves list stays live, only the email disappears) so
// nobody else's clone/link silently breaks just because the original
// owner went quiet. This endpoint is the opposite: an explicit "delete
// everything" request, so it genuinely removes the reader's owned
// content too, not just their email. Required for real App Store
// compliance (Apple's 5.1.1v needs an in-app deletion path, not just an
// email address to write to) — matches the privacy policy's manual
// deletion promise.
app.delete("/api/my/account", async (req, res) => {
  const user = await getCurrentUser(req);
  if (!user) return res.status(401).json({ error: "not signed in" });

  try {
    // RSS Packs the reader owns: no FK cascade in SQLite here, so clear
    // child rows (sources, topic tags) before the mix row itself. A mix
    // someone else CLONED from this reader is untouched — clone already
    // copies sources into the cloning reader's own tables, independent
    // of the original (see POST /api/mixes/:slug/clone), so nothing
    // downstream breaks.
    const ownedMixes = await dbAll(`SELECT id FROM feed_mixes WHERE creator_user_id = ?`, [user.id]);
    for (const mix of ownedMixes) {
      await dbRun(`DELETE FROM feed_mix_sources WHERE mix_id = ?`, [mix.id]);
      await dbRun(`DELETE FROM feed_mix_listed WHERE mix_id = ?`, [mix.id]);
      await dbRun(`DELETE FROM feed_mix_topics WHERE mix_id = ?`, [mix.id]);
    }
    await dbRun(`DELETE FROM feed_mixes WHERE creator_user_id = ?`, [user.id]);

    // Topics they proposed: delete outright only if still pending
    // (never went live, effectively theirs alone). An APPROVED topic is
    // part of the shared taxonomy and may already be tagged on other
    // readers' RSS Packs, so it must survive — just clear the attribution.
    await dbRun(`DELETE FROM topics WHERE suggested_by_user_id = ? AND status = 'pending'`, [user.id]);
    await dbRun(`UPDATE topics SET suggested_by_user_id = NULL WHERE suggested_by_user_id = ?`, [user.id]);

    await dbRun(`DELETE FROM user_saves WHERE user_id = ?`, [user.id]);
    await dbRun(`DELETE FROM user_save_lists WHERE user_id = ?`, [user.id]);
    await dbRun(`DELETE FROM user_custom_sources WHERE user_id = ?`, [user.id]);
    await dbRun(`DELETE FROM user_feed_prefs WHERE user_id = ?`, [user.id]);
    await dbRun(`DELETE FROM user_source_ratings WHERE user_id = ?`, [user.id]);
    await dbRun(`DELETE FROM user_layout_prefs WHERE user_id = ?`, [user.id]);
    await dbRun(`DELETE FROM user_panel_prefs WHERE user_id = ?`, [user.id]);
    await dbRun(`DELETE FROM user_spray_bar WHERE user_id = ?`, [user.id]);
    await dbRun(`DELETE FROM user_news_pref WHERE user_id = ?`, [user.id]);
    await dbRun(`DELETE FROM user_mutes WHERE user_id = ?`, [user.id]);
    await dbRun(`DELETE FROM user_top_lists WHERE user_id = ?`, [user.id]);
    await dbRun(`DELETE FROM user_notes WHERE user_id = ?`, [user.id]);
    await dbRun(`DELETE FROM user_mute_defaults_off WHERE user_id = ?`, [user.id]);
    await dbRun(`DELETE FROM feed_thumbs WHERE user_id = ?`, [user.id]);
    await dbRun(`DELETE FROM sessions WHERE user_id = ?`, [user.id]);
    await dbRun(`DELETE FROM login_tokens WHERE email = ?`, [user.email]);
    await dbRun(`DELETE FROM users WHERE id = ?`, [user.id]);

    clearSessionCookie(res);
    res.json({ ok: true });
  } catch (err) {
    console.error("Account deletion failed for user", user.id, err);
    res.status(500).json({ error: "Couldn't delete your account — try again, or contact support." });
  }
});

// ---------- reader feed preferences (Phase 1) ----------
app.get("/api/my/feed-prefs", async (req, res) => {
  const user = await getCurrentUser(req);
  if (!user) return res.status(401).json({ error: "not signed in" });
  const rows = await dbAll(`SELECT outlet, enabled FROM user_feed_prefs WHERE user_id = ?`, [user.id]);
  res.json(rows);
});

app.post("/api/my/feed-prefs", async (req, res) => {
  const user = await getCurrentUser(req);
  if (!user) return res.status(401).json({ error: "not signed in" });
  const { prefs } = req.body || {};
  if (!Array.isArray(prefs)) return res.status(400).json({ error: "prefs must be an array" });
  for (const p of prefs) {
    if (!p.outlet) continue;
    await dbRun(
      `INSERT INTO user_feed_prefs (user_id, outlet, enabled) VALUES (?, ?, ?)
       ON CONFLICT(user_id, outlet) DO UPDATE SET enabled = excluded.enabled`,
      [user.id, p.outlet, p.enabled ? 1 : 0]
    );
  }
  res.json({ ok: true });
});

// ---------- reader source tiers (Phase 2: conscious filtering, not an algorithm) ----------
// Readers set an explicit tier per source instead of a hidden score:
//   pinned  -> always sorts first (within admin-pinned breaking items)
//   normal  -> default, sorts by time like today
//   less    -> still shows, sinks toward the bottom
//   hidden  -> filtered out entirely (same effect as old feed-prefs "off")
const VALID_TIERS = new Set(["pinned", "normal", "less", "hidden"]);

app.get("/api/my/source-tiers", async (req, res) => {
  const user = await getCurrentUser(req);
  if (!user) return res.status(401).json({ error: "not signed in" });
  const rows = await dbAll(`SELECT outlet, rating AS tier FROM user_source_ratings WHERE user_id = ?`, [user.id]);
  res.json(rows);
});

app.post("/api/my/source-tiers", async (req, res) => {
  const user = await getCurrentUser(req);
  if (!user) return res.status(401).json({ error: "not signed in" });
  const { tiers } = req.body || {};
  if (!Array.isArray(tiers)) return res.status(400).json({ error: "tiers must be an array" });
  for (const t of tiers) {
    if (!t.outlet || !VALID_TIERS.has(t.tier)) continue;
    await dbRun(
      `INSERT INTO user_source_ratings (user_id, outlet, rating) VALUES (?, ?, ?)
       ON CONFLICT(user_id, outlet) DO UPDATE SET rating = excluded.rating`,
      [user.id, t.outlet, t.tier]
    );
  }
  res.json({ ok: true });
});

// ---------- View & layout preferences ----------
// Lets a signed-in reader save which visual skin + which homepage sections
// they want, so it follows them across devices. Anonymous readers get the
// same picker but it only persists to localStorage on their own browser
// (handled entirely client-side — nothing hits these routes when signed out).
const VALID_VIEWS = new Set(["drudge", "bbs", "rss", "rightwing"]);

// hidden_components historically stored a flat array of hidden keys, e.g.
// ["videos","resources"]. It now stores { hidden: [...], order: [...] } so a
// reader can also reorder sections, not just hide them. Old rows saved before
// this feature existed are still a plain array — parseLayoutBlob() normalizes
// either shape into { hidden, order } so nothing breaks on old saved prefs.
function parseLayoutBlob(raw){
  let parsed = [];
  try { parsed = JSON.parse(raw || "[]"); } catch { /* ignore */ }
  if (Array.isArray(parsed)) return { hidden: parsed, order: [] };
  if (parsed && typeof parsed === "object") {
    return {
      hidden: Array.isArray(parsed.hidden) ? parsed.hidden : [],
      order: Array.isArray(parsed.order) ? parsed.order : [],
    };
  }
  return { hidden: [], order: [] };
}

app.get("/api/my/layout-prefs", async (req, res) => {
  const user = await getCurrentUser(req);
  if (!user) return res.status(401).json({ error: "not signed in" });
  const row = await dbGet(`SELECT view, hidden_components FROM user_layout_prefs WHERE user_id = ?`, [user.id]);
  if (!row) return res.json({ saved: false });
  const { hidden, order } = parseLayoutBlob(row.hidden_components);
  res.json({ saved: true, view: row.view || "drudge", hiddenComponents: hidden, order });
});

app.post("/api/my/layout-prefs", async (req, res) => {
  const user = await getCurrentUser(req);
  if (!user) return res.status(401).json({ error: "not signed in" });
  let { view, hiddenComponents, order } = req.body || {};
  if (!VALID_VIEWS.has(view)) view = "drudge";
  if (!Array.isArray(hiddenComponents)) hiddenComponents = [];
  hiddenComponents = hiddenComponents
    .filter(c => typeof c === "string" && c.length <= 50)
    .slice(0, 20);
  if (!Array.isArray(order)) order = [];
  order = order
    .filter(c => typeof c === "string" && c.length <= 50)
    .slice(0, 20);
  const blob = JSON.stringify({ hidden: hiddenComponents, order });
  await dbRun(
    `INSERT INTO user_layout_prefs (user_id, view, hidden_components, updated_at) VALUES (?, ?, ?, datetime('now'))
     ON CONFLICT(user_id) DO UPDATE SET view = excluded.view, hidden_components = excluded.hidden_components, updated_at = excluded.updated_at`,
    [user.id, view, blob]
  );
  res.json({ ok: true });
});

// ---------- SOURCE! Desktop side panel prefs ----------
// Same shape as layout-prefs, scoped to the Desktop right-side stat
// panel instead of the homepage grid. Hiding a module (or the whole
// panel) always works locally via localStorage, signed in or not —
// this endpoint only exists to carry that choice across devices for a
// signed-in reader, never gates the action itself.
app.get("/api/my/panel-prefs", async (req, res) => {
  const user = await getCurrentUser(req);
  if (!user) return res.status(401).json({ error: "not signed in" });
  const row = await dbGet(`SELECT panel_hidden, hidden_modules FROM user_panel_prefs WHERE user_id = ?`, [user.id]);
  if (!row) return res.json({ saved: false });
  let hiddenModules = [];
  try { hiddenModules = JSON.parse(row.hidden_modules || "[]"); } catch { /* ignore */ }
  if (!Array.isArray(hiddenModules)) hiddenModules = [];
  res.json({ saved: true, panelHidden: !!row.panel_hidden, hiddenModules });
});

app.post("/api/my/panel-prefs", async (req, res) => {
  const user = await getCurrentUser(req);
  if (!user) return res.status(401).json({ error: "not signed in" });
  let { panelHidden, hiddenModules } = req.body || {};
  panelHidden = !!panelHidden;
  if (!Array.isArray(hiddenModules)) hiddenModules = [];
  hiddenModules = hiddenModules
    .filter(m => typeof m === "string" && m.length <= 50)
    .slice(0, 20);
  await dbRun(
    `INSERT INTO user_panel_prefs (user_id, panel_hidden, hidden_modules, updated_at) VALUES (?, ?, ?, datetime('now'))
     ON CONFLICT(user_id) DO UPDATE SET panel_hidden = excluded.panel_hidden, hidden_modules = excluded.hidden_modules, updated_at = excluded.updated_at`,
    [user.id, panelHidden ? 1 : 0, JSON.stringify(hiddenModules)]
  );
  res.json({ ok: true });
});

// ---------- SOURCE! Read-tab RSS Pack bar ----------
// GET returns the resolved toggle bar for the signed-in reader: which
// RSS Pack "News" currently points to (their own override, or the shared
// official flagship RSS Pack by default) and the ordered list of RSS Packs
// they've added to their bar. Anonymous readers get a client-side-only
// default (All/News/Create, no saved list) — these routes are never hit
// when signed out, same pattern as layout-prefs.
app.get("/api/my/spray-bar", async (req, res) => {
  const user = await getCurrentUser(req);
  if (!user) return res.status(401).json({ error: "not signed in" });

  const newsPref = await dbGet(`SELECT mix_slug FROM user_news_pref WHERE user_id = ?`, [user.id]);
  const newsSlug = newsPref?.mix_slug || OFFICIAL_HEADLINES_SPRAY_SLUG;
  const newsMix = await dbGet(`SELECT slug, name FROM feed_mixes WHERE slug = ?`, [newsSlug]);

  const barRows = await dbAll(
    `SELECT b.mix_slug, b.sort_order, fm.name
     FROM user_spray_bar b JOIN feed_mixes fm ON fm.slug = b.mix_slug
     WHERE b.user_id = ? ORDER BY b.sort_order ASC`,
    [user.id]
  );

  res.json({
    news: newsMix ? { slug: newsMix.slug, name: newsMix.name } : { slug: OFFICIAL_HEADLINES_SPRAY_SLUG, name: "SOURCE! News" },
    sprays: barRows.map((r) => ({ slug: r.mix_slug, name: r.name })),
  });
});

// Replaces the reader's whole bar list + order in one call — simplest
// shape for a Sources-tab reorder/add/remove UI to just resend the
// current list after any change, rather than separate add/remove/reorder
// endpoints that all have to stay in sync with each other.
app.post("/api/my/spray-bar", async (req, res) => {
  const user = await getCurrentUser(req);
  if (!user) return res.status(401).json({ error: "not signed in" });

  const slugs = Array.isArray(req.body?.sprays) ? req.body.sprays.map((s) => String(s).trim()).filter(Boolean).slice(0, 30) : [];

  // Validate every slug is a real, currently-visible RSS Pack before saving —
  // a stale/typo'd slug should never silently sit in a reader's bar.
  for (const slug of slugs) {
    const exists = await dbGet(`SELECT id FROM feed_mixes WHERE slug = ?`, [slug]);
    if (!exists) return res.status(400).json({ error: `Unknown RSS Pack: ${slug}` });
  }

  await dbRun(`DELETE FROM user_spray_bar WHERE user_id = ?`, [user.id]);
  for (let i = 0; i < slugs.length; i++) {
    await dbRun(`INSERT INTO user_spray_bar (user_id, mix_slug, sort_order) VALUES (?, ?, ?)`, [user.id, slugs[i], i]);
  }
  res.json({ ok: true });
});

// Adds ONE RSS Pack to the end of the reader's bar without needing to resend
// the whole list — this is what RSS Pack creation's "Add to my Read toggle"
// checkbox calls right after a successful POST /api/mixes.
app.post("/api/my/spray-bar/add", async (req, res) => {
  const user = await getCurrentUser(req);
  if (!user) return res.status(401).json({ error: "not signed in" });
  const slug = String(req.body?.slug || "").trim();
  if (!slug) return res.status(400).json({ error: "slug is required" });
  const exists = await dbGet(`SELECT id FROM feed_mixes WHERE slug = ?`, [slug]);
  if (!exists) return res.status(400).json({ error: "Unknown RSS Pack" });

  const already = await dbGet(`SELECT 1 FROM user_spray_bar WHERE user_id = ? AND mix_slug = ?`, [user.id, slug]);
  if (!already) {
    const max = await dbGet(`SELECT MAX(sort_order) AS m FROM user_spray_bar WHERE user_id = ?`, [user.id]);
    await dbRun(`INSERT INTO user_spray_bar (user_id, mix_slug, sort_order) VALUES (?, ?, ?)`, [user.id, slug, (max?.m ?? -1) + 1]);
  }
  res.json({ ok: true });
});

app.delete("/api/my/spray-bar/:slug", async (req, res) => {
  const user = await getCurrentUser(req);
  if (!user) return res.status(401).json({ error: "not signed in" });
  await dbRun(`DELETE FROM user_spray_bar WHERE user_id = ? AND mix_slug = ?`, [user.id, req.params.slug]);
  res.json({ ok: true });
});

// Sets (or resets) the reader's personal override for what "News" points
// to. Posting { slug: null } or an empty body resets to the shared
// official flagship RSS Pack.
app.post("/api/my/news-pref", async (req, res) => {
  const user = await getCurrentUser(req);
  if (!user) return res.status(401).json({ error: "not signed in" });
  const slug = req.body?.slug ? String(req.body.slug).trim() : null;

  if (!slug) {
    await dbRun(`DELETE FROM user_news_pref WHERE user_id = ?`, [user.id]);
    return res.json({ ok: true, slug: OFFICIAL_HEADLINES_SPRAY_SLUG });
  }
  const mix = await dbGet(`SELECT slug FROM feed_mixes WHERE slug = ? AND (is_public = 1 OR creator_user_id = ?)`, [slug, user.id]);
  if (!mix) return res.status(400).json({ error: "Unknown or private RSS Pack" });
  await dbRun(
    `INSERT INTO user_news_pref (user_id, mix_slug) VALUES (?, ?)
     ON CONFLICT(user_id) DO UPDATE SET mix_slug = excluded.mix_slug`,
    [user.id, slug]
  );
  res.json({ ok: true, slug });
});

// ---------- RSS Pack creation: guided source suggestions ----------
// Powers the simplified "add one, we suggest five more" Create flow.
// Given the outlets already picked, suggests up to `limit` more:
//   1. Real co-occurrence — other admin_outlet sources that show up
//      alongside any of the given outlets in other PUBLIC RSS Packs. This is
//      "readers who follow this also follow..." using data that already
//      exists (feed_mix_sources), no new tracking needed.
//   2. Fallback to same-section sources (feeds.fallback_beat) when there
//      isn't enough co-occurrence data yet to fill the quota — guarantees
//      useful suggestions even for the very first RSS Packs ever created,
//      before any cross-RSS Pack pattern exists.
// Outlets whose every registry row failed the last Source Doctor scan with a dead result
// (gone or blocked). They deliver nothing to readers, so suggestions skip them. An outlet
// with at least one working row is kept. Cached briefly so suggestion calls stay cheap.
let deadOutletsCache = { at: 0, set: new Set() };
async function getDeadOutlets() {
  if (Date.now() - deadOutletsCache.at < 60000) return deadOutletsCache.set;
  let set = new Set();
  try {
    const rows = await dbAll(
      `SELECT f.outlet AS outlet FROM feeds f LEFT JOIN feed_health h ON h.feed_id = f.id
       GROUP BY f.outlet HAVING SUM(CASE WHEN h.bucket IN ('gone','blocked') THEN 1 ELSE 0 END) = COUNT(*)`
    );
    set = new Set(rows.map((r) => r.outlet));
  } catch { /* feed_health missing or unreadable: skip nothing */ }
  deadOutletsCache = { at: Date.now(), set };
  return set;
}

app.get("/api/spray-suggestions", async (req, res) => {
  const picked = String(req.query.sources || "")
    .split(",").map((s) => s.trim()).filter(Boolean);
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 5, 1), 10);

  // Work branch's free-text field ("what do you do?") — deliberately NOT
  // an AI call. Plain keyword LIKE-matching against the existing outlet
  // names and fallback_beat, same "no algorithm you can't see" spirit as
  // the rest of this endpoint: readers can see exactly why a source
  // matched (its name or section contains a word they typed), nothing
  // inferred or guessed on their behalf. Registry-only, per the locked
  // scoping decision — this can never suggest a source that isn't already
  // curated.
  const query = String(req.query.query || "").trim();
  if (query && picked.length === 0) {
    const words = query.toLowerCase().split(/\s+/).filter((w) => w.length >= 3).slice(0, 6);
    if (words.length === 0) return res.json([]);
    const clauses = words.map(() => `(LOWER(outlet) LIKE ? OR LOWER(fallback_beat) LIKE ?)`).join(" OR ");
    const params = [];
    for (const w of words) params.push(`%${w}%`, `%${w}%`);
    const rows = await dbAll(
      `SELECT outlet, fallback_beat FROM feeds
       WHERE submission_status = 'approved' AND outlet IS NOT NULL AND (${clauses})
       LIMIT ?`,
      [...params, limit * 3]
    );
    const deadQ = await getDeadOutlets();
    return res.json(rows.filter((r) => !deadQ.has(r.outlet)).slice(0, limit).map((r) => ({ outlet: r.outlet, section: r.fallback_beat })));
  }

  if (picked.length === 0) {
    // Nothing picked yet — just hand back a small starter set from the
    // most-common sections so the very first suggestion isn't empty.
    const rows = await dbAll(
      `SELECT outlet, fallback_beat FROM feeds WHERE submission_status = 'approved' AND outlet IS NOT NULL
       ORDER BY RANDOM() LIMIT ?`,
      [limit * 3]
    );
    const deadS = await getDeadOutlets();
    return res.json(rows.filter((r) => !deadS.has(r.outlet)).slice(0, limit).map((r) => ({ outlet: r.outlet, section: r.fallback_beat })));
  }

  const placeholders = picked.map(() => "?").join(",");
  const coOccurring = await dbAll(
    `SELECT fms2.outlet AS outlet, COUNT(*) AS score
     FROM feed_mix_sources fms1
     JOIN feed_mixes fm ON fm.id = fms1.mix_id AND fm.is_public = 1
     JOIN feed_mix_sources fms2 ON fms2.mix_id = fms1.mix_id AND fms2.source_type = 'admin_outlet'
     WHERE fms1.source_type = 'admin_outlet' AND fms1.outlet IN (${placeholders})
       AND fms2.outlet NOT IN (${placeholders})
     GROUP BY fms2.outlet
     ORDER BY score DESC
     LIMIT ?`,
    [...picked, ...picked, limit]
  );

  const suggestions = [];
  const seen = new Set(picked);
  const deadC = await getDeadOutlets();
  for (const row of coOccurring) {
    if (seen.has(row.outlet) || deadC.has(row.outlet)) continue;
    seen.add(row.outlet);
    const feed = await dbGet(`SELECT fallback_beat FROM feeds WHERE outlet = ? AND submission_status = 'approved'`, [row.outlet]);
    if (!feed) continue; // co-occurring outlet no longer exists/approved
    suggestions.push({ outlet: row.outlet, section: feed.fallback_beat });
  }

  // Fill any remaining slots from the same section(s) as the picked
  // sources, when co-occurrence alone didn't reach the quota.
  if (suggestions.length < limit) {
    const sectionRows = await dbGet(
      `SELECT GROUP_CONCAT(DISTINCT fallback_beat) AS beats FROM feeds WHERE outlet IN (${placeholders}) AND submission_status = 'approved'`,
      picked
    );
    const beats = (sectionRows?.beats || "").split(",").filter(Boolean);
    if (beats.length > 0) {
      const beatPlaceholders = beats.map(() => "?").join(",");
      const fallbackRows = await dbAll(
        `SELECT outlet, fallback_beat FROM feeds
         WHERE submission_status = 'approved' AND fallback_beat IN (${beatPlaceholders})
         ORDER BY RANDOM() LIMIT ?`,
        [...beats, limit * 2]
      );
      for (const row of fallbackRows) {
        if (suggestions.length >= limit) break;
        if (seen.has(row.outlet) || deadC.has(row.outlet)) continue;
        seen.add(row.outlet);
        suggestions.push({ outlet: row.outlet, section: row.fallback_beat });
      }
    }
  }

  res.json(suggestions.slice(0, limit));
});

// ---------- Super RSS Reader: reader-submitted custom sources ----------
// "Bring your own RSS." Validated live (fetch + parse) before saving so
// typos/dead feeds never get stored. Fetched on-demand and cached BY URL
// (not per-user) with a short TTL — five readers adding the same local
// paper's feed only triggers one fetch — and completely separate from the
// curated `feeds` table / 20-min import job (see schema comment above).
const CUSTOM_SOURCE_CAP = 50; // per reader
const CUSTOM_SOURCE_CACHE_TTL_MS = 15 * 60 * 1000; // 15 minutes — shorter than the curated 20-min cycle since these aren't pre-warmed by a background job
const customSourceCache = new Map(); // feed_url -> { data, fetchedAt }

async function fetchCustomSourceItems(feedUrl) {
  const cached = customSourceCache.get(feedUrl);
  const now = Date.now();
  if (cached && now - cached.fetchedAt < CUSTOM_SOURCE_CACHE_TTL_MS) return cached.data;

  const resp = await fetchWithSSRFGuard(feedUrl, {
    timeoutMs: 8000, // a slow/hanging custom feed must not stall the request that triggered it
  });
  if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
  const xml = await readTextWithLimit(resp, 2 * 1024 * 1024);
  const parsed = xmlParser.parse(xml);
  const items = extractItems(parsed)
    .filter((it) => it.title && it.link)
    .slice(0, 10)
    .map((it) => ({ title: stripHtml(it.title), link: it.link, pubDate: it.pubDate || null }));

  customSourceCache.set(feedUrl, { data: items, fetchedAt: now });
  return items;
}

// ---------- OPML import (one batch of up to 10 feeds per request) ----------
// The client parses the OPML file on the device and sends feeds in small
// batches so progress can be shown and no request runs long. Each feed is
// (a) matched to an outlet SOURCE! already carries (costs no custom-source
// slot), (b) already one of the reader's own feeds, or (c) validated like any
// custom source (SSRF-guarded fetch, must parse into items) and added, up to
// CUSTOM_SOURCE_CAP. The client then builds private Packs from the folders.
function normFeedUrl(u) {
  try {
    const x = new URL(String(u).trim());
    const path = x.pathname.replace(/\/+$/, "");
    return x.hostname.replace(/^www\./, "").toLowerCase() + path + (x.search || "");
  } catch (e) {
    return String(u || "").trim().toLowerCase();
  }
}
// When a reader already has My Feed, a feed they add later must also land
// inside it, or it never reaches their News view (My Feed copies custom
// sources only at creation). No-op for readers without a My Feed.
async function addCustomToMyFeed(userId, customSourceId) {
  try {
    const mix = await dbGet(`SELECT id FROM feed_mixes WHERE creator_user_id = ? AND is_my_feed = 1 ORDER BY id ASC LIMIT 1`, [userId]);
    if (!mix || !customSourceId) return;
    // YouTube channels live on Videos, never in the Read wire or My Feed.
    const cs = await dbGet(`SELECT feed_url, is_podcast FROM user_custom_sources WHERE id = ?`, [customSourceId]);
    if (cs && (isYoutubeRssUrl(cs.feed_url) || Number(cs.is_podcast) === 1)) return;
    const have = await dbGet(`SELECT id FROM feed_mix_sources WHERE mix_id = ? AND source_type = 'custom' AND custom_source_id = ?`, [mix.id, customSourceId]);
    if (have) return;
    const n = (await dbGet(`SELECT COUNT(*) AS n FROM feed_mix_sources WHERE mix_id = ?`, [mix.id])).n;
    if (n >= MY_FEED_SOURCE_CAP) return;
    await dbRun(`INSERT INTO feed_mix_sources (mix_id, source_type, outlet, custom_source_id, sort_order, mode) VALUES (?, 'custom', NULL, ?, ?, 'on')`, [mix.id, customSourceId, n]);
  } catch (e) {
    console.error("addCustomToMyFeed failed:", e?.message || e);
  }
}

app.post("/api/my/opml-import", async (req, res) => {
  const user = await getCurrentUser(req);
  if (!user) return res.status(401).json({ error: "not signed in" });
  const feeds = (Array.isArray(req.body?.feeds) ? req.body.feeds : []).slice(0, 10);
  if (feeds.length === 0) return res.status(400).json({ error: "No feeds in this batch." });
  try {
    const registry = await dbAll(`SELECT outlet, feed_url FROM feeds WHERE submission_status = 'approved' AND feed_url IS NOT NULL`);
    const regMap = new Map(registry.map((r) => [normFeedUrl(r.feed_url), r.outlet]));
    const mine = await dbAll(`SELECT id, feed_url FROM user_custom_sources WHERE user_id = ?`, [user.id]);
    const mineMap = new Map(mine.map((r) => [normFeedUrl(r.feed_url), r.id]));
    let count = mine.length;
    const results = new Array(feeds.length);
    const toCheck = [];
    feeds.forEach((f, i) => {
      const url = String(f?.url || "").trim().slice(0, 500);
      const title = String(f?.title || "").replace(/\s+/g, " ").trim().slice(0, 80);
      if (!/^https?:\/\//i.test(url)) { results[i] = { url, title, status: "failed", reason: "Not a web address" }; return; }
      const key = normFeedUrl(url);
      if (regMap.has(key)) { results[i] = { url, title, status: "matched", outlet: regMap.get(key) }; return; }
      if (mineMap.has(key)) { results[i] = { url, title, status: "exists", custom_source_id: mineMap.get(key) }; return; }
      if (count + toCheck.length >= CUSTOM_SOURCE_CAP) { results[i] = { url, title, status: "capped" }; return; }
      toCheck.push({ i, url, title, key });
    });
    // Validate the new ones in parallel (each has its own timeout), insert in order.
    const checked = await Promise.all(toCheck.map(async (c) => {
      try {
        const resp = await fetchWithSSRFGuard(c.url, { timeoutMs: 8000 });
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        const parsed = xmlParser.parse(await resp.text());
        const items = extractItems(parsed).filter((it) => it.title && it.link);
        if (items.length === 0) throw new Error("no stories");
        return { ...c, ok: true };
      } catch (e) {
        return { ...c, ok: false };
      }
    }));
    for (const c of checked) {
      if (!c.ok) { results[c.i] = { url: c.url, title: c.title, status: "failed", reason: "Couldn't read it as a feed" }; continue; }
      if (count >= CUSTOM_SOURCE_CAP) { results[c.i] = { url: c.url, title: c.title, status: "capped" }; continue; }
      let name = c.title;
      if (!name) { try { name = new URL(c.url).hostname.replace(/^www\./, ""); } catch (e) { name = "Imported feed"; } }
      const info = await dbRun(
        `INSERT INTO user_custom_sources (user_id, name, feed_url, validated, submission_status) VALUES (?, ?, ?, 1, 'pending')`,
        [user.id, name, c.url]
      );
      count++;
      await addCustomToMyFeed(user.id, Number(info.lastInsertRowid));
      mineMap.set(c.key, Number(info.lastInsertRowid));
      results[c.i] = { url: c.url, title: c.title, status: "added", custom_source_id: Number(info.lastInsertRowid) };
    }
    res.json({ results, custom_count: count, cap: CUSTOM_SOURCE_CAP });
  } catch (e) {
    console.error("opml import failed:", e?.message || e);
    res.status(500).json({ error: "Couldn't import that batch. Try again." });
  }
});

app.get("/api/my/custom-sources", async (req, res) => {
  const user = await getCurrentUser(req);
  if (!user) return res.status(401).json({ error: "not signed in" });
  const rows = await dbAll(
    `SELECT id, name, feed_url, submission_status, created_at, is_podcast FROM user_custom_sources WHERE user_id = ? ORDER BY created_at DESC`,
    [user.id]
  );
  res.json(rows.map((r) => ({ ...r, is_video: isYoutubeRssUrl(r.feed_url), is_podcast: Number(r.is_podcast) === 1 })));
});

app.post("/api/my/custom-sources", async (req, res) => {
  const user = await getCurrentUser(req);
  if (!user) return res.status(401).json({ error: "not signed in" });

  const feedUrl = String(req.body?.feed_url || "").trim();
  const name = String(req.body?.name || "").trim();
  if (!feedUrl) return res.status(400).json({ error: "feed_url is required" });
  if (!/^https?:\/\//i.test(feedUrl)) return res.status(400).json({ error: "feed_url must be a valid http(s) URL" });

  const count = (await dbGet(`SELECT COUNT(*) AS n FROM user_custom_sources WHERE user_id = ?`, [user.id])).n;
  if (count >= CUSTOM_SOURCE_CAP) {
    return res.status(400).json({ error: `You've reached the ${CUSTOM_SOURCE_CAP}-source limit for custom feeds.` });
  }

  const existing = await dbGet(`SELECT id FROM user_custom_sources WHERE user_id = ? AND feed_url = ?`, [user.id, feedUrl]);
  if (existing) return res.status(409).json({ error: "You've already added that source." });
  const isVideo = isYoutubeRssUrl(feedUrl);
  if (isVideo && (await countVideoChannels(user.id)) >= VIDEO_CHANNEL_CAP) {
    return res.status(400).json({ error: `You've added ${VIDEO_CHANNEL_CAP} channels, the most you can have. Remove one to add another.` });
  }

  try {
    // fast-xml-parser doesn't reject non-RSS HTML/XML outright — it just
    // yields zero items — so require at least one parsed item to count as
    // "actually a feed" rather than trusting a 200 status alone.
    const items = await fetchCustomSourceItems(feedUrl); // also warms the cache for this URL
    if (items.length === 0) throw new Error("no items found");
  } catch (err) {
    return res.status(400).json({ error: "Couldn't read that as an RSS/Atom feed — double-check the URL." });
  }

  // A feed with audio episodes is a podcast: it goes to the reader's podcasts (and
  // stays out of the Read wire) exactly as if added from the Podcasts pill.
  let podcastFeed = null;
  if (!isVideo) {
    try { const pf = await loadPodcastFeed(feedUrl); if (pf.audio) podcastFeed = pf; } catch { /* just an ordinary feed */ }
    if (podcastFeed && (await countPodcasts(user.id)) >= PODCAST_CAP) {
      return res.status(400).json({ error: `You've added ${PODCAST_CAP} shows, the most you can have. Remove one to add another.` });
    }
  }

  let sourceName = name;
  if (!sourceName && podcastFeed) sourceName = podcastFeed.title;
  if (!sourceName && isVideo) {
    // A pasted YouTube channel feed: name it after the channel, not "youtube.com".
    try {
      const cid = feedUrl.slice(YT_RSS_PREFIX.length);
      if (YT_CHANNEL_ID_RE.test(cid)) sourceName = (await fetchYoutubeChannelFeed(cid)).channelTitle.slice(0, 80);
    } catch { /* fall back to the host name below */ }
  }
  if (!sourceName) {
    try { sourceName = new URL(feedUrl).hostname.replace(/^www\./, ""); }
    catch { sourceName = feedUrl; }
  }

  const info = await dbRun(
    `INSERT INTO user_custom_sources (user_id, name, feed_url, validated, submission_status, is_podcast) VALUES (?, ?, ?, 1, 'pending', ?)`,
    [user.id, sourceName, feedUrl, podcastFeed ? 1 : 0]
  );
  await addCustomToMyFeed(user.id, Number(info.lastInsertRowid));
  res.json({ id: info.lastInsertRowid, name: sourceName, feed_url: feedUrl, is_video: isVideo, is_podcast: !!podcastFeed });
});

app.delete("/api/my/custom-sources/:id", async (req, res) => {
  const user = await getCurrentUser(req);
  if (!user) return res.status(401).json({ error: "not signed in" });
  await dbRun(`DELETE FROM user_custom_sources WHERE id = ? AND user_id = ?`, [req.params.id, user.id]);
  res.json({ ok: true });
});

// ---------- Videos: reader-added YouTube channels (slice 3a) ----------
// A reader pastes a channel link or @handle. The server resolves it to a
// channel ID (UC + 22 chars), BUILDS the public RSS URL itself from that
// validated ID, and stores it as an ordinary user_custom_sources row. That
// gets caps, privacy, account deletion and OPML export for free. The server
// never fetches a reader-supplied URL for this feature: the only hosts it
// talks to are www.youtube.com (fixed path shapes) and googleapis.com, so
// the SSRF guard question does not arise. YouTube's RSS carries view
// statistics (media:community); they are never read or returned.
const YT_RSS_PREFIX = "https://www.youtube.com/feeds/videos.xml?channel_id=";
const VIDEO_CHANNEL_CAP = 25; // inside the 50-source CUSTOM_SOURCE_CAP
const VIDEO_PER_CHANNEL = 5; // matches the curated list
const VIDEO_CHANNEL_CACHE_TTL_MS = 30 * 60 * 1000;
const youtubeChannelFeedCache = new Map(); // channelId -> { data, fetchedAt }
const videoChannelChecks = new Map(); // userId -> [timestamps] (in-memory limiter)
const YT_CHANNEL_ID_RE = /^UC[A-Za-z0-9_-]{22}$/;

function isYoutubeRssUrl(u) {
  return typeof u === "string" && u.startsWith(YT_RSS_PREFIX);
}
function youtubeRssUrl(channelId) { return YT_RSS_PREFIX + channelId; }

// -> { kind: "id"|"handle"|"user"|"custom", value } or null
function parseYoutubeChannelInput(raw) {
  let s = String(raw || "").trim().slice(0, 300);
  if (!s) return null;
  if (YT_CHANNEL_ID_RE.test(s)) return { kind: "id", value: s };
  if (/^@[A-Za-z0-9._-]{3,30}$/.test(s)) return { kind: "handle", value: s.slice(1) };
  if (!/^https?:\/\//i.test(s)) {
    if (/^(www\.|m\.)?youtube\.com\//i.test(s)) s = "https://" + s;
    else return null;
  }
  let u;
  try { u = new URL(s); } catch { return null; }
  if (!/^(www\.|m\.)?youtube\.com$/i.test(u.hostname)) return null;
  const parts = u.pathname.split("/").filter(Boolean).map((p) => { try { return decodeURIComponent(p); } catch { return p; } });
  if (parts.length === 0) return null;
  if (parts[0] === "channel" && YT_CHANNEL_ID_RE.test(parts[1] || "")) return { kind: "id", value: parts[1] };
  if (/^@[A-Za-z0-9._-]{3,30}$/.test(parts[0])) return { kind: "handle", value: parts[0].slice(1) };
  if (parts[0] === "user" && /^[A-Za-z0-9._-]{1,50}$/.test(parts[1] || "")) return { kind: "user", value: parts[1] };
  if (parts[0] === "c" && /^[A-Za-z0-9._-]{1,50}$/.test(parts[1] || "")) return { kind: "custom", value: parts[1] };
  return null;
}

// Last resort when there is no API key (or the API finds nothing): read the
// channel page the SERVER builds from validated characters and pull the ID.
async function scrapeYoutubeChannelId(path) {
  try {
    const resp = await fetch(`https://www.youtube.com${path}`, {
      headers: { "User-Agent": "Mozilla/5.0 (compatible; n38-cms/1.0)", "Accept-Language": "en" },
      signal: AbortSignal.timeout(8000),
    });
    if (!resp.ok) return null;
    const html = (await resp.text()).slice(0, 600 * 1024);
    const m = html.match(/<link rel="canonical" href="https:\/\/www\.youtube\.com\/channel\/(UC[A-Za-z0-9_-]{22})"/)
      || html.match(/"channelId":"(UC[A-Za-z0-9_-]{22})"/)
      || html.match(/"externalId":"(UC[A-Za-z0-9_-]{22})"/);
    return m ? m[1] : null;
  } catch { return null; }
}

async function resolveYoutubeChannelId(parsed) {
  if (parsed.kind === "id") return parsed.value;
  if (YOUTUBE_API_KEY && (parsed.kind === "handle" || parsed.kind === "user")) {
    try {
      const qs = parsed.kind === "handle" ? `forHandle=${encodeURIComponent(parsed.value)}` : `forUsername=${encodeURIComponent(parsed.value)}`;
      const resp = await fetch(`https://www.googleapis.com/youtube/v3/channels?part=id&${qs}&key=${YOUTUBE_API_KEY}`, { signal: AbortSignal.timeout(8000) });
      if (resp.ok) {
        const id = (await resp.json()).items?.[0]?.id;
        if (id && YT_CHANNEL_ID_RE.test(id)) return id;
      }
    } catch { /* fall through to the page */ }
  }
  const path = parsed.kind === "handle" ? `/@${parsed.value}` : parsed.kind === "user" ? `/user/${parsed.value}` : `/c/${parsed.value}`;
  return scrapeYoutubeChannelId(path);
}

// Public RSS -> { channelTitle, videos[] }, cached 30 min per channel.
async function fetchYoutubeChannelFeed(channelId) {
  const cached = youtubeChannelFeedCache.get(channelId);
  if (cached && Date.now() - cached.fetchedAt < VIDEO_CHANNEL_CACHE_TTL_MS) return cached.data;
  const resp = await fetch(youtubeRssUrl(channelId), {
    headers: { "User-Agent": "n38-cms/1.0 (+https://news-for-38-year-olds.onrender.com)" },
    signal: AbortSignal.timeout(8000),
  });
  if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
  const parsed = xmlParser.parse(await resp.text());
  const feed = parsed?.feed;
  if (!feed) throw new Error("not a channel feed");
  const entries = feed.entry ? (Array.isArray(feed.entry) ? feed.entry : [feed.entry]) : [];
  const videos = [];
  for (const e of entries) {
    const videoId = String(textOf(e["yt:videoId"]) || "").trim();
    const title = stripHtml(textOf(e.title));
    if (!/^[A-Za-z0-9_-]{11}$/.test(videoId) || !title) continue;
    const thumbRaw = e["media:group"]?.["media:thumbnail"];
    const thumbUrl = (Array.isArray(thumbRaw) ? thumbRaw[0] : thumbRaw)?.["@_url"];
    videos.push({
      title,
      thumbnail: /^https:\/\/i\d?\.ytimg\.com\//.test(thumbUrl || "") ? thumbUrl : `https://i.ytimg.com/vi/${videoId}/mqdefault.jpg`,
      url: `https://www.youtube.com/watch?v=${videoId}`,
      published_at: textOf(e.published) || null,
    });
  }
  videos.sort((a, b) => new Date(b.published_at) - new Date(a.published_at));
  const data = { channelTitle: stripHtml(textOf(feed.title)) || "YouTube channel", videos: videos.slice(0, VIDEO_PER_CHANNEL) };
  if (data.videos.length === 0 && entries.length === 0 && !feed.title) throw new Error("empty feed");
  youtubeChannelFeedCache.set(channelId, { data, fetchedAt: Date.now() });
  return data;
}

function videoChannelCheckAllowed(userId) {
  const now = Date.now();
  const list = (videoChannelChecks.get(userId) || []).filter((t) => now - t < 10 * 60 * 1000);
  if (list.length >= 20) { videoChannelChecks.set(userId, list); return false; }
  list.push(now);
  videoChannelChecks.set(userId, list);
  return true;
}

async function countVideoChannels(userId) {
  return (await dbGet(`SELECT COUNT(*) AS n FROM user_custom_sources WHERE user_id = ? AND feed_url LIKE ?`, [userId, YT_RSS_PREFIX + "%"])).n;
}

// Check (no confirm) or add (confirm:true) a channel.
app.post("/api/my/video-channels", async (req, res) => {
  const user = await getCurrentUser(req);
  if (!user) return res.status(401).json({ error: "not signed in" });
  const parsed = parseYoutubeChannelInput(req.body?.input);
  if (!parsed) {
    const looksVideo = /youtu\.be\/|[?&]v=|\/watch|\/shorts\//i.test(String(req.body?.input || ""));
    return res.status(400).json({ error: looksVideo ? "That's a link to one video. Paste the channel's link or @handle instead." : "Paste a YouTube channel link or an @handle." });
  }
  if (!videoChannelCheckAllowed(user.id)) return res.status(429).json({ error: "Slow down a little and try again in a few minutes." });
  try {
    const videoCount = await countVideoChannels(user.id);
    const total = (await dbGet(`SELECT COUNT(*) AS n FROM user_custom_sources WHERE user_id = ?`, [user.id])).n;
    const channelId = await resolveYoutubeChannelId(parsed);
    if (!channelId) return res.status(404).json({ error: "We couldn't find that channel." });
    const rssUrl = youtubeRssUrl(channelId);
    const existing = await dbGet(`SELECT id, name FROM user_custom_sources WHERE user_id = ? AND feed_url = ?`, [user.id, rssUrl]);
    if (existing) return res.status(409).json({ error: "You've already added that channel.", id: existing.id, name: existing.name });
    if (videoCount >= VIDEO_CHANNEL_CAP) return res.status(400).json({ error: `You've added ${VIDEO_CHANNEL_CAP} channels, the most you can have. Remove one to add another.` });
    if (total >= CUSTOM_SOURCE_CAP) return res.status(400).json({ error: `You've reached the ${CUSTOM_SOURCE_CAP}-source limit for your own feeds.` });
    let feed;
    try { feed = await fetchYoutubeChannelFeed(channelId); }
    catch { return res.status(502).json({ error: "Videos from that channel aren't available right now." }); }
    if (req.body?.confirm !== true) {
      return res.json({ ok: true, channel_id: channelId, title: feed.channelTitle, newest_title: feed.videos[0]?.title || null });
    }
    const name = feed.channelTitle.slice(0, 80);
    const info = await dbRun(
      `INSERT INTO user_custom_sources (user_id, name, feed_url, validated, submission_status) VALUES (?, ?, ?, 1, 'pending')`,
      [user.id, name, rssUrl]
    );
    res.json({ ok: true, id: Number(info.lastInsertRowid), name, channel_id: channelId });
  } catch (e) {
    console.error("video channel add failed:", e?.message || e);
    res.status(500).json({ error: "Couldn't add that channel. Try again." });
  }
});

// The reader's own channels, same item shape as /api/video-feed. Cached per
// channel (not per reader), so cost scales with distinct channels.
app.get("/api/my/video-feed", async (req, res) => {
  const user = await getCurrentUser(req);
  if (!user) return res.status(401).json({ error: "not signed in" });
  const rows = await dbAll(
    `SELECT id, name, feed_url FROM user_custom_sources WHERE user_id = ? AND feed_url LIKE ? ORDER BY id ASC`,
    [user.id, YT_RSS_PREFIX + "%"]
  );
  const results = await Promise.allSettled(rows.map(async (r) => {
    const channelId = r.feed_url.slice(YT_RSS_PREFIX.length);
    if (!YT_CHANNEL_ID_RE.test(channelId)) return [];
    const feed = await fetchYoutubeChannelFeed(channelId);
    return feed.videos.map((v) => ({
      channel: r.name, channelThumbnail: "", title: v.title, thumbnail: v.thumbnail, url: v.url,
      published_at: v.published_at, tip_url: null, subscribe_url: null,
      reader_added: true, custom_source_id: r.id,
    }));
  }));
  results.filter((r) => r.status === "rejected").forEach((r) => console.error("My video channel fetch failed:", r.reason?.message || r.reason));
  const all = results.filter((r) => r.status === "fulfilled").flatMap((r) => r.value);
  all.sort((a, b) => new Date(b.published_at) - new Date(a.published_at));
  res.json(all);
});

// ---------- Podcasts: reader-added shows (slice 3) ----------
// A reader pastes a podcast's RSS link (or a page that advertises one). Every
// fetch goes through the SSRF guard. A feed only counts as a podcast if at least
// one recent item carries an audio enclosure. It is stored as an ordinary
// user_custom_sources row with is_podcast = 1, which keeps it out of the Read wire
// and My Feed (see the is_podcast filters) and gives caps, privacy, account
// deletion and OPML export for free. 25 shows inside the 50-source cap.
const PODCAST_CAP = 25;
const PODCAST_PER_SHOW = 5;
const PODCAST_CACHE_TTL_MS = 30 * 60 * 1000;
const podcastFeedCache = new Map(); // feed_url -> { data, fetchedAt }

// -> { title, items, audio } for any parseable feed, or throws.
async function loadPodcastFeed(url) {
  const cached = podcastFeedCache.get(url);
  if (cached && Date.now() - cached.fetchedAt < PODCAST_CACHE_TTL_MS) return cached.data;
  const resp = await fetchWithSSRFGuard(url, { timeoutMs: 8000 });
  if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
  const xml = await readCappedText(resp, 3 * 1024 * 1024);
  const parsed = xmlParser.parse(xml);
  const items = extractItems(parsed).filter((it) => it.title && it.link);
  if (items.length === 0) throw new Error("no items");
  const title = stripHtml(textOf(parsed?.rss?.channel?.title) || textOf(parsed?.feed?.title) || "").slice(0, 80);
  const data = { title: title || (() => { try { return new URL(url).hostname.replace(/^www\./, ""); } catch { return "Podcast"; } })(), items, audio: items.some((it) => it.isAudio) };
  podcastFeedCache.set(url, { data, fetchedAt: Date.now() });
  return data;
}

function podcastEpisodeItems(feed, name, extra) {
  return feed.items
    .map((it) => {
      const t = Date.parse(it.pubDate || "");
      return {
        id: "pod-" + linkIdHash(it.link),
        headline: stripHtml(it.title),
        title: stripHtml(it.title),
        outlet: name,
        link: it.link,
        date: Number.isFinite(t) ? new Date(t).toISOString() : null,
        excerpt: cleanPodcastText(it.summary || "").slice(0, 300),
        image_url: it.image || null,
        audio_url: it.audioUrl || null,
        duration: it.duration || null,
        is_podcast: true,
        ...extra,
      };
    })
    .sort((a, b) => (Date.parse(b.date) || 0) - (Date.parse(a.date) || 0))
    .slice(0, PODCAST_PER_SHOW);
}

async function countPodcasts(userId) {
  return (await dbGet(`SELECT COUNT(*) AS n FROM user_custom_sources WHERE user_id = ? AND is_podcast = 1`, [userId])).n;
}

// Finds the podcast feed for what the reader pasted: the feed itself, or a page
// that advertises one. Returns { url, feed } or { error, status }.
async function resolvePodcastInput(rawInput) {
  let input = String(rawInput || "").trim().slice(0, 500);
  if (!input) return { error: "Paste a podcast's RSS link or its web address.", status: 400 };
  if (!/^https?:\/\//i.test(input)) input = "https://" + input;
  let u;
  try { u = new URL(input); } catch { return { error: "That doesn't look like a web address.", status: 400 }; }
  if (!/^https?:$/.test(u.protocol)) return { error: "Only http and https links work.", status: 400 };
  let sawFeedWithoutAudio = false;
  const tryFeed = async (url) => {
    try {
      const feed = await loadPodcastFeed(url);
      if (feed.audio) return { url, feed };
      sawFeedWithoutAudio = true;
    } catch { /* not a feed */ }
    return null;
  };
  let hit = await tryFeed(input);
  if (!hit) {
    let candidates = [];
    try {
      const resp = await fetchWithSSRFGuard(input, { timeoutMs: 8000 });
      if (resp.ok) {
        const html = await readCappedText(resp, FEED_DISCOVERY_HEAD_SCAN_CAP);
        candidates = extractFeedLinksFromHtml(html, input);
      }
    } catch { /* fall through */ }
    for (const c of candidates.slice(0, 4)) { hit = await tryFeed(c.url); if (hit) break; }
  }
  if (hit) return hit;
  if (sawFeedWithoutAudio) return { error: "That feed has no audio episodes. For articles, use + Add a Feed instead.", status: 400 };
  return { error: "We couldn't find a podcast feed there. Paste the show's RSS link.", status: 404 };
}

// Check (no confirm) or add (confirm:true).
app.post("/api/my/podcasts", async (req, res) => {
  const user = await getCurrentUser(req);
  if (!user) return res.status(401).json({ error: "not signed in" });
  if (!videoChannelCheckAllowed(user.id)) return res.status(429).json({ error: "Slow down a little and try again in a few minutes." });
  try {
    const found = await resolvePodcastInput(req.body?.input);
    if (found.error) return res.status(found.status).json({ error: found.error });
    const existing = await dbGet(`SELECT id, name FROM user_custom_sources WHERE user_id = ? AND feed_url = ?`, [user.id, found.url]);
    if (existing) return res.status(409).json({ error: "You've already added that show.", id: existing.id, name: existing.name });
    if ((await countPodcasts(user.id)) >= PODCAST_CAP) return res.status(400).json({ error: `You've added ${PODCAST_CAP} shows, the most you can have. Remove one to add another.` });
    const total = (await dbGet(`SELECT COUNT(*) AS n FROM user_custom_sources WHERE user_id = ?`, [user.id])).n;
    if (total >= CUSTOM_SOURCE_CAP) return res.status(400).json({ error: `You've reached the ${CUSTOM_SOURCE_CAP}-source limit for your own feeds.` });
    const newest = podcastEpisodeItems(found.feed, found.feed.title, {})[0];
    if (req.body?.confirm !== true) {
      // The resolved feed address goes back so Add re-checks exactly what was shown.
      return res.json({ ok: true, feed_url: found.url, title: found.feed.title, newest_title: newest?.title || null });
    }
    const info = await dbRun(
      `INSERT INTO user_custom_sources (user_id, name, feed_url, validated, submission_status, is_podcast) VALUES (?, ?, ?, 1, 'pending', 1)`,
      [user.id, found.feed.title, found.url]
    );
    res.json({ ok: true, id: Number(info.lastInsertRowid), name: found.feed.title });
  } catch (e) {
    console.error("podcast add failed:", e?.message || e);
    res.status(500).json({ error: "Couldn't add that show. Try again." });
  }
});

// The reader's own shows, newest episodes first. Cached per feed, not per reader.
app.get("/api/my/podcast-feed", async (req, res) => {
  const user = await getCurrentUser(req);
  if (!user) return res.status(401).json({ error: "not signed in" });
  const rows = await dbAll(`SELECT id, name, feed_url FROM user_custom_sources WHERE user_id = ? AND is_podcast = 1 ORDER BY id ASC`, [user.id]);
  const results = await Promise.allSettled(rows.map(async (r) => {
    const feed = await loadPodcastFeed(r.feed_url);
    return podcastEpisodeItems(feed, r.name, { reader_added: true, custom_source_id: r.id, tip_url: null, subscribe_url: null });
  }));
  results.filter((r) => r.status === "rejected").forEach((r) => console.error("My podcast fetch failed:", r.reason?.message || r.reason));
  const all = results.filter((r) => r.status === "fulfilled").flatMap((r) => r.value);
  all.sort((a, b) => (Date.parse(b.date) || 0) - (Date.parse(a.date) || 0));
  res.json(all);
});

// ---------- Feed Autodiscovery ----------
// Given ANY url a reader pastes into "+ Add a Feed" (a homepage, an
// article link, a bare domain, or an actual feed URL), sniff out the
// feed(s) the site itself advertises via <link rel="alternate"> — the
// same convention every real RSS reader has always used. This endpoint
// is read-only and never saves anything; whatever feed URL the reader
// ends up on (auto-resolved, picked from a list, or pasted directly)
// still goes through the EXISTING POST /api/my/custom-sources validation
// (cap, dedupe, live fetch+parse+item-count check) completely unchanged.
// Per the locked scoping doc: SSRF hygiene is built in from the start,
// not bolted on later, since this fetches an arbitrary reader-supplied
// URL server-side.
const FEED_DISCOVERY_TIMEOUT_MS = 8000;
const FEED_DISCOVERY_HEAD_SCAN_CAP = 100 * 1024; // bail out after 100KB if no </head> yet — no need to download a whole page to find two <link> tags
const FEED_DISCOVERY_GUESS_PATHS = ["/feed", "/feed/", "/rss", "/rss/", "/rss.xml", "/atom.xml", "/feed.xml", "/index.xml"]; // Ghost sites use /rss/ and WordPress /feed/, with the trailing slash

function isPrivateOrReservedIP(address) {
  if (typeof address !== "string") return true;
  const cleaned = address.trim().split("%")[0];
  const version = net.isIP(cleaned);
  if (version === 4) {
    const parts = cleaned.split(".").map(Number);
    if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
    const [a, b, c] = parts;
    if (a === 0) return true; // 0.0.0.0/8 "this network"
    if (a === 10) return true; // 10.0.0.0/8 private
    if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
    if (a === 127) return true; // 127.0.0.0/8 loopback
    if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local / cloud metadata
    if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 private
    if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24 IETF protocol assignments
    if (a === 192 && b === 168) return true; // 192.168.0.0/16 private
    if (a >= 224) return true; // 224.0.0.0/4 multicast & 240.0.0.0/4 reserved
    return false;
  }
  if (version === 6) {
    let lower = cleaned.toLowerCase();
    // Convert trailing dotted-quad IPv4 (e.g. ::ffff:127.0.0.1) to two hex groups
    const lastColon = lower.lastIndexOf(":");
    if (lastColon !== -1 && lower.slice(lastColon + 1).includes(".")) {
      const v4 = lower.slice(lastColon + 1);
      if (isPrivateOrReservedIP(v4)) return true;
      const v4Parts = v4.split(".").map(Number);
      const hi = ((v4Parts[0] << 8) | v4Parts[1]).toString(16);
      const lo = ((v4Parts[2] << 8) | v4Parts[3]).toString(16);
      lower = `${lower.slice(0, lastColon)}:${hi}:${lo}`;
    }
    // Expand :: to 8 16-bit numeric groups
    const halves = lower.split("::");
    if (halves.length > 2) return true;
    let groups;
    if (halves.length === 2) {
      const left = halves[0] ? halves[0].split(":") : [];
      const right = halves[1] ? halves[1].split(":") : [];
      const missing = 8 - (left.length + right.length);
      if (missing < 0) return true;
      groups = [...left, ...Array(missing).fill("0"), ...right].map((g) => parseInt(g, 16));
    } else {
      groups = lower.split(":").map((g) => parseInt(g, 16));
    }
    if (groups.length !== 8 || groups.some((g) => !Number.isInteger(g) || g < 0 || g > 0xffff)) return true;

    const allZeroPrefix = groups[0] === 0 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0 && groups[4] === 0;
    // :: (unspecified) and ::1 (loopback)
    if (allZeroPrefix && groups[5] === 0 && groups[6] === 0 && (groups[7] === 0 || groups[7] === 1)) return true;
    // ::ffff:0:0/96 (IPv4-mapped IPv6, covers both dotted and hex forms)
    if (allZeroPrefix && groups[5] === 0xffff) {
      const a = (groups[6] >> 8) & 0xff;
      const b = groups[6] & 0xff;
      const c = (groups[7] >> 8) & 0xff;
      const d = groups[7] & 0xff;
      return isPrivateOrReservedIP(`${a}.${b}.${c}.${d}`);
    }
    // fc00::/7 (unique local)
    if ((groups[0] & 0xfe00) === 0xfc00) return true;
    // fe80::/10 (link-local)
    if ((groups[0] & 0xffc0) === 0xfe80) return true;
    // ff00::/8 (multicast)
    if ((groups[0] & 0xff00) === 0xff00) return true;
    return false;
  }
  return true; // fail closed on unparseable addresses
}

const SSRF_MAX_REDIRECTS = 5;

// Resolves the hostname first and rejects anything pointed at a private/
// loopback/link-local/CGNAT/metadata range BEFORE fetching, validating each
// redirect hop manually up to SSRF_MAX_REDIRECTS hops.
async function fetchWithSSRFGuard(url, { timeoutMs = FEED_DISCOVERY_TIMEOUT_MS, userAgent = "n38-cms/1.0 (+https://news-for-38-year-olds.onrender.com)", headers = {} } = {}) {
  let currentUrl = url;
  const deadline = Date.now() + timeoutMs;

  for (let hop = 0; hop <= SSRF_MAX_REDIRECTS; hop++) {
    let parsed;
    try {
      parsed = new URL(currentUrl);
    } catch {
      throw new Error("Invalid URL.");
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error("Only http/https URLs are supported.");
    }

    const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
    if (
      !hostname ||
      hostname === "localhost" ||
      hostname.endsWith(".localhost") ||
      hostname.endsWith(".internal")
    ) {
      throw new Error("That host isn't reachable.");
    }

    if (net.isIP(hostname.split("%")[0])) {
      if (isPrivateOrReservedIP(hostname)) {
        throw new Error("That host isn't reachable.");
      }
    } else {
      let addresses;
      try {
        addresses = await dns.lookup(hostname, { all: true });
      } catch {
        throw new Error("Couldn't resolve that host.");
      }
      if (!addresses || addresses.length === 0 || addresses.some((a) => isPrivateOrReservedIP(a.address))) {
        throw new Error("That host isn't reachable.");
      }
    }

    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) throw new Error("Request timed out.");

    const reqHeaders = { "User-Agent": userAgent, ...headers };
    const resp = await fetch(currentUrl, {
      headers: reqHeaders,
      redirect: "manual",
      signal: AbortSignal.timeout(remainingMs),
    });

    if (resp.status >= 300 && resp.status < 400) {
      const location = resp.headers.get("location");
      if (!location) throw new Error("Redirect missing Location header.");
      try { resp.body?.cancel(); } catch {}
      if (hop === SSRF_MAX_REDIRECTS) throw new Error("Too many redirects.");
      currentUrl = new URL(location, currentUrl).toString();
      continue;
    }

    return resp;
  }

  throw new Error("Too many redirects.");
}

// Reads at most maxBytes from a fetch Response body as UTF-8 text.
async function readTextWithLimit(resp, maxBytes) {
  if (!resp?.body) return "";
  const reader = resp.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = Buffer.from(value);
      const remaining = maxBytes - total;
      if (chunk.length >= remaining) {
        if (remaining > 0) chunks.push(chunk.subarray(0, remaining));
        reader.cancel().catch(() => {});
        break;
      }
      chunks.push(chunk);
      total += chunk.length;
    }
  } finally {
    try { reader.releaseLock(); } catch {}
  }
  return Buffer.concat(chunks).toString("utf8");
}

// Reads at most `capBytes` off a fetch Response body — enough to find
// </head> without downloading an entire multi-MB page.
async function readCappedText(resp, capBytes) {
  const reader = resp.body.getReader();
  const chunks = [];
  let received = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      received += value.length;
      if (received >= capBytes) {
        reader.cancel().catch(() => {});
        break;
      }
    }
  } finally {
    try { reader.releaseLock(); } catch {}
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c))).toString("utf8");
}

function decodeEntities(str = "") {
  return str.replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'").replace(/&#8217;|&rsquo;/g, "'")
    .replace(/&#8220;|&#8221;|&ldquo;|&rdquo;/g, '"').trim();
}

// Parses <head> (or the capped chunk, if </head> never arrived) for
// <link rel="alternate" type="application/rss+xml|atom+xml"> tags.
function extractFeedLinksFromHtml(html, baseUrl) {
  const headMatch = html.match(/<head[^>]*>([\s\S]*?)<\/head>/i);
  const scope = headMatch ? headMatch[1] : html;
  const linkTags = scope.match(/<link\b[^>]*>/gi) || [];

  const candidates = [];
  const seen = new Set();
  for (const tag of linkTags) {
    const relMatch = tag.match(/\brel\s*=\s*["']([^"']+)["']/i);
    const typeMatch = tag.match(/\btype\s*=\s*["']([^"']+)["']/i);
    const hrefMatch = tag.match(/\bhref\s*=\s*["']([^"']+)["']/i);
    const titleMatch = tag.match(/\btitle\s*=\s*["']([^"']+)["']/i);
    if (!relMatch || !hrefMatch) continue;
    if (!/(^|\s)alternate(\s|$)/i.test(relMatch[1])) continue;
    const type = (typeMatch?.[1] || "").toLowerCase();
    if (!/rss\+xml|atom\+xml/.test(type)) continue;

    let href;
    try { href = new URL(hrefMatch[1], baseUrl).toString(); } catch { continue; }
    if (seen.has(href)) continue;
    seen.add(href);
    candidates.push({ title: titleMatch ? decodeEntities(titleMatch[1]) : null, url: href });
  }
  return candidates;
}

// Fallback for sites that don't advertise a <link rel="alternate"> at all —
// try the handful of paths every common CMS/blog platform tends to use.
async function tryGuessedFeedPaths(pageUrl) {
  let origin;
  try { origin = new URL(pageUrl).origin; } catch { return []; }

  // All guesses run at once (each capped at 5s), so adding paths doesn't make the wait longer.
  const results = await Promise.all(FEED_DISCOVERY_GUESS_PATHS.map(async (guessPath) => {
    const candidateUrl = origin + guessPath;
    try {
      const resp = await fetchWithSSRFGuard(candidateUrl, { timeoutMs: 5000 });
      if (!resp.ok) return null;
      const text = await resp.text();
      const parsed = xmlParser.parse(text);
      const items = extractItems(parsed).filter((it) => it.title && it.link);
      return items.length > 0 ? { title: null, url: candidateUrl, items: items.length } : null;
    } catch {
      return null; // a guessed path failing is expected most of the time, not an error
    }
  }));
  // The same feed often answers at /feed and /feed/ and /rss; keep the first of each.
  const found = [];
  const seenFeeds = new Set();
  for (const r of results) {
    if (!r) continue;
    const key = r.url.replace(/\/+$/, "").replace(/\/(feed|rss)$/, "");
    if (seenFeeds.has(key + "|" + r.items)) continue;
    seenFeeds.add(key + "|" + r.items);
    found.push({ title: r.title, url: r.url });
  }
  return found;
}

// Does the registry already carry a site with this host? Matches the host of any
// registry feed URL, or the home-page domain Source Doctor recorded for an outlet.
async function findKnownOutlet(host) {
  const h = String(host || "").toLowerCase().replace(/^www\./, "");
  if (!h || DOCTOR_SHARED_HOSTS.has(h)) return null;
  try {
    const rows = await dbAll(
      `SELECT f.outlet, f.feed_url FROM feeds f WHERE COALESCE(f.submission_status,'approved')='approved' AND f.feed_url LIKE ? LIMIT 20`,
      [`%${h}%`]
    );
    const hit = rows.find((r) => doctorHost(r.feed_url) === h);
    if (hit) return hit.outlet;
    const viaHealth = await dbGet(
      `SELECT f.outlet FROM feed_health fh JOIN feeds f ON f.id = fh.feed_id WHERE fh.domain = ? AND COALESCE(f.submission_status,'approved')='approved' LIMIT 1`,
      [h]
    );
    return viaHealth ? viaHealth.outlet : null;
  } catch { return null; }
}

app.post("/api/feed-discovery", async (req, res) => {
  const user = await getCurrentUser(req);
  if (!user) return res.status(401).json({ error: "not signed in" });

  let input = String(req.body?.url || "").trim();
  if (!input) return res.status(400).json({ error: "A URL is required." });
  if (!/^https?:\/\//i.test(input)) input = `https://${input}`; // bare domain -> assume https

  let parsedInput;
  try { parsedInput = new URL(input); } catch { return res.status(400).json({ error: "That doesn't look like a valid URL." }); }
  if (!/^https?:$/.test(parsedInput.protocol)) return res.status(400).json({ error: "Only http/https URLs are supported." });

  // Easy case first, per the locked scoping doc: if this already looks like
  // a direct feed URL by extension, don't slow it down with a discovery
  // round-trip — hand it straight back so the frontend can go straight to
  // the existing POST /api/my/custom-sources add flow.
  const known = await findKnownOutlet(parsedInput.hostname);
  if (/\.(xml|rss|atom)(\?.*)?$/i.test(parsedInput.pathname)) {
    return res.json({ candidates: [{ title: null, url: input }], sourceUrlWasAlreadyAFeed: true, known });
  }

  try {
    const resp = await fetchWithSSRFGuard(input);
    if (!resp.ok) return res.status(400).json({ error: `Couldn't reach that URL (HTTP ${resp.status}).` });

    const contentType = (resp.headers.get("content-type") || "").toLowerCase();
    if (/rss\+xml|atom\+xml/.test(contentType)) {
      // Content-Type says this is already a feed — same fast path as the extension check above.
      return res.json({ candidates: [{ title: null, url: input }], sourceUrlWasAlreadyAFeed: true, known });
    }

    const html = await readCappedText(resp, FEED_DISCOVERY_HEAD_SCAN_CAP);
    let candidates = extractFeedLinksFromHtml(html, input);
    if (candidates.length === 0) candidates = await tryGuessedFeedPaths(input);

    res.json({ candidates, sourceUrlWasAlreadyAFeed: false, known });
  } catch (err) {
    console.error(`[feed-discovery] failed for ${input}: ${err.message}`);
    res.status(400).json({ error: "Couldn't check that URL — try pasting the feed URL directly instead." });
  }
});

// ---------- Super RSS Reader, Session 2: Mixes ----------
// A reader's named, shareable snapshot of curated + custom sources. Public
// directory browsing (GET /api/mixes?location=) is Session 3 — this session
// covers save / view / clone only, per the locked scoping doc.
const MIX_SOURCE_CAP = 25; // per mix, Jason's call
const MY_FEED_SOURCE_CAP = 500; // My Feed snapshots every Headlines outlet, so it is exempt from MIX_SOURCE_CAP
const capFor = (mix) => (mix && mix.is_my_feed ? MY_FEED_SOURCE_CAP : MIX_SOURCE_CAP);
const FEED_MODES = new Set(["on", "fold", "hidden", "top"]);
const MY_FEED_TOP_CAP = 10; // top sources per reader; keeps the "top" section from taking over the page
const MIX_TOPIC_CAP = 6; // per mix — an RSS Pack can carry several tags, but capped so tags stay meaningful, not spammed
// The four RSS Pack-building branches, plus "other" as the escape hatch for
// anything that doesn't cleanly fit one. A branch is never itself a
// followable tag — only topics filed under one are. Every topic (admin- or
// reader-proposed) must declare one of these.
const TOPIC_CATEGORIES = new Set(["news", "fun", "work", "local", "other"]);

// Validates a plain array of topic ids: every one must reference an
// APPROVED topic. Returns the deduped, validated array, or null if any
// entry is unknown/unapproved (caller treats null as a 400).
async function validateTopicIds(arr) {
  const unique = Array.from(new Set(arr.map(Number).filter(n => Number.isInteger(n) && n > 0)));
  const validated = [];
  for (const id of unique) {
    const topic = await dbGet(`SELECT id FROM topics WHERE id = ? AND status = 'approved'`, [id]);
    if (!topic) return null;
    validated.push(topic.id);
  }
  return validated;
}

function slugify(name) {
  return String(name || "")
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40) || "mix";
}

async function generateUniqueMixSlug(name) {
  const base = slugify(name);
  const existing = await dbGet(`SELECT id FROM feed_mixes WHERE slug = ?`, [base]);
  if (!existing) return base;
  for (let i = 0; i < 5; i++) {
    const candidate = `${base}-${newToken(3)}`;
    const clash = await dbGet(`SELECT id FROM feed_mixes WHERE slug = ?`, [candidate]);
    if (!clash) return candidate;
  }
  return `${base}-${newToken(5)}`; // astronomically unlikely to still clash
}

// Resolves a mix's saved sources into live wire items — admin_outlet rows
// pull from the curated `dispatches` table (already fetched by the 20-min
// import job), custom rows fetch on-demand via the same cached helper used
// for a reader's own wire. `includePending` shows a mix owner their own
// not-yet-approved custom sources (still their own reading list); public
// viewers only ever see approved ones, matching decision #5 in the scoping
// doc — approval gates visibility in OTHERS' view, not the owner's own.
// is_corporate/parent_company transparency marker — already an admin-
// curated field on `feeds`, already surfaced in the Your Sources browse
// list. This joins it in by outlet name so it can ALSO show on a Pack's
// own source chips (Manage screen) — a known, deliberately-deferred gap
// from the session that first built the marker.
async function corporateMarkersFor(outlets) {
  if (outlets.length === 0) return new Map();
  const placeholders = outlets.map(() => "?").join(",");
  const rows = await dbAll(
    `SELECT outlet, is_corporate, parent_company, tip_url, subscribe_url FROM feeds WHERE outlet IN (${placeholders})`,
    outlets
  );
  // support_url: the outlet's tip link, else its subscribe link, http(s) only.
  // Corporate/conglomerate outlets get none (a subscribe page there is a
  // paywall pitch, not a tip jar).
  const safeUrl = (u) => (/^https?:\/\//i.test(String(u || "").trim()) ? String(u).trim() : null);
  return new Map(rows.map((r) => [r.outlet, {
    is_corporate: !!r.is_corporate,
    parent_company: r.parent_company || null,
    support_url: r.is_corporate ? null : safeUrl(r.tip_url) || safeUrl(r.subscribe_url),
  }]));
}

const MY_FEED_ITEM_CAP = 150; // a little deeper than the 60-item Pack view, so folds still leave a full screen
async function getWireBaseRows() {
  // Same rows and cache as GET /api/dispatches (key "all").
  const hit = dispatchesBaseCache.get("all");
  if (hit && Date.now() - hit.ts < DISPATCHES_CACHE_TTL_MS) return hit.rows;
  const rows = await dbAll(
    `SELECT d.* FROM dispatches d
     WHERE ${WIRE_OK_SQL}
     ORDER BY d.pinned DESC, d.date DESC, d.id DESC LIMIT ${WIRE_MAX_ROWS}`
  );
  if (dispatchesBaseCache.size > 50) dispatchesBaseCache.clear();
  dispatchesBaseCache.set("all", { ts: Date.now(), rows });
  return rows;
}

async function resolveMixSources(mix, { includePending = false } = {}) {
  // mix may be passed as either the full row (preferred) or a bare id for
  // backward compatibility with any caller that hasn't been updated.
  const mixId = typeof mix === "object" ? mix.id : mix;
  const isAutoSync = typeof mix === "object" && !!mix.auto_sync;

  if (isAutoSync) {
    // Auto-synced: sources = every WIRE-ELIGIBLE outlet actually
    // contributing to the current unfiltered wire right now (not a
    // stored, driftable list) — same wire_eligible gate as GET
    // /api/dispatches, since this Pack IS the shared unfiltered wire.
    const outletRows = await dbAll(WIRE_OUTLETS_SQL);
    const items = await dbAll(
      `SELECT d.* FROM dispatches d
       WHERE ${WIRE_OK_SQL}
       ORDER BY d.pinned DESC, d.date DESC, d.id DESC LIMIT 60`
    );
    const markers = await corporateMarkersFor(outletRows.map((r) => r.outlet));
    return {
      sources: outletRows.map((r) => ({
        source_type: "admin_outlet",
        outlet: r.outlet,
        pending: false,
        is_corporate: markers.get(r.outlet)?.is_corporate || false,
        parent_company: markers.get(r.outlet)?.parent_company || null,
        support_url: markers.get(r.outlet)?.support_url || null,
      })),
      items,
    };
  }

  const sourceRows = await dbAll(
    `SELECT fms.*, ucs.name AS custom_name, ucs.feed_url AS custom_feed_url, ucs.submission_status AS custom_status
     FROM feed_mix_sources fms
     LEFT JOIN user_custom_sources ucs ON ucs.id = fms.custom_source_id
     WHERE fms.mix_id = ? ORDER BY fms.sort_order ASC, fms.id ASC`,
    [mixId]
  );

  // Hidden sources (My Feed's Hide) stay listed below so they can be restored,
  // but never contribute items.
  const outletNames = sourceRows.filter((s) => s.source_type === "admin_outlet" && s.mode !== "hidden").map((s) => s.outlet);
  const customRows = sourceRows.filter((s) => s.source_type === "custom" && s.mode !== "hidden" && s.custom_feed_url &&
    (includePending || s.custom_status === "approved"));
  const isMyFeed = typeof mix === "object" && !!mix.is_my_feed;

  let dispatchItems = [];
  if (outletNames.length > 0 && isMyFeed) {
    // A My Feed can hold 100+ outlets. Filter the 45s-cached wire base in
    // memory instead of running a 100-outlet IN query per view; outlets kept
    // off the shared wire (wire_eligible = 0) still need a direct query.
    const set = new Set(outletNames);
    const offWire = new Set((await dbAll(`SELECT outlet FROM feeds WHERE COALESCE(wire_eligible, 1) = 0 AND outlet IS NOT NULL`)).map((r) => r.outlet));
    const base = (await getWireBaseRows()).filter((r) => set.has(r.outlet));
    const direct = outletNames.filter((o) => offWire.has(o));
    let extra = [];
    if (direct.length > 0) {
      const ph = direct.map(() => "?").join(",");
      extra = await dbAll(`SELECT * FROM dispatches WHERE outlet IN (${ph}) ORDER BY pinned DESC, date DESC, id DESC LIMIT 60`, direct);
    }
    dispatchItems = [...base, ...extra]
      .sort((a, b) => (b.pinned || 0) - (a.pinned || 0) || String(b.date).localeCompare(String(a.date)) || b.id - a.id)
      .slice(0, MY_FEED_ITEM_CAP);
  } else if (outletNames.length > 0) {
    const placeholders = outletNames.map(() => "?").join(",");
    dispatchItems = await dbAll(
      `SELECT * FROM dispatches WHERE outlet IN (${placeholders}) ORDER BY pinned DESC, date DESC, id DESC LIMIT 60`,
      outletNames
    );
  }

  let customItems = [];
  if (customRows.length > 0) {
    const results = await Promise.allSettled(
      customRows.map(async (cs) => {
        const items = await fetchCustomSourceItems(cs.custom_feed_url);
        return items.map((it) => ({
          id: `mix-custom-${cs.custom_source_id}-${linkIdHash(it.link)}`,
          name: cs.custom_name,
          outlet: cs.custom_name,
          beat: "Custom",
          date: formatDate(it.pubDate),
          headline: it.title,
          excerpt: null,
          link: it.link,
          tip_url: null,
          subscribe_url: null,
          pinned: 0,
        }));
      })
    );
    results.filter((r) => r.status === "rejected").forEach((r) => console.error("Mix custom source fetch failed:", r.reason?.message || r.reason));
    customItems = results.filter((r) => r.status === "fulfilled").flatMap((r) => r.value);
  }

  const markers = await corporateMarkersFor(outletNames);

  return {
    sources: sourceRows.map((s) => {
      const outlet = s.source_type === "admin_outlet" ? s.outlet : s.custom_name;
      const marker = s.source_type === "admin_outlet" ? markers.get(s.outlet) : null;
      return {
        source_type: s.source_type,
        outlet,
        pending: s.source_type === "custom" && s.custom_status !== "approved",
        custom_source_id: includePending && s.source_type === "custom" ? s.custom_source_id : undefined,
        mode: includePending ? (s.mode || "on") : undefined,
        is_corporate: marker?.is_corporate || false,
        parent_company: marker?.parent_company || null,
        support_url: marker?.support_url || null,
      };
    }),
    items: [...customItems, ...dispatchItems],
  };
}

// ---------- Publications a reader backs that have no RSS feed ----------
// Only the reader's "Publications I Support" list can hold these. They are a name and a
// website (plus an optional Support link) the reader typed: never fetched, never part of
// Read, the RSS output or OPML export. Shown as plain text links on the list and its Pack page.
const LISTED_CAP = 25;
const isSupportListName = (name) => /^\s*publications i support\s*$/i.test(name || "");
function cleanListedUrl(raw, label) {
  let t = String(raw || "").trim();
  if (!t) return { value: null };
  if (!/^https?:\/\//i.test(t)) t = "https://" + t;
  if (t.length > 300) return { error: `${label} is too long.` };
  let u;
  try { u = new URL(t); } catch { return { error: `${label} isn't a valid web address.` }; }
  if (!/^https?:$/.test(u.protocol) || u.username || u.password) return { error: `${label} isn't a valid web address.` };
  const h = u.hostname;
  if (!h.includes(".") || /^[\d.]+$/.test(h) || h.includes(":") || /(^|\.)(localhost|local|internal)$/i.test(h)) return { error: `${label} isn't a valid web address.` };
  u.hash = "";
  return { value: u.toString() };
}
function cleanListed(raw) {
  if (raw === undefined) return { value: undefined };
  if (!Array.isArray(raw)) return { error: "listed must be a list." };
  if (raw.length > LISTED_CAP) return { error: `You can list up to ${LISTED_CAP} publications without a feed.` };
  const out = [];
  const seen = new Set();
  for (const r of raw) {
    const name = String(r?.name || "").replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 80);
    if (!name) return { error: "Each publication needs a name." };
    const site = cleanListedUrl(r?.url, "The website");
    if (site.error) return { error: site.error };
    if (!site.value) return { error: `Add a website for ${name}.` };
    const sup = cleanListedUrl(r?.support_url, "The Support link");
    if (sup.error) return { error: sup.error };
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ name, url: site.value, support_url: sup.value });
  }
  return { value: out };
}
async function saveListed(mixId, listed) {
  await dbRun(`DELETE FROM feed_mix_listed WHERE mix_id = ?`, [mixId]);
  for (let i = 0; i < listed.length; i++) {
    await dbRun(`INSERT INTO feed_mix_listed (mix_id, name, url, support_url, sort_order) VALUES (?, ?, ?, ?, ?)`,
      [mixId, listed[i].name, listed[i].url, listed[i].support_url, i]);
  }
}

app.post("/api/mixes", async (req, res) => {
  const user = await getCurrentUser(req);
  if (!user) return res.status(401).json({ error: "not signed in" });

  const name = String(req.body?.name || "").trim();
  const locationLabel = req.body?.location_label ? String(req.body.location_label).trim().slice(0, 100) : null;
  const isPublic = req.body?.is_public === true ? 1 : 0; // default PRIVATE (opt-in sharing)
  const sources = Array.isArray(req.body?.sources) ? req.body.sources : [];
  const bl = cleanByline(req.body?.byline);
  if (bl.error) return res.status(400).json({ error: bl.error });

  if (!name) return res.status(400).json({ error: "name is required" });
  const lc = cleanListed(req.body?.listed);
  if (lc.error) return res.status(400).json({ error: lc.error });
  const listedNew = lc.value || [];
  if (listedNew.length && !isSupportListName(name)) return res.status(400).json({ error: "Only the Publications I Support list can hold publications without a feed." });
  if (sources.length === 0 && listedNew.length === 0) return res.status(400).json({ error: "a mix needs at least one source" });
  if (sources.length > MIX_SOURCE_CAP) return res.status(400).json({ error: `mixes are capped at ${MIX_SOURCE_CAP} sources` });

  // Topics are optional (a mix can carry several, or none), but every one
  // given must reference an APPROVED topic — a pending/proposed topic can't
  // be tagged onto a mix until an admin has signed off on it.
  const rawTopicIds = Array.isArray(req.body?.topic_ids) ? req.body.topic_ids : [];
  if (rawTopicIds.length > MIX_TOPIC_CAP) return res.status(400).json({ error: `mixes are capped at ${MIX_TOPIC_CAP} topics` });
  const topicIds = await validateTopicIds(rawTopicIds);
  if (topicIds === null) return res.status(400).json({ error: "Unknown or unapproved topic" });

  // Validate every source up front so a mix never half-saves.
  const validated = [];
  for (const s of sources) {
    if (s.source_type === "admin_outlet") {
      const outlet = String(s.outlet || "").trim();
      if (!outlet) return res.status(400).json({ error: "admin_outlet source missing outlet name" });
      const exists = await dbGet(`SELECT id FROM feeds WHERE outlet = ? AND submission_status = 'approved'`, [outlet]);
      if (!exists) return res.status(400).json({ error: `Unknown source: ${outlet}` });
      validated.push({ source_type: "admin_outlet", outlet, custom_source_id: null });
    } else if (s.source_type === "custom") {
      const csId = Number(s.custom_source_id);
      if (!csId) return res.status(400).json({ error: "custom source missing custom_source_id" });
      const owned = await dbGet(`SELECT id FROM user_custom_sources WHERE id = ? AND user_id = ?`, [csId, user.id]);
      if (!owned) return res.status(400).json({ error: "you can only add your own custom sources to a mix" });
      validated.push({ source_type: "custom", outlet: null, custom_source_id: csId });
    } else {
      return res.status(400).json({ error: `unknown source_type: ${s.source_type}` });
    }
  }

  const slug = await generateUniqueMixSlug(name);
  const info = await dbRun(
    `INSERT INTO feed_mixes (slug, name, creator_user_id, location_label, is_public, byline) VALUES (?, ?, ?, ?, ?, ?)`,
    [slug, name, user.id, locationLabel, isPublic, bl.value]
  );
  // Lineage: a Pack built by "Copy and customize" remembers which public Pack
  // it started from. Only public, visible Packs can be a parent.
  if (typeof req.body?.forked_from === "string" && req.body.forked_from) {
    const parent = await dbGet(`SELECT id FROM feed_mixes WHERE slug = ? AND is_public = 1 AND admin_hidden = 0 AND is_my_feed = 0`, [req.body.forked_from.slice(0, 120)]);
    if (parent) await dbRun(`UPDATE feed_mixes SET forked_from_id = ? WHERE id = ?`, [parent.id, info.lastInsertRowid]);
  }
  if (typeof req.body?.description === "string" && req.body.description.trim()) {
    await dbRun(`UPDATE feed_mixes SET description = ? WHERE id = ?`, [cleanPackDescription(req.body.description) || null, info.lastInsertRowid]);
  }
  for (let i = 0; i < validated.length; i++) {
    const v = validated[i];
    await dbRun(
      `INSERT INTO feed_mix_sources (mix_id, source_type, outlet, custom_source_id, sort_order) VALUES (?, ?, ?, ?, ?)`,
      [info.lastInsertRowid, v.source_type, v.outlet, v.custom_source_id, i]
    );
  }
  if (listedNew.length) await saveListed(info.lastInsertRowid, listedNew);
  for (const tid of topicIds) {
    await dbRun(`INSERT OR IGNORE INTO feed_mix_topics (mix_id, topic_id) VALUES (?, ?)`, [info.lastInsertRowid, tid]);
  }
  res.json({ id: info.lastInsertRowid, slug, name, location_label: locationLabel, is_public: !!isPublic, topic_ids: topicIds });
});

app.put("/api/mixes/:slug", async (req, res) => {
  const user = await getCurrentUser(req);
  if (!user) return res.status(401).json({ error: "not signed in" });

  const mix = await dbGet(`SELECT * FROM feed_mixes WHERE slug = ?`, [req.params.slug]);
  if (!mix) return res.status(404).json({ error: "mix not found" });
  if (mix.creator_user_id !== user.id) return res.status(403).json({ error: "not your mix" });

  const name = req.body?.name !== undefined ? String(req.body.name).trim() : mix.name;
  const locationLabel = req.body?.location_label !== undefined
    ? (req.body.location_label ? String(req.body.location_label).trim().slice(0, 100) : null)
    : mix.location_label;
  const isPublic = req.body?.is_public !== undefined ? (req.body.is_public ? 1 : 0) : mix.is_public;
  if (!name) return res.status(400).json({ error: "name is required" });
  if (mix.is_my_feed && isPublic) return res.status(400).json({ error: "My Feed stays private. Copy it into a new Pack if you want to share it." });
  let byline = mix.byline ?? null;
  if (req.body?.byline !== undefined) {
    const bl = cleanByline(req.body.byline);
    if (bl.error) return res.status(400).json({ error: bl.error });
    byline = bl.value;
  }
  const lcPut = cleanListed(req.body?.listed);
  if (lcPut.error) return res.status(400).json({ error: lcPut.error });
  if (lcPut.value && lcPut.value.length && !isSupportListName(name)) return res.status(400).json({ error: "Only the Publications I Support list can hold publications without a feed." });
  const listedCountAfter = lcPut.value !== undefined ? lcPut.value.length
    : (await dbGet(`SELECT COUNT(*) AS n FROM feed_mix_listed WHERE mix_id = ?`, [mix.id])).n;

  const description = req.body?.description !== undefined ? (cleanPackDescription(req.body.description) || null) : (mix.description ?? null);
  await dbRun(
    `UPDATE feed_mixes SET name = ?, location_label = ?, is_public = ?, byline = ?, description = ?, updated_at = datetime('now') WHERE id = ?`,
    [name, locationLabel, isPublic, byline, description, mix.id]
  );

  // Topics are optional on edit — only replace them if the caller sent a
  // topic_ids array at all, so a plain "rename this mix" call doesn't need
  // to re-send the whole tag list. An empty array explicitly clears tags.
  if (Array.isArray(req.body?.topic_ids)) {
    if (req.body.topic_ids.length > MIX_TOPIC_CAP) return res.status(400).json({ error: `mixes are capped at ${MIX_TOPIC_CAP} topics` });
    const topicIds = await validateTopicIds(req.body.topic_ids);
    if (topicIds === null) return res.status(400).json({ error: "Unknown or unapproved topic" });
    await dbRun(`DELETE FROM feed_mix_topics WHERE mix_id = ?`, [mix.id]);
    for (const tid of topicIds) {
      await dbRun(`INSERT OR IGNORE INTO feed_mix_topics (mix_id, topic_id) VALUES (?, ?)`, [mix.id, tid]);
    }
  }

  // Sources are optional on edit — only replace them if the caller sent a
  // sources array at all, so a plain "rename this mix" call doesn't need to
  // re-send the whole source list.
  if (Array.isArray(req.body?.sources)) {
    const sources = req.body.sources;
    if (sources.length === 0 && listedCountAfter === 0) return res.status(400).json({ error: "a mix needs at least one source" });
    if (sources.length > capFor(mix)) return res.status(400).json({ error: `mixes are capped at ${capFor(mix)} sources` });
    const validated = [];
    for (const s of sources) {
      if (s.source_type === "admin_outlet") {
        const outlet = String(s.outlet || "").trim();
        const exists = outlet && await dbGet(`SELECT id FROM feeds WHERE outlet = ? AND submission_status = 'approved'`, [outlet]);
        if (!exists) return res.status(400).json({ error: `Unknown source: ${outlet}` });
        validated.push({ source_type: "admin_outlet", outlet, custom_source_id: null });
      } else if (s.source_type === "custom") {
        const csId = Number(s.custom_source_id);
        const owned = csId && await dbGet(`SELECT id FROM user_custom_sources WHERE id = ? AND user_id = ?`, [csId, user.id]);
        if (!owned) return res.status(400).json({ error: "you can only add your own custom sources to a mix" });
        validated.push({ source_type: "custom", outlet: null, custom_source_id: csId });
      } else {
        return res.status(400).json({ error: `unknown source_type: ${s.source_type}` });
      }
    }
    // Keep each source's My Feed mode (Show less / Hide) across a re-save.
    const oldModes = new Map((await dbAll(`SELECT source_type, outlet, custom_source_id, mode FROM feed_mix_sources WHERE mix_id = ?`, [mix.id]))
      .map((r) => [r.source_type === "custom" ? `c:${r.custom_source_id}` : `o:${r.outlet}`, r.mode]));
    await dbRun(`DELETE FROM feed_mix_sources WHERE mix_id = ?`, [mix.id]);
    for (let i = 0; i < validated.length; i++) {
      const v = validated[i];
      const mode = oldModes.get(v.source_type === "custom" ? `c:${v.custom_source_id}` : `o:${v.outlet}`) || "on";
      await dbRun(
        `INSERT INTO feed_mix_sources (mix_id, source_type, outlet, custom_source_id, sort_order, mode) VALUES (?, ?, ?, ?, ?, ?)`,
        [mix.id, v.source_type, v.outlet, v.custom_source_id, i, mode]
      );
    }
  }

  if (lcPut.value !== undefined) await saveListed(mix.id, lcPut.value);
  res.json({ ok: true, slug: mix.slug });
});

// Delete an owned RSS Pack outright. Distinct from removing it from your own
// Read-toggle bar (which just unpins it) — this actually retires the mix.
// The official flagship RSS Pack can never be deleted: it has no real owner
// (creator_user_id is a sentinel, see seedOfficialHeadlinesSpray()), so the
// ownership check below already blocks it, but the is_official check is
// kept explicit rather than relying on that as an accident of implementation.
app.delete("/api/mixes/:slug", async (req, res) => {
  const user = await getCurrentUser(req);
  if (!user) return res.status(401).json({ error: "not signed in" });

  const mix = await dbGet(`SELECT * FROM feed_mixes WHERE slug = ?`, [req.params.slug]);
  if (!mix) return res.status(404).json({ error: "mix not found" });
  if (mix.is_official) return res.status(403).json({ error: "the official RSS Pack can't be deleted" });
  if (mix.creator_user_id !== user.id) return res.status(403).json({ error: "not your mix" });

  await dbRun(`DELETE FROM feed_mix_sources WHERE mix_id = ?`, [mix.id]);
  await dbRun(`DELETE FROM feed_mix_listed WHERE mix_id = ?`, [mix.id]);
  await dbRun(`DELETE FROM feed_mix_topics WHERE mix_id = ?`, [mix.id]);
  // Unpin it from anyone's Read-toggle bar (including other readers who'd
  // pinned this reader's public RSS Pack, not just the owner) and reset
  // anyone's News override that pointed at it — a deleted RSS Pack can't be
  // left dangling as a broken reference in either place.
  await dbRun(`DELETE FROM user_spray_bar WHERE mix_slug = ?`, [mix.slug]);
  await dbRun(`DELETE FROM user_news_pref WHERE mix_slug = ?`, [mix.slug]);
  await dbRun(`DELETE FROM feed_mixes WHERE id = ?`, [mix.id]);

  res.json({ ok: true });
});

// Reader-facing list of official Packs (plural, now that admins can curate
// more than just the auto-syncing flagship) — deliberately minimal fields,
// no creator info, no moderation data. Must be registered BEFORE
// GET /api/mixes/:slug or Express would treat "official" as a :slug value.
app.get("/api/mixes/official", async (req, res) => {
  const rows = await dbAll(
    `SELECT slug, name, location_label, auto_sync, clone_count,
            (SELECT COUNT(*) FROM feed_mix_sources s WHERE s.mix_id = feed_mixes.id) AS source_count
     FROM feed_mixes WHERE is_official = 1
     ORDER BY auto_sync DESC, (official_order IS NULL) ASC, official_order ASC, created_at ASC`
  );
  res.json(rows.map((r) => ({ ...r, auto_sync: !!r.auto_sync })));
});

// Byline for a Pack. Every house Pack (official, featured seeds, the
// Headlines flagship) is stored with creator_user_id = 0, the system
// sentinel, and is authored by "SOURCE!". A reader-made Pack shows the
// byline its owner chose, but only while the Pack is public; blank means
// anonymous (the default).
function packCurator(mix) {
  if (mix.is_official || Number(mix.creator_user_id) === 0) return "SOURCE!";
  if (mix.is_public && mix.byline) return mix.byline;
  return null;
}

// Clean a reader-supplied byline. Returns { value } (null = anonymous) or
// { error }. Names that would pass as the house byline are refused so a
// reader Pack can't pose as "Curated by SOURCE!".
function cleanByline(raw) {
  const v = String(raw ?? "").replace(/[\u0000-\u001f\u007f<>]/g, "").replace(/\s+/g, " ").trim().slice(0, 40);
  if (!v) return { value: null };
  const squashed = v.toLowerCase().replace(/[^a-z0-9]/g, "");
  if (["source", "sourceteam", "sourceapp", "sourcenews", "sourcestaff", "sourceofficial", "official"].includes(squashed)) {
    return { error: "That name is reserved for house Packs. Pick a different byline or leave it blank." };
  }
  return { value: v };
}

app.get("/api/mixes/:slug", async (req, res) => {
  const mix = await dbGet(`SELECT * FROM feed_mixes WHERE slug = ?`, [req.params.slug]);
  if (!mix) return res.status(404).json({ error: "mix not found" });

  const user = await getCurrentUser(req);
  const isOwner = !!(user && user.id === mix.creator_user_id);
  if (!mix.is_public && !isOwner) return res.status(404).json({ error: "mix not found" });
  if (mix.admin_hidden && !isOwner) return res.status(404).json({ error: "mix not found" });

  const topics = await dbAll(
    `SELECT t.name, t.slug, t.category FROM feed_mix_topics fmt JOIN topics t ON t.id = fmt.topic_id WHERE fmt.mix_id = ?`,
    [mix.id]
  );
  const { sources, items } = await resolveMixSources(mix, { includePending: isOwner });
  const listed = isSupportListName(mix.name)
    ? await dbAll(`SELECT name, url, support_url FROM feed_mix_listed WHERE mix_id = ? ORDER BY sort_order ASC, id ASC`, [mix.id])
    : [];
  // Lineage, names only (no counts): the Pack this one was copied from, and
  // public Packs readers have built from it. Private or hidden Packs never show.
  let forkedFrom = null;
  if (mix.forked_from_id) {
    const par = await dbGet(`SELECT slug, name FROM feed_mixes WHERE id = ? AND is_public = 1 AND admin_hidden = 0 AND is_my_feed = 0`, [mix.forked_from_id]);
    if (par && mix.is_public) forkedFrom = { slug: par.slug, name: par.name };
  }
  let remixes = [];
  if (mix.is_public && !mix.admin_hidden) {
    const rows = await dbAll(
      `SELECT * FROM feed_mixes WHERE forked_from_id = ? AND is_public = 1 AND admin_hidden = 0 AND is_my_feed = 0 ORDER BY created_at DESC, id DESC LIMIT 12`,
      [mix.id]
    );
    remixes = rows.map((r) => ({ slug: r.slug, name: r.name, by: packCurator(r) }));
  }
  res.json({
    slug: mix.slug,
    name: mix.name,
    description: mix.description || "",
    forked_from: forkedFrom,
    remixes,
    listed,
    location_label: mix.location_label,
    is_public: !!mix.is_public,
    is_owner: isOwner,
    is_official: !!mix.is_official,
    is_my_feed: !!mix.is_my_feed,
    curator: packCurator(mix),
    byline: isOwner ? (mix.byline || null) : undefined,
    auto_sync: !!mix.auto_sync,
    admin_hidden: !!mix.admin_hidden,
    created_at: mix.created_at,
    clone_count: mix.clone_count,
    topics,
    sources,
    items,
  });
});

// RSS output for any PUBLIC RSS Pack/Mix (general capability, not Headlines-
// only — see SCOPING-headlines-rss-bluesky-bot.md Part 1, Q2, "recommend
// building it general"). Reuses the exact same resolveMixSources() live
// query every web/app RSS Pack view already uses — no new data source, just
// an XML serialization layer. Short-TTL cache, fails soft: if the
// underlying query throws, serve the last good cached XML rather than a
// broken feed, since a silently-stale-but-valid feed is far better
// behavior for RSS readers/aggregators than one that starts erroring on
// every poll (most readers just quietly drop a feed that errors).
const RSS_FEED_CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes
const RSS_FEED_ITEM_CAP = 100; // more history than the 60-item web view, matches RSS-reader convention
const rssFeedCache = new Map(); // slug -> { xml, fetchedAt }

function escapeXml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function toRfc822(dateLike) {
  const d = new Date(dateLike);
  return isNaN(d) ? new Date().toUTCString() : d.toUTCString();
}

function buildMixRssXml(mix, items) {
  const channelTitle = mix.is_official ? `${mix.name} — News for 38 Year Olds` : `${mix.name} — an RSS Pack on News for 38 Year Olds`;
  const channelLink = `${SITE_URL}/source/?pack=${encodeURIComponent(mix.slug)}`;
  const channelDesc = mix.is_official
    ? "The official flagship RSS Pack — every outlet currently powering the unfiltered Wire, auto-synced in real time."
    : `A reader-created RSS Pack${mix.location_label ? ` (${mix.location_label})` : ""} on News for 38 Year Olds.`;

  const itemsXml = items
    .slice(0, RSS_FEED_ITEM_CAP)
    .map((it) => {
      const guid = escapeXml(it.link);
      const pubDate = toRfc822(it.created_at || it.date);
      // Other readers (Feedly etc.) show only title + age for a single feed and
      // ignore dc:creator, so a Pack follower can't tell which outlet a story
      // came from. Lead the title with the outlet (survives truncation) and the
      // description too, unless the headline already starts with it.
      const outletName = String(it.outlet || "").trim();
      const headlineText = String(it.headline ?? "");
      const hasOutletPrefix = outletName && headlineText.toLowerCase().startsWith(outletName.toLowerCase());
      const titleText = outletName && !hasOutletPrefix ? `${outletName}: ${headlineText}` : headlineText;
      const descText = it.excerpt ? (outletName ? `${outletName} — ${it.excerpt}` : it.excerpt) : (outletName ? outletName : "");
      return `    <item>
      <title>${escapeXml(titleText)}</title>
      <link>${escapeXml(it.link)}</link>
      <guid isPermaLink="true">${guid}</guid>
      <pubDate>${pubDate}</pubDate>
      ${descText ? `<description>${escapeXml(descText)}</description>` : ""}
      ${it.outlet ? `<dc:creator>${escapeXml(it.outlet)}</dc:creator>` : ""}
      ${it.outlet ? `<source>${escapeXml(it.outlet)}</source>` : ""}
    </item>`;
    })
    .join("\n");

  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:dc="http://purl.org/dc/elements/1.1/">
  <channel>
    <title>${escapeXml(channelTitle)}</title>
    <link>${escapeXml(channelLink)}</link>
    <description>${escapeXml(channelDesc)}</description>
    <language>en-us</language>
    <lastBuildDate>${new Date().toUTCString()}</lastBuildDate>
${itemsXml}
  </channel>
</rss>`;
}

app.get("/api/mixes/:slug/rss", async (req, res) => {
  const slug = req.params.slug;
  try {
    const mix = await dbGet(`SELECT * FROM feed_mixes WHERE slug = ?`, [slug]);
    if (!mix || !mix.is_public || mix.admin_hidden) return res.status(404).type("text/plain").send("feed not found");

    const cached = rssFeedCache.get(slug);
    if (cached && Date.now() - cached.fetchedAt < RSS_FEED_CACHE_TTL_MS) {
      return res.type("application/rss+xml; charset=utf-8").send(cached.xml);
    }

    const { items } = await resolveMixSources(mix, { includePending: false });
    const xml = buildMixRssXml(mix, items);
    rssFeedCache.set(slug, { xml, fetchedAt: Date.now() });
    res.type("application/rss+xml; charset=utf-8").send(xml);
  } catch (err) {
    console.error("RSS feed generation failed for", slug, err);
    const cached = rssFeedCache.get(slug);
    if (cached) return res.type("application/rss+xml; charset=utf-8").send(cached.xml); // fail soft: stale beats broken
    res.status(500).type("text/plain").send("feed temporarily unavailable");
  }
});

// RSS output for a shared save list (SOURCE! My Saves) — same pattern as
// the RSS Pack RSS output just above: reuses the data already stored (here,
// user_saves' own snapshot fields, no live query needed at all since
// there's nothing to resolve), same cache/fail-soft shape, same
// "don't confirm existence of a private list" 404 behavior as the JSON
// GET /api/saves/:shareSlug endpoint it sits next to.
const savesRssCache = new Map(); // shareSlug -> { xml, fetchedAt }

function buildSaveListRssXml(shareSlug, items) {
  const channelTitle = "My Saves — SOURCE!";
  const channelLink = `${SITE_URL}/source/?saves=${encodeURIComponent(shareSlug)}`;
  const channelDesc = "A reader's personal reading list on SOURCE! — items they chose to keep, in the order they saved them.";

  const itemsXml = items
    .slice(0, RSS_FEED_ITEM_CAP)
    .map((it) => {
      const guid = escapeXml(it.link);
      const pubDate = toRfc822(it.saved_at);
      return `    <item>
      <title>${escapeXml(it.title)}</title>
      <link>${escapeXml(it.link)}</link>
      <guid isPermaLink="true">${guid}</guid>
      <pubDate>${pubDate}</pubDate>
      ${it.excerpt ? `<description>${escapeXml(it.excerpt)}</description>` : ""}
      ${it.outlet ? `<dc:creator>${escapeXml(it.outlet)}</dc:creator>` : ""}
      ${it.outlet ? `<source>${escapeXml(it.outlet)}</source>` : ""}
    </item>`;
    })
    .join("\n");

  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:dc="http://purl.org/dc/elements/1.1/">
  <channel>
    <title>${escapeXml(channelTitle)}</title>
    <link>${escapeXml(channelLink)}</link>
    <description>${escapeXml(channelDesc)}</description>
    <language>en-us</language>
    <lastBuildDate>${new Date().toUTCString()}</lastBuildDate>
${itemsXml}
  </channel>
</rss>`;
}

app.get("/api/saves/:shareSlug/rss", async (req, res) => {
  const shareSlug = req.params.shareSlug;
  try {
    const list = await dbGet(`SELECT user_id FROM user_save_lists WHERE share_slug = ? AND is_public = 1`, [shareSlug]);
    if (!list) return res.status(404).type("text/plain").send("feed not found");

    const cached = savesRssCache.get(shareSlug);
    if (cached && Date.now() - cached.fetchedAt < RSS_FEED_CACHE_TTL_MS) {
      return res.type("application/rss+xml; charset=utf-8").send(cached.xml);
    }

    const items = await dbAll(
      `SELECT link, title, excerpt, outlet, saved_at FROM user_saves WHERE user_id = ? ORDER BY saved_at DESC`,
      [list.user_id]
    );
    const xml = buildSaveListRssXml(shareSlug, items);
    savesRssCache.set(shareSlug, { xml, fetchedAt: Date.now() });
    res.type("application/rss+xml; charset=utf-8").send(xml);
  } catch (err) {
    console.error("Saves RSS feed generation failed for", shareSlug, err);
    const cached = savesRssCache.get(shareSlug);
    if (cached) return res.type("application/rss+xml; charset=utf-8").send(cached.xml); // fail soft: stale beats broken
    res.status(500).type("text/plain").send("feed temporarily unavailable");
  }
});

// ---------- Bluesky headlines bot ----------
// Posts the "top story" from the Headlines: Best in the World RSS Pack to a
// Bluesky bot account every BLUESKY_BOT_INTERVAL_MINUTES (Jason's call:
// batch, one post per window, not one-post-per-headline — see
// SCOPING-headlines-rss-bluesky-bot.md Part 2). First live-write
// integration in this codebase; everything else Bluesky-related so far is
// read-only via the public unauthenticated AT Protocol AppView endpoints.
// Fails soft throughout: a down API, an expired/unrefreshable session, or
// any posting error just gets logged and retried next cycle — never
// affects the main site.
const BLUESKY_BOT_HANDLE = normalizeHandle(process.env.BLUESKY_BOT_HANDLE || "");
const BLUESKY_BOT_APP_PASSWORD = process.env.BLUESKY_BOT_APP_PASSWORD || "";
const BLUESKY_BOT_INTERVAL_MINUTES = Number(process.env.BLUESKY_BOT_INTERVAL_MINUTES || 15);
const BLUESKY_POST_CHAR_LIMIT = 300;

let blueskyBotSession = null; // { accessJwt, refreshJwt, did, fetchedAt }
const BLUESKY_SESSION_REFRESH_MS = 90 * 60 * 1000; // Bluesky access tokens run ~2h; refresh a bit early to be safe

async function getBlueskyBotSession() {
  if (!BLUESKY_BOT_HANDLE || !BLUESKY_BOT_APP_PASSWORD) return null; // not configured — fail soft, same pattern as YOUTUBE_API_KEY

  if (blueskyBotSession && Date.now() - blueskyBotSession.fetchedAt < BLUESKY_SESSION_REFRESH_MS) {
    return blueskyBotSession;
  }

  // Try refreshing an existing session first (cheaper, doesn't re-spend the
  // app password), fall back to a fresh login if there's nothing to refresh
  // or the refresh itself fails.
  if (blueskyBotSession?.refreshJwt) {
    try {
      const resp = await fetch("https://bsky.social/xrpc/com.atproto.server.refreshSession", {
        method: "POST",
        headers: { Authorization: `Bearer ${blueskyBotSession.refreshJwt}` },
        signal: AbortSignal.timeout(8000),
      });
      if (resp.ok) {
        const data = await resp.json();
        blueskyBotSession = { accessJwt: data.accessJwt, refreshJwt: data.refreshJwt, did: data.did, fetchedAt: Date.now() };
        return blueskyBotSession;
      }
    } catch (err) {
      console.error("Bluesky bot session refresh failed, falling back to fresh login:", err.message);
    }
  }

  try {
    const resp = await fetch("https://bsky.social/xrpc/com.atproto.server.createSession", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ identifier: BLUESKY_BOT_HANDLE, password: BLUESKY_BOT_APP_PASSWORD }),
      signal: AbortSignal.timeout(8000),
    });
    if (!resp.ok) throw new Error(`createSession ${resp.status}`);
    const data = await resp.json();
    blueskyBotSession = { accessJwt: data.accessJwt, refreshJwt: data.refreshJwt, did: data.did, fetchedAt: Date.now() };
    return blueskyBotSession;
  } catch (err) {
    console.error("Bluesky bot login failed:", err.message);
    blueskyBotSession = null;
    return null;
  }
}

function utf8ByteLength(str) {
  return Buffer.byteLength(str, "utf8");
}

// Bluesky facets need byte offsets (UTF-8), not JS string-index offsets —
// those can diverge whenever the text contains anything outside plain
// ASCII (emoji, curly quotes, etc.) ahead of the URL.
// displayText is the literal text that must appear in fullText (what the
// reader sees); href is the actual link the facet points to. They're the
// same for a plain URL shown in full (the article link), but differ for a
// short call-to-action label standing in for a long tracking URL (the tip/
// subscribe line) — see buildBlueskyPostRecord below for why that split
// matters for the character budget, not just cosmetics.
function buildLinkFacet(fullText, displayText, href) {
  const uri = href || displayText;
  const idx = fullText.indexOf(displayText);
  if (idx === -1) return null;
  const byteStart = utf8ByteLength(fullText.slice(0, idx));
  const byteEnd = byteStart + utf8ByteLength(displayText);
  return { index: { byteStart, byteEnd }, features: [{ $type: "app.bsky.richtext.facet#link", uri } ] };
}

// Format: headline / outlet / link / (tip-or-subscribe line, only if one
// exists — omitted entirely, not left as a dangling blank paragraph, if
// the dispatch has neither). Headline gets truncated (not the fixed
// outlet/link/tip parts) to keep the whole post under Bluesky's 300-char
// limit. Both the article link and the tip/subscribe link (if present)
// get real clickable facets, not just plain text — a post built via the
// API doesn't get Bluesky's own client-side auto-link-detection.
//
// The tip/subscribe line shows a short label ("Support →"), NOT the raw tip_url/subscribe_url — those URLs often
// carry campaign/UTM tracking params and can run 80-150+ characters.
// Showing them literally ate most of the char budget before the headline
// ever got a turn, which is exactly what was truncating headlines down to
// a few words on outlets with long tip links (Truthout, TPM, NPR
// donation links, etc.) — the full URL still works as the link's real
// href, it's just not spelled out in the post text anymore.
function buildBlueskyPostRecord(story) {
  const outlet = story.outlet || "";
  const link = story.link;

  let tipLabel = null;
  let tipUrl = null;
  if (story.tip_url) {
    tipUrl = story.tip_url;
    tipLabel = "Support →";
  } else if (story.subscribe_url) {
    tipUrl = story.subscribe_url;
    tipLabel = "Support →";
  }

  const suffixParts = [outlet, link];
  if (tipLabel) suffixParts.push(tipLabel);
  const suffix = "\n\n" + suffixParts.filter(Boolean).join("\n\n");

  const maxHeadlineLen = Math.max(0, BLUESKY_POST_CHAR_LIMIT - suffix.length);
  let headline = story.headline;
  if (headline.length > maxHeadlineLen) {
    headline = headline.slice(0, Math.max(0, maxHeadlineLen - 1)).trimEnd() + "…";
  }

  const text = headline + suffix;

  const facets = [];
  const linkFacet = buildLinkFacet(text, link);
  if (linkFacet) facets.push(linkFacet);
  if (tipUrl && tipLabel) {
    const tipFacet = buildLinkFacet(text, tipLabel, tipUrl);
    if (tipFacet) facets.push(tipFacet);
  }

  return { text, facets };
}

// ---------- Bluesky: link-card image previews ----------
// Posting via the raw API (as this bot does) does NOT get Bluesky's own
// client-side link-card generation — that only happens when the official
// app/web client composes a post, fetches the target URL's OG tags itself,
// uploads a thumbnail blob, and attaches an app.bsky.embed.external record
// BEFORE the post is created. A raw createRecord call with no embed shows
// as plain text + a clickable link, no image, no card. This builds that
// embed manually so the bot's posts look the same as a normal share.
const OG_IMAGE_FETCH_TIMEOUT_MS = 6000;
const BLUESKY_THUMB_MAX_BYTES = 950000; // Bluesky's external-embed thumb cap is ~1,000,000 bytes; stay safely under it

async function fetchOgImage(pageUrl) {
  try {
    const resp = await fetch(pageUrl, {
      headers: { "User-Agent": "Mozilla/5.0 (compatible; N38Bot/1.0; +https://news-for-38-year-olds.onrender.com)" },
      signal: AbortSignal.timeout(OG_IMAGE_FETCH_TIMEOUT_MS),
    });
    if (!resp.ok) return null;
    const html = await resp.text();
    // og:image first, twitter:image as a fallback — attribute order (content
    // before/after property) varies by site, so try both orderings.
    const patterns = [
      /<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i,
      /<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:image["']/i,
      /<meta[^>]+name=["']twitter:image["'][^>]+content=["']([^"']+)["']/i,
      /<meta[^>]+content=["']([^"']+)["'][^>]+name=["']twitter:image["']/i,
    ];
    for (const re of patterns) {
      const match = html.match(re);
      if (match?.[1]) {
        try {
          return new URL(match[1], pageUrl).href; // resolve relative URLs against the page
        } catch {
          continue;
        }
      }
    }
    return null;
  } catch {
    return null; // fail soft — timeout, blocked, no og:image, whatever — just means no thumbnail
  }
}

async function uploadImageBlobToBluesky(session, imageUrl) {
  try {
    const resp = await fetch(imageUrl, { signal: AbortSignal.timeout(OG_IMAGE_FETCH_TIMEOUT_MS) });
    if (!resp.ok) return null;
    const contentType = resp.headers.get("content-type") || "image/jpeg";
    if (!contentType.startsWith("image/")) return null;
    const buf = Buffer.from(await resp.arrayBuffer());
    if (buf.byteLength > BLUESKY_THUMB_MAX_BYTES || buf.byteLength === 0) return null;

    const uploadResp = await fetch("https://bsky.social/xrpc/com.atproto.repo.uploadBlob", {
      method: "POST",
      headers: { Authorization: `Bearer ${session.accessJwt}`, "Content-Type": contentType },
      body: buf,
      signal: AbortSignal.timeout(OG_IMAGE_FETCH_TIMEOUT_MS),
    });
    if (!uploadResp.ok) return null;
    const data = await uploadResp.json();
    return data.blob || null;
  } catch {
    return null; // fail soft — a missing/broken thumbnail should never block the actual post
  }
}

function buildExternalEmbed({ uri, title, description, thumbBlob }) {
  const embed = {
    $type: "app.bsky.embed.external",
    external: {
      uri,
      title: (title || "").slice(0, 300),
      description: (description || "").slice(0, 1000),
    },
  };
  if (thumbBlob) embed.external.thumb = thumbBlob;
  return embed;
}

// "Newest, full stop" — Jason's explicit call after the first live post
// picked an old PINNED item over a genuinely newer one. Pinned is a
// website-prominence signal (what shows at the top of the Wire), not a
// freshness signal, and this bot's whole point is real-time — so pinned
// status is deliberately NOT part of this ordering, unlike the Wire/
// official RSS Pack. Tracked via an explicit NOT IN (already-posted ids),
// not a MAX(id) watermark — a watermark would break the moment any
// out-of-id-order pick ever happens again (harmless today since this is
// now a pure date/id sort, but NOT IN costs nothing and is more robust
// if the selection logic ever changes again).
async function pickTopStoryForBot() {
  // Same wire_eligible gate as GET /api/dispatches — the bot posts to the
  // official political Bluesky account, so a Pop-Culture-style outlet's
  // item must never be eligible here even though it's a perfectly normal
  // dispatches row.
  // 3-day window: the bot only ever wants fresh stories, and the window lets
  // the date index stop early instead of scanning the whole table.
  const cutoff = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const candidates = await dbAll(
    `SELECT d.* FROM dispatches d
     WHERE d.date >= ?
       AND d.id NOT IN (SELECT dispatch_id FROM bluesky_bot_posts)
       AND ${WIRE_OK_SQL}
     ORDER BY d.date DESC, d.id DESC LIMIT 1`,
    [cutoff]
  );
  return candidates[0] || null;
}

async function postDueHeadlineToBluesky() {
  const session = await getBlueskyBotSession();
  if (!session) return; // not configured, or login/refresh failed — logged already, retry next cycle

  try {
    const story = await pickTopStoryForBot();
    if (!story) return; // nothing new since the last post — skip silently, not an error

    const { text: postText, facets } = buildBlueskyPostRecord(story);

    // Best-effort link-card image — never let a missing/slow/broken
    // thumbnail hold up or fail the actual post. embed stays undefined
    // (posts as plain text + clickable link, today's existing behavior)
    // if anything here doesn't pan out.
    let embed;
    try {
      const ogImageUrl = await fetchOgImage(story.link);
      if (ogImageUrl) {
        const thumbBlob = await uploadImageBlobToBluesky(session, ogImageUrl);
        if (thumbBlob) {
          embed = buildExternalEmbed({
            uri: story.link,
            title: story.headline,
            description: story.outlet || "",
            thumbBlob,
          });
        }
      }
    } catch (err) {
      console.error("Bluesky bot link-card image failed (posting without it):", err.message);
    }

    const resp = await fetch("https://bsky.social/xrpc/com.atproto.repo.createRecord", {
      method: "POST",
      headers: { Authorization: `Bearer ${session.accessJwt}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        repo: session.did,
        collection: "app.bsky.feed.post",
        record: {
          $type: "app.bsky.feed.post",
          text: postText,
          facets: facets.length ? facets : undefined,
          embed,
          createdAt: new Date().toISOString(),
        },
      }),
      signal: AbortSignal.timeout(8000),
    });
    if (!resp.ok) throw new Error(`createRecord ${resp.status}: ${await resp.text().catch(() => "")}`);
    const data = await resp.json();

    await dbRun(
      `INSERT INTO bluesky_bot_posts (dispatch_id, bluesky_post_uri) VALUES (?, ?)`,
      [story.id, data.uri || null]
    );
    console.log(`Bluesky bot posted dispatch #${story.id}: ${story.headline}`);
  } catch (err) {
    console.error("Bluesky bot posting failed:", err.message); // fail soft — never affects the main site, retried next cycle
  }
}

if (BLUESKY_BOT_HANDLE && BLUESKY_BOT_APP_PASSWORD) {
  setInterval(postDueHeadlineToBluesky, BLUESKY_BOT_INTERVAL_MINUTES * 60 * 1000);
  console.log(`Bluesky headlines bot enabled — posting every ${BLUESKY_BOT_INTERVAL_MINUTES}min as @${BLUESKY_BOT_HANDLE}`);
} else {
  console.log("Bluesky headlines bot disabled (BLUESKY_BOT_HANDLE / BLUESKY_BOT_APP_PASSWORD not set)");
}

// ---------- Bluesky: "Top of the Nerve Center" roundup post ----------
// A second, much lower-cadence job on the SAME bot account/session as the
// headlines bot above — no new credentials needed. Purpose is different
// from the headlines bot: this doesn't post news, it posts a "here's
// what's trending on Nerve Center right now" roundup that LINKS BACK TO
// NERVE CENTER ITSELF (not the underlying article), specifically to drive
// people to the Nerve Center page. Picks the single top-scoring post across
// ALL sections from the same ranked blueskyCache the homepage Popular on
// Bluesky box uses (Jason's call: "top skeets from all", not filtered to
// one Focus category).
const BLUESKY_ROUNDUP_INTERVAL_MINUTES = Number(process.env.BLUESKY_ROUNDUP_INTERVAL_MINUTES || 8 * 60);
const ROUNDUP_STATE_KEY = "last_roundup_posted_url";

// The roundup always links to the same page (nerve-center.html), so it
// always shows the same branded card image (nerve-center-og.png, already
// built for social-share meta tags in an earlier session) — upload it ONCE
// and cache the resulting blob ref in memory, rather than re-uploading an
// unchanging file on every single roundup post.
let cachedNerveCenterThumbBlob = null;

async function getNerveCenterThumbBlob(session) {
  if (cachedNerveCenterThumbBlob) return cachedNerveCenterThumbBlob;
  try {
    const imagePath = path.join(__dirname, "public", "nerve-center-og.png");
    const buf = await readFile(imagePath);
    const uploadResp = await fetch("https://bsky.social/xrpc/com.atproto.repo.uploadBlob", {
      method: "POST",
      headers: { Authorization: `Bearer ${session.accessJwt}`, "Content-Type": "image/png" },
      body: buf,
      signal: AbortSignal.timeout(OG_IMAGE_FETCH_TIMEOUT_MS),
    });
    if (!uploadResp.ok) return null;
    const data = await uploadResp.json();
    cachedNerveCenterThumbBlob = data.blob || null;
    return cachedNerveCenterThumbBlob;
  } catch (err) {
    console.error("Nerve Center roundup thumb upload failed (posting without it):", err.message);
    return null;
  }
}

function buildNerveCenterRoundupPost(topPost) {
  const nerveCenterLink = `${SITE_URL}/source/`;
  const snippetMax = 160;
  let snippet = (topPost.text || "").trim();
  if (snippet.length > snippetMax) snippet = snippet.slice(0, snippetMax - 1).trimEnd() + "…";

  const intro = "🗞️ TOP ON BLUESKY RIGHT NOW";
  const body = `${topPost.outlet} on Bluesky: "${snippet}"`;
  const cta = `See what's trending → ${nerveCenterLink}`;
  const text = [intro, body, cta].join("\n\n");

  const facets = [];
  const linkFacet = buildLinkFacet(text, nerveCenterLink);
  if (linkFacet) facets.push(linkFacet);
  return { text, facets };
}

async function postNerveCenterRoundupToBluesky() {
  const session = await getBlueskyBotSession();
  if (!session) return; // not configured, or login/refresh failed — logged already, retry next cycle

  try {
    const now = Date.now();
    if (now - blueskyCache.fetchedAt > BLUESKY_CACHE_TTL_MS) {
      const data = await fetchBlueskyPopular();
      blueskyCache = { data, fetchedAt: now };
    }
    const topPost = blueskyCache.data[0];
    if (!topPost) return; // nothing to roundup — skip silently, not an error

    // Persisted (not in-memory) so this guard survives a restart — this is
    // what makes it safe to also kick this job shortly after boot (see the
    // startup section below), the same way the headlines bot's DB-backed
    // dedup makes its own boot-time kick safe.
    const lastRow = await dbGet(`SELECT value FROM bot_state WHERE key = ?`, [ROUNDUP_STATE_KEY]);
    if (lastRow?.value === topPost.blueskyUrl) return; // same top skeet as last post, don't repeat verbatim

    const { text: postText, facets } = buildNerveCenterRoundupPost(topPost);

    // No link-card image: the old card art was branded "Nerve Center", which
    // no longer exists. Posts as text + clickable link.
    const embed = undefined;

    const resp = await fetch("https://bsky.social/xrpc/com.atproto.repo.createRecord", {
      method: "POST",
      headers: { Authorization: `Bearer ${session.accessJwt}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        repo: session.did,
        collection: "app.bsky.feed.post",
        record: {
          $type: "app.bsky.feed.post",
          text: postText,
          facets: facets.length ? facets : undefined,
          embed,
          createdAt: new Date().toISOString(),
        },
      }),
      signal: AbortSignal.timeout(8000),
    });
    if (!resp.ok) throw new Error(`createRecord ${resp.status}: ${await resp.text().catch(() => "")}`);

    await dbRun(
      `INSERT INTO bot_state (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      [ROUNDUP_STATE_KEY, topPost.blueskyUrl]
    );
    console.log(`Bluesky Nerve Center roundup posted — top skeet: ${topPost.outlet}`);
  } catch (err) {
    console.error("Bluesky Nerve Center roundup posting failed:", err.message); // fail soft, retried next cycle
  }
}

if (BLUESKY_BOT_HANDLE && BLUESKY_BOT_APP_PASSWORD) {
  setInterval(postNerveCenterRoundupToBluesky, BLUESKY_ROUNDUP_INTERVAL_MINUTES * 60 * 1000);
  console.log(`Bluesky Nerve Center roundup enabled — posting every ${BLUESKY_ROUNDUP_INTERVAL_MINUTES}min as @${BLUESKY_BOT_HANDLE}`);
}

app.post("/api/mixes/:slug/clone", async (req, res) => {
  const user = await getCurrentUser(req);
  if (!user) return res.status(401).json({ error: "not signed in" });

  const mix = await dbGet(`SELECT * FROM feed_mixes WHERE slug = ?`, [req.params.slug]);
  if (!mix) return res.status(404).json({ error: "mix not found" });
  const isOwner = user.id === mix.creator_user_id;
  if (!mix.is_public && !isOwner) return res.status(404).json({ error: "mix not found" });
  if (mix.admin_hidden && !isOwner) return res.status(404).json({ error: "mix not found" });

  // Auto-sync flagship: no stored feed_mix_sources rows to read — clone
  // the live outlet list (whatever's actually contributing to the wire
  // right now), same principle as resolveMixSources() above. Other
  // official (admin-curated) Packs have a real stored list, same as any
  // reader-made Pack, so they fall through to the normal query below.
  const sourceRows = mix.auto_sync
    ? (await dbAll(WIRE_OUTLETS_SQL)).map((r) => ({ source_type: "admin_outlet", outlet: r.outlet }))
    : await dbAll(
        `SELECT fms.*, ucs.name AS custom_name, ucs.feed_url AS custom_feed_url, ucs.submission_status AS custom_status
         FROM feed_mix_sources fms
         LEFT JOIN user_custom_sources ucs ON ucs.id = fms.custom_source_id
         WHERE fms.mix_id = ? ORDER BY fms.sort_order ASC, fms.id ASC`,
        [mix.id]
      );

  let outletsAdded = 0, customAdded = 0, customSkipped = 0;
  const existingCount = (await dbGet(`SELECT COUNT(*) AS n FROM user_custom_sources WHERE user_id = ?`, [user.id])).n;
  let customBudget = CUSTOM_SOURCE_CAP - existingCount;

  for (const s of sourceRows) {
    if (s.source_type === "admin_outlet") {
      await dbRun(
        `INSERT INTO user_feed_prefs (user_id, outlet, enabled) VALUES (?, ?, 1)
         ON CONFLICT(user_id, outlet) DO UPDATE SET enabled = 1`,
        [user.id, s.outlet]
      );
      outletsAdded++;
    } else if (s.source_type === "custom" && s.custom_feed_url) {
      // Cloning others' custom sources into your own wire only makes sense
      // once they've cleared moderation (your own mix's pending ones are
      // yours already, so always allowed there).
      if (!isOwner && s.custom_status !== "approved") { customSkipped++; continue; }
      const already = await dbGet(`SELECT id FROM user_custom_sources WHERE user_id = ? AND feed_url = ?`, [user.id, s.custom_feed_url]);
      if (already) continue; // already have it, nothing to do
      if (customBudget <= 0) { customSkipped++; continue; }
      await dbRun(
        `INSERT INTO user_custom_sources (user_id, name, feed_url, validated, submission_status) VALUES (?, ?, ?, 1, 'pending')`,
        [user.id, s.custom_name, s.custom_feed_url]
      );
      customBudget--;
      customAdded++;
    }
  }

  await dbRun(`UPDATE feed_mixes SET clone_count = clone_count + 1 WHERE id = ?`, [mix.id]);
  res.json({ ok: true, outlets_added: outletsAdded, custom_added: customAdded, custom_skipped: customSkipped });
});

app.get("/api/my/mixes", async (req, res) => {
  const user = await getCurrentUser(req);
  if (!user) return res.status(401).json({ error: "not signed in" });
  const rows = await dbAll(
    `SELECT slug, name, location_label, is_public, is_official, is_my_feed, created_at FROM feed_mixes WHERE creator_user_id = ? ORDER BY created_at DESC`,
    [user.id]
  );
  res.json(rows.map(r => ({ ...r, is_official: !!r.is_official, is_my_feed: !!r.is_my_feed })));
});

// ---------- My Feed (the reader's own editable main feed) ----------
// One private Pack per reader, created lazily on their first edit by copying
// the outlets currently feeding the Headlines wire plus their own custom
// sources, then repointing "News" at it. After that it no longer follows new
// Headlines outlets (started_from_headlines_at says when it forked). Show
// less / Hide are per-source modes stored on feed_mix_sources.mode and apply
// only inside this Pack; other Packs the reader follows are untouched.
const myFeedInflight = new Map(); // userId -> Promise (collapses simultaneous first edits)
async function ensureMyFeed(user) {
  const running = myFeedInflight.get(user.id);
  if (running) return running;
  const p = ensureMyFeedInner(user).finally(() => myFeedInflight.delete(user.id));
  myFeedInflight.set(user.id, p);
  return p;
}
async function ensureMyFeedInner(user) {
  let mix = await dbGet(`SELECT * FROM feed_mixes WHERE creator_user_id = ? AND is_my_feed = 1 ORDER BY id ASC LIMIT 1`, [user.id]);
  if (mix) return mix;
  const slug = await generateUniqueMixSlug("My Feed");
  const info = await dbRun(
    `INSERT INTO feed_mixes (slug, name, creator_user_id, is_public, is_my_feed, started_from_headlines_at) VALUES (?, 'My Feed', ?, 0, 1, datetime('now'))`,
    [slug, user.id]
  );
  const mixId = info.lastInsertRowid;
  // Cross-instance guard: if another request created one at the same moment,
  // the lowest id wins and this one backs out.
  const winner = await dbGet(`SELECT * FROM feed_mixes WHERE creator_user_id = ? AND is_my_feed = 1 ORDER BY id ASC LIMIT 1`, [user.id]);
  if (winner && Number(winner.id) !== Number(mixId)) {
    await dbRun(`DELETE FROM feed_mixes WHERE id = ?`, [mixId]);
    return winner;
  }
  try {
    const outlets = await dbAll(WIRE_OUTLETS_SQL);
    const customs = await dbAll(`SELECT id FROM user_custom_sources WHERE user_id = ? AND feed_url NOT LIKE ? AND COALESCE(is_podcast, 0) = 0 ORDER BY id ASC`, [user.id, YT_RSS_PREFIX + "%"]);
    const rows = [
      ...outlets.map((o) => ["admin_outlet", o.outlet, null]),
      ...customs.map((c) => ["custom", null, c.id]),
    ];
    // Multi-row inserts, ~150 per statement: one or two round trips to Turso
    // instead of one per outlet. (Rows written are the same either way.)
    for (let i = 0; i < rows.length; i += 150) {
      const chunk = rows.slice(i, i + 150);
      await dbRun(
        `INSERT INTO feed_mix_sources (mix_id, source_type, outlet, custom_source_id, sort_order, mode) VALUES ${chunk.map(() => "(?, ?, ?, ?, ?, 'on')").join(", ")}`,
        chunk.flatMap((r, j) => [mixId, r[0], r[1], r[2], i + j])
      );
    }
  } catch (e) {
    // Never leave a half-built My Feed behind: the next edit would find it
    // and treat it as the reader's real feed.
    await dbRun(`DELETE FROM feed_mix_sources WHERE mix_id = ?`, [mixId]);
    await dbRun(`DELETE FROM feed_mixes WHERE id = ?`, [mixId]);
    throw e;
  }
  // Point News at My Feed, unless the reader already chose a different Pack
  // as their News. Unset or the Headlines flagship means "default".
  const curNews = await dbGet(`SELECT mix_slug FROM user_news_pref WHERE user_id = ?`, [user.id]);
  if (!curNews || !curNews.mix_slug || curNews.mix_slug === OFFICIAL_HEADLINES_SPRAY_SLUG) {
    await dbRun(
      `INSERT INTO user_news_pref (user_id, mix_slug) VALUES (?, ?) ON CONFLICT(user_id) DO UPDATE SET mix_slug = excluded.mix_slug`,
      [user.id, slug]
    );
  }
  return await dbGet(`SELECT * FROM feed_mixes WHERE id = ?`, [mixId]);
}

// Sets one source's mode inside My Feed. A source the Pack doesn't hold yet
// (e.g. an outlet that reached the reader through another Pack) is added.
// Returns null on success or an error string.
async function applyMyFeedMode(user, mix, edit) {
  const mode = String(edit?.mode || "");
  if (!FEED_MODES.has(mode)) return "mode must be on, fold, hidden or top";
  const outlet = edit?.outlet ? String(edit.outlet).trim() : null;
  const csId = edit?.custom_source_id ? Number(edit.custom_source_id) : null;
  if (!outlet && !csId) return "outlet or custom_source_id is required";
  const existing = outlet
    ? await dbGet(`SELECT id FROM feed_mix_sources WHERE mix_id = ? AND source_type = 'admin_outlet' AND outlet = ?`, [mix.id, outlet])
    : await dbGet(`SELECT id FROM feed_mix_sources WHERE mix_id = ? AND source_type = 'custom' AND custom_source_id = ?`, [mix.id, csId]);
  if (mode === "top") {
    const cur = existing ? await dbGet(`SELECT mode FROM feed_mix_sources WHERE id = ?`, [existing.id]) : null;
    if (!cur || cur.mode !== "top") {
      const tops = (await dbGet(`SELECT COUNT(*) AS n FROM feed_mix_sources WHERE mix_id = ? AND mode = 'top'`, [mix.id])).n;
      if (tops >= MY_FEED_TOP_CAP) return `You can have up to ${MY_FEED_TOP_CAP} top sources. Turn one off first.`;
    }
  }
  if (existing) {
    await dbRun(`UPDATE feed_mix_sources SET mode = ? WHERE id = ?`, [mode, existing.id]);
    return null;
  }
  const n = (await dbGet(`SELECT COUNT(*) AS n FROM feed_mix_sources WHERE mix_id = ?`, [mix.id])).n;
  if (n >= MY_FEED_SOURCE_CAP) return "My Feed is full";
  if (outlet) {
    const ok = await dbGet(`SELECT id FROM feeds WHERE outlet = ? AND submission_status = 'approved'`, [outlet]);
    if (!ok) return `Unknown source: ${outlet}`;
    await dbRun(`INSERT INTO feed_mix_sources (mix_id, source_type, outlet, custom_source_id, sort_order, mode) VALUES (?, 'admin_outlet', ?, NULL, ?, ?)`, [mix.id, outlet, n, mode]);
  } else {
    const owned = await dbGet(`SELECT id FROM user_custom_sources WHERE id = ? AND user_id = ?`, [csId, user.id]);
    if (!owned) return "you can only use your own custom sources";
    await dbRun(`INSERT INTO feed_mix_sources (mix_id, source_type, outlet, custom_source_id, sort_order, mode) VALUES (?, 'custom', NULL, ?, ?, ?)`, [mix.id, csId, n, mode]);
  }
  return null;
}

async function myFeedSummary(mix) {
  const rows = await dbAll(
    `SELECT fms.source_type, fms.outlet, fms.custom_source_id, fms.mode, ucs.name AS custom_name
     FROM feed_mix_sources fms LEFT JOIN user_custom_sources ucs ON ucs.id = fms.custom_source_id
     WHERE fms.mix_id = ? ORDER BY fms.sort_order ASC, fms.id ASC`,
    [mix.id]
  );
  const modes = rows.filter((r) => r.mode && r.mode !== "on").map((r) => ({
    outlet: r.source_type === "admin_outlet" ? r.outlet : r.custom_name,
    custom_source_id: r.source_type === "custom" ? r.custom_source_id : undefined,
    mode: r.mode,
  }));
  return {
    exists: true,
    slug: mix.slug,
    name: mix.name,
    started_from_headlines_at: mix.started_from_headlines_at || null,
    total: rows.length,
    hidden: modes.filter((m) => m.mode === "hidden").length,
    fold: modes.filter((m) => m.mode === "fold").length,
    top: modes.filter((m) => m.mode === "top").length,
    modes,
  };
}

app.get("/api/my/feed", async (req, res) => {
  const user = await getCurrentUser(req);
  if (!user) return res.status(401).json({ error: "not signed in" });
  const mix = await dbGet(`SELECT * FROM feed_mixes WHERE creator_user_id = ? AND is_my_feed = 1 ORDER BY id ASC LIMIT 1`, [user.id]);
  if (!mix) return res.json({ exists: false });
  res.json(await myFeedSummary(mix));
});

// Create My Feed if it doesn't exist (idempotent). Optionally applies a
// batch of edits that were held on the device while signed out.
app.post("/api/my/feed/ensure", async (req, res) => {
  const user = await getCurrentUser(req);
  if (!user) return res.status(401).json({ error: "not signed in" });
  try {
    const mix = await ensureMyFeed(user);
    const edits = Array.isArray(req.body?.edits) ? req.body.edits.slice(0, 500) : [];
    for (const e of edits) {
      const err = await applyMyFeedMode(user, mix, e);
      if (err) console.warn("[my-feed] held edit skipped:", err);
    }
    res.json(await myFeedSummary(mix));
  } catch (e) {
    console.error("my feed ensure failed:", e?.message || e);
    res.status(500).json({ error: "Couldn't set up My Feed. Try again." });
  }
});

app.post("/api/my/feed/source-mode", async (req, res) => {
  const user = await getCurrentUser(req);
  if (!user) return res.status(401).json({ error: "not signed in" });
  try {
    const mix = await ensureMyFeed(user);
    const err = await applyMyFeedMode(user, mix, req.body || {});
    if (err) return res.status(400).json({ error: err });
    await dbRun(`UPDATE feed_mixes SET updated_at = datetime('now') WHERE id = ?`, [mix.id]);
    res.json(await myFeedSummary(mix));
  } catch (e) {
    console.error("my feed source-mode failed:", e?.message || e);
    res.status(500).json({ error: "Couldn't save that. Try again." });
  }
});

// ---------- New voices (My Feed, slice 4) ----------
// Outlets that are NOT in the reader's feed yet, offered only when the reader
// asks. No learning from clicks and no engagement numbers: the order is the
// number of public Packs an outlet shares with the reader's own explicit picks
// (ties alphabetical, so it never shuffles between views), and every
// suggestion carries a plain-language reason. "have" is what the reader's feed
// already holds: their My Feed if they have one, otherwise the Headlines wire.
const NEW_VOICES_CACHE_TTL_MS = 60 * 1000;
const NEW_VOICES_RATE_MAX = 30; // per IP per minute
const newVoicesCache = new Map(); // key -> { ts, out }
const newVoicesRate = new Map(); // ip -> { start, count }
function newVoicesRateOk(ip) {
  const now = Date.now();
  const rec = newVoicesRate.get(ip);
  if (!rec || now - rec.start > 60 * 1000) {
    if (newVoicesRate.size > 5000) newVoicesRate.clear();
    newVoicesRate.set(ip, { start: now, count: 1 });
    return true;
  }
  rec.count += 1;
  return rec.count <= NEW_VOICES_RATE_MAX;
}
app.get("/api/new-voices", async (req, res) => {
  const ip = String(req.headers["x-forwarded-for"] || req.ip || "unknown").split(",")[0].trim();
  if (!newVoicesRateOk(ip)) return res.status(429).json({ error: "Slow down a moment, then try again." });
  const user = await getCurrentUser(req);
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 5, 1), 10);
  const near = String(req.query.near || "").trim().slice(0, 120);
  const nvKey = `${user ? user.id : 0}|${near}|${limit}`;
  const nvHit = newVoicesCache.get(nvKey);
  if (nvHit && Date.now() - nvHit.ts < NEW_VOICES_CACHE_TTL_MS) return res.json(nvHit.out);
  try {
    let myFeedMix = user ? await dbGet(`SELECT id FROM feed_mixes WHERE creator_user_id = ? AND is_my_feed = 1 ORDER BY id ASC LIMIT 1`, [user.id]) : null;
    const have = new Set(
      myFeedMix
        ? (await dbAll(`SELECT outlet FROM feed_mix_sources WHERE mix_id = ? AND source_type = 'admin_outlet'`, [myFeedMix.id])).map((r) => r.outlet)
        : (await dbAll(WIRE_OUTLETS_SQL)).map((r) => r.outlet)
    );
    // Anchors: an outlet the reader just hid ("something similar"), else the
    // outlets in the reader's OWN Packs, which are explicit choices.
    let anchors = [];
    if (near) anchors = [near];
    else if (user) {
      anchors = (await dbAll(
        `SELECT DISTINCT fms.outlet FROM feed_mix_sources fms
         JOIN feed_mixes fm ON fm.id = fms.mix_id
         WHERE fm.creator_user_id = ? AND fm.is_my_feed = 0 AND fms.source_type = 'admin_outlet' AND fms.outlet IS NOT NULL
         ORDER BY fms.outlet ASC LIMIT 40`, [user.id]
      )).map((r) => r.outlet);
    }
    const deadNV = await getDeadOutlets();
    let cand = (await dbAll(
      `SELECT outlet, fallback_beat FROM feeds
       WHERE submission_status = 'approved' AND outlet IS NOT NULL AND feed_url IS NOT NULL
         AND COALESCE(feed_type, 'outlet') != 'journalist'
       ORDER BY outlet ASC`
    )).filter((r) => !have.has(r.outlet) && !deadNV.has(r.outlet));
    // "Similar?" after a Hide: only offer outlets that cover the same beat as
    // the one just hidden. No beat on record, or nothing in that beat, means
    // an empty list rather than an unrelated guess.
    if (near) {
      const nearRow = await dbGet(`SELECT fallback_beat FROM feeds WHERE outlet = ? AND submission_status = 'approved' LIMIT 1`, [near]);
      const beat = nearRow?.fallback_beat ? String(nearRow.fallback_beat).toLowerCase() : null;
      cand = beat ? cand.filter((r) => String(r.fallback_beat || "").toLowerCase() === beat) : [];
    }
    const candMap = new Map(cand.map((r) => [r.outlet, r.fallback_beat]));
    for (const a of anchors) candMap.delete(a); // outlets in the reader's own Packs are already their pick
    const out = [];
    const taken = new Set();
    if (anchors.length > 0 && candMap.size > 0) {
      const ph = anchors.map(() => "?").join(",");
      const scored = await dbAll(
        `SELECT fms2.outlet AS outlet, COUNT(DISTINCT fms1.outlet) AS n
         FROM feed_mix_sources fms1
         JOIN feed_mixes fm ON fm.id = fms1.mix_id AND fm.is_public = 1
         JOIN feed_mix_sources fms2 ON fms2.mix_id = fms1.mix_id AND fms2.source_type = 'admin_outlet'
         WHERE fms1.source_type = 'admin_outlet' AND fms1.outlet IN (${ph}) AND fms2.outlet NOT IN (${ph})
         GROUP BY fms2.outlet ORDER BY n DESC, fms2.outlet ASC`,
        [...anchors, ...anchors]
      );
      for (const r of scored) {
        if (out.length >= limit) break;
        if (!candMap.has(r.outlet) || taken.has(r.outlet)) continue;
        const names = (await dbAll(
          `SELECT DISTINCT fms1.outlet FROM feed_mix_sources fms1
           JOIN feed_mixes fm ON fm.id = fms1.mix_id AND fm.is_public = 1
           JOIN feed_mix_sources fms2 ON fms2.mix_id = fms1.mix_id AND fms2.source_type = 'admin_outlet' AND fms2.outlet = ?
           WHERE fms1.source_type = 'admin_outlet' AND fms1.outlet IN (${ph})
           ORDER BY fms1.outlet ASC LIMIT 2`,
          [r.outlet, ...anchors]
        )).map((x) => x.outlet);
        taken.add(r.outlet);
        out.push({
          outlet: r.outlet, section: candMap.get(r.outlet) || null,
          reason: `Often in the same Packs as ${names.join(" and ")}.`,
        });
      }
    }
    for (const [outlet, beat] of candMap) {
      if (out.length >= limit) break;
      if (taken.has(outlet)) continue;
      taken.add(outlet);
      out.push({ outlet, section: beat || null, reason: beat ? `Not in your feed yet. Covers ${beat}.` : "Not in your feed yet." });
    }
    if (newVoicesCache.size > 300) newVoicesCache.clear();
    newVoicesCache.set(nvKey, { ts: Date.now(), out });
    res.json(out);
  } catch (e) {
    console.error("new voices failed:", e?.message || e);
    res.status(500).json({ error: "Couldn't load suggestions. Try again." });
  }
});

// ---------- Muted words (My Feed, slice 2) ----------
// The list lives here so it follows the reader across devices; the matching
// itself is done on the device against headline + excerpt, whole words only.
// Adding a word makes sure My Feed exists, since mutes only apply to items
// that arrive through it.
const MUTE_CAP = 50;
function cleanMuteWord(raw) {
  const w = String(raw ?? "").replace(/[\u0000-\u001f\u007f<>]/g, "").replace(/\s+/g, " ").trim().toLowerCase().slice(0, 40);
  return w.length >= 2 ? w : null;
}
async function mutesFor(userId) {
  return (await dbAll(`SELECT word FROM user_mutes WHERE user_id = ? ORDER BY id ASC`, [userId])).map((r) => r.word);
}
const SERVER_DEFAULT_MUTES = ["yglesias"]; // keep in step with DEFAULT_MUTES in source.js
async function defaultsOffFor(userId) {
  return (await dbAll(`SELECT word FROM user_mute_defaults_off WHERE user_id = ? ORDER BY word ASC`, [userId])).map((r) => r.word);
}
app.get("/api/my/mutes", async (req, res) => {
  const user = await getCurrentUser(req);
  if (!user) return res.status(401).json({ error: "not signed in" });
  res.json({ words: await mutesFor(user.id), defaults_off: await defaultsOffFor(user.id) });
});
app.post("/api/my/mutes/default-off", async (req, res) => {
  const user = await getCurrentUser(req);
  if (!user) return res.status(401).json({ error: "not signed in" });
  const w = cleanMuteWord(req.body?.word);
  if (!w || !SERVER_DEFAULT_MUTES.includes(w)) return res.status(400).json({ error: "That isn't a default mute." });
  await dbRun(`INSERT OR IGNORE INTO user_mute_defaults_off (user_id, word) VALUES (?, ?)`, [user.id, w]);
  res.json({ defaults_off: await defaultsOffFor(user.id) });
});
app.delete("/api/my/mutes/default-off", async (req, res) => {
  const user = await getCurrentUser(req);
  if (!user) return res.status(401).json({ error: "not signed in" });
  const w = cleanMuteWord(req.query.word);
  if (w) await dbRun(`DELETE FROM user_mute_defaults_off WHERE user_id = ? AND word = ?`, [user.id, w]);
  res.json({ defaults_off: await defaultsOffFor(user.id) });
});
app.post("/api/my/mutes", async (req, res) => {
  const user = await getCurrentUser(req);
  if (!user) return res.status(401).json({ error: "not signed in" });
  const raw = Array.isArray(req.body?.words) ? req.body.words : [req.body?.word];
  const words = [...new Set(raw.map(cleanMuteWord).filter(Boolean))];
  if (words.length === 0) return res.status(400).json({ error: "Type a word or two letters or more to mute." });
  try {
    const mix = await ensureMyFeed(user);
    const have = await mutesFor(user.id);
    const fresh = words.filter((w) => !have.includes(w));
    if (have.length + fresh.length > MUTE_CAP) return res.status(400).json({ error: `You can mute up to ${MUTE_CAP} words.` });
    for (const w of fresh) await dbRun(`INSERT OR IGNORE INTO user_mutes (user_id, word) VALUES (?, ?)`, [user.id, w]);
    res.json({ words: await mutesFor(user.id), slug: mix.slug });
  } catch (e) {
    console.error("add mute failed:", e?.message || e);
    res.status(500).json({ error: "Couldn't save that. Try again." });
  }
});
app.delete("/api/my/mutes", async (req, res) => {
  const user = await getCurrentUser(req);
  if (!user) return res.status(401).json({ error: "not signed in" });
  const w = cleanMuteWord(req.query.word);
  if (w) await dbRun(`DELETE FROM user_mutes WHERE user_id = ? AND word = ?`, [user.id, w]);
  res.json({ words: await mutesFor(user.id) });
});

// ---------- Quick add/remove: "which of my RSS Packs is this source in?" ----------
// Powers the "Add to an RSS Pack" picker that opens straight off a post (card or
// reader pane) — a reader shouldn't have to leave what they're reading and
// find the full Create/Edit flow just to say "yes, this outlet belongs in my
// Politics RSS Pack." Official (auto-syncing) RSS Packs are excluded — they have no
// stored feed_mix_sources rows to toggle, they mirror the live Wire.
app.get("/api/my/mixes/for-source", async (req, res) => {
  const user = await getCurrentUser(req);
  if (!user) return res.status(401).json({ error: "not signed in" });

  const outlet = req.query.outlet ? String(req.query.outlet).trim() : null;
  const customSourceId = req.query.custom_source_id ? Number(req.query.custom_source_id) : null;
  if (!outlet && !customSourceId) return res.status(400).json({ error: "outlet or custom_source_id is required" });

  const mixes = await dbAll(
    `SELECT id, slug, name FROM feed_mixes WHERE creator_user_id = ? AND is_official = 0 ORDER BY created_at DESC`,
    [user.id]
  );
  const result = [];
  for (const m of mixes) {
    const match = outlet
      ? await dbGet(`SELECT 1 FROM feed_mix_sources WHERE mix_id = ? AND source_type = 'admin_outlet' AND outlet = ?`, [m.id, outlet])
      : await dbGet(`SELECT 1 FROM feed_mix_sources WHERE mix_id = ? AND source_type = 'custom' AND custom_source_id = ?`, [m.id, customSourceId]);
    result.push({ slug: m.slug, name: m.name, has_source: !!match });
  }
  res.json(result);
});

app.post("/api/my/mixes/:slug/toggle-source", async (req, res) => {
  const user = await getCurrentUser(req);
  if (!user) return res.status(401).json({ error: "not signed in" });

  const mix = await dbGet(`SELECT * FROM feed_mixes WHERE slug = ?`, [req.params.slug]);
  if (!mix) return res.status(404).json({ error: "mix not found" });
  if (mix.creator_user_id !== user.id) return res.status(403).json({ error: "not your mix" });
  if (mix.is_official) return res.status(400).json({ error: "this RSS Pack auto-syncs to the live Wire and can't be edited directly" });

  const sourceType = req.body?.source_type === "custom" ? "custom" : "admin_outlet";
  let outlet = null, customSourceId = null;
  if (sourceType === "admin_outlet") {
    outlet = String(req.body?.outlet || "").trim();
    if (!outlet) return res.status(400).json({ error: "outlet is required" });
    const exists = await dbGet(`SELECT id FROM feeds WHERE outlet = ? AND submission_status = 'approved'`, [outlet]);
    if (!exists) return res.status(400).json({ error: `Unknown source: ${outlet}` });
  } else {
    customSourceId = Number(req.body?.custom_source_id);
    if (!customSourceId) return res.status(400).json({ error: "custom_source_id is required" });
    const owned = await dbGet(`SELECT id FROM user_custom_sources WHERE id = ? AND user_id = ?`, [customSourceId, user.id]);
    if (!owned) return res.status(400).json({ error: "you can only add your own custom sources to an RSS Pack" });
  }

  const existing = outlet
    ? await dbGet(`SELECT id FROM feed_mix_sources WHERE mix_id = ? AND source_type = 'admin_outlet' AND outlet = ?`, [mix.id, outlet])
    : await dbGet(`SELECT id FROM feed_mix_sources WHERE mix_id = ? AND source_type = 'custom' AND custom_source_id = ?`, [mix.id, customSourceId]);

  if (existing) {
    const countRow = await dbGet(`SELECT COUNT(*) AS n FROM feed_mix_sources WHERE mix_id = ?`, [mix.id]);
    if (countRow.n <= 1) {
      return res.status(400).json({ error: "an RSS Pack needs at least one source — delete the whole RSS Pack instead if you want to remove its last one" });
    }
    await dbRun(`DELETE FROM feed_mix_sources WHERE id = ?`, [existing.id]);
    await dbRun(`UPDATE feed_mixes SET updated_at = datetime('now') WHERE id = ?`, [mix.id]);
    return res.json({ added: false });
  }

  const countRow = await dbGet(`SELECT COUNT(*) AS n FROM feed_mix_sources WHERE mix_id = ?`, [mix.id]);
  if (countRow.n >= capFor(mix)) return res.status(400).json({ error: `mixes are capped at ${capFor(mix)} sources` });
  await dbRun(
    `INSERT INTO feed_mix_sources (mix_id, source_type, outlet, custom_source_id, sort_order) VALUES (?, ?, ?, ?, ?)`,
    [mix.id, sourceType, outlet, customSourceId, countRow.n]
  );
  await dbRun(`UPDATE feed_mixes SET updated_at = datetime('now') WHERE id = ?`, [mix.id]);
  res.json({ added: true });
});

// ---------- Save / Reading List (SOURCE!) ----------
// A lightweight personal bookmark tray, distinct from RSS Packs: an RSS Pack is a
// collection of SOURCES; a save is a single ITEM. Snapshot-based (see the
// table comment above) — once saved, an item survives even after its
// source dispatch ages out of the wire or the underlying feed changes.
const SAVE_CAP = 500; // generous personal-tray cap, not an RSS Pack-style curation limit

// OPML export ("leave anytime"): the reader's own RSS Packs as folders, plus
// all of their custom sources, as standard OPML any other RSS reader imports.
// Feeds and Packs only — Saves aren't feeds, so they're not part of OPML.
// Auth is cookie OR Bearer (same as every /api/my route), so the native app
// can fetch it with its stored token.
app.get("/api/my/export.opml", async (req, res) => {
  try {
    const user = await getCurrentUser(req);
    if (!user) return res.status(401).json({ error: "not signed in" });

    const feedUrlFor = (r) =>
      r.feed_url || (r.youtube_channel_id ? `https://www.youtube.com/feeds/videos.xml?channel_id=${r.youtube_channel_id}` : null);
    const feedLine = (name, url) =>
      `      <outline type="rss" text="${escapeXml(name)}" title="${escapeXml(name)}" xmlUrl="${escapeXml(url)}"/>`;

    const mixes = await dbAll(
      `SELECT id, name FROM feed_mixes WHERE creator_user_id = ? AND COALESCE(auto_sync, 0) = 0 AND COALESCE(is_my_feed, 0) = 0 ORDER BY created_at ASC, id ASC`,
      [user.id]
    );
    const folders = [];
    let skipped = 0;
    for (const mix of mixes) {
      const rows = await dbAll(
        `SELECT fms.source_type, fms.outlet, f.feed_url, f.youtube_channel_id,
                ucs.name AS custom_name, ucs.feed_url AS custom_feed_url
         FROM feed_mix_sources fms
         LEFT JOIN feeds f ON fms.source_type = 'admin_outlet' AND f.outlet = fms.outlet
         LEFT JOIN user_custom_sources ucs ON fms.source_type = 'custom' AND ucs.id = fms.custom_source_id
         WHERE fms.mix_id = ? ORDER BY fms.sort_order ASC, fms.id ASC`,
        [mix.id]
      );
      const seen = new Set();
      const lines = [];
      for (const r of rows) {
        const name = r.source_type === "custom" ? r.custom_name : r.outlet;
        const url = r.source_type === "custom" ? r.custom_feed_url : feedUrlFor(r);
        if (!name || !url) { skipped++; continue; } // e.g. Bluesky-only sources have no feed URL
        if (seen.has(url)) continue;
        seen.add(url);
        lines.push(feedLine(name, url));
      }
      if (lines.length) folders.push(`    <outline text="${escapeXml(mix.name)}" title="${escapeXml(mix.name)}">\n${lines.join("\n")}\n    </outline>`);
    }

    const customs = await dbAll(
      `SELECT name, feed_url FROM user_custom_sources WHERE user_id = ? ORDER BY name ASC`,
      [user.id]
    );
    if (customs.length) {
      folders.push(`    <outline text="My custom sources" title="My custom sources">\n${customs.map((c) => feedLine(c.name, c.feed_url)).join("\n")}\n    </outline>`);
    }

    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<opml version="2.0">
  <head>
    <title>SOURCE! — my feeds</title>
    <dateCreated>${new Date().toUTCString()}</dateCreated>
  </head>
  <body>
${folders.join("\n")}
  </body>
</opml>
`;
    res.setHeader("Content-Type", "text/x-opml; charset=utf-8");
    res.setHeader("Content-Disposition", 'attachment; filename="source-feeds.opml"');
    res.send(xml);
  } catch (err) {
    console.error("OPML export failed:", err.message);
    res.status(500).json({ error: "Couldn't build your export" });
  }
});

app.get("/api/my/saves", async (req, res) => {
  const user = await getCurrentUser(req);
  if (!user) return res.status(401).json({ error: "not signed in" });
  const rows = await dbAll(
    `SELECT id, link, title, excerpt, image_url, outlet, published_at, saved_at
     FROM user_saves WHERE user_id = ? ORDER BY saved_at DESC`,
    [user.id]
  );
  res.json(rows);
});

app.post("/api/my/saves", async (req, res) => {
  const user = await getCurrentUser(req);
  if (!user) return res.status(401).json({ error: "not signed in" });

  const link = String(req.body?.link || "").trim();
  const title = String(req.body?.title || "").trim();
  if (!link || !/^https?:\/\//i.test(link)) return res.status(400).json({ error: "a valid link is required" });
  if (!title) return res.status(400).json({ error: "a title is required" });

  const countRow = await dbGet(`SELECT COUNT(*) AS n FROM user_saves WHERE user_id = ?`, [user.id]);
  if (countRow.n >= SAVE_CAP) return res.status(400).json({ error: `saves are capped at ${SAVE_CAP} — remove some old ones to add more` });

  const excerpt = req.body?.excerpt ? String(req.body.excerpt).slice(0, 500) : null;
  const imageUrl = req.body?.image_url ? String(req.body.image_url).slice(0, 1000) : null;
  const outlet = req.body?.outlet ? String(req.body.outlet).slice(0, 200) : null;
  const publishedAt = req.body?.published_at ? String(req.body.published_at).slice(0, 100) : null;

  // INSERT OR IGNORE: saving something already saved (same link) is a no-op,
  // not an error — a reader tapping Save twice shouldn't see a failure.
  const result = await dbRun(
    `INSERT OR IGNORE INTO user_saves (user_id, link, title, excerpt, image_url, outlet, published_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [user.id, link, title, excerpt, imageUrl, outlet, publishedAt]
  );
  res.json({ ok: true, already_saved: !result.changes });
});

app.delete("/api/my/saves/:id", async (req, res) => {
  const user = await getCurrentUser(req);
  if (!user) return res.status(401).json({ error: "not signed in" });
  const result = await dbRun(`DELETE FROM user_saves WHERE id = ? AND user_id = ?`, [req.params.id, user.id]);
  if (!result.changes) return res.status(404).json({ error: "save not found" });
  res.json({ ok: true });
});

// Public/private toggle for the reader's whole save list (v1 shares the
// WHOLE list, not a per-item selection — matches the RSS Pack is_public
// pattern). Generates a share_slug the first time a reader goes public;
// the slug is kept (not regenerated) on later toggles, so a link someone
// already has doesn't quietly break if the owner flips private -> public
// again later.
app.post("/api/my/saves/visibility", async (req, res) => {
  const user = await getCurrentUser(req);
  if (!user) return res.status(401).json({ error: "not signed in" });
  const isPublic = !!req.body?.is_public;

  const existing = await dbGet(`SELECT share_slug FROM user_save_lists WHERE user_id = ?`, [user.id]);
  const shareSlug = existing?.share_slug || newToken(4);

  await dbRun(
    `INSERT INTO user_save_lists (user_id, is_public, share_slug, updated_at) VALUES (?, ?, ?, datetime('now'))
     ON CONFLICT(user_id) DO UPDATE SET is_public = excluded.is_public, updated_at = excluded.updated_at`,
    [user.id, isPublic ? 1 : 0, shareSlug]
  );
  res.json({ ok: true, is_public: isPublic, share_slug: shareSlug });
});

app.get("/api/my/saves/visibility", async (req, res) => {
  const user = await getCurrentUser(req);
  if (!user) return res.status(401).json({ error: "not signed in" });
  const row = await dbGet(`SELECT is_public, share_slug FROM user_save_lists WHERE user_id = ?`, [user.id]);
  if (!row) return res.json({ is_public: false, share_slug: null });
  res.json({ is_public: !!row.is_public, share_slug: row.share_slug });
});

// Public, read-only view of someone else's shared save list. 404s (not 403)
// on an unknown or private slug — same "don't confirm existence of a
// private thing" posture used nowhere else explicitly in this codebase but
// worth doing right for a personal reading list.
app.get("/api/saves/:shareSlug", async (req, res) => {
  const list = await dbGet(
    `SELECT user_id FROM user_save_lists WHERE share_slug = ? AND is_public = 1`,
    [req.params.shareSlug]
  );
  if (!list) return res.status(404).json({ error: "not found" });
  const rows = await dbAll(
    `SELECT link, title, excerpt, image_url, outlet, published_at, saved_at
     FROM user_saves WHERE user_id = ? ORDER BY saved_at DESC`,
    [list.user_id]
  );
  res.json({ items: rows });
});

// ---------- RSS Packs: Topics taxonomy ----------
// Topics are a real curated list (approved by an admin), not free-text tags.
// Readers can propose new ones; a proposal is 'pending' until approved —
// same visibility rule as everywhere else in this codebase: not selectable
// when creating/editing a Mix, and not shown in the public browse list,
// until approved.
app.get("/api/topics", async (req, res) => {
  // Follower-count ranking: sum of clone_count across every public RSS Pack
  // carrying the topic, not "how many RSS Packs used this label" — a tag gets
  // big because people are actually following things tagged with it, not
  // because a few RSS Packs happened to get labeled that way. Same "no
  // algorithm you can't see" spirit as everything else: one visible,
  // eyeball-able number, no hidden weighting.
  // Optional ?category= filter — powers the branch/leaf picker (News/Fun/
  // Work tiles each just ask for their own category's leaves), but the
  // param is optional so the existing tag-cloud/browse callers that want
  // everything keep working unchanged.
  const category = req.query.category ? String(req.query.category).trim().toLowerCase() : null;
  const params = [];
  let where = `t.status = 'approved'`;
  if (category) {
    where += ` AND t.category = ?`;
    params.push(category);
  }
  const rows = await dbAll(
    `SELECT t.id, t.name, t.slug, t.category, COALESCE(SUM(fm.clone_count), 0) AS followers
     FROM topics t
     LEFT JOIN feed_mix_topics fmt ON fmt.topic_id = t.id
     LEFT JOIN feed_mixes fm ON fm.id = fmt.mix_id AND fm.is_public = 1 AND fm.admin_hidden = 0
     WHERE ${where}
     GROUP BY t.id
     ORDER BY followers DESC, t.name ASC`,
    params
  );
  res.json(rows);
});

app.post("/api/topics", async (req, res) => {
  const user = await getCurrentUser(req);
  if (!user) return res.status(401).json({ error: "not signed in" });

  const name = String(req.body?.name || "").trim().slice(0, 60);
  if (!name) return res.status(400).json({ error: "name is required" });

  const category = String(req.body?.category || "").trim().toLowerCase();
  if (!TOPIC_CATEGORIES.has(category)) {
    return res.status(400).json({ error: `category must be one of: ${Array.from(TOPIC_CATEGORIES).join(", ")}` });
  }

  const slug = slugify(name);
  const existing = await dbGet(`SELECT id, status FROM topics WHERE slug = ?`, [slug]);
  if (existing) {
    return res.status(409).json({ error: existing.status === "approved" ? "That topic already exists." : "That topic has already been suggested." });
  }

  await dbRun(
    `INSERT INTO topics (name, slug, status, category, suggested_by_user_id) VALUES (?, ?, 'pending', ?, ?)`,
    [name, slug, category, user.id]
  );
  res.json({ ok: true, slug, status: "pending", category });
});

app.get("/api/admin/pending-topics", requireAdmin, async (req, res) => {
  const rows = await dbAll(
    `SELECT t.id, t.name, t.slug, t.category, t.created_at, u.email AS suggested_by
     FROM topics t LEFT JOIN users u ON u.id = t.suggested_by_user_id
     WHERE t.status = 'pending' ORDER BY t.created_at ASC`
  );
  res.json(rows);
});

app.post("/api/admin/topics/:id/approve", requireAdmin, async (req, res) => {
  await dbRun(`UPDATE topics SET status = 'approved' WHERE id = ?`, [req.params.id]);
  res.json({ ok: true });
});

app.delete("/api/admin/topics/:id", requireAdmin, async (req, res) => {
  await dbRun(`DELETE FROM feed_mix_topics WHERE topic_id = ?`, [req.params.id]);
  await dbRun(`DELETE FROM topics WHERE id = ?`, [req.params.id]);
  res.json({ ok: true });
});

// Directory: browse public mixes, filtered by topic slug or free-text
// location, ranked by clone count (cheap "eventually ranked" proxy per the
// locked scoping doc — no new tracking infra, just COUNT() at query time),
// tie-broken by most recent.
app.get("/api/mixes", async (req, res) => {
  const { topic, location } = req.query;
  // include_official=1 lets the Browse store list SOURCE!'s own official Packs
  // (Headlines, Public Media...) beside everything else. Default stays as before.
  const includeOfficial = String(req.query.include_official || "") === "1";
  const conditions = [`fm.is_public = 1`, `fm.admin_hidden = 0`];
  if (!includeOfficial) conditions.push(`fm.is_official = 0`);
  const params = [];

  if (topic) {
    conditions.push(`EXISTS (SELECT 1 FROM feed_mix_topics fmt JOIN topics t ON t.id = fmt.topic_id WHERE fmt.mix_id = fm.id AND t.slug = ?)`);
    params.push(String(topic));
  }
  if (location) {
    conditions.push(`fm.location_label LIKE ?`);
    params.push(`%${String(location).trim()}%`);
  }

  const rows = await dbAll(
    `SELECT fm.id, fm.slug, fm.name, fm.description, fm.location_label, fm.created_at, fm.clone_count, fm.featured, fm.creator_user_id, fm.byline, fm.is_official, fm.is_public
     FROM feed_mixes fm
     WHERE ${conditions.join(" AND ")}
     ORDER BY fm.featured DESC, fm.featured_order ASC, fm.clone_count DESC, fm.created_at DESC
     LIMIT 60`,
    params
  );
  // Topics are attached per-row after the fact (a mix can carry several) —
  // one extra query per result page rather than a join that would
  // duplicate rows per topic. 60-row cap keeps this cheap. Source preview
  // (first few outlet/custom-source names + a total count) is attached
  // the same way, so a directory/picker UI can show what's actually
  // INSIDE a Pack — not just its name — without a second round-trip per
  // Pack the reader taps on.
  for (const row of rows) {
    row.featured = !!row.featured;
    row.topics = await dbAll(
      `SELECT t.name, t.slug, t.category FROM feed_mix_topics fmt JOIN topics t ON t.id = fmt.topic_id WHERE fmt.mix_id = ?`,
      [row.id]
    );
    const sourceRows = await dbAll(
      `SELECT fms.source_type, fms.outlet, ucs.name AS custom_name
       FROM feed_mix_sources fms
       LEFT JOIN user_custom_sources ucs ON ucs.id = fms.custom_source_id
       WHERE fms.mix_id = ?
       ORDER BY fms.sort_order ASC`,
      [row.id]
    );
    row.source_count = sourceRows.length;
    row.source_preview = sourceRows
      .slice(0, 4)
      .map((s) => (s.source_type === "admin_outlet" ? s.outlet : s.custom_name))
      .filter(Boolean);
    // Who made it, for the store's "Lists readers share" shelf: "SOURCE!" for house
    // Packs, the reader's chosen byline, or null (anonymous). Never an email or id.
    row.by = packCurator(row);
    row.official = !!row.is_official;
    row.description = row.description || "";
    delete row.id; // internal-only, not part of the public response shape
    delete row.creator_user_id;
    delete row.byline;
    delete row.is_official;
    delete row.is_public;
  }
  res.json(rows);
});

// ---------- Admin: RSS Pack curation + moderation ----------
// Lets an admin build genuinely curated "official" Packs — distinct from
// the one auto-syncing flagship (Headlines: Best in the World, which
// alone mirrors the live Wire) — and moderate reader-created public
// Packs (hide without deleting, or delete outright as a real takedown).
// Reuses the exact same feed_mixes/feed_mix_sources/feed_mix_topics
// tables and resolveMixSources() query path every other Pack already
// uses — no new content-fetching mechanism, this is a curation/
// moderation surface over existing infra.

// Pack Builder: in-memory, slug-keyed health-check cache. A "Check" click
// live-fetches every admin_outlet source's feed_url (reusing the same
// fetch+parse path as custom-source validation) and stores a snapshot here
// — not persisted to the DB, just enough to show live status + feed a
// "Suggest order" pass without re-checking every source on every page load.
const officialPackHealthCache = new Map(); // slug -> { checkedAt, results: [{outlet, ok, itemCount, error}] }

app.get("/api/admin/mixes/official", requireAdmin, async (req, res) => {
  const rows = await dbAll(
    `SELECT id, slug, name, description, location_label, auto_sync, clone_count, official_order, created_at
     FROM feed_mixes WHERE is_official = 1
     ORDER BY auto_sync DESC, (official_order IS NULL) ASC, official_order ASC, created_at ASC`
  );
  for (const row of rows) {
    row.source_count = row.auto_sync
      ? null
      : (await dbGet(`SELECT COUNT(*) AS n FROM feed_mix_sources WHERE mix_id = ?`, [row.id])).n;
    row.topics = await dbAll(
      `SELECT t.id, t.name, t.slug FROM feed_mix_topics fmt JOIN topics t ON t.id = fmt.topic_id WHERE fmt.mix_id = ?`,
      [row.id]
    );
    if (!row.auto_sync) {
      row.sources = (await dbAll(
        `SELECT outlet FROM feed_mix_sources WHERE mix_id = ? AND source_type = 'admin_outlet' ORDER BY sort_order ASC`,
        [row.id]
      )).map((r) => r.outlet);
    }
    row.auto_sync = !!row.auto_sync;
    row.health = officialPackHealthCache.get(row.slug) || null;
  }
  res.json(rows);
});

// Live health check for every admin_outlet source in a Pack — fetches each
// one's feed_url and confirms it actually parses to at least one item
// (same bar as every other feed-validation path in this codebase). Results
// are cached in-memory by Pack slug, not persisted; re-running overwrites
// the previous snapshot. A source with no feed_url (Bluesky/YouTube-only)
// is reported as "not applicable" rather than a failure.
app.post("/api/admin/mixes/:slug/check", requireAdmin, async (req, res) => {
  const mix = await dbGet(`SELECT * FROM feed_mixes WHERE slug = ?`, [req.params.slug]);
  if (!mix) return res.status(404).json({ error: "Pack not found" });
  if (mix.auto_sync) return res.status(400).json({ error: "the auto-syncing flagship always mirrors the live Wire, nothing to check" });

  const sourceRows = await dbAll(
    `SELECT fms.outlet, f.feed_url FROM feed_mix_sources fms
     LEFT JOIN feeds f ON f.outlet = fms.outlet
     WHERE fms.mix_id = ? AND fms.source_type = 'admin_outlet' ORDER BY fms.sort_order ASC`,
    [mix.id]
  );

  const results = [];
  for (const s of sourceRows) {
    if (!s.feed_url) {
      results.push({ outlet: s.outlet, ok: null, itemCount: null, error: "no RSS feed on this outlet (Bluesky/YouTube-only)" });
      continue;
    }
    try {
      const items = await fetchCustomSourceItems(s.feed_url);
      results.push({ outlet: s.outlet, ok: items.length > 0, itemCount: items.length, error: items.length > 0 ? null : "feed parsed but returned zero items" });
    } catch (err) {
      results.push({ outlet: s.outlet, ok: false, itemCount: 0, error: err.message });
    }
  }

  const snapshot = { checkedAt: new Date().toISOString(), results };
  officialPackHealthCache.set(mix.slug, snapshot);
  res.json(snapshot);
});

// Quick-add: the fast path for "check and add" — a single outlet name +
// feed URL. If the outlet already exists in the registry, just appends it
// to this Pack. If it's brand new, live-validates the feed (fetch + parse,
// same bar as every other feed path) BEFORE inserting anything, so a typo
// can't land in the shared `feeds` registry. Distinct from the full
// create/edit form (submitPack()), which stays available for anything more
// than "one outlet, right now."
app.post("/api/admin/mixes/:slug/quick-add", requireAdmin, async (req, res) => {
  const mix = await dbGet(`SELECT * FROM feed_mixes WHERE slug = ?`, [req.params.slug]);
  if (!mix) return res.status(404).json({ error: "Pack not found" });
  if (mix.auto_sync) return res.status(400).json({ error: "the auto-syncing flagship has no editable source list" });

  const outlet = String(req.body?.outlet || "").trim();
  const feedUrl = String(req.body?.feed_url || "").trim();
  if (!outlet) return res.status(400).json({ error: "outlet name is required" });

  const currentCount = (await dbGet(`SELECT COUNT(*) AS n FROM feed_mix_sources WHERE mix_id = ?`, [mix.id])).n;
  if (currentCount >= MIX_SOURCE_CAP) return res.status(400).json({ error: `Packs are capped at ${MIX_SOURCE_CAP} sources` });

  const already = await dbGet(`SELECT id FROM feed_mix_sources WHERE mix_id = ? AND outlet = ?`, [mix.id, outlet]);
  if (already) return res.status(409).json({ error: `${outlet} is already in this Pack` });

  let existingFeed = await dbGet(`SELECT id, feed_url FROM feeds WHERE outlet = ? AND submission_status = 'approved'`, [outlet]);
  let checkResult = null;

  if (!existingFeed) {
    if (!feedUrl) return res.status(400).json({ error: `"${outlet}" isn't in the registry yet — include a feed URL to add it` });
    try {
      const items = await fetchCustomSourceItems(feedUrl);
      if (items.length === 0) return res.status(400).json({ error: "that URL parsed but returned zero items — not a real feed" });
      checkResult = { ok: true, itemCount: items.length };
    } catch (err) {
      return res.status(400).json({ error: `couldn't validate that feed: ${err.message}` });
    }
    const info = await dbRun(
      `INSERT INTO feeds (outlet, default_author, feed_url, tip_url, subscribe_url, fallback_beat, beat_keywords, items_per_feed, bluesky_handle, feed_type, youtube_channel_id, submission_status)
       VALUES (?, '', ?, '', '', 'Indie Media', '{}', 3, '', 'outlet', NULL, 'approved')`,
      [outlet, feedUrl]
    );
    existingFeed = { id: info.lastInsertRowid, feed_url: feedUrl };
  }

  const nextOrder = currentCount; // append at the end
  await dbRun(
    `INSERT INTO feed_mix_sources (mix_id, source_type, outlet, custom_source_id, sort_order) VALUES (?, 'admin_outlet', ?, NULL, ?)`,
    [mix.id, outlet, nextOrder]
  );

  // fold the quick-add's own validation into the Pack's health snapshot so
  // the row shows green immediately without a separate re-check click
  const existingSnapshot = officialPackHealthCache.get(mix.slug);
  if (existingSnapshot && checkResult) {
    existingSnapshot.results.push({ outlet, ok: checkResult.ok, itemCount: checkResult.itemCount, error: null });
  }

  res.json({ ok: true, outlet, newlyCreated: !!checkResult, checked: checkResult });
});

// Manual placement among a reader's own official shelf (up/down, mirrors
// the existing featured-move pattern for Top RSS Packs). Any official Pack
// missing an official_order value gets normalized to its current display
// position first, so a first-ever move doesn't jump unpredictably.
app.post("/api/admin/mixes/:slug/official-move", requireAdmin, async (req, res) => {
  const direction = req.body?.direction;
  if (direction !== "up" && direction !== "down") return res.status(400).json({ error: "direction must be 'up' or 'down'" });

  const mix = await dbGet(`SELECT * FROM feed_mixes WHERE slug = ?`, [req.params.slug]);
  if (!mix || !mix.is_official || mix.auto_sync) return res.status(404).json({ error: "Pack not found" });

  const siblings = await dbAll(
    `SELECT id, slug, official_order FROM feed_mixes WHERE is_official = 1 AND auto_sync = 0
     ORDER BY (official_order IS NULL) ASC, official_order ASC, created_at ASC`
  );
  for (let i = 0; i < siblings.length; i++) {
    if (siblings[i].official_order === null) await dbRun(`UPDATE feed_mixes SET official_order = ? WHERE id = ?`, [i, siblings[i].id]);
    siblings[i].official_order = i;
  }
  const idx = siblings.findIndex((s) => s.id === mix.id);
  const swapIdx = direction === "up" ? idx - 1 : idx + 1;
  if (idx === -1 || swapIdx < 0 || swapIdx >= siblings.length) return res.json({ ok: true }); // already at the edge, no-op

  await dbRun(`UPDATE feed_mixes SET official_order = ? WHERE id = ?`, [siblings[swapIdx].official_order, siblings[idx].id]);
  await dbRun(`UPDATE feed_mixes SET official_order = ? WHERE id = ?`, [siblings[idx].official_order, siblings[swapIdx].id]);
  res.json({ ok: true });
});

// "Suggest order" — a cheap, transparent heuristic, not a hidden ranking:
// sorts official (non-auto_sync) Packs by their last health check's healthy
// fraction first (a Pack with broken feeds sinks), then by clone_count
// (the same follower-count signal already used for topic/Top-RSS-Packs
// ranking elsewhere). A Pack with no check on record yet is treated as
// fully healthy so it isn't penalized for simply not being checked. This
// only writes official_order when the admin explicitly asks for it here —
// never runs automatically, and Jason can still hand-reorder afterward via
// official-move.
app.post("/api/admin/mixes/suggest-order", requireAdmin, async (req, res) => {
  const rows = await dbAll(`SELECT id, slug, name, clone_count FROM feed_mixes WHERE is_official = 1 AND auto_sync = 0`);
  const scored = rows.map((r) => {
    const health = officialPackHealthCache.get(r.slug);
    const healthyFraction = health && health.results.length
      ? health.results.filter((x) => x.ok !== false).length / health.results.length
      : 1;
    const score = healthyFraction * 1000 + Math.log(r.clone_count + 1) * 10;
    return { ...r, healthyFraction, score };
  }).sort((a, b) => b.score - a.score);

  for (let i = 0; i < scored.length; i++) {
    await dbRun(`UPDATE feed_mixes SET official_order = ? WHERE id = ?`, [i, scored[i].id]);
  }
  res.json({ ok: true, order: scored.map((s) => ({ slug: s.slug, name: s.name, healthyFraction: s.healthyFraction, clone_count: s.clone_count })) });
});

// Official Packs are curated from the shared outlet/individual registry
// only — no reader's private custom RSS sources, since an official Pack
// has no real "owner" who could vouch for a custom feed's validity.
async function validateAdminOutletSources(rawSources) {
  const validated = [];
  for (const s of rawSources || []) {
    const outlet = String((s && s.outlet) || s || "").trim();
    if (!outlet) continue;
    const exists = await dbGet(`SELECT id FROM feeds WHERE outlet = ? AND submission_status = 'approved'`, [outlet]);
    if (!exists) return { error: `Unknown source: ${outlet}` };
    validated.push(outlet);
  }
  return { validated };
}

app.post("/api/admin/mixes", requireAdmin, async (req, res) => {
  const name = String(req.body?.name || "").trim().slice(0, 100);
  if (!name) return res.status(400).json({ error: "name is required" });

  const rawSources = Array.isArray(req.body?.sources) ? req.body.sources : [];
  if (rawSources.length === 0) return res.status(400).json({ error: "a Pack needs at least one source" });
  if (rawSources.length > MIX_SOURCE_CAP) return res.status(400).json({ error: `Packs are capped at ${MIX_SOURCE_CAP} sources` });
  const { validated, error } = await validateAdminOutletSources(rawSources);
  if (error) return res.status(400).json({ error });

  const rawTopicIds = Array.isArray(req.body?.topic_ids) ? req.body.topic_ids.map(Number).filter(Boolean) : [];
  if (rawTopicIds.length > MIX_TOPIC_CAP) return res.status(400).json({ error: `Packs are capped at ${MIX_TOPIC_CAP} topics` });
  const topicIds = await validateTopicIds(rawTopicIds);
  if (topicIds === null) return res.status(400).json({ error: "Unknown or unapproved topic" });

  const locationLabel = req.body?.location_label ? String(req.body.location_label).trim().slice(0, 100) : null;

  const slug = await generateUniqueMixSlug(name);
  // creator_user_id = 0 is the same "system" sentinel already used for the
  // auto-syncing flagship — no FK constraint on this column, real
  // users.id starts at 1, so 0 never collides with a real reader.
  const info = await dbRun(
    `INSERT INTO feed_mixes (slug, name, creator_user_id, location_label, is_public, is_official, auto_sync, description)
     VALUES (?, ?, 0, ?, 1, 1, 0, ?)`,
    [slug, name, locationLabel, cleanPackDescription(req.body?.description) || null]
  );
  for (let i = 0; i < validated.length; i++) {
    await dbRun(
      `INSERT INTO feed_mix_sources (mix_id, source_type, outlet, custom_source_id, sort_order) VALUES (?, 'admin_outlet', ?, NULL, ?)`,
      [info.lastInsertRowid, validated[i], i]
    );
  }
  for (const tid of topicIds) {
    await dbRun(`INSERT OR IGNORE INTO feed_mix_topics (mix_id, topic_id) VALUES (?, ?)`, [info.lastInsertRowid, tid]);
  }
  res.json({ ok: true, slug, name });
});

app.put("/api/admin/mixes/:slug", requireAdmin, async (req, res) => {
  const mix = await dbGet(`SELECT * FROM feed_mixes WHERE slug = ?`, [req.params.slug]);
  if (!mix) return res.status(404).json({ error: "Pack not found" });
  if (!mix.is_official) return res.status(400).json({ error: "not an official Pack" });
  if (req.body?.description !== undefined) {
    await dbRun(`UPDATE feed_mixes SET description = ? WHERE id = ?`, [cleanPackDescription(req.body.description) || null, mix.id]);
  }
  if (mix.auto_sync) {
    if (req.body?.description !== undefined && Object.keys(req.body).length === 1) return res.json({ ok: true });
    return res.status(400).json({ error: "this Pack auto-syncs to the live Wire and has no editable source list" });
  }

  const name = req.body?.name !== undefined ? String(req.body.name).trim().slice(0, 100) : mix.name;
  if (!name) return res.status(400).json({ error: "name is required" });
  const locationLabel = req.body?.location_label !== undefined
    ? (req.body.location_label ? String(req.body.location_label).trim().slice(0, 100) : null)
    : mix.location_label;

  await dbRun(
    `UPDATE feed_mixes SET name = ?, location_label = ?, updated_at = datetime('now') WHERE id = ?`,
    [name, locationLabel, mix.id]
  );

  if (Array.isArray(req.body?.sources)) {
    if (req.body.sources.length === 0) return res.status(400).json({ error: "a Pack needs at least one source" });
    if (req.body.sources.length > MIX_SOURCE_CAP) return res.status(400).json({ error: `Packs are capped at ${MIX_SOURCE_CAP} sources` });
    const { validated, error } = await validateAdminOutletSources(req.body.sources);
    if (error) return res.status(400).json({ error });
    await dbRun(`DELETE FROM feed_mix_sources WHERE mix_id = ?`, [mix.id]);
    for (let i = 0; i < validated.length; i++) {
      await dbRun(
        `INSERT INTO feed_mix_sources (mix_id, source_type, outlet, custom_source_id, sort_order) VALUES (?, 'admin_outlet', ?, NULL, ?)`,
        [mix.id, validated[i], i]
      );
    }
  }

  if (Array.isArray(req.body?.topic_ids)) {
    if (req.body.topic_ids.length > MIX_TOPIC_CAP) return res.status(400).json({ error: `Packs are capped at ${MIX_TOPIC_CAP} topics` });
    const topicIds = await validateTopicIds(req.body.topic_ids);
    if (topicIds === null) return res.status(400).json({ error: "Unknown or unapproved topic" });
    await dbRun(`DELETE FROM feed_mix_topics WHERE mix_id = ?`, [mix.id]);
    for (const tid of topicIds) {
      await dbRun(`INSERT OR IGNORE INTO feed_mix_topics (mix_id, topic_id) VALUES (?, ?)`, [mix.id, tid]);
    }
  }

  res.json({ ok: true, slug: mix.slug });
});

// Moderation delete — unlike the reader-facing DELETE /api/mixes/:slug
// (owner-only), this can remove ANY Pack (official or reader-made) as a
// real takedown action. The one thing it still refuses is the true
// auto-syncing flagship — "News" default and a lot of reader spray-bar
// state assume that slug always resolves to something.
app.delete("/api/admin/mixes/:slug", requireAdmin, async (req, res) => {
  const mix = await dbGet(`SELECT * FROM feed_mixes WHERE slug = ?`, [req.params.slug]);
  if (!mix) return res.status(404).json({ error: "Pack not found" });
  if (mix.auto_sync) return res.status(403).json({ error: "the auto-syncing flagship Pack can't be deleted" });

  await dbRun(`DELETE FROM feed_mix_sources WHERE mix_id = ?`, [mix.id]);
  await dbRun(`DELETE FROM feed_mix_topics WHERE mix_id = ?`, [mix.id]);
  await dbRun(`DELETE FROM user_spray_bar WHERE mix_slug = ?`, [mix.slug]);
  await dbRun(`DELETE FROM user_news_pref WHERE mix_slug = ?`, [mix.slug]);
  await dbRun(`DELETE FROM feed_mixes WHERE id = ?`, [mix.id]);
  res.json({ ok: true });
});

// Moderation browse: every public, non-official Pack, most recent first —
// a real browsable queue (not just newly-flagged ones), so an admin can
// proactively review anything a reader has made public. Optional ?q=
// substring-matches the Pack name.
app.get("/api/admin/mixes/public", requireAdmin, async (req, res) => {
  const q = req.query.q ? String(req.query.q).trim() : null;
  const conditions = [`fm.is_public = 1`, `fm.is_official = 0`];
  const params = [];
  if (q) { conditions.push(`fm.name LIKE ?`); params.push(`%${q}%`); }
  const rows = await dbAll(
    `SELECT fm.id, fm.slug, fm.name, fm.location_label, fm.clone_count, fm.admin_hidden, fm.featured, fm.featured_order, fm.created_at, u.email AS creator_email
     FROM feed_mixes fm LEFT JOIN users u ON u.id = fm.creator_user_id
     WHERE ${conditions.join(" AND ")}
     ORDER BY fm.featured DESC, fm.featured_order ASC, fm.created_at DESC
     LIMIT 200`,
    params
  );
  for (const row of rows) {
    row.source_count = (await dbGet(`SELECT COUNT(*) AS n FROM feed_mix_sources WHERE mix_id = ?`, [row.id])).n;
    row.admin_hidden = !!row.admin_hidden;
    row.featured = !!row.featured;
  }
  res.json(rows);
});

app.post("/api/admin/mixes/:slug/toggle-hidden", requireAdmin, async (req, res) => {
  const mix = await dbGet(`SELECT id, admin_hidden FROM feed_mixes WHERE slug = ?`, [req.params.slug]);
  if (!mix) return res.status(404).json({ error: "Pack not found" });
  const next = mix.admin_hidden ? 0 : 1;
  await dbRun(`UPDATE feed_mixes SET admin_hidden = ? WHERE id = ?`, [next, mix.id]);
  res.json({ ok: true, admin_hidden: !!next });
});

// Editorial curation of "Top RSS Packs" (the public directory of OTHER
// readers' Packs) — distinct from is_official, which pins a Pack to the
// front of a reader's OWN shelf. Turning featured ON assigns the next
// available featured_order (pushed to the end of the current featured
// list, admin reorders from there); turning it OFF just clears the flag,
// the stale featured_order left behind is harmless since it's never read
// for a non-featured row.
app.post("/api/admin/mixes/:slug/toggle-featured", requireAdmin, async (req, res) => {
  const mix = await dbGet(`SELECT id, featured FROM feed_mixes WHERE slug = ?`, [req.params.slug]);
  if (!mix) return res.status(404).json({ error: "Pack not found" });
  const next = mix.featured ? 0 : 1;
  if (next) {
    const maxOrder = await dbGet(`SELECT MAX(featured_order) AS m FROM feed_mixes WHERE featured = 1`);
    await dbRun(`UPDATE feed_mixes SET featured = 1, featured_order = ? WHERE id = ?`, [(maxOrder.m ?? -1) + 1, mix.id]);
  } else {
    await dbRun(`UPDATE feed_mixes SET featured = 0 WHERE id = ?`, [mix.id]);
  }
  res.json({ ok: true, featured: !!next });
});

// Swap featured_order with the adjacent featured Pack — same "move
// up/down" shape as any simple admin-curated ordered list, no drag-and-
// drop needed for what's expected to be a short, hand-picked shelf.
app.post("/api/admin/mixes/:slug/featured-move", requireAdmin, async (req, res) => {
  const { direction } = req.body || {};
  if (direction !== "up" && direction !== "down") return res.status(400).json({ error: "direction must be 'up' or 'down'" });
  const mix = await dbGet(`SELECT id, featured, featured_order FROM feed_mixes WHERE slug = ?`, [req.params.slug]);
  if (!mix || !mix.featured) return res.status(404).json({ error: "Not a featured Pack" });
  const neighbor = direction === "up"
    ? await dbGet(`SELECT id, featured_order FROM feed_mixes WHERE featured = 1 AND featured_order < ? ORDER BY featured_order DESC LIMIT 1`, [mix.featured_order])
    : await dbGet(`SELECT id, featured_order FROM feed_mixes WHERE featured = 1 AND featured_order > ? ORDER BY featured_order ASC LIMIT 1`, [mix.featured_order]);
  if (!neighbor) return res.json({ ok: true }); // already at the end, nothing to swap
  await dbRun(`UPDATE feed_mixes SET featured_order = ? WHERE id = ?`, [neighbor.featured_order, mix.id]);
  await dbRun(`UPDATE feed_mixes SET featured_order = ? WHERE id = ?`, [mix.featured_order, neighbor.id]);
  res.json({ ok: true });
});

app.post("/api/login", (req, res) => {
  const { password } = req.body || {};
  if (safeSecretEqual(password, ADMIN_PASSWORD)) return res.json({ ok: true, token: ADMIN_PASSWORD });
  res.status(401).json({ ok: false });
});

// ---------- public read endpoints ----------
// ---------- dispatch search (v1.1) ----------
// Retrieval, not ranking: results are ALWAYS newest-first, no relevance
// score, and no engagement fields are ever returned. Bounded to a recent
// date window so idx_dispatches_date can stop early — an unbounded
// LIKE '%term%' over the whole table is exactly the full-scan shape that
// burned Turso reads in Sept 2026. Cached briefly per query and rate-
// limited per IP because typeahead fires on every keystroke.
const SEARCH_WINDOW_DAYS = Math.max(1, parseInt(process.env.SEARCH_WINDOW_DAYS || "14", 10) || 14);
const SEARCH_MIN_CHARS = 2;
const SEARCH_MAX_LIMIT = 50;
const SEARCH_CACHE_TTL_MS = 60 * 1000;
const SEARCH_RATE_WINDOW_MS = 60 * 1000;
const SEARCH_RATE_MAX = 40;
const searchCache = new Map(); // key -> { ts, results }
const searchRate = new Map(); // ip -> { start, count }

function searchRateOk(ip) {
  const now = Date.now();
  const rec = searchRate.get(ip);
  if (!rec || now - rec.start > SEARCH_RATE_WINDOW_MS) {
    if (searchRate.size > 5000) searchRate.clear();
    searchRate.set(ip, { start: now, count: 1 });
    return true;
  }
  rec.count += 1;
  return rec.count <= SEARCH_RATE_MAX;
}

// ---- Widget: Top Stories (public, one shared cached answer) ----
// The same grouping the app uses for Top Stories, run on the default wire so a
// Home Screen / Lock Screen widget can show it. Names and times only, no counts.
// Cached 5 minutes in memory and by the client (Cache-Control), so the cost is one
// small computation per 5 minutes however many widgets ask. The base rows come
// from the same 45s cache as GET /api/dispatches, so no extra Turso reads.
const WIDGET_CACHE_TTL_MS = 5 * 60 * 1000;
let widgetTopCache = null; // { ts, body }
const widgetRate = new Map();
function widgetRateOk(ip) {
  const now = Date.now();
  const rec = widgetRate.get(ip);
  if (!rec || now - rec.start > 60 * 1000) {
    if (widgetRate.size > 5000) widgetRate.clear();
    widgetRate.set(ip, { start: now, count: 1 });
    return true;
  }
  rec.count += 1;
  return rec.count <= 30;
}
const WIDGET_THUMB_CACHE = new Map(); // id -> { ts, buf }
const WIDGET_THUMB_MAX = 40; // square + wide version of up to 5 stories, with room to spare
const WIDGET_THUMB_TTL_MS = 60 * 60 * 1000;
const WIDGET_THUMB_MAX_BYTES = 6 * 1024 * 1024;
function widgetBase(req) {
  return /localhost|127\.0\.0\.1/.test(SITE_URL) && req.get("host") && !/localhost|127\.0\.0\.1/.test(req.get("host"))
    ? `${req.protocol}://${req.get("host")}`
    : SITE_URL;
}
// URL-level picture rules for the widget: reject logos, app icons, favicons, placeholders,
// and anything from Google's own image hosts (the Google News icon).
const WIDGET_BLOCK_HOSTS = /(^|\.)(news\.google\.com|gstatic\.com|googleusercontent\.com|google\.com|rss\.app|feedburner\.com)$/i;
const WIDGET_BLOCK_PATH = /(^|[\/_\-.])(logo|logos|favicon|favicons|apple-touch-icon|app-icon|icon|icons|placeholder|sprite|avatar|spacer|pixel|blank)([\/_\-.0-9]|$)/i;
function widgetPictureOk(url) {
  if (!/^https?:\/\//i.test(url || "")) return false;
  try {
    const u = new URL(url);
    if (WIDGET_BLOCK_HOSTS.test(u.hostname)) return false;
    if (WIDGET_BLOCK_PATH.test(u.pathname)) return false;
    return true;
  } catch (_) { return false; }
}
app.get("/api/widget/top", async (req, res) => {
  const ip = String(req.headers["x-forwarded-for"] || req.ip || "unknown").split(",")[0].trim();
  if (!widgetRateOk(ip)) return res.status(429).json({ error: "Slow down a moment, then try again." });
  try {
    if (!widgetTopCache || Date.now() - widgetTopCache.ts > WIDGET_CACHE_TTL_MS) {
      const rows = await getWireBaseRows();
      const top = buildWidgetTop(rows, { defaultMutes: SERVER_DEFAULT_MUTES, max: 8 });
      // Every story that has a REAL picture gets a thumbnail, served from this server
      // (resized, cached) so outlets never see a reader's IP address. A logo, app icon or
      // the Google News icon must never stand in for a story picture, and neither may one
      // image repeated across rows. No picture means no tile (the widget draws nothing).
      const imageById = new Map();
      const imgCount = new Map();
      for (const s of top.stories) { if (s.image) imgCount.set(s.image, (imgCount.get(s.image) || 0) + 1); }
      const stories = top.stories.map((s) => {
        const { image, ...rest } = s;
        const ok = widgetPictureOk(image) && (imgCount.get(image) || 0) < 3;
        if (ok) imageById.set(s.id, image);
        const idq = encodeURIComponent(s.id);
        return {
          ...rest,
          thumb: ok ? `/api/widget/thumb/${idq}.jpg` : null,          // square picture
          hero: ok ? `/api/widget/thumb/${idq}.jpg?s=wide` : null,    // wide picture (unused by the widget today)
        };
      });
      widgetTopCache = { ts: Date.now(), body: { updated: new Date().toISOString(), rule: top.rule, fallback: top.fallback, labels: WIDGET_LABELS, stories }, imageById };
    }
    const base = widgetBase(req);
    const n = Math.min(8, Math.max(1, parseInt(req.query.n, 10) || 3));
    const body = { ...widgetTopCache.body, stories: widgetTopCache.body.stories.slice(0, n).map(s => ({ ...s, thumb: s.thumb ? base + s.thumb : null, hero: s.hero ? base + s.hero : null })) };
    // ?always=ProPublica: that source's newest story, sent separately so the big
    // widget sizes can give it a spot. Not part of the shared cached answer.
    const always = String(req.query.always || "").slice(0, 80);
    if (always) {
      const pick = pickAlwaysStory(await getWireBaseRows(), always, { defaultMutes: SERVER_DEFAULT_MUTES });
      body.pinned = null;
      if (pick) {
        const { image, ...rest } = pick;
        const ok = widgetPictureOk(image);
        if (ok) widgetTopCache.imageById.set(pick.id, image);
        body.pinned = { ...rest, thumb: ok ? `${base}/api/widget/thumb/${encodeURIComponent(pick.id)}.jpg` : null, hero: null };
      }
    }
    res.set("Cache-Control", "public, max-age=300");
    res.json(body);
  } catch (e) {
    console.error("[widget/top]", e && e.message);
    res.status(500).json({ error: "Top Stories isn't available right now." });
  }
});

// How many stories are newer than ?since= (ms since epoch or an ISO date), for the
// Lock Screen glass. Capped at 99. Reads the same cached wire rows as /api/dispatches.
app.get("/api/widget/count", async (req, res) => {
  const ip = String(req.headers["x-forwarded-for"] || req.ip || "unknown").split(",")[0].trim();
  if (!widgetRateOk(ip)) return res.status(429).json({ error: "Slow down a moment, then try again." });
  try {
    const raw = String(req.query.since || "");
    const since = /^\d{10,}$/.test(raw) ? parseInt(raw, 10) : Date.parse(raw);
    const rows = await getWireBaseRows();
    const out = countWidgetNew(rows, { since, defaultMutes: SERVER_DEFAULT_MUTES });
    res.set("Cache-Control", "public, max-age=120");
    res.json({ ...out, updated: new Date().toISOString() });
  } catch (e) {
    console.error("[widget/count]", e && e.message);
    res.status(500).json({ error: "Not available right now." });
  }
});

// A small square picture for a widget story. Only serves the picture of
// a story that is in the current widget list (never an arbitrary URL), fetched
// through the SSRF guard, capped in size, resized to 400px, cached.
app.get("/api/widget/thumb/:id.jpg", async (req, res) => {
  const ip = String(req.headers["x-forwarded-for"] || req.ip || "unknown").split(",")[0].trim();
  if (!widgetRateOk(ip)) return res.status(429).end();
  try {
    const id = String(req.params.id);
    const wide = req.query.s === "wide";
    const ckey = wide ? id + "|wide" : id;
    const hit = WIDGET_THUMB_CACHE.get(ckey);
    let buf = hit && Date.now() - hit.ts < WIDGET_THUMB_TTL_MS ? hit.buf : null;
    if (!buf) {
      const src = widgetTopCache && widgetTopCache.imageById && widgetTopCache.imageById.get(id);
      if (!src) return res.status(404).end();
      const r = await fetchWithSSRFGuard(src, { timeoutMs: 8000 });
      if (!r.ok || !/^image\//i.test(r.headers.get("content-type") || "")) return res.status(404).end();
      const len = parseInt(r.headers.get("content-length") || "0", 10);
      if (len && len > WIDGET_THUMB_MAX_BYTES) return res.status(404).end();
      const raw = Buffer.from(await r.arrayBuffer());
      if (raw.length > WIDGET_THUMB_MAX_BYTES) return res.status(404).end();
      // Not a photo? Tall, mostly-white page scans (court documents) get a 404 so
      // the widget shows its outlet-initial tile instead.
      try {
        const meta = await sharp(raw, { failOn: "none" }).metadata();
        const st = await sharp(raw, { failOn: "none" }).stats();
        const mean = st.channels.slice(0, 3).reduce((a, c) => a + c.mean, 0) / Math.min(3, st.channels.length);
        const sd = st.channels.slice(0, 3).reduce((a, c) => a + c.stdev, 0) / Math.min(3, st.channels.length);
        const tall = meta.width && meta.height && meta.height / meta.width > 1.25;
        const pale = mean > 225 && sd < 60;
        if ((tall && mean > 200) || pale) return res.status(404).end();
        // Too small to look sharp at 100 pt, or a banner / skinny strip: no picture.
        if (!meta.width || !meta.height || meta.width < 300 || meta.height < 300) return res.status(404).end();
        const ratio = meta.width / meta.height;
        if (ratio > 2.2 || ratio < 0.45) return res.status(404).end();
      } catch (_) {}
      buf = await sharp(raw, { failOn: "none" }).rotate()
        .resize(wide ? 720 : 400, wide ? 450 : 400, { fit: "cover", position: "north" }) // centered sideways, biased to the top (faces)
        .jpeg({ quality: wide ? 74 : 72, mozjpeg: true }).toBuffer();
      if (WIDGET_THUMB_CACHE.size >= WIDGET_THUMB_MAX) WIDGET_THUMB_CACHE.clear();
      WIDGET_THUMB_CACHE.set(ckey, { ts: Date.now(), buf });
    }
    res.set("Content-Type", "image/jpeg");
    res.set("Cache-Control", "public, max-age=86400, immutable");
    res.send(buf);
  } catch (e) {
    res.status(404).end();
  }
});

app.get("/api/search", async (req, res) => {
  const q = String(req.query.q || "").trim().toLowerCase().slice(0, 80);
  if (q.length < SEARCH_MIN_CHARS) return res.json({ q, results: [], window_days: SEARCH_WINDOW_DAYS });
  const limit = Math.min(SEARCH_MAX_LIMIT, Math.max(1, parseInt(req.query.limit, 10) || 8));

  const ip = req.ip || req.headers["x-forwarded-for"] || "unknown";
  if (!searchRateOk(ip)) return res.status(429).json({ error: "Slow down a moment, then try again." });

  try {
    // Outlets the wire excludes (wire_eligible=0: Pop Culture, Podcasts)
    // are searchable ONLY for a signed-in reader who follows an RSS Pack
    // containing them — keeps the wire-isolation fix intact.
    const user = await getCurrentUser(req);
    let extraOutlets = [];
    if (user) {
      const rows = await dbAll(
        `SELECT DISTINCT fms.outlet FROM user_spray_bar b
         JOIN feed_mixes fm ON fm.slug = b.mix_slug
         JOIN feed_mix_sources fms ON fms.mix_id = fm.id
         WHERE b.user_id = ? AND fms.source_type = 'admin_outlet' AND fms.outlet IS NOT NULL`,
        [user.id]
      );
      extraOutlets = rows.map((r) => r.outlet).sort();
    }

    const cacheKey = `${q}|${limit}|${extraOutlets.join("\u0001")}`;
    const hit = searchCache.get(cacheKey);
    if (hit && Date.now() - hit.ts < SEARCH_CACHE_TTL_MS) {
      return res.json({ q, results: hit.results, window_days: SEARCH_WINDOW_DAYS });
    }

    const like = "%" + q.replace(/[\\%_]/g, (c) => "\\" + c) + "%";
    const cutoff = new Date(Date.now() - SEARCH_WINDOW_DAYS * 86400000).toISOString();
    const extraSql = extraOutlets.length
      ? ` OR d.outlet IN (${extraOutlets.map(() => "?").join(",")})`
      : "";
    const rows = await dbAll(
      `SELECT d.id, d.headline, d.outlet, d.date, d.link, d.excerpt, d.tip_url, d.subscribe_url
       FROM dispatches d
       WHERE d.date >= ?
         AND (${WIRE_OK_SQL}${extraSql})
         AND (d.headline LIKE ? ESCAPE '\\' OR d.outlet LIKE ? ESCAPE '\\' OR d.excerpt LIKE ? ESCAPE '\\')
       ORDER BY d.date DESC, d.id DESC
       LIMIT ?`,
      [cutoff, ...extraOutlets, like, like, like, limit]
    );
    const results = rows.map((r) => ({
      id: r.id,
      headline: r.headline,
      outlet: r.outlet,
      date: r.date,
      link: r.link,
      excerpt: r.excerpt ? String(r.excerpt).slice(0, 500) : null,
      tip_url: r.tip_url || null,
      subscribe_url: r.subscribe_url || null,
    }));
    if (searchCache.size > 300) searchCache.clear();
    searchCache.set(cacheKey, { ts: Date.now(), results });
    res.json({ q, results, window_days: SEARCH_WINDOW_DAYS });
  } catch (err) {
    console.error("Search failed:", err?.message || err);
    res.status(500).json({ error: "Search isn't available right now." });
  }
});

const dispatchesBaseCache = new Map(); // key -> { ts, rows }
const DISPATCHES_CACHE_TTL_MS = 45 * 1000;

app.get("/api/dispatches", async (req, res) => {
  const { beat } = req.query;
  // LEFT JOIN (not INNER) so a dispatches row whose feed was since renamed
  // or deleted still shows (COALESCE defaults an orphaned row to eligible
  // — fails open to the pre-wire_eligible behavior rather than silently
  // vanishing an otherwise-normal item).
  // Base rows are identical for every reader (personalization happens below,
  // in memory), so cache them briefly and capped. Rows are never mutated in
  // place below — every personalization step builds a new array.
  const cacheKey = beat ? `beat:${beat}` : "all";
  const hit = dispatchesBaseCache.get(cacheKey);
  let rows;
  if (hit && Date.now() - hit.ts < DISPATCHES_CACHE_TTL_MS) {
    rows = hit.rows;
  } else {
    rows = beat
      ? await dbAll(
          `SELECT d.* FROM dispatches d
           WHERE d.beat = ? AND ${WIRE_OK_SQL}
           ORDER BY d.pinned DESC, d.date DESC, d.id DESC LIMIT ${WIRE_MAX_ROWS}`,
          [beat]
        )
      : await dbAll(
          `SELECT d.* FROM dispatches d
           WHERE ${WIRE_OK_SQL}
           ORDER BY d.pinned DESC, d.date DESC, d.id DESC LIMIT ${WIRE_MAX_ROWS}`
        );
    if (dispatchesBaseCache.size > 50) dispatchesBaseCache.clear();
    dispatchesBaseCache.set(cacheKey, { ts: Date.now(), rows });
  }

  // Personalize for signed-in readers via conscious filtering — the reader
  // sets an explicit tier per source (pinned/normal/less/hidden), not an
  // algorithm inferring one from behavior. No saved tiers yet (new reader,
  // or not signed in) means everyone sees the full wire, curated-default
  // order — nothing narrows or reorders without the reader opting in.
  const user = await getCurrentUser(req);

  // Blend in the signed-in reader's own custom RSS sources (Super RSS
  // Reader). Cached by URL, fetched on demand — never touches the curated
  // 20-min import job. A slow or broken custom feed just contributes
  // nothing (Promise.allSettled), it can never delay or break the rest of
  // the wire. Only blended into the main unfiltered wire, not a beat-
  // filtered view — custom sources aren't categorized into a beat.
  if (user && !beat) {
    const customSources = await dbAll(`SELECT id, name, feed_url FROM user_custom_sources WHERE user_id = ? AND feed_url NOT LIKE ? AND COALESCE(is_podcast, 0) = 0`, [user.id, YT_RSS_PREFIX + "%"]);
    if (customSources.length > 0) {
      const results = await Promise.allSettled(
        customSources.map(async (cs) => {
          const items = await fetchCustomSourceItems(cs.feed_url);
          return items.map((it) => ({
            id: `custom-${cs.id}-${linkIdHash(it.link)}`,
            name: cs.name,
            outlet: cs.name,
            beat: "My Sources",
            date: formatDate(it.pubDate),
            headline: it.title,
            excerpt: null,
            link: it.link,
            tip_url: null,
            subscribe_url: null,
            pinned: 0,
          }));
        })
      );
      results.filter((r) => r.status === "rejected").forEach((r) => console.error("Custom source fetch failed:", r.reason?.message || r.reason));
      const customRows = results.filter((r) => r.status === "fulfilled").flatMap((r) => r.value);
      rows = [...customRows, ...rows];
    }
  }

  if (user) {
    const tierRows = await dbAll(`SELECT outlet, rating AS tier FROM user_source_ratings WHERE user_id = ?`, [user.id]);
    // Thumbs-up personal ranking (Feature B): opt-in only, and only ever
    // reorders THIS reader's own wire. Recency stays primary — thumbs-up is
    // a same-day tiebreak, not a full re-sort, and sits INSIDE tier order
    // (a thumbed "less"-tier source still can't jump ahead of a "normal"-
    // tier source — thumbs only break ties among items that already sort
    // together). An item from a thumbed source never jumps ahead of a
    // genuinely more recent item from a different day. Un-thumbed sources
    // get no penalty (neutral default).
    const thumbRows = await dbAll(`SELECT outlet FROM feed_thumbs WHERE user_id = ?`, [user.id]);
    const thumbed = new Set(thumbRows.map(r => r.outlet));

    if (tierRows.length > 0) {
      const tierMap = new Map(tierRows.map(r => [r.outlet, r.tier]));
      // Rule 1 (reverse-chronological, nothing reordered by a hidden score):
      // the "pinned" and "less" tiers must NOT move items ahead of or behind
      // newer ones, so every visible tier ranks the same. Only "hidden"
      // still filters (below). The table stays so old rows don't break;
      // per-source "Show fewer" in My Feed is the visible replacement.
      const tierRank = { pinned: 1, normal: 1, less: 1, hidden: 3 };
      rows = rows
        .filter(r => (tierMap.get(r.outlet) || "normal") !== "hidden")
        .map(r => ({
          ...r,
          _tier: tierRank[tierMap.get(r.outlet)] ?? 1,
          _dayBucket: (r.date || "").slice(0, 10),
          _thumbed: thumbed.has(r.outlet) ? 0 : 1,
        }))
        .sort((a, b) => {
          // editorial breaking-news pin (admin-set) always wins first
          if (a.pinned !== b.pinned) return b.pinned - a.pinned;
          if (a._tier !== b._tier) return a._tier - b._tier;
          if (a._dayBucket !== b._dayBucket) return a._dayBucket < b._dayBucket ? 1 : -1;
          if (a._thumbed !== b._thumbed) return a._thumbed - b._thumbed;
          if (a.date !== b.date) return a.date < b.date ? 1 : -1;
          return b.id - a.id;
        })
        .map(({ _tier, _dayBucket, _thumbed, ...rest }) => rest);
    } else {
      // fall back to the old on/off feed-prefs for readers who customized
      // their wire before this feature existed, but haven't re-saved yet
      const prefRows = await dbAll(`SELECT outlet, enabled FROM user_feed_prefs WHERE user_id = ?`, [user.id]);
      if (prefRows.length > 0) {
        const allowed = new Set(prefRows.filter(r => r.enabled).map(r => r.outlet));
        rows = rows.filter(r => allowed.has(r.outlet));
      }
      if (thumbed.size > 0) {
        rows = rows
          .map(r => ({ ...r, _dayBucket: (r.date || "").slice(0, 10), _thumbed: thumbed.has(r.outlet) ? 0 : 1 }))
          .sort((a, b) => {
            if (a.pinned !== b.pinned) return b.pinned - a.pinned;
            if (a._dayBucket !== b._dayBucket) return a._dayBucket < b._dayBucket ? 1 : -1;
            if (a._thumbed !== b._thumbed) return a._thumbed - b._thumbed;
            if (a.date !== b.date) return a.date < b.date ? 1 : -1;
            return b.id - a.id;
          })
          .map(({ _dayBucket, _thumbed, ...rest }) => rest);
      }
    }
  }

  res.json(rows);
});

// Thumbnail lookup for dispatch cards (used by SOURCE?'s scannable Read
// view, which shows an image when one's available). Reuses the same
// fetchOgImage() helper the Bluesky bot already uses for link-card
// thumbnails, with its own in-memory cache keyed by article link so N
// readers loading the same headline only trigger one fetch. Capped at 20
// ids per call and fails soft per-item (a slow/broken og:image lookup for
// one article never blocks the others).
const dispatchThumbCache = new Map(); // link -> { url: string|null, ts: number }
const DISPATCH_THUMB_CACHE_TTL_MS = 24 * 60 * 60 * 1000;

app.get("/api/dispatches/thumbnails", async (req, res) => {
  const ids = String(req.query.ids || "")
    .split(",")
    .map((s) => parseInt(s.trim(), 10))
    .filter((n) => Number.isInteger(n))
    .slice(0, 20);
  if (ids.length === 0) return res.json({});

  const placeholders = ids.map(() => "?").join(",");
  const rows = await dbAll(`SELECT id, link FROM dispatches WHERE id IN (${placeholders})`, ids);

  const results = await Promise.allSettled(
    rows.map(async (row) => {
      const cached = dispatchThumbCache.get(row.link);
      if (cached && Date.now() - cached.ts < DISPATCH_THUMB_CACHE_TTL_MS) {
        return [row.id, cached.url];
      }
      const url = await fetchOgImage(row.link);
      dispatchThumbCache.set(row.link, { url, ts: Date.now() });
      // Remember it on the item so nobody has to look it up again.
      if (url) { dbRun(`UPDATE dispatches SET image_url = ? WHERE id = ? AND (image_url IS NULL OR image_url = '')`, [url, row.id]).catch(() => {}); }
      return [row.id, url];
    })
  );

  const out = {};
  results.forEach((r) => {
    if (r.status === "fulfilled") out[r.value[0]] = r.value[1];
  });
  res.json(out);
});

// ---------- Per-article paywall labels ----------
// Detects whether a specific ARTICLE (not just its outlet in general) is
// paywalled, so a soft-metered piece and a hard-paywalled one from the
// same outlet can be labeled differently, and a genuinely free piece from
// an otherwise-paywalled outlet doesn't get mislabeled either.
//   - "hard": the page's own structured data says so — most major
//     paywalled outlets (NYT, WaPo, WSJ, etc.) publish a schema.org
//     NewsArticle/Article `isAccessibleForFree: false` flag specifically
//     so Google can index paywalled content correctly. Reusing that same
//     signal here is far more reliable than guessing from markup.
//   - "soft": no explicit isAccessibleForFree:false, but the page's HTML
//     contains a common metered/soft-paywall marker (class names, known
//     paywall-vendor script tags, etc.) — a best-effort fallback for
//     outlets that don't publish the structured-data flag.
//   - "none" (never sent to the client — see below): nothing detected,
//     or the fetch failed. Fails soft like everything else outbound in
//     this codebase: an undetectable article just shows no badge rather
//     than a wrong one.
// Cached by URL, 24h TTL (paywall status on a given article essentially
// never changes) — same cache shape as the thumbnail cache above.
const paywallCache = new Map(); // link -> { status: 'hard'|'soft'|'none', ts: number }
const PAYWALL_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const PAYWALL_CHECK_MAX_BYTES = 400 * 1024; // paywall signals live in <head>/early <body>, no need to pull a whole page

const SOFT_PAYWALL_MARKERS = /paywall|meter-wall|metered-content|piano-inline|piano\.io|subscriber-only|subscriber-exclusive|premium-content|regwall|tp-modal|piano_offer/i;

async function detectPaywallStatus(url) {
  const cached = paywallCache.get(url);
  if (cached && Date.now() - cached.ts < PAYWALL_CACHE_TTL_MS) return cached.status;

  let status = "none";
  try {
    const upstream = await fetchWithSSRFGuard(url, {
      timeoutMs: 8000,
      userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36",
      headers: {
        "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "en-US,en;q=0.9",
        "Referer": "https://www.google.com/",
      },
    });
    if (!upstream.ok) throw new Error(`Upstream returned ${upstream.status}`);
    const html = await readTextWithLimit(upstream, PAYWALL_CHECK_MAX_BYTES);

    const freeMatch = html.match(/"isAccessibleForFree"\s*:\s*"?(true|false)"?/i);
    if (freeMatch) {
      status = freeMatch[1].toLowerCase() === "false" ? "hard" : "none";
    } else if (SOFT_PAYWALL_MARKERS.test(html)) {
      status = "soft";
    }
  } catch (e) {
    status = "none"; // fail soft — no badge rather than a guess
  }

  paywallCache.set(url, { status, ts: Date.now() });
  return status;
}

app.get("/api/dispatches/paywall", async (req, res) => {
  const ids = String(req.query.ids || "")
    .split(",")
    .map((s) => parseInt(s.trim(), 10))
    .filter((n) => Number.isInteger(n))
    .slice(0, 20);
  if (ids.length === 0) return res.json({});

  const placeholders = ids.map(() => "?").join(",");
  const rows = await dbAll(`SELECT id, link FROM dispatches WHERE id IN (${placeholders})`, ids);

  const results = await Promise.allSettled(
    rows.map(async (row) => [row.id, await detectPaywallStatus(row.link)])
  );

  // Only "hard"/"soft" are sent back — a "none" result is omitted
  // entirely, same "hide rather than show an empty/negative state"
  // convention used everywhere else in this codebase (thumbnails,
  // Videos box, Bluesky box, etc.).
  const out = {};
  results.forEach((r) => {
    if (r.status === "fulfilled" && r.value[1] !== "none") out[r.value[0]] = r.value[1];
  });
  res.json(out);
});

app.get("/api/sources", async (req, res) => {
  const rows = await dbAll(
    `SELECT outlet, default_author, subscribe_url, tip_url, feed_url, bluesky_handle, feed_type, is_corporate, parent_company FROM feeds WHERE submission_status = 'approved' ORDER BY outlet ASC`
  );
  for (const row of rows) row.is_corporate = !!row.is_corporate;
  res.json(rows);
});

// ---------- Reader mode (SOURCE?'s Desktop "More" — read the actual
// article without leaving the reader pane). Iframing the live page
// doesn't work: nearly every news site sends X-Frame-Options/CSP
// frame-ancestors that blocks embedding outright. Instead, fetch the
// article server-side and run it through Readability (the same engine
// Firefox's reader view uses) to pull out just the article content,
// then sanitize before it's ever sent to the browser, since this is
// third-party HTML being injected into our own page. Cached by URL —
// N readers opening the same article only trigger one fetch. Fails
// soft: on any error the frontend falls back to "open the original".
const READER_CACHE_TTL_MS = 20 * 60 * 1000;
const READER_CACHE_MAX_ENTRIES = 200;
const readerCache = new Map(); // url -> { data, ts }
const READER_MAX_HTML_BYTES = 3 * 1024 * 1024; // 3MB cap, some pages are huge

async function fetchReaderArticle(url) {
  const cached = readerCache.get(url);
  if (cached && Date.now() - cached.ts < READER_CACHE_TTL_MS) return cached.data;

  const upstream = await fetchWithSSRFGuard(url, {
    timeoutMs: 10000,
    userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36",
    headers: {
      // A real browser UA + headers, not a self-declared bot string —
      // fixes the sites that reject purely on a bare/robotic UA.
      // Sites running real bot-management (Cloudflare/Akamai/
      // PerimeterX) will still block this regardless — no header
      // combination fakes their JS-challenge/fingerprint checks from
      // a plain server-side fetch. That's a hard ceiling, not
      // something to keep tuning headers against.
      "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
      "Accept-Language": "en-US,en;q=0.9",
      // A Google referrer lets some paywalled sites' "first click
      // free"-style JS through even though it won't touch real bot
      // management — cheap to include, occasionally helps.
      "Referer": "https://www.google.com/",
    },
  });
  if (!upstream.ok) throw new Error(`Upstream returned ${upstream.status}`);
  const html = await readTextWithLimit(upstream, READER_MAX_HTML_BYTES);

  // Bail early on an obvious bot-challenge/interstitial page rather than
  // running Readability against it — it'll never contain real article
  // text, so this just fails faster with a clearer reason in the logs.
  if (/cf-browser-verification|Just a moment\.\.\.|Enable JavaScript and cookies to continue|Access to this page has been denied|Please verify you are a human/i.test(html)) {
    throw new Error("Blocked by upstream bot protection");
  }

  const dom = new JSDOM(html, { url });
  const article = new Readability(dom.window.document).parse();
  if (!article || !article.content || (article.textContent || "").trim().length < 200) {
    throw new Error("Could not extract article content");
  }

  const cleanHtml = sanitizeHtml(article.content, {
    allowedTags: sanitizeHtml.defaults.allowedTags.concat(["h1", "h2", "figure", "figcaption", "img"]),
    allowedAttributes: {
      a: ["href", "name", "target", "rel"],
      img: ["src", "alt"],
      "*": [],
    },
    allowedSchemes: ["http", "https", "mailto"],
    transformTags: {
      a: sanitizeHtml.simpleTransform("a", { target: "_blank", rel: "noopener" }),
    },
  });

  const data = {
    title: article.title || "",
    byline: article.byline || "",
    html: cleanHtml,
  };
  if (!readerCache.has(url) && readerCache.size >= READER_CACHE_MAX_ENTRIES) {
    readerCache.delete(readerCache.keys().next().value);
  }
  readerCache.set(url, { data, ts: Date.now() });
  return data;
}

app.get("/api/read", async (req, res) => {
  const url = String(req.query.url || "");
  if (!/^https?:\/\//i.test(url)) return res.status(400).json({ error: "Invalid url" });
  try {
    const data = await fetchReaderArticle(url);
    res.json(data);
  } catch (e) {
    console.error(`[reader-mode] failed for ${url}: ${e.message}`);
    res.status(502).json({ error: "Could not load a readable version of this article." });
  }
});

// ---------- Thumbs-up (Feature B) ----------
app.post("/api/my/thumbs/:outlet", async (req, res) => {
  const user = await getCurrentUser(req);
  if (!user) return res.status(401).json({ error: "not signed in" });
  const outlet = (req.params.outlet || "").trim();
  if (!outlet) return res.status(400).json({ error: "outlet required" });
  const existing = await dbGet(`SELECT 1 FROM feed_thumbs WHERE user_id = ? AND outlet = ?`, [user.id, outlet]);
  if (existing) {
    await dbRun(`DELETE FROM feed_thumbs WHERE user_id = ? AND outlet = ?`, [user.id, outlet]);
    return res.json({ ok: true, thumbed: false });
  }
  await dbRun(`INSERT INTO feed_thumbs (user_id, outlet) VALUES (?, ?)`, [user.id, outlet]);
  res.json({ ok: true, thumbed: true });
});

app.get("/api/my/thumbs", async (req, res) => {
  const user = await getCurrentUser(req);
  if (!user) return res.status(401).json({ error: "not signed in" });
  const rows = await dbAll(`SELECT outlet FROM feed_thumbs WHERE user_id = ?`, [user.id]);
  res.json(rows.map(r => r.outlet));
});

// Transparent, read-only leaderboard — every reader sees the same aggregate
// counts. Seeing this never changes anyone's own Wire order; only a
// reader's own thumbs-ups (via POST /api/my/thumbs/:outlet above) affect
// their own /api/dispatches ordering.
app.get("/api/feeds/favorites", async (req, res) => {
  const rows = await dbAll(
    `SELECT outlet, COUNT(*) AS count FROM feed_thumbs GROUP BY outlet HAVING count > 0 ORDER BY count DESC, outlet ASC`
  );
  res.json(rows.map(r => ({ outlet: r.outlet, count: Number(r.count) })));
});

// ---------- "Most Popular on Bluesky" ----------
// Pulls each outlet's Bluesky posts from the last 24h via the public,
// no-auth AT Protocol AppView API, keeps ones that link out to an
// article, and ranks by engagement. Cached in memory so a burst of
// page views doesn't hammer Bluesky's public API on every request.
const BLUESKY_CACHE_TTL_MS = 20 * 60 * 1000; // 20 minutes
let blueskyCache = { data: [], fetchedAt: 0 };
// Raw, pre-dedup post list from the same fetch — every individual's post survives here,
// even when their post links the same article as another outlet/journalist's post (which
// the deduped `blueskyCache.data` above would otherwise collapse down to just one winner).
// On Trend / chatter matching needs this so a journalist's own take on a story doesn't get
// silently dropped just because an outlet also posted about the same link.
let blueskyAllPostsCache = { data: [], fetchedAt: 0 };

async function fetchBlueskyPopular() {
  const feeds = await dbAll(
    `SELECT outlet, bluesky_handle, fallback_beat, feed_type FROM feeds WHERE bluesky_handle IS NOT NULL AND bluesky_handle != ''`
  );
  const cutoff = Date.now() - 16 * 60 * 60 * 1000; // last 16h — wide enough to stay populated, tight enough to feel current

  const perOutlet = await Promise.allSettled(
    feeds.map(async (f) => {
      const url = `https://public.api.bsky.app/xrpc/app.bsky.feed.getAuthorFeed?actor=${encodeURIComponent(f.bluesky_handle)}&limit=30&filter=posts_no_replies`;
      const resp = await fetch(url, { headers: { "User-Agent": "n38-cms/1.0" } });
      if (!resp.ok) throw new Error(`Bluesky API ${resp.status} for ${f.bluesky_handle}`);
      const json = await resp.json();
      const items = [];
      for (const entry of json.feed || []) {
        const post = entry.post;
        if (!post || post.author?.handle !== f.bluesky_handle) continue; // skip reposts of others
        const createdAt = new Date(post.record?.createdAt || post.indexedAt).getTime();
        if (!createdAt || createdAt < cutoff) continue;
        const link = post.embed?.external?.uri || post.record?.embed?.external?.uri;
        const blueskyUrl = `https://bsky.app/profile/${f.bluesky_handle}/post/${String(post.uri).split("/").pop()}`;
        const embedType = post.embed?.$type || "";
        const hasQuote = embedType === "app.bsky.embed.record#view" || embedType === "app.bsky.embed.recordWithMedia#view";
        const likeCount = post.likeCount || 0;
        const repostCount = post.repostCount || 0;
        const replyCount = post.replyCount || 0;
        items.push({
          outlet: f.outlet,
          feedType: f.feed_type === "journalist" ? "journalist" : "outlet",
          section: f.fallback_beat || "Indie Media",
          text: (post.record?.text || "").slice(0, 260),
          link: link || blueskyUrl, // fall back to the Bluesky post itself when there's no external link
          hasLink: !!link,
          hasQuote,
          blueskyUrl,
          likeCount, repostCount, replyCount,
          score: likeCount + repostCount * 2 + replyCount,
          createdAt,
        });
      }
      return items;
    })
  );

  const all = perOutlet.filter(r => r.status === "fulfilled").flatMap(r => r.value);
  perOutlet.filter(r => r.status === "rejected").forEach(r => console.error("Bluesky fetch failed:", r.reason?.message || r.reason));

  // Stash the raw, undeduped list (every individual's post) for chatter matching to use —
  // done here, as a side effect of the fetch we're already making, so it doesn't cost a
  // second round of API calls just to keep the two caches in sync.
  blueskyAllPostsCache = { data: all.sort((a, b) => b.score - a.score), fetchedAt: Date.now() };

  // de-dupe by link (multiple mentions of the same article), keep the highest-scoring post —
  // this is what keeps the homepage "Popular on Bluesky" box from showing the same story
  // over and over just because several outlets/journalists all posted about it.
  const byLink = new Map();
  for (const item of all) {
    const existing = byLink.get(item.link);
    if (!existing || item.score > existing.score) byLink.set(item.link, item);
  }
  const dedupedByLink = [...byLink.values()];

  // Also cap to ONE post per outlet/journalist (their single highest-scoring post survives) —
  // a prolific poster (e.g. someone who posts many times a day) would otherwise flood the
  // Popular list with several of their own posts and crowd everyone else out. This cap is
  // applied here, before any section/Focus filtering downstream, so it holds no matter which
  // Focus category a reader picks.
  const byOutlet = new Map();
  for (const item of dedupedByLink) {
    const existing = byOutlet.get(item.outlet);
    if (!existing || item.score > existing.score) byOutlet.set(item.outlet, item);
  }
  return [...byOutlet.values()].sort((a, b) => b.score - a.score); // full ranked list; callers slice as needed
}

app.get("/api/bluesky-popular", async (req, res) => {
  const filterData = (data) => {
    if (req.query.filter === "links") return data.filter(i => i.hasLink);
    if (req.query.filter === "quotes") return data.filter(i => i.hasQuote);
    return data;
  };
  try {
    const now = Date.now();
    if (now - blueskyCache.fetchedAt > BLUESKY_CACHE_TTL_MS) {
      const data = await fetchBlueskyPopular();
      blueskyCache = { data, fetchedAt: now };
    }
    res.json(filterData(blueskyCache.data).slice(0, 25));
  } catch (err) {
    console.error("Bluesky popular error:", err);
    res.json(filterData(blueskyCache.data).slice(0, 25)); // fail soft — never break the page over this
  }
});

// ---------- Nerve Center: Popular on Bluesky (feeds + starter packs) ----------
// Feeds: Bluesky's own "most popular custom feeds" ranking, straight from their API.
// Starter packs: Bluesky doesn't expose a platform-wide "most popular" ranking for
// these, so we search a handful of politics/news-relevant terms and rank the
// combined results ourselves by joinedAllTimeCount (their own join-count field).
const BLUESKY_DISCOVER_TTL_MS = 60 * 60 * 1000; // 1 hour — this changes slowly, no need to hammer the API
let blueskyDiscoverCache = { feeds: [], starterPacks: [], fetchedAt: 0 };
const STARTER_PACK_SEARCH_TERMS = ["news", "politics", "journalism", "indie media"];

async function fetchPopularBlueskyFeeds() {
  const url = "https://public.api.bsky.app/xrpc/app.bsky.unspecced.getPopularFeedGenerators?limit=10";
  const resp = await fetch(url, { headers: { "User-Agent": "n38-cms/1.0" } });
  if (!resp.ok) throw new Error(`getPopularFeedGenerators ${resp.status}`);
  const json = await resp.json();
  return (json.feeds || []).map(f => ({
    uri: f.uri,
    name: f.displayName || "Untitled feed",
    description: (f.description || "").slice(0, 160),
    creatorHandle: f.creator?.handle || "",
    likeCount: f.likeCount || 0,
    avatar: f.avatar || null,
    link: `https://bsky.app/profile/${f.creator?.handle || f.did}/feed/${String(f.uri).split("/").pop()}`,
  })).sort((a, b) => b.likeCount - a.likeCount).slice(0, 10);
}

async function fetchPopularStarterPacks() {
  const perTerm = await Promise.allSettled(
    STARTER_PACK_SEARCH_TERMS.map(async (term) => {
      const url = `https://public.api.bsky.app/xrpc/app.bsky.graph.searchStarterPacks?q=${encodeURIComponent(term)}&limit=25`;
      const resp = await fetch(url, { headers: { "User-Agent": "n38-cms/1.0" } });
      if (!resp.ok) throw new Error(`searchStarterPacks(${term}) ${resp.status}`);
      const json = await resp.json();
      return json.starterPacks || [];
    })
  );
  const all = perTerm.filter(r => r.status === "fulfilled").flatMap(r => r.value);
  perTerm.filter(r => r.status === "rejected").forEach(r => console.error("Starter pack search failed:", r.reason?.message || r.reason));

  const byUri = new Map();
  for (const sp of all) {
    if (!byUri.has(sp.uri)) byUri.set(sp.uri, sp);
  }
  return [...byUri.values()]
    .map(sp => ({
      uri: sp.uri,
      name: sp.record?.name || "Untitled starter pack",
      description: (sp.record?.description || "").slice(0, 160),
      creatorHandle: sp.creator?.handle || "",
      joinedAllTimeCount: sp.joinedAllTimeCount || 0,
      listItemCount: sp.listItemCount || 0,
      link: `https://bsky.app/starter-pack/${sp.creator?.handle}/${String(sp.uri).split("/").pop()}`,
    }))
    .sort((a, b) => b.joinedAllTimeCount - a.joinedAllTimeCount)
    .slice(0, 10);
}

// ---------- Nerve Center: full Bluesky trending + site engagement leaderboard ----------
// Public (no admin gate) — aggregate engagement numbers only, nothing sensitive.
// Reuses the same Bluesky cache as the homepage box (fetchBlueskyPopular pulls
// everything; the homepage box just slices the top 10 of the same cached list).
const VALID_NERVE_SECTIONS = ["Indie Media", "Data Centers", "People Power"];

app.get("/api/nerve-center/bluesky", async (req, res) => {
  try {
    const now = Date.now();
    if (now - blueskyCache.fetchedAt > BLUESKY_CACHE_TTL_MS) {
      const data = await fetchBlueskyPopular();
      blueskyCache = { data, fetchedAt: now };
    }
    const { section, filter } = req.query;
    let data = blueskyCache.data;
    if (section && VALID_NERVE_SECTIONS.includes(section)) data = data.filter(i => i.section === section);
    if (filter === "links") data = data.filter(i => i.hasLink);
    else if (filter === "quotes") data = data.filter(i => i.hasQuote);
    res.json(data.slice(0, 40));
  } catch (err) {
    console.error("Nerve center Bluesky error:", err);
    res.json([]);
  }
});

// ---------- Nerve Center: What are our journalists saying about today's big stories? ----------
// Pulls the Guardian US frontpage (our existing cached feed), then for each story
// extracts 2-3 meaningful keywords and scans our cached Bluesky posts for mentions.
// All matching is done server-side on already-cached data — zero extra API calls.

// Common words to skip when extracting keywords from a headline
const STOP_WORDS = new Set([
  "a","an","the","and","or","but","in","on","at","to","for","of","with",
  "is","are","was","were","be","been","being","have","has","had","do","does",
  "did","will","would","could","should","may","might","that","this","these",
  "those","it","its","by","as","from","about","into","than","then","so",
  "after","before","over","under","up","out","off","how","what","who","when",
  "where","which","why","not","no","new","says","said","say","us","their",
  "his","her","him","they","we","he","she","after","amid","report","reports",
  // generic news/legal scaffolding — too common across unrelated stories to be useful signals
  "judge","judges","federal","order","orders","halt","halts","halted","halting",
  "block","blocked","blocking","dismiss","dismissed","dismisses","dismissing",
  "case","cases","court","courts","ruling","rulings","rules","ruled",
  "official","officials","calls","called","calling","plan","plans","planned",
  "planning","million","billion","government","administration","week","weeks",
  "day","days","year","years","state","states","national","city","county",
  "department","agency","agencies","law","laws","act","bill","bills","news",
  "breaking","exclusive","analysis","opinion","latest","turn","turns","turned",
  "against","still","yet","another","continue","continues","continuing","pour",
  "pours","pouring","success","rate","losses","outstanding","appointed","target",
  "targets","targeting","targeted","lost","win","wins","won","take","takes","taken",
]);

// Words that read as proper nouns/entities — capitalized mid-sentence, or an ALL-CAPS
// acronym — are far more distinctive than generic verbs/nouns, so they're the keywords
// we actually want to match Bluesky posts against (e.g. "Trump", "BBC" beat "federal", "judge").
function extractKeywords(title) {
  const words = title.split(/\s+/);
  const candidates = [];
  words.forEach((raw, i) => {
    const clean = raw.replace(/[^A-Za-z0-9]/g, "");
    if (!clean) return;
    const lower = clean.toLowerCase();
    const isAllCaps = clean.length > 1 && clean === clean.toUpperCase() && /[A-Z]/.test(clean);
    const isProper = isAllCaps || (i > 0 && /^[A-Z]/.test(clean));
    const minLen = isProper ? 2 : 4; // acronyms/proper nouns (BBC, DOJ) can be short and still distinctive
    if (lower.length < minLen || STOP_WORDS.has(lower)) return;
    candidates.push({ word: lower, proper: isProper, length: lower.length });
  });
  candidates.sort((a, b) => (b.proper - a.proper) || (b.length - a.length));
  const seen = new Set();
  const keywords = [];
  for (const c of candidates) {
    if (seen.has(c.word)) continue;
    seen.add(c.word);
    keywords.push(c);
    if (keywords.length >= 5) break;
  }
  return keywords;
}

function postMatchesKeywords(post, keywords) {
  if (!keywords.length) return false;
  const text = (post.text || "").toLowerCase();
  const hits = keywords.filter(kw => text.includes(kw.word));
  // Require 2+ distinct keyword hits. A single hit — even a proper noun like "Trump" — is
  // too common across unrelated posts on a politics site to be a reliable match on its own.
  return hits.length >= 2;
}

app.get("/api/nerve-center/chatter", async (req, res) => {
  try {
    // 1. Get the frontpage stories (already cached from the homepage Frontpage box)
    const stories = await getSimpleFeed("frontpage");
    if (!stories.length) return res.json([]);

    // 2. Get our journalists'/outlets' Bluesky posts. Uses the UNDEDUPED list
    // (blueskyAllPostsCache), not the homepage's link-deduped blueskyCache — the homepage
    // box intentionally collapses multiple posts about the same article down to one, but
    // that would silently drop a journalist's own commentary whenever it links the same
    // article an outlet already posted, which is exactly the content this panel exists to
    // surface. fetchBlueskyPopular() populates both caches in the same fetch.
    const now = Date.now();
    if (now - blueskyAllPostsCache.fetchedAt > BLUESKY_CACHE_TTL_MS) {
      const data = await fetchBlueskyPopular(); // side effect: also refreshes blueskyAllPostsCache
      blueskyCache = { data, fetchedAt: now };
    }
    const posts = blueskyAllPostsCache.data;

    // 3. For each story, find any Bluesky posts from our journalists that match
    const result = stories.map(story => {
      const keywords = extractKeywords(story.title);
      const matches = posts.filter(post => postMatchesKeywords(post, keywords));
      return {
        story: story.title,
        storyLink: story.link,
        keywords: keywords.map(k => k.word),
        chatter: matches.map(p => ({
          outlet: p.outlet,
          feedType: p.feedType,
          text: p.text,
          blueskyUrl: p.blueskyUrl,
          likeCount: p.likeCount,
          repostCount: p.repostCount,
          replyCount: p.replyCount,
          score: p.score,
          createdAt: p.createdAt,
        })).sort((a, b) => b.score - a.score),
      };
    }).filter(s => s.chatter.length > 0) // only stories where someone in our network said something
      .sort((a, b) => (b.chatter[0]?.score || 0) - (a.chatter[0]?.score || 0)); // lead with what's trending hardest on Bluesky

    res.json(result);
  } catch (err) {
    console.error("Nerve center chatter error:", err);
    res.json([]);
  }
});

// ---------- Curated "title feed" boxes — Actions, Frontpage, Climate ----------
// All three just pull item titles+links from a public RSS/Atom feed and cache
// them for a while. Same shape, different sources, so one generic fetcher
// backs all the routes below. `max` lets a box run longer/shorter than the rest.
const SIMPLE_FEEDS = {
  actions: { url: "https://susanrogan.substack.com/feed", max: 20 },       // Rogan's List
  frontpage: { url: "https://www.theguardian.com/us-news/rss", max: 20 },  // Guardian US — Scott Trust owned since 1936, structurally billionaire-proof
  climate: { url: "https://www.theguardian.com/environment/climate-crisis/rss", max: 20 }, // Guardian Climate Crisis feed
};
const SIMPLE_FEED_CACHE_TTL_MS = 20 * 60 * 1000; // 20 minutes
const simpleFeedCache = Object.fromEntries(
  Object.keys(SIMPLE_FEEDS).map(key => [key, { data: [], fetchedAt: 0 }])
);

async function fetchSimpleFeed(url, max) {
  const r = await fetch(url, { headers: { "User-Agent": "n38-cms/1.0 (+https://news-for-38-year-olds.onrender.com)" } });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const xml = await r.text();
  const parsed = xmlParser.parse(xml);
  const items = extractItems(parsed);
  return items
    .filter(it => it.title && it.link)
    .slice(0, max || 8)
    .map((it, i) => ({
      title: stripHtml(it.title),
      link: it.link,
      // Preview data (excerpt + thumbnail) only needed for the top item — no point
      // carrying it for the rest of a 20-item list.
      excerpt: i === 0 ? truncate(stripHtml(it.summary || ""), 200) : undefined,
      image: i === 0 ? (it.image || undefined) : undefined,
    }));
}

async function getSimpleFeed(key) {
  const now = Date.now();
  const cache = simpleFeedCache[key];
  if (now - cache.fetchedAt > SIMPLE_FEED_CACHE_TTL_MS) {
    try {
      const data = await fetchSimpleFeed(SIMPLE_FEEDS[key].url, SIMPLE_FEEDS[key].max);
      simpleFeedCache[key] = { data, fetchedAt: now };
    } catch (err) {
      console.error(`${key} feed error:`, err.message);
      // leave the stale cache in place and try again on the next request
    }
  }
  return simpleFeedCache[key].data;
}

app.get("/api/actions-feed", async (req, res) => res.json(await getSimpleFeed("actions")));
app.get("/api/frontpage-feed", async (req, res) => res.json(await getSimpleFeed("frontpage")));
app.get("/api/climate-feed", async (req, res) => res.json(await getSimpleFeed("climate")));

// ---------- National average gas price (eyebrow-bar stat) ----------
// AAA's Fuel Gauge Report page has no public JSON API, so this scrapes the
// "Today's AAA National Average $X.XXX" text off their public HTML page —
// same fail-soft, cached philosophy as SIMPLE_FEEDS above, just a regex
// pull instead of an RSS parse. Updates once a day on AAA's end, so a long
// cache TTL is fine.
const GAS_PRICE_URL = "https://gasprices.aaa.com/";
const GAS_PRICE_CACHE_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours
let gasPriceCache = { price: null, fetchedAt: 0 };

async function fetchNationalGasPrice() {
  const r = await fetch(GAS_PRICE_URL, { headers: { "User-Agent": "Mozilla/5.0 (compatible; n38-cms/1.0; +https://news-for-38-year-olds.onrender.com)" } });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const html = await r.text();
  const m = html.match(/Today['’]s AAA\s*National Average[\s\S]{0,80}?\$(\d\.\d{2,3})/i);
  if (!m) throw new Error("Could not find national average in page");
  return Number(m[1]);
}

async function getNationalGasPrice() {
  const now = Date.now();
  if (now - gasPriceCache.fetchedAt > GAS_PRICE_CACHE_TTL_MS) {
    try {
      const price = await fetchNationalGasPrice();
      gasPriceCache = { price, fetchedAt: now };
    } catch (err) {
      console.error("gas price fetch error:", err.message);
      // leave stale cache (or null) in place, try again next request
    }
  }
  return gasPriceCache.price;
}

// Store links for the homepage and the in-app "Get the app" strip. Set
// PLAY_STORE_URL in Render once Google Play has a public listing and Android
// visitors switch from the beta steps to the store link, with no redeploy.
const PLAY_STORE_URL = /^https:\/\/play\.google\.com\//.test(process.env.PLAY_STORE_URL || "") ? process.env.PLAY_STORE_URL : null;
app.get("/api/app-links", (req, res) => {
  res.set("Cache-Control", "public, max-age=60");
  res.json({ ios: "https://apps.apple.com/us/app/source-news-reader/id6814234005", android: PLAY_STORE_URL });
});
app.get("/api/gas-price", async (req, res) => res.json({ price: await getNationalGasPrice() }));

// ---------- Climate metrics (SOURCE! Desktop side panel) ----------
// Four independent, fail-soft, cached fetches. Each hides itself on the
// frontend if it comes back null — same "hide, don't show broken/empty
// state" convention used everywhere else outbound in this codebase (gas
// price, Videos box, Bluesky box). None of these can be verified from
// the sandbox (no egress to gml.noaa.gov/data.giss.nasa.gov/nsidc.org/
// ncei.noaa.gov) — same class of feature as the gas price scrape and the
// Bluesky bot: correct in principle, real hit-rate is a live-only check
// once deployed. Of the four, the disaster count is the least reliable
// — it's scraped from a summary sentence on a page, not a clean data
// file, and NOAA's page copy could change wording at any time.

const CLIMATE_CACHE_TTL_MS = 12 * 60 * 60 * 1000; // 12 hours — none of these update faster than daily

// CO2 — Mauna Loa Observatory, NOAA Global Monitoring Laboratory. Weekly
// text file, comment lines start with '#'. Rather than assume an exact
// column position (format has varied across NOAA's own file revisions),
// take the last real line and pick out the first token that parses as a
// plausible ppm reading (350–500) — robust to minor column-order drift.
const CO2_URL = "https://gml.noaa.gov/webdata/ccgg/trends/co2/co2_weekly_mlo.txt";
const CO2_PRE_INDUSTRIAL_PPM = 280;
let co2Cache = { ppm: null, fetchedAt: 0 };

async function fetchCO2Ppm() {
  const r = await fetch(CO2_URL, { headers: { "User-Agent": "Mozilla/5.0 (compatible; n38-cms/1.0; +https://news-for-38-year-olds.onrender.com)" } });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const text = await r.text();
  const lines = text.split("\n").map(l => l.trim()).filter(l => l && !l.startsWith("#"));
  for (let i = lines.length - 1; i >= 0; i--) {
    const tokens = lines[i].split(/\s+/);
    const ppm = tokens.map(Number).find(n => Number.isFinite(n) && n >= 350 && n <= 500);
    if (ppm) return Math.round(ppm * 100) / 100;
  }
  throw new Error("No plausible CO2 reading found");
}

async function getCO2Ppm() {
  const now = Date.now();
  if (now - co2Cache.fetchedAt > CLIMATE_CACHE_TTL_MS) {
    try {
      co2Cache = { ppm: await fetchCO2Ppm(), fetchedAt: now };
    } catch (err) {
      console.error("CO2 fetch error:", err.message);
    }
  }
  return co2Cache.ppm;
}

app.get("/api/co2-ppm", async (req, res) => res.json({ ppm: await getCO2Ppm(), preIndustrial: CO2_PRE_INDUSTRIAL_PPM }));

// Global temperature anomaly — NASA GISTEMP, annual (J-D) mean relative
// to the 1951–1980 baseline. CSV, header row names the columns so we
// look up "J-D" by name rather than assuming a fixed index. NASA's own
// values are already decimal Celsius (e.g. "1.19"), but guard for a
// hundredths-encoded variant (e.g. "119") just in case a future format
// revision drops the decimal point.
const TEMP_ANOMALY_URL = "https://data.giss.nasa.gov/gistemp/tabledata_v4/GLB.Ts+dSST.csv";
let tempAnomalyCache = { anomaly: null, fetchedAt: 0 };

async function fetchTempAnomaly() {
  const r = await fetch(TEMP_ANOMALY_URL, { headers: { "User-Agent": "Mozilla/5.0 (compatible; n38-cms/1.0; +https://news-for-38-year-olds.onrender.com)" } });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const text = await r.text();
  const lines = text.split("\n").map(l => l.trim()).filter(Boolean);
  const headerLine = lines.find(l => l.includes("J-D"));
  if (!headerLine) throw new Error("Could not find header row");
  const headers = headerLine.split(",").map(h => h.trim());
  const jdIndex = headers.indexOf("J-D");
  if (jdIndex < 0) throw new Error("No J-D column");
  for (let i = lines.length - 1; i >= 0; i--) {
    const cells = lines[i].split(",").map(c => c.trim());
    if (cells === headers || !/^\d{4}$/.test(cells[0])) continue;
    let val = Number(cells[jdIndex]);
    if (!Number.isFinite(val) || cells[jdIndex] === "***") continue;
    if (Math.abs(val) > 10) val = val / 100; // hundredths-encoded fallback
    return Math.round(val * 100) / 100;
  }
  throw new Error("No plausible annual anomaly found");
}

async function getTempAnomaly() {
  const now = Date.now();
  if (now - tempAnomalyCache.fetchedAt > CLIMATE_CACHE_TTL_MS) {
    try {
      tempAnomalyCache = { anomaly: await fetchTempAnomaly(), fetchedAt: now };
    } catch (err) {
      console.error("Temp anomaly fetch error:", err.message);
    }
  }
  return tempAnomalyCache.anomaly;
}

app.get("/api/temp-anomaly", async (req, res) => res.json({ anomaly: await getTempAnomaly(), baseline: "1951–1980 average" }));

// Arctic sea ice extent — NSIDC daily CSV (Sea Ice Index), million km².
// Header names columns explicitly; look up "Extent" by name.
const SEA_ICE_URL = "https://noaadata.apps.nsidc.org/NOAA/G02135/north/daily/data/N_seaice_extent_daily_v3.0.csv";
let seaIceCache = { extent: null, fetchedAt: 0 };

async function fetchSeaIceExtent() {
  const r = await fetch(SEA_ICE_URL, { headers: { "User-Agent": "Mozilla/5.0 (compatible; n38-cms/1.0; +https://news-for-38-year-olds.onrender.com)" } });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const text = await r.text();
  const lines = text.split("\n").map(l => l.trim()).filter(Boolean);
  const headerLine = lines.find(l => /extent/i.test(l));
  if (!headerLine) throw new Error("Could not find header row");
  const headers = headerLine.split(",").map(h => h.trim().toLowerCase());
  const extentIndex = headers.indexOf("extent");
  if (extentIndex < 0) throw new Error("No extent column");
  for (let i = lines.length - 1; i >= 0; i--) {
    const cells = lines[i].split(",").map(c => c.trim());
    const val = Number(cells[extentIndex]);
    if (Number.isFinite(val) && val > 0 && val < 20) return Math.round(val * 100) / 100;
  }
  throw new Error("No plausible extent reading found");
}

async function getSeaIceExtent() {
  const now = Date.now();
  if (now - seaIceCache.fetchedAt > CLIMATE_CACHE_TTL_MS) {
    try {
      seaIceCache = { extent: await fetchSeaIceExtent(), fetchedAt: now };
    } catch (err) {
      console.error("Sea ice fetch error:", err.message);
    }
  }
  return seaIceCache.extent;
}

app.get("/api/sea-ice", async (req, res) => res.json({ extent: await getSeaIceExtent() }));

// Billion-dollar disaster count — NOAA NCEI. Least reliable of the four:
// scraped from a summary sentence on a public page, not a clean data
// file, so a copy change on NOAA's end could break the regex silently
// (fails soft to null either way — the panel just hides this module).
const DISASTER_URL = "https://www.ncei.noaa.gov/access/billions/";
let disasterCache = { count: null, fetchedAt: 0 };

async function fetchDisasterCount() {
  const r = await fetch(DISASTER_URL, { headers: { "User-Agent": "Mozilla/5.0 (compatible; n38-cms/1.0; +https://news-for-38-year-olds.onrender.com)" } });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const html = await r.text();
  const m = html.match(/(\d{1,3})\s*(?:confirmed\s*)?(?:weather\s*(?:and|&)?\s*climate\s*)?(?:billion[\s-]dollar)?\s*disaster[s]?/i);
  if (!m) throw new Error("Could not find disaster count on page");
  return Number(m[1]);
}

async function getDisasterCount() {
  const now = Date.now();
  if (now - disasterCache.fetchedAt > CLIMATE_CACHE_TTL_MS) {
    try {
      disasterCache = { count: await fetchDisasterCount(), fetchedAt: now };
    } catch (err) {
      console.error("Disaster count fetch error:", err.message);
    }
  }
  return disasterCache.count;
}

app.get("/api/climate-disasters", async (req, res) => res.json({ count: await getDisasterCount(), year: new Date().getFullYear() }));

// ---------- YouTube video feed (curated, not algorithmic) ----------
// Pulls each curated channel's "uploads" playlist via playlistItems.list
// (~1 quota unit/call, vs. 100 for search.list). Thumbnail+link-out only,
// no embedded players — matches the Bluesky box's page-weight philosophy.
const YOUTUBE_API_KEY = process.env.YOUTUBE_API_KEY || "";
const youtubeUploadsPlaylistCache = new Map(); // identifier -> {playlistId, channelTitle, thumbnail, cachedAt}
const YOUTUBE_PLAYLIST_CACHE_TTL_MS = 24 * 60 * 60 * 1000; // 24h — channel->playlist mapping barely ever changes

async function resolveYoutubeUploadsPlaylist(identifier) {
  if (!YOUTUBE_API_KEY) throw new Error("YOUTUBE_API_KEY not configured");
  const cached = youtubeUploadsPlaylistCache.get(identifier);
  if (cached && Date.now() - cached.cachedAt < YOUTUBE_PLAYLIST_CACHE_TTL_MS) return cached;

  const base = "https://www.googleapis.com/youtube/v3/channels";
  const looksLikeChannelId = /^UC[a-zA-Z0-9_-]{22}$/.test(identifier);
  const attempts = looksLikeChannelId
    ? [`id=${encodeURIComponent(identifier)}`]
    : [`forHandle=${encodeURIComponent(identifier.replace(/^@/, ""))}`, `forUsername=${encodeURIComponent(identifier)}`];

  let channel = null;
  for (const qs of attempts) {
    const resp = await fetch(`${base}?part=contentDetails,snippet&${qs}&key=${YOUTUBE_API_KEY}`);
    if (!resp.ok) continue;
    const json = await resp.json();
    if (json.items?.[0]) { channel = json.items[0]; break; }
  }
  if (!channel) throw new Error(`YouTube channel not found for "${identifier}"`);

  const result = {
    playlistId: channel.contentDetails?.relatedPlaylists?.uploads,
    channelTitle: channel.snippet?.title || identifier,
    thumbnail: channel.snippet?.thumbnails?.medium?.url || channel.snippet?.thumbnails?.default?.url || "",
    cachedAt: Date.now(),
  };
  if (!result.playlistId) throw new Error(`No uploads playlist for "${identifier}"`);
  youtubeUploadsPlaylistCache.set(identifier, result);
  return result;
}

async function fetchChannelVideos(identifier, outletName) {
  const { playlistId, channelTitle, thumbnail: channelThumb } = await resolveYoutubeUploadsPlaylist(identifier);
  const url = `https://www.googleapis.com/youtube/v3/playlistItems?part=snippet&maxResults=5&playlistId=${encodeURIComponent(playlistId)}&key=${YOUTUBE_API_KEY}`;
  const resp = await fetch(url);
  if (!resp.ok) throw new Error(`playlistItems ${resp.status} for ${identifier}`);
  const json = await resp.json();
  return (json.items || []).map(item => {
    const s = item.snippet || {};
    const videoId = s.resourceId?.videoId;
    return {
      channel: outletName || channelTitle,
      channelThumbnail: channelThumb,
      title: s.title || "",
      thumbnail: s.thumbnails?.maxres?.url || s.thumbnails?.high?.url || s.thumbnails?.medium?.url || s.thumbnails?.default?.url || "",
      url: videoId ? `https://www.youtube.com/watch?v=${videoId}` : null,
      published_at: s.publishedAt || null,
    };
  }).filter(v => v.url && v.title);
}

const YOUTUBE_VIDEO_CACHE_TTL_MS = 30 * 60 * 1000; // 30 minutes
let youtubeVideoCache = { data: [], fetchedAt: 0 };

async function getVideoFeed() {
  if (!YOUTUBE_API_KEY) return []; // fail soft — box just won't render
  const now = Date.now();
  if (now - youtubeVideoCache.fetchedAt < YOUTUBE_VIDEO_CACHE_TTL_MS) return youtubeVideoCache.data;

  const channels = await dbAll(
    `SELECT outlet, youtube_channel_id, tip_url, subscribe_url FROM feeds WHERE youtube_channel_id IS NOT NULL AND youtube_channel_id != '' AND submission_status = 'approved'`
  );
  const results = await Promise.allSettled(
    channels.map(c => fetchChannelVideos(c.youtube_channel_id, c.outlet))
  );
  results.filter(r => r.status === "rejected").forEach(r => console.error("YouTube fetch failed:", r.reason?.message || r.reason));

  // Round-robin interleave by channel, each channel's own videos sorted
  // newest-first internally, rather than one flat sort across everything.
  // A prolific channel (e.g. a cable-news account posting many clips a day)
  // would otherwise crowd out slower-posting channels entirely, especially
  // in a capped teaser list — this keeps the curated list actually diverse.
  // Attach each channel's tip/subscribe link (from its feeds row) to its
  // videos so the client's Support button needs no extra lookup.
  const perChannel = results
    .map((r, i) => r.status === "fulfilled"
      ? { status: "fulfilled", value: r.value.map(v => ({ ...v, tip_url: channels[i].tip_url || null, subscribe_url: channels[i].subscribe_url || null })) }
      : r)
    .filter(r => r.status === "fulfilled")
    .map(r => [...r.value].sort((a, b) => new Date(b.published_at) - new Date(a.published_at)))
    .filter(list => list.length > 0);

  const all = [];
  let round = 0;
  while (perChannel.some(list => list.length > round)) {
    for (const list of perChannel) {
      if (list[round]) all.push(list[round]);
    }
    round++;
  }

  youtubeVideoCache = { data: all, fetchedAt: now };
  return all;
}

app.get("/api/video-feed", async (req, res) => {
  try {
    res.json(await getVideoFeed());
  } catch (err) {
    console.error("Video feed error:", err);
    res.json(youtubeVideoCache.data); // fail soft — never break the page over this
  }
});

// ---------- reader-submitted YouTube channel suggestions ----------
// Simple per-IP cooldown (in-memory, not persistent across restarts — fine
// at this scale) plus a honeypot field the frontend form must include as a
// visually-hidden input. Validates the channel actually resolves on YouTube
// before saving, so typos/fake channels never even hit the pending queue.
const suggestCooldowns = new Map(); // ip -> last-submit timestamp
const SUGGEST_COOLDOWN_MS = 60 * 1000;

app.post("/api/video-feed/suggest", async (req, res) => {
  const { channel, website } = req.body || {};
  if (website) return res.json({ ok: true }); // honeypot tripped — pretend success, do nothing
  if (!channel || !String(channel).trim()) return res.status(400).json({ error: "Channel is required." });
  if (!YOUTUBE_API_KEY) return res.status(503).json({ error: "Video suggestions aren't available right now." });

  const ip = req.ip || req.headers["x-forwarded-for"] || "unknown";
  const last = suggestCooldowns.get(ip) || 0;
  if (Date.now() - last < SUGGEST_COOLDOWN_MS) {
    return res.status(429).json({ error: "Please wait a moment before suggesting another channel." });
  }

  const identifier = normalizeYoutubeChannel(channel);
  let resolved;
  try {
    resolved = await resolveYoutubeUploadsPlaylist(identifier);
  } catch (err) {
    return res.status(400).json({ error: "Couldn't find that channel on YouTube — double-check the handle or URL." });
  }

  const existing = await dbGet(`SELECT id FROM feeds WHERE youtube_channel_id = ?`, [identifier]);
  if (existing) return res.status(409).json({ error: "That channel has already been suggested." });

  suggestCooldowns.set(ip, Date.now());
  await dbRun(
    `INSERT INTO feeds (outlet, default_author, feed_url, tip_url, subscribe_url, fallback_beat, beat_keywords, items_per_feed, bluesky_handle, feed_type, youtube_channel_id, submission_status)
     VALUES (?, '', NULL, '', '', 'Indie Media', '{}', 3, '', 'outlet', ?, 'pending')`,
    [resolved.channelTitle, identifier]
  );
  res.json({ ok: true });
});

app.post("/api/feeds/:id/approve", requireAdmin, async (req, res) => {
  await dbRun(`UPDATE feeds SET submission_status = 'approved' WHERE id = ?`, [req.params.id]);
  res.json({ ok: true });
});

// ---------- admin moderation: reader-submitted custom RSS sources ----------
// Same shape as the YouTube channel approve/reject flow above. Approving a
// custom source only affects whether it can show up in OTHERS' view/clone of
// a mix (see resolveMixSources/decision #5) — it already powers the
// submitting reader's own wire regardless of status. Rejecting reuses the
// existing per-owner DELETE route below (no separate admin-delete endpoint —
// an admin rejecting one is functionally the same row removal).
// Quick one-off diagnostic: how many reader-submitted custom sources
// actually exist right now, and how spread out across readers — informs
// whether a "Rest of the World" pooled-search tab launches with real
// content or starts empty (same call already made once for the Topics
// taxonomy). Not wired to any UI, just a number to check via curl.
app.get("/api/admin/custom-sources-count", requireAdmin, async (req, res) => {
  const total = await dbGet(`SELECT COUNT(*) AS n FROM user_custom_sources`);
  const approved = await dbGet(`SELECT COUNT(*) AS n FROM user_custom_sources WHERE submission_status = 'approved'`);
  const pending = await dbGet(`SELECT COUNT(*) AS n FROM user_custom_sources WHERE submission_status = 'pending'`);
  const distinctUsers = await dbGet(`SELECT COUNT(DISTINCT user_id) AS n FROM user_custom_sources`);
  res.json({
    total: total.n,
    approved: approved.n,
    pending: pending.n,
    distinct_readers: distinctUsers.n,
  });
});

app.get("/api/admin/pending-custom-sources", requireAdmin, async (req, res) => {
  const rows = await dbAll(
    `SELECT ucs.id, ucs.name, ucs.feed_url, ucs.created_at, u.email AS submitted_by
     FROM user_custom_sources ucs JOIN users u ON u.id = ucs.user_id
     WHERE ucs.submission_status = 'pending' ORDER BY ucs.created_at ASC`
  );
  res.json(rows);
});

app.post("/api/admin/custom-sources/:id/approve", requireAdmin, async (req, res) => {
  await dbRun(`UPDATE user_custom_sources SET submission_status = 'approved' WHERE id = ?`, [req.params.id]);
  res.json({ ok: true });
});

app.delete("/api/admin/custom-sources/:id", requireAdmin, async (req, res) => {
  await dbRun(`DELETE FROM user_custom_sources WHERE id = ?`, [req.params.id]);
  res.json({ ok: true });
});

// Accepts either the stored value ('journalist') or the newer display-facing
// word ('individual') from any input source (bulk paste, suggest form, admin
// single-add, a future mobile client) and always resolves to the one value
// actually stored in the DB. Display layer was renamed to Individual/
// Organization; the stored feed_type enum deliberately was NOT, to avoid
// touching every feed_type === 'journalist' read-path in this file for a
// copy-only change. This is the one place that normalization has to happen
// consistently, regardless of which endpoint the input comes through.
function normalizeFeedType(input) {
  return ["journalist", "individual"].includes(String(input || "").trim().toLowerCase())
    ? "journalist"
    : "outlet";
}

// ---------- Feature A: suggest an outlet or journalist (public, unified feeds queue) ----------
// A PUBLIC suggestion — becomes a real shared outlet/journalist row in the
// curated `feeds` table (submission_status='pending'), NOT the private
// user_custom_sources flow. Reuses the exact same submission_status/approve
// pattern already used for reader-suggested YouTube channels — a suggested
// outlet/journalist just lands in the same pending queue admin already sees.
async function blueskyHandleResolves(handle) {
  const url = `https://public.api.bsky.app/xrpc/app.bsky.actor.getProfile?actor=${encodeURIComponent(handle)}`;
  const resp = await fetch(url, { signal: AbortSignal.timeout(8000) });
  if (!resp.ok) return false;
  const data = await resp.json();
  return Boolean(data && data.did);
}

const feedSuggestCooldowns = new Map(); // ip -> last-submit timestamp (separate from the YouTube suggest cooldown map)

app.post("/api/feeds/suggest", async (req, res) => {
  const { outlet, type, feed_url, bluesky_handle, website } = req.body || {};
  if (website) return res.json({ ok: true }); // honeypot tripped — pretend success, do nothing

  const outletName = String(outlet || "").trim();
  if (!outletName) return res.status(400).json({ error: "A name for the outlet or journalist is required." });
  const feedType = normalizeFeedType(type);
  const feedUrl = String(feed_url || "").trim();
  const handle = normalizeHandle(bluesky_handle);

  if (feedType === "journalist" && !handle) {
    return res.status(400).json({ error: "Individual suggestions need a Bluesky handle." });
  }
  if (feedType === "outlet" && !feedUrl && !handle) {
    return res.status(400).json({ error: "Outlet suggestions need an RSS feed URL, a Bluesky handle, or both." });
  }
  if (feedUrl && !/^https?:\/\//i.test(feedUrl)) {
    return res.status(400).json({ error: "Feed URL must be a valid http(s) URL." });
  }

  const ip = req.ip || req.headers["x-forwarded-for"] || "unknown";
  const last = feedSuggestCooldowns.get(ip) || 0;
  if (Date.now() - last < SUGGEST_COOLDOWN_MS) {
    return res.status(429).json({ error: "Please wait a moment before suggesting another source." });
  }

  // dedupe against anything already in the curated table, pending or approved
  const existingByName = await dbGet(`SELECT id FROM feeds WHERE LOWER(outlet) = LOWER(?)`, [outletName]);
  if (existingByName) return res.status(409).json({ error: "A source with that name has already been suggested or added." });
  if (feedUrl) {
    const existingByUrl = await dbGet(`SELECT id FROM feeds WHERE feed_url = ?`, [feedUrl]);
    if (existingByUrl) return res.status(409).json({ error: "That feed URL has already been suggested or added." });
  }
  if (handle) {
    const existingByHandle = await dbGet(`SELECT id FROM feeds WHERE bluesky_handle = ?`, [handle]);
    if (existingByHandle) return res.status(409).json({ error: "That Bluesky handle has already been suggested or added." });
  }

  // Live-validate before it ever hits the pending queue — same spirit as the
  // YouTube channel suggest flow and the custom-sources RSS validation.
  if (feedUrl) {
    try {
      const resp = await fetchWithSSRFGuard(feedUrl, { timeoutMs: 8000 });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const xml = await readTextWithLimit(resp, 2 * 1024 * 1024);
      const parsed = xmlParser.parse(xml);
      const items = extractItems(parsed).filter((it) => it.title && it.link);
      if (items.length === 0) throw new Error("no items found");
    } catch (err) {
      return res.status(400).json({ error: "Couldn't read that as an RSS/Atom feed — double-check the URL." });
    }
  }
  if (handle) {
    let resolves = false;
    try { resolves = await blueskyHandleResolves(handle); } catch { resolves = false; }
    if (!resolves) {
      return res.status(400).json({ error: "Couldn't find that Bluesky handle — double-check it." });
    }
  }

  feedSuggestCooldowns.set(ip, Date.now());
  const info = await dbRun(
    `INSERT INTO feeds (outlet, default_author, feed_url, tip_url, subscribe_url, fallback_beat, beat_keywords, items_per_feed, bluesky_handle, feed_type, youtube_channel_id, submission_status)
     VALUES (?, '', ?, '', '', 'Indie Media', '{}', 3, ?, ?, NULL, 'pending')`,
    [outletName, feedType === "journalist" ? null : (feedUrl || null), handle, feedType]
  );
  res.json({ id: info.lastInsertRowid, ok: true });
});

app.get("/go/:id", async (req, res) => {
  const row = await dbGet(`SELECT link FROM dispatches WHERE id = ?`, [req.params.id]);
  if (!row) return res.status(404).send("Not found");
  let target;
  try {
    target = new URL(row.link);
  } catch {
    return res.status(400).send("Invalid redirect URL");
  }
  if (target.protocol !== "http:" && target.protocol !== "https:") {
    return res.status(400).send("Invalid redirect URL");
  }
  await dbRun(`INSERT INTO clicks (dispatch_id) VALUES (?)`, [req.params.id]);
  res.redirect(302, target.toString());
});

app.post("/api/track-view", async (req, res) => {
  const { view_type } = req.body || {};
  await dbRun(`INSERT INTO page_views (view_type) VALUES (?)`, [view_type || "unknown"]);
  res.json({ ok: true });
});

// Homepage headline A/B test. Anonymous: stores only variant + event + day + a count.
const HOME_AB_EVENTS = new Set(["view", "ios_click", "android_click", "web_click", "xoff_click"]);
const homeAbHits = new Map(); // ip -> { start, count } (in-memory rate limit, never persisted)
app.post("/api/home-ab", async (req, res) => {
  try {
    const { v, e } = req.body || {};
    if (!["a", "b", "c", "d"].includes(v) || !HOME_AB_EVENTS.has(e)) return res.status(400).json({ ok: false });
    const ip = req.ip || req.headers["x-forwarded-for"] || "unknown";
    const now = Date.now();
    const rec = homeAbHits.get(ip);
    if (!rec || now - rec.start > 60000) homeAbHits.set(ip, { start: now, count: 1 });
    else if (++rec.count > 20) return res.status(429).json({ ok: false });
    if (homeAbHits.size > 5000) homeAbHits.clear();
    await dbRun(
      `INSERT INTO home_ab (variant, event, day, n) VALUES (?, ?, date('now'), 1)
       ON CONFLICT(variant, event, day) DO UPDATE SET n = n + 1`,
      [v, e]
    );
    res.json({ ok: true });
  } catch (err) {
    console.error("[home-ab]", err);
    res.status(500).json({ ok: false });
  }
});

app.post("/api/track-tip", async (req, res) => {
  const { dispatch_id, amount } = req.body || {};
  await dbRun(`INSERT INTO tip_clicks (dispatch_id, amount) VALUES (?, ?)`, [dispatch_id || null, amount || 0]);
  res.json({ ok: true });
});

// ---------- admin write endpoints: dispatches ----------
app.post("/api/dispatches", requireAdmin, async (req, res) => {
  const { name, outlet, beat, date, headline, excerpt, link, tip_url, subscribe_url, pinned } = req.body;
  if (!name || !outlet || !beat || !headline || !link) {
    return res.status(400).json({ error: "name, outlet, beat, headline, and link are required" });
  }
  try {
    const info = await dbRun(
      `INSERT INTO dispatches (name, outlet, beat, date, headline, excerpt, link, tip_url, subscribe_url, pinned)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [name, outlet, beat, date || "", headline, excerpt || "", link, tip_url || "", subscribe_url || "", pinned ? 1 : 0]
    );
    res.json({ id: info.lastInsertRowid });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.put("/api/dispatches/:id", requireAdmin, async (req, res) => {
  const { name, outlet, beat, date, headline, excerpt, link, tip_url, subscribe_url, pinned } = req.body;
  await dbRun(
    `UPDATE dispatches SET name=?, outlet=?, beat=?, date=?, headline=?, excerpt=?, link=?, tip_url=?, subscribe_url=?, pinned=? WHERE id=?`,
    [name, outlet, beat, date || "", headline, excerpt || "", link, tip_url || "", subscribe_url || "", pinned ? 1 : 0, req.params.id]
  );
  res.json({ ok: true });
});

app.delete("/api/dispatches/:id", requireAdmin, async (req, res) => {
  await dbRun(`DELETE FROM dispatches WHERE id = ?`, [req.params.id]);
  res.json({ ok: true });
});

// ---------- editor headlines (always manual, never from feeds) ----------
app.get("/api/headlines", async (req, res) => {
  const rows = await dbAll(`SELECT * FROM headlines ORDER BY sort_order ASC, id ASC`);
  res.json(rows);
});

app.post("/api/headlines", requireAdmin, async (req, res) => {
  const { text, subhead, link, image_url, sort_order } = req.body;
  if (!text) return res.status(400).json({ error: "text is required" });
  const info = await dbRun(
    `INSERT INTO headlines (text, subhead, link, image_url, sort_order) VALUES (?, ?, ?, ?, ?)`,
    [text, subhead || "", link || "", image_url || "", sort_order || 0]
  );
  res.json({ id: info.lastInsertRowid });
});

app.put("/api/headlines/:id", requireAdmin, async (req, res) => {
  const { text, subhead, link, image_url, sort_order } = req.body;
  await dbRun(
    `UPDATE headlines SET text=?, subhead=?, link=?, image_url=?, sort_order=? WHERE id=?`,
    [text, subhead || "", link || "", image_url || "", sort_order || 0, req.params.id]
  );
  res.json({ ok: true });
});

app.delete("/api/headlines/:id", requireAdmin, async (req, res) => {
  await dbRun(`DELETE FROM headlines WHERE id = ?`, [req.params.id]);
  res.json({ ok: true });
});

// ---------- stats ----------
app.get("/api/stats", requireAdmin, async (req, res) => {
  const totalDispatches = (await dbGet(`SELECT COUNT(*) AS n FROM dispatches`)).n;
  const totalClicks = (await dbGet(`SELECT COUNT(*) AS n FROM clicks`)).n;
  const totalTips = await dbGet(`SELECT COUNT(*) AS n, COALESCE(SUM(amount),0) AS sum FROM tip_clicks`);
  const viewsByType = await dbAll(`SELECT view_type, COUNT(*) AS n FROM page_views GROUP BY view_type`);
  const topByClicks = await dbAll(
    `SELECT d.id, d.headline, d.outlet, d.name, COUNT(c.id) AS clicks
     FROM dispatches d LEFT JOIN clicks c ON c.dispatch_id = d.id
     GROUP BY d.id ORDER BY clicks DESC LIMIT 10`
  );
  const bySection = await dbAll(
    `SELECT d.beat, COUNT(DISTINCT d.id) AS stories, COUNT(c.id) AS clicks
     FROM dispatches d LEFT JOIN clicks c ON c.dispatch_id = d.id
     GROUP BY d.beat ORDER BY clicks DESC`
  );
  res.json({
    totalDispatches,
    totalClicks,
    totalTipClicks: totalTips.n,
    totalTipAmountEstimate: totalTips.sum,
    viewsByType,
    topByClicks,
    bySection,
  });
});

// ---------- admin usage snapshot (reader accounts + Pack adoption) ----------
// Read-only, admin-token gated. Uses only data already stored; returns
// aggregate counts and public Pack names, NEVER emails. Account queries
// hit small tables. Traffic counts scan page_views/clicks (no ts index),
// so they only run with ?traffic=1 to protect Turso reads.
//   GET /api/admin/usage                    (header: x-admin-token)
//   GET /api/admin/usage?exclude=1,2,7      (leave test/reviewer user ids out)
//   GET /api/admin/usage?traffic=1          (adds page view / click counts)
// ---------- Rising outlets (admin-only review queue) ----------
// Looks at the public posts of the Bluesky accounts already listed in `feeds`
// and surfaces sites they link to that SOURCE! doesn't carry yet, so an editor
// can decide what to add. Nothing here reaches readers, and no like, repost or
// reply counts are read or returned: only who linked, what, and when.
const RISING_CACHE_MS = 6 * 60 * 60 * 1000;
const RISING_IGNORED_KEY = "rising_ignored";
let risingCache = null; // { at, handles, posts: [{ handle, outlet, url, title, at }] }
const RISING_SKIP = new Set([
  "bsky.app", "bsky.social", "x.com", "twitter.com", "t.co", "youtube.com", "youtu.be", "facebook.com", "fb.com",
  "instagram.com", "tiktok.com", "threads.net", "reddit.com", "linkedin.com", "google.com", "apple.com", "spotify.com",
  "wikipedia.org", "archive.org", "archive.ph", "amazon.com", "patreon.com", "ko-fi.com", "gofundme.com", "actblue.com",
  "github.com", "substack.com", "beehiiv.com", "medium.com", "wordpress.com", "blogspot.com", "docs.google.com",
  "drive.google.com", "open.spotify.com", "podcasts.apple.com", "cnn.com", "nytimes.com", "washingtonpost.com",
  "foxnews.com", "wsj.com", "apnews.com", "reuters.com", "nbcnews.com", "abcnews.go.com", "cbsnews.com",
]);
const RISING_PLATFORMS = ["substack.com", "beehiiv.com", "ghost.io", "medium.com", "wordpress.com", "blogspot.com", "buttondown.email"];
function risingSiteKey(urlOrHost) {
  let host = String(urlOrHost || "").toLowerCase();
  try { if (/^https?:\/\//.test(host)) host = new URL(host).hostname; } catch (e) { return ""; }
  host = host.replace(/^(www|m|amp|feeds?|rss)\./, "");
  if (RISING_PLATFORMS.some((p) => host.endsWith("." + p))) return host; // each publication is its own site
  const parts = host.split(".");
  if (parts.length <= 2) return host;
  const last = parts[parts.length - 1], second = parts[parts.length - 2];
  return last.length === 2 && ["co", "com", "org", "gov", "ac", "net"].includes(second) ? parts.slice(-3).join(".") : parts.slice(-2).join(".");
}
async function fetchRisingPosts(days) {
  if (process.env.RISING_FIXTURE_FILE) { // test hook: read posts from a file instead of the network
    const fs = await import("node:fs");
    return { handles: 0, posts: JSON.parse(fs.readFileSync(process.env.RISING_FIXTURE_FILE, "utf8")) };
  }
  const rows = await dbAll(`SELECT outlet, bluesky_handle FROM feeds WHERE bluesky_handle IS NOT NULL AND bluesky_handle != '' AND submission_status = 'approved' LIMIT 200`);
  const cutoff = Date.now() - days * 86400000;
  const posts = [];
  for (let i = 0; i < rows.length; i += 6) {
    await Promise.allSettled(rows.slice(i, i + 6).map(async (f) => {
      const url = `https://public.api.bsky.app/xrpc/app.bsky.feed.getAuthorFeed?actor=${encodeURIComponent(f.bluesky_handle)}&limit=40&filter=posts_no_replies`;
      const resp = await fetch(url, { headers: { "User-Agent": "n38-cms/1.0" } });
      if (!resp.ok) return;
      const json = await resp.json();
      for (const entry of json.feed || []) {
        const post = entry.post;
        if (!post || post.author?.handle !== f.bluesky_handle) continue; // skip reposts of others
        const at = new Date(post.record?.createdAt || post.indexedAt).getTime();
        if (!at || at < cutoff) continue;
        const ext = post.embed?.external || post.record?.embed?.external;
        if (!ext?.uri) continue;
        posts.push({ handle: f.bluesky_handle, outlet: f.outlet, url: ext.uri, title: String(ext.title || "").slice(0, 160), at });
      }
    }));
  }
  return { handles: rows.length, posts };
}
async function buildRising({ days, minSharers, refresh }) {
  if (refresh || !risingCache || Date.now() - risingCache.at > RISING_CACHE_MS || days > (risingCache.days || 0)) {
    const r = await fetchRisingPosts(days);
    risingCache = { at: Date.now(), days, handles: r.handles, posts: r.posts };
  }
  // Sites SOURCE! already carries: hosts of every feed, tip and subscribe URL.
  const known = new Set();
  for (const r of await dbAll(`SELECT feed_url, tip_url, subscribe_url FROM feeds`)) {
    for (const u of [r.feed_url, r.tip_url, r.subscribe_url]) { const k = risingSiteKey(u); if (k) known.add(k); }
  }
  let ignored = [];
  try { ignored = JSON.parse((await dbGet(`SELECT value FROM bot_state WHERE key = ?`, [RISING_IGNORED_KEY]))?.value || "[]"); } catch (e) { ignored = []; }
  const skip = new Set([...RISING_SKIP, ...ignored]);
  const bySite = new Map();
  for (const p of risingCache.posts) {
    if (p.at < Date.now() - days * 86400000) continue;
    const key = risingSiteKey(p.url);
    if (!key || known.has(key) || skip.has(key)) continue;
    const g = bySite.get(key) || { host: key, sharers: new Map(), example: null };
    if (!g.sharers.has(p.handle)) g.sharers.set(p.handle, p.outlet);
    if (!g.example || p.at > g.example.at) g.example = { title: p.title, url: p.url, handle: p.handle, at: p.at };
    bySite.set(key, g);
  }
  const candidates = [...bySite.values()]
    .filter((g) => g.sharers.size >= minSharers)
    .sort((a, b) => b.sharers.size - a.sharers.size || b.example.at - a.example.at)
    .slice(0, 40)
    .map((g) => ({ host: g.host, sharers: [...g.sharers].map(([handle, outlet]) => ({ handle, outlet })), example: g.example }));
  return { generated_at: new Date(risingCache.at).toISOString(), handles_scanned: risingCache.handles, candidates };
}
// Admin: reads every house podcast feed the way the importer would, from Render's network.
app.get("/api/admin/podcast-check", requireAdmin, async (req, res) => {
  const rows = await dbAll(`SELECT outlet, feed_url FROM feeds WHERE fallback_beat = 'Podcast' AND feed_url IS NOT NULL AND feed_url != '' ORDER BY outlet`);
  const out = await Promise.all(rows.map(async (r) => {
    const base = { outlet: r.outlet, feed_url: r.feed_url };
    try {
      const resp = await fetchWithSSRFGuard(r.feed_url, { timeoutMs: 10000 });
      if (!resp.ok) return { ...base, http: resp.status, result: "HTTP " + resp.status };
      const xml = await readCappedText(resp, 3 * 1024 * 1024);
      const items = extractItems(xmlParser.parse(xml)).filter((it) => it.title && it.link);
      const dates = items.map((it) => Date.parse(it.pubDate || "")).filter(Number.isFinite).sort((a, b) => b - a);
      return { ...base, http: resp.status, items: items.length, audio: items.filter((it) => it.isAudio).length, newest: dates.length ? new Date(dates[0]).toISOString() : null, result: items.length ? "ok" : "no items" };
    } catch (e) {
      return { ...base, http: 0, result: String(e?.message || e).slice(0, 120) };
    }
  }));
  res.json(out);
});

app.get("/api/admin/rising", requireAdmin, async (req, res) => {
  const days = Math.min(Math.max(parseInt(req.query.days, 10) || 7, 1), 30);
  const minSharers = Math.min(Math.max(parseInt(req.query.minSharers, 10) || 2, 1), 10);
  try {
    res.json(await buildRising({ days, minSharers, refresh: req.query.refresh === "1" }));
  } catch (e) {
    console.error("rising failed:", e?.message || e);
    res.status(500).json({ error: "Couldn't scan right now. Try again." });
  }
});
app.post("/api/admin/rising/ignore", requireAdmin, async (req, res) => {
  const key = risingSiteKey(String(req.body?.host || ""));
  if (!key) return res.status(400).json({ error: "host is required" });
  let ignored = [];
  try { ignored = JSON.parse((await dbGet(`SELECT value FROM bot_state WHERE key = ?`, [RISING_IGNORED_KEY]))?.value || "[]"); } catch (e) { ignored = []; }
  if (!ignored.includes(key)) ignored.push(key);
  await dbRun(`INSERT INTO bot_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`, [RISING_IGNORED_KEY, JSON.stringify(ignored.slice(-500))]);
  res.json({ ok: true, ignored: ignored.length });
});

// ---------- Source Doctor (admin only): feed health + Support-link proposals ----------
// Slice 1: health scan of every approved registry feed. Slice 3: Support-link
// proposals found on each outlet's own site. Nothing here changes the feeds
// table until an admin approves a proposal. Reuses fetchWithSSRFGuard, so the
// same private-address blocking applies. Admin-only, no reader data touched.
const DOCTOR_BATCH_DEFAULT = 12;
const DOCTOR_BATCH_MAX = 30;
const DOCTOR_CONCURRENCY = 4;
const DOCTOR_STALE_DAYS = parseInt(process.env.DOCTOR_STALE_DAYS, 10) || 60;
const DOCTOR_PAGE_CAP = 400 * 1024; // homepage bytes scanned for Support links and metadata
const DOCTOR_FEED_READ_CAP = 10 * 1024 * 1024; // big podcast feeds ran past the old 3 MB cap and looked broken
const DOCTOR_FEED_UA = "n38-cms/1.0"; // same User-Agent the importer uses, so a result here predicts what the importer sees
// Hosts that serve many unrelated shows or sites. A feed whose home page is one of
// these says nothing about the outlet, so it gets no duplicate flag and no Support proposal.
const DOCTOR_SHARED_HOSTS = new Set([
  "news.google.com", "rss.app", "feedburner.com", "feeds.feedburner.com", "feeds.libsyn.com", "libsyn.com",
  "audioboom.com", "simplecast.com", "megaphone.fm", "feeds.megaphone.fm", "omny.fm", "omnycontent.com", "acast.com", "feeds.acast.com",
  "anchor.fm", "buzzsprout.com", "podbean.com", "soundcloud.com", "transistor.fm", "spreaker.com", "art19.com", "rss.com", "podtrac.com",
]);
const DOCTOR_RECHECK_HOURS = 20; // a feed checked within this window is skipped by "scan next batch" unless force=1

function doctorHost(u) {
  try { return new URL(u).hostname.toLowerCase().replace(/^www\./, ""); } catch { return null; }
}
function doctorClassify(status, errKind, itemCount, newestAt) {
  if (errKind) return errKind; // "timeout" | "network"
  if (status === 404 || status === 410) return "gone";
  if (status === 401 || status === 402 || status === 403 || status === 429) return "blocked";
  if (status >= 500) return "error";
  if (status < 200 || status >= 400) return "error";
  if (itemCount === 0) return "broken_xml";
  if (newestAt && Date.now() - newestAt > DOCTOR_STALE_DAYS * 86400000) return "stale";
  return "ok";
}
function doctorPlatform(host, html) {
  const h = String(host || "");
  if (/(^|\.)substack\.com$/.test(h) || /substackcdn\.com/i.test(html)) return "substack";
  if (/beehiiv\.com/i.test(html) && /beehiiv/i.test(html.slice(0, 20000))) return "beehiiv";
  if (/<meta[^>]+generator[^>]+ghost/i.test(html) || /\.ghost\.io$/.test(h)) return "ghost";
  if (/<meta[^>]+generator[^>]+wordpress/i.test(html) || /wp-content\//i.test(html)) return "wordpress";
  if (/patreon\.com$/.test(h)) return "patreon";
  return html ? "custom" : null;
}
function doctorMeta(html) {
  const pick = (re) => { const m = html.match(re); return m ? decodeEntities(m[1]).slice(0, 300) : null; };
  const title = pick(/<meta[^>]+property=["']og:site_name["'][^>]+content=["']([^"']+)["']/i)
    || pick(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:site_name["']/i)
    || pick(/<title[^>]*>([^<]{1,200})<\/title>/i);
  const description = pick(/<meta[^>]+name=["']description["'][^>]+content=["']([^"']+)["']/i)
    || pick(/<meta[^>]+content=["']([^"']+)["'][^>]+name=["']description["']/i)
    || pick(/<meta[^>]+property=["']og:description["'][^>]+content=["']([^"']+)["']/i);
  return { title, description };
}

// Finds Support-link candidates in a homepage's anchors. Returns
// [{kind:'tip_url'|'subscribe_url', value, found}] best first, max 3.
function doctorSupportCandidates(html, baseUrl, feedUrl) {
  const out = [];
  const seen = new Set();
  const baseHost = doctorHost(baseUrl);
  const add = (kind, value, found) => {
    let u;
    try { u = new URL(value, baseUrl); } catch { return; }
    if (!/^https?:$/.test(u.protocol)) return;
    u.hash = "";
    for (const k of [...u.searchParams.keys()]) if (/^(utm_|fbclid|gclid|ref$|campaign$)/i.test(k)) u.searchParams.delete(k);
    const v = u.toString();
    const key = kind + "|" + u.hostname.replace(/^www\./, "") + u.pathname.replace(/\/+$/, "").toLowerCase() + u.search;
    if (v.length > 300 || seen.has(key)) return;
    seen.add(key);
    out.push({ kind, value: v, found });
  };
  // Platform-derived guess first: a *.substack.com feed always has /subscribe.
  const fh = doctorHost(feedUrl);
  if (fh && /(^|\.)substack\.com$/.test(fh)) add("subscribe_url", `https://${fh}/subscribe`, "derived from the Substack feed address");

  const anchors = html.match(/<a\b[^>]*\bhref\s*=\s*["'][^"']+["'][^>]*>/gi) || [];
  for (const tag of anchors) {
    const hm = tag.match(/\bhref\s*=\s*["']([^"']+)["']/i);
    if (!hm) continue;
    let u;
    try { u = new URL(decodeEntities(hm[1]), baseUrl); } catch { continue; }
    if (!/^https?:$/.test(u.protocol)) continue;
    const host = u.hostname.toLowerCase().replace(/^www\./, "");
    const path = u.pathname.toLowerCase();
    const where = `link on ${baseHost || "the homepage"}`;
    if (/share|intent|sharer/i.test(u.pathname + u.search)) continue;
    if (host === "patreon.com" && path.length > 1 && !/^\/(posts|login|signup|c\/|about|policy|home)/.test(path)) add("tip_url", u.toString(), `Patreon ${where}`);
    else if (host === "ko-fi.com" && path.length > 1) add("tip_url", u.toString(), `Ko-fi ${where}`);
    else if (host === "buymeacoffee.com" && path.length > 1) add("tip_url", u.toString(), `Buy Me a Coffee ${where}`);
    else if (host === "opencollective.com" && path.length > 1) add("tip_url", u.toString(), `Open Collective ${where}`);
    else if (host === baseHost || host.endsWith("." + (baseHost || "~"))) {
      if (/^\/(donate|give|contribute|support|support-us|membership)\/?$/.test(path)) add(/membership/.test(path) ? "subscribe_url" : "tip_url", u.toString(), `"${path.replace(/\//g, "")}" page ${where}`);
      else if (/^\/(subscribe|subscribe\/|join|become-a-member)\/?$/.test(path)) add("subscribe_url", u.toString(), `"${path.replace(/\//g, "")}" page ${where}`);
    }
  }
  // Prefer one tip and one subscribe, tips first (a tip jar is the closer match to "Support").
  const tip = out.filter((c) => c.kind === "tip_url").slice(0, 2);
  const sub = out.filter((c) => c.kind === "subscribe_url").slice(0, 1);
  return [...tip, ...sub];
}

async function doctorScanOne(feed) {
  const row = { feed_id: feed.id, status: null, bucket: null, newest: null, note: null, domain: doctorHost(feed.feed_url), platform: null, title: null, description: null };
  let xml = null, parsed = null, items = [];
  let errKind = null;
  try {
    const r = await fetchWithSSRFGuard(feed.feed_url, { timeoutMs: 8000, userAgent: DOCTOR_FEED_UA });
    row.status = r.status;
    if (r.ok) {
      xml = await readCappedText(r, DOCTOR_FEED_READ_CAP);
      const tryParse = (text) => { const pr = xmlParser.parse(text); return { pr, its: extractItems(pr).filter((it) => it.title && it.link) }; };
      try { ({ pr: parsed, its: items } = tryParse(xml)); }
      catch (e) { row.note = "XML didn't parse: " + String(e.message || e).slice(0, 120); }
      if (items.length === 0) {
        // A feed cut off mid-file (very large, or a stray unclosed tag) still has good items
        // before the cut. Keep everything up to the last complete <item> and close the tags.
        const cut = xml.lastIndexOf("</item>");
        if (cut > 0) {
          try {
            const salvaged = tryParse(xml.slice(0, cut + 7) + "</channel></rss>");
            if (salvaged.its.length > 0) { parsed = salvaged.pr; items = salvaged.its; row.note = "Read the first part of a large or damaged feed."; }
          } catch { /* leave as broken */ }
        }
      }
    } else { try { r.body?.cancel(); } catch {} }
  } catch (e) {
    errKind = /timeout|abort/i.test(String(e.name) + String(e.message)) ? "timeout" : "network";
    row.note = String(e.message || e).slice(0, 140);
  }
  let newestAt = null;
  for (const it of items.slice(0, 10)) { const t = Date.parse(it.pubDate); if (!isNaN(t) && (!newestAt || t > newestAt)) newestAt = t; }
  row.newest = newestAt ? new Date(newestAt).toISOString() : null;
  row.bucket = doctorClassify(row.status, errKind, items.length, newestAt);

  // Slice 3 + metadata: only for feeds that respond, to keep the fetch count down.
  const proposals = [];
  if (row.status && row.status < 400 && parsed) {
    const ch = parsed?.rss?.channel;
    let home = ch ? textOf(ch.link) : "";
    if (!home && parsed?.feed) {
      const links = Array.isArray(parsed.feed.link) ? parsed.feed.link : [parsed.feed.link].filter(Boolean);
      const alt = links.find((l) => l && l["@_rel"] === "alternate") || links[0];
      home = (alt && alt["@_href"]) || "";
    }
    try { home = new URL(home).toString(); } catch { try { home = new URL(feed.feed_url).origin + "/"; } catch { home = ""; } }
    row.domain = doctorHost(home) || row.domain;
    const sharedHost = DOCTOR_SHARED_HOSTS.has(row.domain) || DOCTOR_SHARED_HOSTS.has(doctorHost(feed.feed_url));
    if (sharedHost) { row.domain = null; home = ""; }
    const needsSupport = !feed.tip_url && !feed.subscribe_url && !feed.is_corporate;
    try {
      if (!home) throw new Error("shared host: nothing to read");
      const pr = await fetchWithSSRFGuard(home, { timeoutMs: 8000 });
      if (pr.ok) {
        const html = await readCappedText(pr, DOCTOR_PAGE_CAP);
        const meta = doctorMeta(html);
        row.title = meta.title || (ch ? textOf(ch.title) : null);
        row.description = meta.description || (ch ? textOf(ch.description) : null);
        row.platform = doctorPlatform(row.domain, html);
        if (needsSupport) proposals.push(...doctorSupportCandidates(html, home, feed.feed_url).map((c) => ({ ...c, found_at: `${c.found} (${home})` })));
      } else { try { pr.body?.cancel(); } catch {} }
    } catch { /* homepage unreachable: health result still stands */ }
    if (!row.title && ch) row.title = textOf(ch.title);
    if (needsSupport && !sharedHost && proposals.length === 0) {
      const d = doctorSupportCandidates("", home, feed.feed_url); // platform-derived only
      proposals.push(...d.map((c) => ({ ...c, found_at: `${c.found} (${feed.feed_url})` })));
    }
  }
  return { row, proposals };
}

async function doctorSave({ row, proposals }) {
  const prev = await dbGet(`SELECT fail_count FROM feed_health WHERE feed_id = ?`, [row.feed_id]);
  const fails = row.bucket === "ok" || row.bucket === "stale" ? 0 : (prev?.fail_count || 0) + 1;
  await dbRun(
    `INSERT INTO feed_health (feed_id, last_status, bucket, last_checked_at, fail_count, newest_item_at, note, domain, platform, site_title, site_description)
     VALUES (?,?,?,?,?,?,?,?,?,?,?)
     ON CONFLICT(feed_id) DO UPDATE SET last_status=excluded.last_status, bucket=excluded.bucket, last_checked_at=excluded.last_checked_at,
       fail_count=excluded.fail_count, newest_item_at=excluded.newest_item_at, note=excluded.note, domain=excluded.domain,
       platform=COALESCE(excluded.platform, feed_health.platform), site_title=COALESCE(excluded.site_title, feed_health.site_title),
       site_description=COALESCE(excluded.site_description, feed_health.site_description)`,
    [row.feed_id, row.status, row.bucket, new Date().toISOString(), fails, row.newest, row.note, row.domain, row.platform, row.title, row.description]
  );
  for (const p of proposals) {
    await dbRun(
      `INSERT OR IGNORE INTO feed_proposals (feed_id, kind, value, found_at, status, created_at) VALUES (?,?,?,?, 'pending', ?)`,
      [row.feed_id, p.kind, p.value, p.found_at, new Date().toISOString()]
    );
  }
}

// One batch per call: the oldest-checked (or never-checked) feeds first. The
// admin page calls this repeatedly until `remaining` is 0, so no request runs long.
app.post("/api/admin/doctor/scan", requireAdmin, async (req, res) => {
  const limit = Math.min(Math.max(parseInt(req.body?.limit, 10) || DOCTOR_BATCH_DEFAULT, 1), DOCTOR_BATCH_MAX);
  const force = req.body?.force === true || req.body?.force === 1;
  const startedAt = req.body?.since || null; // ISO time the admin's full pass began; feeds checked after it are done
  try {
    const cutoff = startedAt || (force ? new Date().toISOString() : new Date(Date.now() - DOCTOR_RECHECK_HOURS * 3600000).toISOString());
    const where = `f.feed_url IS NOT NULL AND f.feed_url <> '' AND f.feed_type <> 'journalist' AND COALESCE(f.submission_status,'approved') = 'approved'
       AND (h.last_checked_at IS NULL OR h.last_checked_at < ?)`;
    const due = await dbAll(
      `SELECT f.* FROM feeds f LEFT JOIN feed_health h ON h.feed_id = f.id WHERE ${where} ORDER BY h.last_checked_at IS NOT NULL, h.last_checked_at ASC, f.id ASC LIMIT ?`,
      [cutoff, limit]
    );
    let done = 0;
    const queue = [...due];
    const workers = Array.from({ length: Math.min(DOCTOR_CONCURRENCY, queue.length) }, async () => {
      while (queue.length) {
        const f = queue.shift();
        try { await doctorSave(await doctorScanOne(f)); done++; }
        catch (e) { console.error(`[doctor] ${f.outlet}: ${e.message}`); }
      }
    });
    await Promise.all(workers);
    const left = await dbGet(`SELECT COUNT(*) AS n FROM feeds f LEFT JOIN feed_health h ON h.feed_id = f.id WHERE ${where}`, [cutoff]);
    res.json({ scanned: done, remaining: left.n, cutoff });
  } catch (e) {
    console.error("[doctor] scan failed:", e?.message || e);
    res.status(500).json({ error: "Scan failed. Try again." });
  }
});

app.get("/api/admin/doctor", requireAdmin, async (req, res) => {
  try {
    const health = await dbAll(
      `SELECT f.id, f.outlet, f.feed_url, f.is_corporate, f.tip_url, f.subscribe_url, h.last_status, h.bucket, h.last_checked_at, h.fail_count,
              h.newest_item_at, h.note, h.domain, h.platform, h.site_title, h.site_description
       FROM feed_health h JOIN feeds f ON f.id = h.feed_id ORDER BY f.outlet ASC`
    );
    const order = { gone: 0, broken_xml: 1, error: 2, timeout: 3, network: 3, blocked: 4, stale: 5, ok: 6 };
    health.sort((a, b) => (order[a.bucket] ?? 9) - (order[b.bucket] ?? 9) || a.outlet.localeCompare(b.outlet));
    const counts = {};
    for (const h of health) counts[h.bucket] = (counts[h.bucket] || 0) + 1;
    const proposals = await dbAll(
      `SELECT p.id, p.feed_id, p.kind, p.value, p.found_at, p.created_at, f.outlet FROM feed_proposals p JOIN feeds f ON f.id = p.feed_id
       WHERE p.status = 'pending' AND COALESCE(f.is_corporate,0) = 0 AND ((p.kind='tip_url' AND COALESCE(f.tip_url,'')='') OR (p.kind='subscribe_url' AND COALESCE(f.subscribe_url,'')='')) ORDER BY f.outlet ASC, p.kind ASC`
    );
    for (const p of proposals) p.derived = /^derived from /i.test(p.found_at || "");
    // Recently approved links that are still in place, newest first, each with an Undo.
    const approvedRows = await dbAll(
      `SELECT p.id, p.kind, p.value, f.outlet, f.tip_url, f.subscribe_url FROM feed_proposals p JOIN feeds f ON f.id = p.feed_id
       WHERE p.status = 'approved' ORDER BY p.id DESC LIMIT 60`
    );
    const approved = approvedRows.filter((r) => r[r.kind] === r.value).map((r) => ({ id: r.id, kind: r.kind, value: r.value, outlet: r.outlet }));
    // Same domain on more than one row: flagged for review, never merged here.
    const byDomain = new Map();
    for (const h of health) if (h.domain && !DOCTOR_SHARED_HOSTS.has(h.domain)) { const a = byDomain.get(h.domain) || []; a.push({ id: h.id, outlet: h.outlet }); byDomain.set(h.domain, a); }
    const duplicates = [...byDomain].filter(([, v]) => v.length > 1).map(([domain, rows]) => ({ domain, rows }));
    const totals = await dbGet(
      `SELECT COUNT(*) AS n FROM feeds WHERE feed_url IS NOT NULL AND feed_url <> '' AND feed_type <> 'journalist' AND COALESCE(submission_status,'approved')='approved'`
    );
    const missing = await dbGet(`SELECT COUNT(*) AS n FROM feeds WHERE COALESCE(tip_url,'')='' AND COALESCE(subscribe_url,'')='' AND COALESCE(is_corporate,0)=0`);
    res.json({ total_feeds: totals.n, scanned: health.length, counts, stale_days: DOCTOR_STALE_DAYS, without_support: missing.n, health, proposals, approved, duplicates });
  } catch (e) {
    console.error("[doctor] list failed:", e?.message || e);
    res.status(500).json({ error: "Couldn't load." });
  }
});

// Approving only ever fills an EMPTY field on one outlet, and every approval can be undone.
// Readers can suggest a Support link for a listing. It goes into the same queue as the
// machine proposals and changes nothing until an admin approves it. Signed-in only,
// http(s) only, a few per day per reader.
const suggestFixDay = new Map();
app.post("/api/my/suggest-fix", async (req, res) => {
  const user = await getCurrentUser(req);
  if (!user) return res.status(401).json({ error: "Sign in to suggest a link." });
  const outlet = String(req.body?.outlet || "").trim().slice(0, 200);
  const kind = req.body?.kind === "subscribe_url" ? "subscribe_url" : "tip_url";
  const value = String(req.body?.value || "").trim().slice(0, 500);
  if (!outlet) return res.status(400).json({ error: "Which source is this for?" });
  let u;
  try { u = new URL(value); } catch { u = null; }
  if (!u || !/^https?:$/.test(u.protocol)) return res.status(400).json({ error: "Paste a full web address that starts with http." });
  const day = new Date().toISOString().slice(0, 10) + ":" + user.id;
  const n = suggestFixDay.get(day) || 0;
  if (n >= 10) return res.status(429).json({ error: "That's plenty for today. Try again tomorrow." });
  const f = await dbGet(`SELECT id, tip_url, subscribe_url, is_corporate FROM feeds WHERE LOWER(outlet) = LOWER(?) AND submission_status = 'approved' LIMIT 1`, [outlet]);
  if (!f) return res.status(404).json({ error: "We couldn't find that source." });
  if (f.is_corporate) return res.status(409).json({ error: "We don't list Support links for corporate-owned outlets." });
  if (f[kind]) return res.status(409).json({ error: "This source already has a Support link." });
  suggestFixDay.set(day, n + 1);
  await dbRun(`INSERT OR IGNORE INTO feed_proposals (feed_id, kind, value, found_at, status, created_at) VALUES (?, ?, ?, 'Suggested by a reader', 'pending', ?)`, [f.id, kind, u.toString(), new Date().toISOString()]);
  res.json({ ok: true });
});
async function doctorApproveOne(id) {
  const p = await dbGet(`SELECT * FROM feed_proposals WHERE id = ? AND status = 'pending'`, [id]);
  if (!p) return { ok: false, status: 404, error: "Proposal not found." };
  if (p.kind !== "tip_url" && p.kind !== "subscribe_url") return { ok: false, status: 400, error: "Unsupported proposal." };
  if (!/^https?:\/\//i.test(p.value)) return { ok: false, status: 400, error: "Not an http(s) link." };
  const f = await dbGet(`SELECT id, tip_url, subscribe_url, is_corporate FROM feeds WHERE id = ?`, [p.feed_id]);
  if (!f) return { ok: false, status: 404, error: "Outlet is gone." };
  if (f.is_corporate) return { ok: false, status: 409, error: "Corporate outlet: Support stays blank." };
  if (f[p.kind]) return { ok: false, status: 409, error: "That outlet already has a link in that field." };
  // p.kind is one of two fixed column names, checked above.
  await dbRun(`UPDATE feeds SET ${p.kind} = ? WHERE id = ?`, [p.value, p.feed_id]);
  // Episodes already imported carry their own copy of the link; fill only empty ones.
  const fo = await dbGet(`SELECT outlet FROM feeds WHERE id = ?`, [p.feed_id]);
  if (fo?.outlet) await dbRun(`UPDATE dispatches SET ${p.kind} = ? WHERE outlet = ? AND (${p.kind} IS NULL OR ${p.kind} = '')`, [p.value, fo.outlet]);
  await dbRun(`UPDATE feed_proposals SET status = 'approved' WHERE id = ?`, [p.id]);
  return { ok: true };
}
app.post("/api/admin/doctor/proposals/:id/approve", requireAdmin, async (req, res) => {
  const r = await doctorApproveOne(parseInt(req.params.id, 10));
  if (!r.ok) return res.status(r.status).json({ error: r.error });
  res.json({ ok: true });
});
// Approve a chosen set in one call. Each id is checked on its own: one that no longer
// applies (already filled, outlet gone) is skipped and reported, and the rest still go through.
app.post("/api/admin/doctor/proposals/bulk-approve", requireAdmin, async (req, res) => {
  const ids = Array.isArray(req.body?.ids) ? [...new Set(req.body.ids.map((n) => parseInt(n, 10)).filter((n) => n > 0))].slice(0, 200) : [];
  if (ids.length === 0) return res.status(400).json({ error: "Nothing selected." });
  let approved = 0;
  const skipped = [];
  for (const id of ids) {
    try {
      const r = await doctorApproveOne(id);
      if (r.ok) approved++; else skipped.push({ id, reason: r.error });
    } catch (e) { skipped.push({ id, reason: "Could not save." }); }
  }
  res.json({ approved, skipped });
});
// Undo an approval: blanks the field again, but only if it still holds exactly the approved link
// (a hand edit made since is never overwritten). The proposal is then treated as rejected, so a
// rescan does not offer it again.
app.post("/api/admin/doctor/proposals/:id/undo", requireAdmin, async (req, res) => {
  const p = await dbGet(`SELECT * FROM feed_proposals WHERE id = ? AND status = 'approved'`, [parseInt(req.params.id, 10)]);
  if (!p) return res.status(404).json({ error: "Nothing to undo." });
  if (p.kind !== "tip_url" && p.kind !== "subscribe_url") return res.status(400).json({ error: "Unsupported proposal." });
  const f = await dbGet(`SELECT id, tip_url, subscribe_url FROM feeds WHERE id = ?`, [p.feed_id]);
  if (!f || f[p.kind] !== p.value) return res.status(409).json({ error: "That field has changed since, so it was left alone." });
  await dbRun(`UPDATE feeds SET ${p.kind} = '' WHERE id = ?`, [p.feed_id]);
  const fo2 = await dbGet(`SELECT outlet FROM feeds WHERE id = ?`, [p.feed_id]);
  if (fo2?.outlet) await dbRun(`UPDATE dispatches SET ${p.kind} = '' WHERE outlet = ? AND ${p.kind} = ?`, [fo2.outlet, p.value]);
  await dbRun(`UPDATE feed_proposals SET status = 'rejected' WHERE id = ?`, [p.id]);
  res.json({ ok: true });
});
app.post("/api/admin/doctor/proposals/:id/reject", requireAdmin, async (req, res) => {
  const info = await dbRun(`UPDATE feed_proposals SET status = 'rejected' WHERE id = ? AND status = 'pending'`, [parseInt(req.params.id, 10)]);
  res.json({ ok: true });
});

app.get("/api/admin/usage", requireAdmin, async (req, res) => {
  try {
    const excludeIds = String(req.query.exclude || "")
      .split(",").map((s) => parseInt(s, 10)).filter((n) => Number.isInteger(n));
    const notIn = excludeIds.length ? `AND id NOT IN (${excludeIds.map(() => "?").join(",")})` : "";
    const notInU = excludeIds.length ? `AND u.id NOT IN (${excludeIds.map(() => "?").join(",")})` : "";
    const ex = excludeIds;
    const one = async (sql, params = []) => (await dbGet(sql, params)).n;

    const accounts = {
      total: await one(`SELECT COUNT(*) AS n FROM users WHERE 1=1 ${notIn}`, ex),
      new_1d: await one(`SELECT COUNT(*) AS n FROM users WHERE created_at >= datetime('now','-1 day') ${notIn}`, ex),
      new_7d: await one(`SELECT COUNT(*) AS n FROM users WHERE created_at >= datetime('now','-7 days') ${notIn}`, ex),
      new_30d: await one(`SELECT COUNT(*) AS n FROM users WHERE created_at >= datetime('now','-30 days') ${notIn}`, ex),
      active_1d: await one(`SELECT COUNT(*) AS n FROM users WHERE COALESCE(last_active_at, created_at) >= datetime('now','-1 day') ${notIn}`, ex),
      active_7d: await one(`SELECT COUNT(*) AS n FROM users WHERE COALESCE(last_active_at, created_at) >= datetime('now','-7 days') ${notIn}`, ex),
      active_30d: await one(`SELECT COUNT(*) AS n FROM users WHERE COALESCE(last_active_at, created_at) >= datetime('now','-30 days') ${notIn}`, ex),
    };

    const engagement = {
      accounts_with_saves: await one(`SELECT COUNT(DISTINCT s.user_id) AS n FROM user_saves s JOIN users u ON u.id = s.user_id WHERE 1=1 ${notInU}`, ex),
      accounts_with_custom_sources: await one(`SELECT COUNT(DISTINCT c.user_id) AS n FROM user_custom_sources c JOIN users u ON u.id = c.user_id WHERE 1=1 ${notInU}`, ex),
      accounts_with_own_packs: await one(`SELECT COUNT(DISTINCT m.creator_user_id) AS n FROM feed_mixes m JOIN users u ON u.id = m.creator_user_id WHERE m.is_official = 0 ${notInU}`, ex),
      accounts_following_a_pack: await one(`SELECT COUNT(DISTINCT b.user_id) AS n FROM user_spray_bar b JOIN users u ON u.id = b.user_id WHERE 1=1 ${notInU}`, ex),
      total_saves: await one(`SELECT COUNT(*) AS n FROM user_saves s JOIN users u ON u.id = s.user_id WHERE 1=1 ${notInU}`, ex),
    };

    const packs = {
      // "reader-made" = non-official Packs whose creator is a real reader account
      // (admin-seeded Packs like Pop Culture have no matching users row).
      reader_made_total: await one(`SELECT COUNT(*) AS n FROM feed_mixes m JOIN users u ON u.id = m.creator_user_id WHERE m.is_official = 0 ${notInU}`, ex),
      reader_made_public: await one(`SELECT COUNT(*) AS n FROM feed_mixes m JOIN users u ON u.id = m.creator_user_id WHERE m.is_official = 0 AND m.is_public = 1 ${notInU}`, ex),
      top_by_follows: await dbAll(
        `SELECT m.slug, m.name, m.is_official, m.featured, m.clone_count,
                (SELECT COUNT(*) FROM user_spray_bar b WHERE b.mix_slug = m.slug) AS bar_follows
         FROM feed_mixes m WHERE m.is_public = 1
         ORDER BY bar_follows DESC, m.clone_count DESC LIMIT 15`
      ),
    };

    // Came back after signup day, accounts at least 7 days old. Proxy only:
    // last_active_at holds the LATEST day seen (throttled to once a day), so a
    // reader who returned once and then left still counts as "came back".
    const retRows = await dbAll(
      `SELECT strftime('%Y-%W', created_at) AS week, COUNT(*) AS eligible,
              SUM(CASE WHEN last_active_at IS NOT NULL AND date(last_active_at) > date(created_at) THEN 1 ELSE 0 END) AS came_back
         FROM users
        WHERE date(created_at) <= date('now','-7 days') ${notIn}
        GROUP BY week ORDER BY week DESC LIMIT 8`, ex);
    const retTotal = retRows.reduce((t, r) => ({ eligible: t.eligible + (r.eligible || 0), came_back: t.came_back + (r.came_back || 0) }), { eligible: 0, came_back: 0 });
    const returning = {
      eligible: retTotal.eligible, came_back: retTotal.came_back,
      share: retTotal.eligible ? retTotal.came_back / retTotal.eligible : null,
      by_signup_week: retRows.map((r) => ({ week: r.week, eligible: r.eligible || 0, came_back: r.came_back || 0 })),
    };

    const out = { generated_at: new Date().toISOString(), excluded_user_ids: excludeIds, accounts, engagement, packs, returning };

    // Homepage headline test, last 30 days (variant a = "News first. Escape the algorithm.", b = "Take Back Your Morning.")
    const abRows = await dbAll(`SELECT variant, event, SUM(n) AS n FROM home_ab WHERE day >= date('now','-30 day') GROUP BY variant, event`);
    out.home_ab = { a: {}, b: {}, c: {}, d: {} };
    for (const r of abRows) if (out.home_ab[r.variant]) out.home_ab[r.variant][r.event] = r.n;

    if (String(req.query.traffic || "") === "1") {
      out.traffic = {};
      for (const days of [1, 7]) {
        const t = {};
        t.page_views = await one(`SELECT COUNT(*) AS n FROM page_views WHERE ts >= datetime('now','-${days} day')`);
        t.clicks = await one(`SELECT COUNT(*) AS n FROM clicks WHERE ts >= datetime('now','-${days} day')`);
        out.traffic[`last_${days}d`] = { page_views: t.page_views, clicks: t.clicks };
      }
    }
    res.json(out);
  } catch (err) {
    console.error("[admin/usage]", err);
    res.status(500).json({ error: "usage query failed", detail: String(err.message || err) });
  }
});

// ---------- feed import helpers ----------
const xmlParser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "@_",
  textNodeName: "#text",
  // Some feeds (long-form show notes, entity-heavy WordPress exports, etc.)
  // legitimately contain more than the library's default 1000 entity
  // expansions. Raised generously — still bounded, so this isn't reopening
  // the entity-bomb DoS the limit exists to prevent.
  processEntities: { maxTotalExpansions: 50000 },
});

function textOf(field) {
  if (field == null) return "";
  if (typeof field === "string") return field;
  if (typeof field === "object") return field["#text"] ?? "";
  return String(field);
}
const NAMED_ENTITIES = { quot: '"', apos: "'", lt: "<", gt: ">", nbsp: " ", mdash: "—", ndash: "–", hellip: "…",
  rsquo: "'", lsquo: "'", ldquo: '"', rdquo: '"', eacute: "é", Eacute: "É", egrave: "è", ecirc: "ê", euml: "ë",
  aacute: "á", Aacute: "Á", agrave: "à", acirc: "â", atilde: "ã", auml: "ä", aring: "å", iacute: "í", Iacute: "Í",
  igrave: "ì", icirc: "î", iuml: "ï", oacute: "ó", Oacute: "Ó", ograve: "ò", ocirc: "ô", otilde: "õ", ouml: "ö",
  uacute: "ú", Uacute: "Ú", ugrave: "ù", ucirc: "û", uuml: "ü", ntilde: "ñ", Ntilde: "Ñ", ccedil: "ç", Ccedil: "Ç",
  szlig: "ß", oslash: "ø", aelig: "æ", copy: "©", reg: "®", trade: "™", middot: "·", bull: "•", laquo: "«", raquo: "»" };
// Decodes numeric and common named entities. Runs after &amp; so a double-encoded
// "&amp;aacute;" ends up as "á" instead of leaking "&aacute;" into a headline.
function decodeMoreEntities(str = "") {
  return String(str)
    .replace(/&#x([0-9a-f]{1,6});/gi, (m, h) => { try { return String.fromCodePoint(parseInt(h, 16)); } catch { return m; } })
    .replace(/&#(\d{1,7});/g, (m, d) => { try { return String.fromCodePoint(parseInt(d, 10)); } catch { return m; } })
    .replace(/&([A-Za-z]{2,8});/g, (m, name) => (Object.prototype.hasOwnProperty.call(NAMED_ENTITIES, name) ? NAMED_ENTITIES[name] : m));
}
function stripHtml(str = "") {
  return decodeMoreEntities(str.replace(/<[^>]*>/g, " ").replace(/&amp;/g, "&"))
    .replace(/\s+/g, " ").trim();
}
// Podcast show notes often open with sponsor reads, "ad choices" boilerplate,
// timestamps and "support the show" lines, which would otherwise become the
// card excerpt. Applied only to audio items (enclosure type audio/*). Works
// on already-stripped text; falls back to the original if nothing useful is left.
const PODCAST_BOILERPLATE_RE = /brought to you by|sponsored by|ad choices|adchoices|promo code|use code|\d+% off|free trial|support the show|patreon\.com|become a (member|patron)|subscribe (on|to|at)|rate and review|listen ad[- ]free|visit [a-z0-9.-]+\.(com|fm|org)\/|learn more about your ad/i;
function cleanPodcastText(html = "") {
  // Split on paragraph/line boundaries BEFORE stripping tags: stripHtml()
  // collapses them into plain spaces, which would glue a sponsor line onto
  // the real first sentence and make the whole thing look like boilerplate.
  const chunks = String(html).split(/<\/p>|<\/div>|<\/li>|<br\s*\/?>/i).map((c) => stripHtml(c)).filter(Boolean);
  const kept = chunks
    .map((c) => c.replace(/\b\d{1,2}:\d{2}(?::\d{2})?\b/g, " ").replace(/\s+/g, " ").trim())
    .flatMap((c) => c.split(/(?<=[.!?])\s+/))
    .filter((sent) => sent && !PODCAST_BOILERPLATE_RE.test(sent))
    .join(" ")
    .trim();
  return kept.length >= 20 ? kept : stripHtml(html);
}
function truncate(str, max = 160) {
  return str.length <= max ? str : str.slice(0, max).replace(/\s+\S*$/, "") + "…";
}
function formatDate(pubDate) {
  const d = new Date(pubDate);
  // Preserve the FULL timestamp (was previously truncated to just the
  // calendar day via .slice(0,10) — "sortable ISO date, e.g. 2026-07-18").
  // That truncation was itself the bug: every article published on the
  // same day got an IDENTICAL date value with no time-of-day info, so
  // relative-time badges showed the same age for genuinely different
  // publish times, and sort order within a day fell back to arbitrary
  // insertion order instead of true chronological order.
  return isNaN(d) ? "" : d.toISOString();
}
function pickBeat(text, beatKeywords = {}, fallbackBeat = "General") {
  const lower = text.toLowerCase();
  for (const [beat, kws] of Object.entries(beatKeywords)) {
    if (kws.some((k) => lower.includes(k.toLowerCase()))) return beat;
  }
  return fallbackBeat;
}
// Clean up an image address found in a feed: resolve relative and
// protocol-relative URLs against the article link, and drop things that are
// not article pictures (data URIs, tracking pixels, emoji, avatars).
function cleanImageUrl(raw, base) {
  if (!raw) return null;
  let u = String(raw).trim().replace(/&amp;/g, "&");
  if (!u || /^data:/i.test(u)) return null;
  try { u = new URL(u, base || undefined).href; } catch { return null; }
  if (!/^https?:\/\//i.test(u)) return null;
  if (/(pixel|tracking|beacon|spacer|1x1|blank\.gif|feedburner|\/emoji\/|gravatar\.com|doubleclick|googleads|\.svg(\?|$))/i.test(u)) return null;
  return u;
}

// First real <img> in a chunk of HTML (skips 1-pixel and tiny images).
function firstImgIn(html, base) {
  const re = /<img\b[^>]*>/gi;
  let m;
  while ((m = re.exec(html || ""))) {
    const tag = m[0];
    const w = parseInt((tag.match(/\bwidth=["']?(\d+)/i) || [])[1] || "", 10);
    const h = parseInt((tag.match(/\bheight=["']?(\d+)/i) || [])[1] || "", 10);
    if ((w && w < 60) || (h && h < 60)) continue;
    const src = (tag.match(/\bsrc=["']([^"']+)["']/i) || [])[1]
      || (tag.match(/\bdata-src=["']([^"']+)["']/i) || [])[1];
    const url = cleanImageUrl(src, base);
    if (url) return url;
  }
  return null;
}

function extractImage(it, summaryHtml, baseLink) {
  const found = extractImageRaw(it, summaryHtml, baseLink);
  return found ? (cleanImageUrl(found, baseLink) || null) : null;
}

function extractImageRaw(it, summaryHtml, baseLink) {
  const mediaContent = it["media:content"];
  const mediaList = Array.isArray(mediaContent) ? mediaContent : (mediaContent ? [mediaContent] : []);
  const mediaImg = mediaList.find(m => (m["@_medium"] === "image") || (m["@_type"] || "").startsWith("image"));
  if (mediaImg?.["@_url"]) return mediaImg["@_url"];

  const thumb = it["media:thumbnail"];
  const thumbUrl = Array.isArray(thumb) ? thumb[0]?.["@_url"] : thumb?.["@_url"];
  if (thumbUrl) return thumbUrl;

  const enclosure = it.enclosure;
  if (enclosure?.["@_url"] && (enclosure["@_type"] || "").startsWith("image")) return enclosure["@_url"];

  // Podcast episodes carry their artwork as <itunes:image href="...">.
  const itunes = it["itunes:image"];
  const itunesUrl = Array.isArray(itunes) ? itunes[0]?.["@_href"] : itunes?.["@_href"];
  if (itunesUrl) return itunesUrl;

  // Many WordPress and Substack feeds keep the picture in the full-content
  // field, not in the short description, so look in both.
  const fromSummary = firstImgIn(summaryHtml, baseLink);
  if (fromSummary) return fromSummary;
  const full = it["content:encoded"] ?? it.content;
  const fullHtml = typeof full === "string" ? full : (full && typeof full === "object" ? (full["#text"] || "") : "");
  return firstImgIn(fullHtml, baseLink);
}

// The audio enclosure's address, exactly as the show lists it (players stream it
// straight from the host, so downloads and ads keep working).
function audioUrlOf(it) {
  const all = Array.isArray(it.enclosure) ? it.enclosure : [it.enclosure];
  const hit = all.find((e) => /^audio\//i.test(String(e?.["@_type"] || "")));
  const url = String(hit?.["@_url"] || "").trim();
  return /^https?:\/\//i.test(url) ? url : null;
}

// itunes:duration is seconds, MM:SS or HH:MM:SS.
function durationOf(it) {
  const raw = String(textOf(it["itunes:duration"]) || "").trim();
  if (!/^\d+(:\d{1,2}){0,2}(\.\d+)?$/.test(raw)) return null;
  const secs = raw.split(":").reduce((total, part) => total * 60 + Number(part), 0);
  return secs > 0 && secs < 86400 ? Math.round(secs) : null;
}

function extractItems(parsed) {
  const rssItems = parsed?.rss?.channel?.item;
  if (rssItems) {
    const items = Array.isArray(rssItems) ? rssItems : [rssItems];
    return items.map((it) => {
      const summaryHtml = textOf(it.description ?? it["content:encoded"]);
      return {
        title: textOf(it.title), link: textOf(it.link),
        pubDate: textOf(it.pubDate ?? it["dc:date"]),
        author: textOf(it["dc:creator"] ?? it.author),
        summary: summaryHtml,
        image: extractImage(it, summaryHtml, textOf(it.link)),
        isAudio: /^audio\//i.test(String((Array.isArray(it.enclosure) ? it.enclosure[0] : it.enclosure)?.["@_type"] || "")),
        audioUrl: audioUrlOf(it),
        duration: durationOf(it),
      };
    });
  }
  // RDF/RSS 1.0 (for example DW's "rss-en-top"): items sit beside the channel, not inside it.
  const rdfItems = parsed?.["rdf:RDF"]?.item;
  if (rdfItems) {
    const items = Array.isArray(rdfItems) ? rdfItems : [rdfItems];
    return items.map((it) => {
      const summaryHtml = textOf(it.description ?? it["content:encoded"]);
      return {
        title: textOf(it.title), link: textOf(it.link),
        pubDate: textOf(it["dc:date"] ?? it.pubDate),
        author: textOf(it["dc:creator"] ?? it.author),
        summary: summaryHtml,
        image: extractImage(it, summaryHtml, textOf(it.link)),
        isAudio: false,
      };
    });
  }
  const atomEntries = parsed?.feed?.entry;
  if (atomEntries) {
    const entries = Array.isArray(atomEntries) ? atomEntries : [atomEntries];
    return entries.map((e) => {
      const linkField = Array.isArray(e.link) ? e.link[0] : e.link;
      const summaryHtml = textOf(e.summary ?? e.content);
      return {
        title: textOf(e.title), link: (linkField && linkField["@_href"]) || textOf(linkField),
        pubDate: textOf(e.updated ?? e.published), author: textOf(e.author?.name),
        summary: summaryHtml,
        image: extractImage(e, summaryHtml, (linkField && linkField["@_href"]) || textOf(linkField)),
      };
    });
  }
  return [];
}

// ---------- feeds (DB-backed, managed from the admin UI) ----------
app.get("/api/feeds", requireAdmin, async (req, res) => {
  const rows = await dbAll(`SELECT * FROM feeds ORDER BY outlet ASC`);
  res.json(rows);
});

app.post("/api/feeds", requireAdmin, async (req, res) => {
  const { outlet, default_author, feed_url, tip_url, subscribe_url, fallback_beat, items_per_feed, bluesky_handle, feed_type, youtube_channel_id, is_corporate, parent_company } = req.body;
  const handle = normalizeHandle(bluesky_handle);
  const ytChannel = normalizeYoutubeChannel(youtube_channel_id);
  const type = normalizeFeedType(feed_type);
  if (!outlet) return res.status(400).json({ error: "outlet is required" });
  if (type === "journalist" && !handle) return res.status(400).json({ error: "individual feeds need a Bluesky handle" });
  if (type === "outlet" && !feed_url && !handle && !ytChannel) return res.status(400).json({ error: "outlet is required, and either feed_url, bluesky_handle, or youtube_channel_id" });
  try {
    const info = await dbRun(
      `INSERT INTO feeds (outlet, default_author, feed_url, tip_url, subscribe_url, fallback_beat, beat_keywords, items_per_feed, bluesky_handle, feed_type, youtube_channel_id, submission_status, is_corporate, parent_company)
       VALUES (?, ?, ?, ?, ?, ?, '{}', ?, ?, ?, ?, 'approved', ?, ?)`,
      [outlet, default_author || "", type === "journalist" ? null : (feed_url || null), tip_url || "", subscribe_url || "", fallback_beat || "Indie Media", items_per_feed || 3, handle, type, ytChannel || null, is_corporate ? 1 : 0, parent_company || null]
    );
    res.json({ id: info.lastInsertRowid });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post("/api/feeds/bulk", requireAdmin, async (req, res) => {
  const { feeds } = req.body;
  if (!Array.isArray(feeds) || feeds.length === 0) {
    return res.status(400).json({ error: "feeds must be a non-empty array" });
  }
  let added = 0;
  const errors = [];
  for (const f of feeds) {
    const handle = normalizeHandle(f.bluesky_handle);
    const ytChannel = normalizeYoutubeChannel(f.youtube_channel_id);
    const type = normalizeFeedType(f.feed_type);
    if (!f.outlet) {
      errors.push(`Skipped a row — outlet name is required: ${JSON.stringify(f)}`);
      continue;
    }
    if (type === "journalist" && !handle) {
      errors.push(`Skipped ${f.outlet} — individual rows need a Bluesky handle.`);
      continue;
    }
    if (type === "outlet" && !f.feed_url && !handle && !ytChannel) {
      errors.push(`Skipped a row — needs outlet plus a feed URL, Bluesky handle, or YouTube channel: ${JSON.stringify(f)}`);
      continue;
    }
    try {
      await dbRun(
        `INSERT INTO feeds (outlet, default_author, feed_url, tip_url, subscribe_url, fallback_beat, beat_keywords, items_per_feed, bluesky_handle, feed_type, youtube_channel_id, submission_status)
         VALUES (?, ?, ?, ?, ?, ?, '{}', ?, ?, ?, ?, 'approved')`,
        [f.outlet, f.default_author || "", type === "journalist" ? null : (f.feed_url || null), f.tip_url || "", f.subscribe_url || "", f.fallback_beat || "Indie Media", f.items_per_feed || 3, handle, type, ytChannel || null]
      );
      added++;
    } catch (err) {
      errors.push(`${f.outlet}: ${err.message}`);
    }
  }
  res.json({ added, errors });
});

app.put("/api/feeds/:id", requireAdmin, async (req, res) => {
  const { outlet, default_author, feed_url, tip_url, subscribe_url, fallback_beat, items_per_feed, bluesky_handle, feed_type, youtube_channel_id, is_corporate, parent_company } = req.body;
  const handle = normalizeHandle(bluesky_handle);
  const ytChannel = normalizeYoutubeChannel(youtube_channel_id);
  const type = normalizeFeedType(feed_type);
  if (!outlet) return res.status(400).json({ error: "outlet is required" });
  if (type === "journalist" && !handle) return res.status(400).json({ error: "individual feeds need a Bluesky handle" });
  if (type === "outlet" && !feed_url && !handle && !ytChannel) return res.status(400).json({ error: "outlet is required, and either feed_url, bluesky_handle, or youtube_channel_id" });
  try {
    // An admin editing/saving a feed doubles as the approval action for a
    // pending reader-submitted channel — no separate step needed.
    await dbRun(
      `UPDATE feeds SET outlet=?, default_author=?, feed_url=?, tip_url=?, subscribe_url=?, fallback_beat=?, items_per_feed=?, bluesky_handle=?, feed_type=?, youtube_channel_id=?, submission_status='approved', is_corporate=?, parent_company=?
       WHERE id=?`,
      [outlet, default_author || "", type === "journalist" ? null : (feed_url || null), tip_url || "", subscribe_url || "", fallback_beat || "Indie Media", items_per_feed || 3, handle, type, ytChannel || null, is_corporate ? 1 : 0, parent_company || null, req.params.id]
    );
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.delete("/api/feeds/:id", requireAdmin, async (req, res) => {
  await dbRun(`DELETE FROM feeds WHERE id = ?`, [req.params.id]);
  res.json({ ok: true });
});

async function importAllFeeds() {
  const allFeeds = await dbAll(`SELECT * FROM feeds`);
  if (allFeeds.length === 0) return { added: 0, errors: ["No feeds configured yet — add one below."] };

  const feeds = allFeeds.filter(f => f.feed_url && f.feed_type !== "journalist"); // Bluesky-only journalist, no wire column

  async function processFeed(feed) {
    try {
      // Per-feed timeout so one slow/dead feed can't stall the whole run —
      // without this, a single hanging fetch had no ceiling at all, and the
      // GitHub Action calling this route has its own 60s curl timeout.
      const r = await fetch(feed.feed_url, {
        headers: { "User-Agent": "n38-cms/1.0" },
        signal: AbortSignal.timeout(8000),
      });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const xml = await r.text();
      const parsed = xmlParser.parse(xml);
      const beatKeywords = JSON.parse(feed.beat_keywords || "{}");
      const items = extractItems(parsed).slice(0, feed.items_per_feed || 3);
      let feedAdded = 0;
      // Most items are already stored, and Turso counts even an ignored INSERT as a row
      // written. One indexed read per feed tells us which links are known, so only new
      // items are written. (Reads have a far larger monthly allowance than writes.)
      const links = [...new Set(items.map((it) => it.link).filter(Boolean))];
      let known = new Map();
      if (links.length) {
        try {
          const rows = await dbAll(`SELECT link, audio_url FROM dispatches WHERE link IN (${links.map(() => "?").join(",")})`, links);
          known = new Map(rows.map((r) => [r.link, r.audio_url]));
        } catch { /* if the check fails, fall back to trying every insert, as before */ }
      }
      for (const item of items) {
        if (item.link && known.has(item.link)) {
          // Episodes stored before audio addresses were kept get theirs once.
          if (item.audioUrl && !known.get(item.link)) {
            await dbRun(`UPDATE dispatches SET audio_url = ?, duration = ? WHERE link = ?`, [item.audioUrl, item.duration, item.link]);
          }
          continue;
        }
        const headline = stripHtml(item.title);
        const excerpt = truncate(item.isAudio ? cleanPodcastText(item.summary) : stripHtml(item.summary), 160);
        if (!headline || !item.link) continue;
        const info = await dbRun(
          `INSERT OR IGNORE INTO dispatches (name, outlet, beat, date, headline, excerpt, link, tip_url, subscribe_url, image_url, audio_url, duration) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
          [
            item.author?.trim() || feed.default_author || feed.outlet,
            feed.outlet,
            pickBeat(`${headline} ${excerpt}`, beatKeywords, feed.fallback_beat || "Indie Media"),
            formatDate(item.pubDate),
            headline,
            excerpt,
            item.link,
            feed.tip_url || "",
            feed.subscribe_url || "",
            item.image || "",
            item.audioUrl || null,
            item.duration || null,
          ]
        );
        if (info.changes) feedAdded++;
      }
      return { added: feedAdded, error: null };
    } catch (err) {
      const msg = (err.name === "TimeoutError" || err.name === "AbortError") ? "timed out after 8s" : err.message;
      return { added: 0, error: `${feed.outlet}: ${msg}` };
    }
  }

  // Process in small concurrent batches instead of one feed at a time —
  // sequential+untimed fetches across 150+ feeds is what was blowing past
  // the GitHub Action's 60s curl timeout on every single run.
  const BATCH_SIZE = 25;
  let added = 0;
  const errors = [];
  for (let i = 0; i < feeds.length; i += BATCH_SIZE) {
    const batch = feeds.slice(i, i + BATCH_SIZE);
    const results = await Promise.all(batch.map(processFeed));
    for (const r of results) {
      added += r.added;
      if (r.error) errors.push(r.error);
    }
  }
  return { added, errors };
}

// Fill in pictures for the newest items that arrived without one, by reading
// each article's own preview image. Small and bounded on purpose: at most a
// few lookups per run, only items from the last day, never the same link twice
// in six hours, so it adds little database traffic and never slows an import.
const imageFillTried = new Map(); // link -> timestamp
const IMAGE_FILL_MAX = Number(process.env.IMAGE_FILL_MAX || 8);
async function fillMissingImages() {
  if (IMAGE_FILL_MAX <= 0) return 0;
  try {
    const now = Date.now();
    for (const [k, t] of imageFillTried) if (now - t > 6 * 3600 * 1000) imageFillTried.delete(k);
    const cutoff = new Date(now - 24 * 3600 * 1000).toISOString();
    const rows = await dbAll(
      `SELECT id, link FROM dispatches WHERE date >= ? AND (image_url IS NULL OR image_url = '') ORDER BY date DESC LIMIT 40`,
      [cutoff]
    );
    const todo = rows.filter((r) => r.link && !imageFillTried.has(r.link)).slice(0, IMAGE_FILL_MAX);
    let filled = 0;
    await Promise.all(todo.map(async (r) => {
      imageFillTried.set(r.link, now);
      const url = await fetchOgImage(r.link);
      if (url) {
        await dbRun(`UPDATE dispatches SET image_url = ? WHERE id = ? AND (image_url IS NULL OR image_url = '')`, [url, r.id]);
        filled++;
      }
    }));
    return filled;
  } catch { return 0; }
}

// ---------------------------------------------------------------
// Outlet logos. A story's own picture always comes first. When a post has
// none, the reader sees the outlet's logo (then initials if no logo is on
// file yet). Logos are COLLECTED OVER TIME: each import run looks up a few
// outlets that have none (outlets with stories in the last 48h first), keeps a
// 128px PNG in the database, and never retries a failure for a week (doubling
// after each miss). Nothing is hot-linked, so readers never contact the
// outlet's site for a logo. An admin can set one by hand and it sticks.
// ---------------------------------------------------------------
const LOGO_FILL_MAX = Math.max(0, parseInt(process.env.LOGO_FILL_MAX || "6", 10) || 0);
const LOGO_MAX_BYTES = 2 * 1024 * 1024;
const LOGO_MIN_PX = 64;
const logoMemCache = new Map(); // outlet -> { ts, buf }
let logoListCache = null;       // { ts, map }

function logoCandidatesFromHtml(html, base) {
  const out = [];
  const tags = String(html || "").match(/<link\b[^>]*>/gi) || [];
  for (const tag of tags) {
    const rel = (tag.match(/\brel\s*=\s*["']([^"']+)["']/i) || [])[1] || "";
    if (!/icon/i.test(rel)) continue;
    const href = (tag.match(/\bhref\s*=\s*["']([^"']+)["']/i) || [])[1];
    if (!href) continue;
    const sizes = (tag.match(/\bsizes\s*=\s*["'](\d+)x\d+/i) || [])[1];
    let u; try { u = new URL(href, base).toString(); } catch { continue; }
    if (!/^https?:/i.test(u) || /\.ico(\?|$)/i.test(u)) continue;
    const apple = /apple-touch-icon/i.test(rel);
    out.push({ url: u, score: (apple ? 1000 : 0) + (parseInt(sizes || "0", 10) || 0) });
  }
  out.sort((a, b) => b.score - a.score);
  try { out.push({ url: new URL("/apple-touch-icon.png", base).toString(), score: -1 }); } catch {}
  return out.map((o) => o.url);
}

function logoFromFeedXml(xml) {
  const m = String(xml || "").match(/<image\b[^>]*>[\s\S]*?<url>\s*(?:<!\[CDATA\[)?\s*([^<\s\]]+)/i)
    || String(xml || "").match(/<itunes:image\b[^>]*\bhref\s*=\s*["']([^"']+)["']/i);
  return m ? m[1] : null;
}

async function logoToPng(url) {
  const r = await fetchWithSSRFGuard(url, { timeoutMs: 8000 });
  if (!r.ok) return null;
  const len = parseInt(r.headers.get("content-length") || "0", 10);
  if (len && len > LOGO_MAX_BYTES) return null;
  const raw = Buffer.from(await r.arrayBuffer());
  if (!raw.length || raw.length > LOGO_MAX_BYTES) return null;
  const meta = await sharp(raw, { failOn: "none" }).metadata();
  if (!meta.width || !meta.height || Math.min(meta.width, meta.height) < LOGO_MIN_PX) return null;
  return sharp(raw, { failOn: "none" })
    .resize(128, 128, { fit: "contain", background: { r: 255, g: 255, b: 255, alpha: 1 } })
    .flatten({ background: "#ffffff" })
    .png({ compressionLevel: 9 })
    .toBuffer();
}

async function findOutletLogo(feed) {
  const host = doctorHost(feed.feed_url || "");
  const shared = !host || DOCTOR_SHARED_HOSTS.has(host);
  const tried = new Set();
  const attempt = async (u) => {
    if (!u || tried.has(u)) return null;
    tried.add(u);
    try { const png = await logoToPng(u); return png ? { png, url: u } : null; } catch { return null; }
  };
  if (!shared) {
    try {
      const home = `https://${host}/`;
      const page = await fetchWithSSRFGuard(home, { timeoutMs: 8000 });
      if (page.ok) {
        const html = (await page.text()).slice(0, 150000);
        for (const u of logoCandidatesFromHtml(html, page.url || home).slice(0, 4)) {
          const hit = await attempt(u);
          if (hit) return hit;
        }
      }
    } catch { /* fall through to the feed's own image */ }
  }
  if (feed.feed_url) {
    try {
      const fr = await fetchWithSSRFGuard(feed.feed_url, { timeoutMs: 8000, userAgent: DOCTOR_FEED_UA });
      if (fr.ok) {
        const xml = (await fr.text()).slice(0, 400000);
        const u = logoFromFeedXml(xml);
        if (u) { const hit = await attempt(new URL(u, feed.feed_url).toString()); if (hit) return hit; }
      }
    } catch { /* give up for now */ }
  }
  return null;
}

async function fillMissingLogos() {
  if (LOGO_FILL_MAX <= 0) return 0;
  try {
    const nowMs = Date.now();
    const recent = new Date(nowMs - 48 * 3600 * 1000).toISOString();
    const rows = await dbAll(
      `SELECT f.outlet AS outlet, MIN(f.feed_url) AS feed_url,
              (SELECT COUNT(*) FROM dispatches d WHERE d.outlet = f.outlet AND d.date >= ?) AS recent_n,
              l.last_try_at AS last_try_at, COALESCE(l.fail_count, 0) AS fail_count
       FROM feeds f LEFT JOIN outlet_logos l ON l.outlet = f.outlet
       WHERE f.submission_status = 'approved' AND f.feed_url IS NOT NULL AND f.feed_url != ''
         AND (l.outlet IS NULL OR l.png IS NULL)
       GROUP BY f.outlet
       ORDER BY recent_n DESC, f.outlet ASC
       LIMIT 60`,
      [recent]
    );
    const due = rows.filter((r) => {
      if (!r.last_try_at) return true;
      const waitDays = 7 * Math.pow(2, Math.min(3, Math.max(0, Number(r.fail_count) - 1)));
      return nowMs - Date.parse(r.last_try_at) > waitDays * 86400000;
    }).slice(0, LOGO_FILL_MAX);
    let added = 0;
    for (const r of due) {
      const hit = await findOutletLogo(r);
      const stamp = new Date().toISOString();
      if (hit) {
        await dbRun(
          `INSERT INTO outlet_logos (outlet, png, source_url, fetched_at, last_try_at, fail_count) VALUES (?,?,?,?,?,0)
           ON CONFLICT(outlet) DO UPDATE SET png = excluded.png, source_url = excluded.source_url, fetched_at = excluded.fetched_at, last_try_at = excluded.last_try_at, fail_count = 0`,
          [r.outlet, hit.png, hit.url, stamp, stamp]
        );
        added++;
      } else {
        await dbRun(
          `INSERT INTO outlet_logos (outlet, png, last_try_at, fail_count) VALUES (?,NULL,?,1)
           ON CONFLICT(outlet) DO UPDATE SET last_try_at = excluded.last_try_at, fail_count = outlet_logos.fail_count + 1`,
          [r.outlet, stamp]
        );
      }
    }
    if (added) logoListCache = null;
    return added;
  } catch { return 0; }
}

// Which outlets have a logo on file. Small, cached; the client uses it to
// decide between a logo and initials without 404 noise.
app.get("/api/outlet-logos", async (req, res) => {
  try {
    if (!logoListCache || Date.now() - logoListCache.ts > 5 * 60 * 1000) {
      const rows = await dbAll(`SELECT outlet, fetched_at FROM outlet_logos WHERE png IS NOT NULL`);
      const map = {};
      for (const r of rows) map[r.outlet] = Date.parse(r.fetched_at) || 1;
      logoListCache = { ts: Date.now(), map };
    }
    res.set("Cache-Control", "public, max-age=300");
    res.json({ logos: logoListCache.map });
  } catch { res.json({ logos: {} }); }
});

app.get("/api/logo", async (req, res) => {
  const outlet = String(req.query.o || "").slice(0, 200);
  if (!outlet) return res.status(404).end();
  try {
    let hit = logoMemCache.get(outlet);
    if (!hit || Date.now() - hit.ts > 3600 * 1000) {
      const row = await dbGet(`SELECT png FROM outlet_logos WHERE outlet = ? AND png IS NOT NULL`, [outlet]);
      if (!row || !row.png) return res.status(404).end();
      if (logoMemCache.size > 400) logoMemCache.clear();
      hit = { ts: Date.now(), buf: Buffer.from(row.png) };
      logoMemCache.set(outlet, hit);
    }
    res.set("Content-Type", "image/png");
    res.set("Cache-Control", "public, max-age=604800");
    res.send(hit.buf);
  } catch { res.status(404).end(); }
});

// Admin: set an outlet's logo from an image address, or clear it (url empty).
app.post("/api/admin/outlet-logo", requireAdmin, async (req, res) => {
  const outlet = String(req.body?.outlet || "").trim().slice(0, 200);
  const url = String(req.body?.url || "").trim();
  if (!outlet) return res.status(400).json({ error: "outlet is required" });
  if (!url) {
    await dbRun(`DELETE FROM outlet_logos WHERE outlet = ?`, [outlet]);
    logoMemCache.delete(outlet); logoListCache = null;
    return res.json({ ok: true, cleared: true });
  }
  if (!/^https?:\/\//i.test(url)) return res.status(400).json({ error: "Use an http(s) image address." });
  try {
    const png = await logoToPng(url);
    if (!png) return res.status(422).json({ error: `That image is missing, unreadable, or under ${LOGO_MIN_PX}px.` });
    const stamp = new Date().toISOString();
    await dbRun(
      `INSERT INTO outlet_logos (outlet, png, source_url, fetched_at, last_try_at, fail_count) VALUES (?,?,?,?,?,0)
       ON CONFLICT(outlet) DO UPDATE SET png = excluded.png, source_url = excluded.source_url, fetched_at = excluded.fetched_at, last_try_at = excluded.last_try_at, fail_count = 0`,
      [outlet, png, url, stamp, stamp]
    );
    logoMemCache.delete(outlet); logoListCache = null;
    res.json({ ok: true });
  } catch (e) { res.status(422).json({ error: "Couldn't fetch that image." }); }
});

app.post("/api/import-feeds", requireAdmin, async (req, res) => {
  const result = await importAllFeeds();
  res.json(result);
  fillMissingImages().then((n) => { if (n) console.log(`Image fill: added ${n} picture(s).`); });
  fillMissingLogos().then((n) => { if (n) console.log(`Logo fill: added ${n} logo(s).`); });
});

// ---------- scheduled auto-import ----------
const AUTO_IMPORT_MINUTES = Number(process.env.AUTO_IMPORT_MINUTES || 180);
if (AUTO_IMPORT_MINUTES > 0) {
  setInterval(async () => {
    const result = await importAllFeeds();
    console.log(`Auto-import: added ${result.added} dispatch(es).` + (result.errors.length ? ` Errors: ${result.errors.join("; ")}` : ""));
    fillMissingImages().then((n) => { if (n) console.log(`Image fill: added ${n} picture(s).`); });
    fillMissingLogos().then((n) => { if (n) console.log(`Logo fill: added ${n} logo(s).`); });
  }, AUTO_IMPORT_MINUTES * 60 * 1000);
}

// ---------- email retention sweep ----------
// Privacy policy commitment: a reader's email is erased after 90 days of
// no activity (COALESCE(last_active_at, created_at) — covers accounts
// that predate last_active_at tracking, or that never got a touch for
// any reason, by falling back to signup date). Erasing means overwriting
// the email column with a synthetic, guaranteed-unique placeholder — NOT
// deleting the user row, since that would orphan every piece of content
// tied to it (saves, RSS Packs, custom sources, prefs). A PUBLIC RSS Pack or
// save list a reader shared stays live and viewable after this runs;
// only the email disappears. The account can never be signed back into
// once erased (a fresh request-link for the original address just
// creates a brand-new account, which is the correct "erase and start
// over" behavior) — any lingering sessions are also revoked in the same
// pass, though a 90-day-inactive account's sessions have almost always
// already expired on their own (SESSION_DAYS = 90) by the time this
// fires anyway.
const EMAIL_RETENTION_DAYS = Number(process.env.EMAIL_RETENTION_DAYS || 90);
const EMAIL_RETENTION_SWEEP_MS = 24 * 60 * 60 * 1000; // once a day is plenty for a 90-day window

async function sweepInactiveUserEmails() {
  try {
    const cutoff = new Date(Date.now() - EMAIL_RETENTION_DAYS * 24 * 60 * 60 * 1000).toISOString();
    const stale = await dbAll(
      `SELECT id FROM users
       WHERE email NOT LIKE 'deleted-user-%@erased.local'
       AND COALESCE(last_active_at, created_at) < ?`,
      [cutoff]
    );
    for (const row of stale) {
      await dbRun(`UPDATE users SET email = ? WHERE id = ?`, [`deleted-user-${row.id}@erased.local`, row.id]);
      await dbRun(`DELETE FROM sessions WHERE user_id = ?`, [row.id]);
    }
    if (stale.length) console.log(`Email retention sweep: erased ${stale.length} inactive account email(s) (>${EMAIL_RETENTION_DAYS}d inactive)`);
  } catch (err) {
    console.error("Email retention sweep failed:", err.message); // fail soft — never blocks startup or the rest of the app
  }
}

setInterval(sweepInactiveUserEmails, EMAIL_RETENTION_SWEEP_MS);

// ---------- Turso usage alert ----------
// Emails when this month's Turso usage crosses 70% / 90% of the plan limit,
// or when Turso reports reads/writes are already blocked. Off unless
// TURSO_API_TOKEN is set. Limits are env-configurable because the Platform
// API's usage response doesn't carry plan quotas.
//   TURSO_API_TOKEN, TURSO_ORG_SLUG (default workwithjasonsattler),
//   TURSO_READS_LIMIT (default 500M), TURSO_WRITES_LIMIT (default 10M),
//   USAGE_ALERT_EMAIL (default lolgopstudios@gmail.com)
const TURSO_API_BASE = process.env.TURSO_API_BASE || "https://api.turso.tech";
const TURSO_ORG_SLUG = process.env.TURSO_ORG_SLUG || "workwithjasonsattler";
const TURSO_READS_LIMIT = Number(process.env.TURSO_READS_LIMIT || 500_000_000);
const TURSO_WRITES_LIMIT = Number(process.env.TURSO_WRITES_LIMIT || 10_000_000);
const USAGE_ALERT_EMAIL = process.env.USAGE_ALERT_EMAIL || "lolgopstudios@gmail.com";
const TURSO_CHECK_EVERY_MS = 12 * 60 * 60 * 1000;
const TURSO_ALERT_STATE_KEY = "turso_usage_alert_sent";
const TURSO_LEVEL_RANK = { ok: 0, warn: 1, crit: 2, blocked: 3 };

async function sendUsageAlertEmail(subject, text) {
  const apiKey = process.env.RESEND_API_KEY;
  if (!apiKey) { console.log(`[turso-usage] (no RESEND_API_KEY) would email ${USAGE_ALERT_EMAIL}: ${subject} — ${text}`); return true; }
  const from = process.env.RESEND_FROM || "News for 38 Year Olds <login@newsfor38yearolds.com>";
  try {
    const resp = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ from, to: USAGE_ALERT_EMAIL, subject, text }),
      signal: AbortSignal.timeout(10000),
    });
    if (!resp.ok) { console.error("[turso-usage] alert email failed:", resp.status, await resp.text().catch(() => "")); return false; }
    return true;
  } catch (err) { console.error("[turso-usage] alert email failed:", err.message); return false; }
}

async function checkTursoUsage() {
  const token = process.env.TURSO_API_TOKEN;
  if (!token) return;
  try {
    const headers = { Authorization: `Bearer ${token}` };
    const [usageResp, orgsResp] = await Promise.all([
      fetch(`${TURSO_API_BASE}/v1/organizations/${TURSO_ORG_SLUG}/usage`, { headers, signal: AbortSignal.timeout(10000) }),
      fetch(`${TURSO_API_BASE}/v1/organizations`, { headers, signal: AbortSignal.timeout(10000) }),
    ]);
    if (!usageResp.ok) throw new Error(`usage API ${usageResp.status}: ${(await usageResp.text().catch(() => "")).slice(0, 200)}`);
    const usage = (await usageResp.json())?.organization?.usage || {};
    let org = null;
    if (orgsResp.ok) { const list = await orgsResp.json(); org = Array.isArray(list) ? list.find((o) => o.slug === TURSO_ORG_SLUG) : null; }

    const reads = Number(usage.rows_read), writes = Number(usage.rows_written);
    if (!Number.isFinite(reads) || !Number.isFinite(writes)) throw new Error(`unexpected usage response shape: keys=${Object.keys(usage).join(",")}`);
    const readPct = (reads / TURSO_READS_LIMIT) * 100, writePct = (writes / TURSO_WRITES_LIMIT) * 100;
    const blocked = !!(org?.blocked_reads || org?.blocked_writes);
    const top = Math.max(readPct, writePct);
    const level = blocked ? "blocked" : top >= 90 ? "crit" : top >= 70 ? "warn" : "ok";
    console.log(`[turso-usage] reads ${reads.toLocaleString()} (${readPct.toFixed(1)}%), writes ${writes.toLocaleString()} (${writePct.toFixed(1)}%), blocked=${blocked}, level=${level}`);
    if (level === "ok") return;

    // One email per level per calendar month (UTC); only escalate, never repeat.
    const month = new Date().toISOString().slice(0, 7);
    const row = await dbGet(`SELECT value FROM bot_state WHERE key = ?`, [TURSO_ALERT_STATE_KEY]);
    const [sentMonth, sentLevel] = (row?.value || "").split(":");
    if (sentMonth === month && (TURSO_LEVEL_RANK[sentLevel] || 0) >= TURSO_LEVEL_RANK[level]) return;

    const subject = blocked ? "Turso is BLOCKING reads/writes — SOURCE! may be down" : `Turso usage at ${top.toFixed(0)}% of monthly limit`;
    const text = `Turso usage for ${TURSO_ORG_SLUG} this billing period:\n\nRows read: ${reads.toLocaleString()} of ${TURSO_READS_LIMIT.toLocaleString()} (${readPct.toFixed(1)}%)\nRows written: ${writes.toLocaleString()} of ${TURSO_WRITES_LIMIT.toLocaleString()} (${writePct.toFixed(1)}%)\nBlocked: ${blocked ? "YES" : "no"}\nOverages enabled: ${org?.overages ?? "unknown"}\n\nCheck Top Queries (ranked by rows read) in the Turso dashboard to find what's burning reads.`;
    if (await sendUsageAlertEmail(subject, text)) {
      await dbRun(`INSERT INTO bot_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`, [TURSO_ALERT_STATE_KEY, `${month}:${level}`]);
    }
  } catch (err) {
    console.error("[turso-usage] check failed:", err.message); // fail soft
  }
}

if (process.env.TURSO_API_TOKEN) {
  setTimeout(checkTursoUsage, Number(process.env.TURSO_CHECK_INITIAL_DELAY_MS || 60000));
  setInterval(checkTursoUsage, TURSO_CHECK_EVERY_MS);
  console.log(`Turso usage alert enabled — checking every 12h, emailing ${USAGE_ALERT_EMAIL}`);
}

// ---------- startup ----------
async function start() {
  // Turso can occasionally return a transient 5xx (a host blip, a brief
  // reconnect) — retry the whole startup sequence with backoff instead of
  // crashing outright on the first hiccup. If it's a real, sustained outage
  // this still eventually exits (so Render's own restart/alerting kicks in),
  // it just doesn't give up after a single bad request.
  const MAX_ATTEMPTS = 5;
  // DIAGNOSTIC (temporary): the last three deploys (1187bac, cad6e26,
  // 5623e17) have all hung silently for Render's full ~15-min timeout with
  // zero log output after "Database: remote Turso" — meaning something in
  // this chain never returns against the real production DB, but every
  // step is silent-on-success (each only logs when it actually changes
  // something), so there's no way to tell which one from the existing
  // logs. Bracketing every step with a start/done line, unconditionally,
  // pinpoints exactly where the hang is on the next deploy attempt. Revert
  // this once the actual hang is found and fixed — it's noise otherwise.
  const step = async (label, fn) => {
    console.log(`[boot] ${label}: starting...`);
    const t0 = Date.now();
    await fn();
    console.log(`[boot] ${label}: done (${Date.now() - t0}ms)`);
  };
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      await step("initSchema", initSchema);
      await step("migrateFeedUrlNullable", migrateFeedUrlNullable);
      await step("migrateFeedsJsonIfNeeded", migrateFeedsJsonIfNeeded);
      await step("migrateDateFormats", migrateDateFormats);
      await step("migrateEntityHeadlines", migrateEntityHeadlines);
      await step("isolateDotdashFeeds", isolateDotdashFeeds);
      await step("autoSeedIfEmpty", autoSeedIfEmpty);
      await step("migrateTopicIdToJoinTable", migrateTopicIdToJoinTable);
      await step("seedYoutubeChannels", seedYoutubeChannels);
      await step("dropDegenerateArtRss", dropDegenerateArtRss);
      await step("seedOfficialHeadlinesSpray", seedOfficialHeadlinesSpray);
      await step("seedLeafTopics", seedLeafTopics);
      await step("seedCorePacks", seedCorePacks);
      // Re-enabled: wire_eligible (see the ALTER TABLE migration above)
      // now actually isolates these from the shared political wire —
      // GET /api/dispatches, the auto-sync Headlines Pack (both its
      // display query and its own separate clone-source-list query), the
      // Bluesky headline bot's story picker, and /api/nerve-center/site
      // all filter on it. Pack-scoped queries (a Pack's own items, its
      // RSS export) are deliberately NOT filtered — a reader who picked
      // the Pack should see everything in it.
      await step("seedPopCulturePacks", seedPopCulturePacks);
      await step("seedProgressivePodcasts", seedProgressivePodcasts);
      await step("seedPublicMediaPack", seedPublicMediaPack);
      await step("seedPackDescriptions", seedPackDescriptions);
      await step("seedHouseTopics", seedHouseTopics);
      app.listen(PORT, () => console.log(`News for 38 Year Olds CMS running on http://localhost:${PORT}`));
      // Same "kick shortly after boot, not just on the interval" pattern as
      // the Bluesky bot below — a fresh deploy shouldn't have to wait up to
      // a full day before the sweep's ever run once. Safe on every restart:
      // sweepInactiveUserEmails() only touches accounts already past the
      // cutoff, so a repeat run right after a restart is a no-op.
      setTimeout(sweepInactiveUserEmails, 10000);
      // Post once shortly after boot (not immediately — give the process a
      // moment to settle) so a fresh deploy doesn't cost up to a full
      // BLUESKY_BOT_INTERVAL_MINUTES of silence before you can tell it's
      // actually working. Safe to call on every restart: the NOT IN dedup
      // in pickTopStoryForBot() means it's a no-op if there's nothing new
      // to post, it never reposts something already in bluesky_bot_posts.
      if (BLUESKY_BOT_HANDLE && BLUESKY_BOT_APP_PASSWORD) {
        setTimeout(postDueHeadlineToBluesky, 15000);
        // Roundup's dedup guard is now DB-backed (bot_state table), not
        // in-memory, so this boot-time kick is safe the same way the
        // headlines bot's is: if the top skeet hasn't changed since the
        // last real post, this is a genuine no-op, not a duplicate.
        // Staggered a few seconds after the headlines kick so the two
        // don't fire in the same instant.
        setTimeout(postNerveCenterRoundupToBluesky, 20000);
      }
      return;
    } catch (err) {
      const isLastAttempt = attempt === MAX_ATTEMPTS;
      console.error(`Startup attempt ${attempt}/${MAX_ATTEMPTS} failed: ${err.message}`);
      if (isLastAttempt) {
        console.error("Giving up after repeated startup failures — the database (Turso) may be down. Check its status/dashboard.");
        throw err;
      }
      const delayMs = Math.min(2000 * 2 ** (attempt - 1), 20000); // 2s, 4s, 8s, 16s, capped at 20s
      console.log(`Retrying startup in ${delayMs / 1000}s...`);
      await new Promise(r => setTimeout(r, delayMs));
    }
  }
}
start().catch((err) => {
  // A mid-request Turso hiccup (the unhandledRejection/uncaughtException
  // handlers above) should never take the whole server down — but this is
  // start() itself giving up after all retries, which is fatal: no port
  // ever gets opened, so without an explicit exit here the process just
  // sits there and Render's health check silently times out instead of
  // showing a fast, clear deploy failure. (This is exactly what happened
  // with the seedCorePacks() UNIQUE-constraint bug this fixed — three
  // deploys each burned the full ~15-min timeout before this was added.)
  console.error("Fatal: server failed to start after all retries — exiting so the platform can show a clean failure and restart.", err);
  process.exit(1);
});
