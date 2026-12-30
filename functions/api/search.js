// Cloudflare Pages Function: GET /api/search
// Aggregates legal/open torrent sources only:
//   - Internet Archive (Advanced Search JSON)
//   - LinuxTracker (search/listing/top HTML + RSS verified at rss.linuxtracker.org/feed.xml)
//   - FOSS Torrents (RSS feed)
// No API keys, no database. Unknown numbers stay null; nothing is invented.

const SOURCE_DEFS = {
  archive: { id: "archive", label: "Internet Archive" },
  linuxtracker: { id: "linuxtracker", label: "LinuxTracker" },
  foss: { id: "foss", label: "FOSS Torrents" },
};

const CATEGORIES = ["all", "software", "movies", "audio", "books", "data", "other"];
const SORTS = ["relevance", "newest", "seeders", "downloads", "size"];
const MODES = ["search", "newest", "downloads"];

const MAX_QUERY_LENGTH = 100;
const MAX_LIMIT = 60;
const DEFAULT_LIMIT = 30;
const SOURCE_TIMEOUT_MS = 8000;
const MAX_RESPONSE_BYTES = 4_000_000;

// ---------- small pure helpers (unit-tested) ----------

export function decodeEntities(value) {
  if (value == null) return "";
  return String(value)
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => safeCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => safeCodePoint(parseInt(dec, 10)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&");
}

function safeCodePoint(n) {
  try {
    return Number.isFinite(n) && n >= 0 && n <= 0x10ffff ? String.fromCodePoint(n) : "";
  } catch {
    return "";
  }
}

export function stripTags(html) {
  return decodeEntities(String(html ?? "").replace(/<[^>]*>/g, " "))
    .replace(/\s+/g, " ")
    .trim();
}

export function cleanText(value, maxLength = 300) {
  const text = stripTags(value ?? "");
  return text.length > maxLength ? `${text.slice(0, maxLength - 1).trim()}…` : text;
}

export function isValidInfoHash(value) {
  return typeof value === "string" && /^[a-fA-F0-9]{40}$/.test(value.trim());
}

export function magnetFromInfoHash(infoHash, title) {
  if (!isValidInfoHash(infoHash)) return null;
  const dn = title ? `&dn=${encodeURIComponent(cleanText(title, 180))}` : "";
  return `magnet:?xt=urn:btih:${infoHash.trim().toLowerCase()}${dn}`;
}

export function validateHttpsUrl(value) {
  if (typeof value !== "string" || !value.trim()) return null;
  try {
    const url = new URL(value.trim());
    return url.protocol === "https:" ? url.toString() : null;
  } catch {
    return null;
  }
}

export function validateMagnet(value) {
  if (typeof value !== "string" || !value.trim().startsWith("magnet:?")) return null;
  try {
    const url = new URL(value.trim());
    const xt = url.searchParams.get("xt") || "";
    const match = xt.match(/^urn:btih:([a-fA-F0-9]{40})$/);
    return match ? value.trim() : null;
  } catch {
    return null;
  }
}

export function infoHashFromMagnet(value) {
  const magnet = validateMagnet(value);
  if (!magnet) return null;
  const xt = new URL(magnet).searchParams.get("xt") || "";
  return xt.replace(/^urn:btih:/i, "").toLowerCase();
}

const SIZE_UNITS = { B: 1, KB: 1e3, MB: 1e6, GB: 1e9, TB: 1e12, KIB: 1024, MIB: 1024 ** 2, GIB: 1024 ** 3, TIB: 1024 ** 4 };

export function parseSizeToBytes(value) {
  if (value == null) return null;
  if (typeof value === "number") return Number.isFinite(value) && value >= 0 ? Math.round(value) : null;
  const match = String(value).replace(/,/g, "").match(/(\d+(?:\.\d+)?)\s*(TB|GB|MB|KB|TiB|GiB|MiB|KiB|B)\b/i);
  if (!match) return null;
  const unit = match[2].toUpperCase();
  const bytes = parseFloat(match[1]) * (SIZE_UNITS[unit] ?? 1);
  return Number.isFinite(bytes) ? Math.round(bytes) : null;
}

export function parseCount(value) {
  if (value == null) return null;
  if (typeof value === "number") return Number.isFinite(value) && value >= 0 ? Math.floor(value) : null;
  const match = String(value).replace(/,/g, "").match(/\d+/);
  return match ? parseInt(match[0], 10) : null;
}

export function parseDateToIso(value) {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

export function normalizeForMatch(value) {
  return decodeEntities(String(value ?? ""))
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

export function queryTokens(query) {
  return normalizeForMatch(query).split(/\s+/).filter(Boolean);
}

export function matchesQuery(text, query) {
  const tokens = queryTokens(query);
  if (!tokens.length) return true;
  const haystack = ` ${normalizeForMatch(text)} `;
  return tokens.every((token) => haystack.includes(token));
}

export function relevanceScore(result, query) {
  const tokens = queryTokens(query);
  if (!tokens.length) return 0;
  const title = normalizeForMatch(result.title);
  const description = normalizeForMatch(result.description || "");
  let score = 0;
  for (const token of tokens) {
    if (title === token) score += 10;
    else if (title.startsWith(token)) score += 6;
    else if (title.includes(token)) score += 4;
    if (description.includes(token)) score += 1;
  }
  if (normalizeForMatch(query) && title.includes(normalizeForMatch(query))) score += 8;
  return score;
}

function fingerprint(result) {
  const title = normalizeForMatch(result.title);
  const sizeBucket = result.sizeBytes ? Math.round(result.sizeBytes / 1e6) : "nosize";
  return `fp:${title}|${sizeBucket}|${result.category || "other"}`;
}

function preferMax(a, b) {
  if (a == null) return b ?? null;
  if (b == null) return a;
  return Math.max(a, b);
}

function mergeResults(base, extra) {
  const sources = [...new Set([...(base.sources || [base.source]), ...(extra.sources || [extra.source])])];
  return {
    ...base,
    title: base.title?.length >= (extra.title?.length || 0) ? base.title : extra.title,
    infoHash: base.infoHash || extra.infoHash || null,
    magnet: base.magnet || extra.magnet || null,
    torrentUrl: base.torrentUrl || extra.torrentUrl || null,
    sourceUrl: base.sourceUrl || extra.sourceUrl || null,
    sizeBytes: base.sizeBytes ?? extra.sizeBytes ?? null,
    // Never sum peer/download counts across sources (same peers may be counted
    // twice). Keep the largest single reported value instead.
    seeders: preferMax(base.seeders, extra.seeders),
    leechers: preferMax(base.leechers, extra.leechers),
    downloads: preferMax(base.downloads, extra.downloads),
    publishedAt:
      base.publishedAt && extra.publishedAt
        ? (base.publishedAt > extra.publishedAt ? base.publishedAt : extra.publishedAt)
        : base.publishedAt || extra.publishedAt || null,
    category: base.category && base.category !== "other" ? base.category : extra.category || base.category,
    sources,
    description:
      (base.description?.length || 0) >= (extra.description?.length || 0)
        ? base.description
        : extra.description,
    fileCount: base.fileCount ?? extra.fileCount ?? null,
  };
}

export function dedupeResults(results) {
  const byKey = new Map();
  for (const result of results) {
    if (!result || !result.title) continue;
    const key = result.infoHash ? `hash:${result.infoHash.toLowerCase()}` : fingerprint(result);
    byKey.set(key, byKey.has(key) ? mergeResults(byKey.get(key), result) : result);
  }
  return [...byKey.values()];
}

export function applyFilters(results, { minSeeders = 0, minSizeBytes = null, maxSizeBytes = null } = {}) {
  return results.filter((r) => {
    if (minSeeders > 0 && (r.seeders == null || r.seeders < minSeeders)) return false;
    if (minSizeBytes != null && (r.sizeBytes == null || r.sizeBytes < minSizeBytes)) return false;
    if (maxSizeBytes != null && (r.sizeBytes == null || r.sizeBytes > maxSizeBytes)) return false;
    return true;
  });
}

function compareNullableDesc(a, b) {
  if (a == null && b == null) return 0;
  if (a == null) return 1; // unknown values always sort last
  if (b == null) return -1;
  return b - a;
}

export function sortResults(results, sort, query = "") {
  const list = [...results];
  const byDate = (a, b) =>
    compareNullableDesc(
      a.publishedAt ? Date.parse(a.publishedAt) : null,
      b.publishedAt ? Date.parse(b.publishedAt) : null,
    );
  switch (sort) {
    case "newest":
      list.sort((a, b) => byDate(a, b) || relevanceScore(b, query) - relevanceScore(a, query));
      break;
    case "seeders":
      list.sort((a, b) => compareNullableDesc(a.seeders, b.seeders) || byDate(a, b));
      break;
    case "downloads":
      list.sort((a, b) => compareNullableDesc(a.downloads, b.downloads) || byDate(a, b));
      break;
    case "size":
      list.sort((a, b) => compareNullableDesc(a.sizeBytes, b.sizeBytes) || byDate(a, b));
      break;
    case "relevance":
    default:
      list.sort(
        (a, b) =>
          relevanceScore(b, query) - relevanceScore(a, query) ||
          compareNullableDesc(a.seeders, b.seeders) ||
          compareNullableDesc(a.downloads, b.downloads) ||
          byDate(a, b),
      );
  }
  return list;
}

export function parseSearchParams(searchParams) {
  const get = (name) => (typeof searchParams.get === "function" ? searchParams.get(name) : searchParams[name]);
  const q = cleanText(get("q") || "", MAX_QUERY_LENGTH).slice(0, MAX_QUERY_LENGTH);
  const category = CATEGORIES.includes(get("category")) ? get("category") : "all";
  const sort = SORTS.includes(get("sort")) ? get("sort") : q ? "relevance" : "newest";
  const mode = MODES.includes(get("mode")) ? get("mode") : q ? "search" : "newest";

  const requestedSources = String(get("sources") || "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter((s) => s in SOURCE_DEFS);
  const sources = requestedSources.length ? [...new Set(requestedSources)] : Object.keys(SOURCE_DEFS);

  const limitRaw = parseCount(get("limit"));
  const limit = Math.min(MAX_LIMIT, Math.max(1, limitRaw ?? DEFAULT_LIMIT));
  const minSeeders = Math.min(100000, parseCount(get("minSeeders")) ?? 0);
  const minSizeMB = parseCount(get("minSizeMB"));
  const maxSizeMB = parseCount(get("maxSizeMB"));

  return {
    q,
    category,
    sort,
    mode: q ? "search" : mode,
    sources,
    limit,
    minSeeders,
    minSizeBytes: minSizeMB != null ? minSizeMB * 1e6 : null,
    maxSizeBytes: maxSizeMB != null ? maxSizeMB * 1e6 : null,
  };
}

function baseResult(partial) {
  const infoHash = isValidInfoHash(partial.infoHash) ? partial.infoHash.toLowerCase() : null;
  const magnet = validateMagnet(partial.magnet) || magnetFromInfoHash(infoHash, partial.title);
  return {
    id: partial.id,
    title: cleanText(partial.title, 300),
    infoHash,
    magnet,
    torrentUrl: validateHttpsUrl(partial.torrentUrl),
    sourceUrl: validateHttpsUrl(partial.sourceUrl),
    sizeBytes: partial.sizeBytes ?? null,
    seeders: partial.seeders ?? null,
    leechers: partial.leechers ?? null,
    downloads: partial.downloads ?? null,
    publishedAt: partial.publishedAt ?? null,
    category: CATEGORIES.includes(partial.category) ? partial.category : "other",
    source: partial.source,
    sources: [partial.source],
    description: partial.description ? cleanText(partial.description, 600) : null,
    fileCount: partial.fileCount ?? null,
  };
}

// ---------- fetching with timeout + size cap ----------

export async function fetchText(url, { fetchImpl = fetch, timeoutMs = SOURCE_TIMEOUT_MS, accept = "*/*" } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(url, {
      signal: controller.signal,
      headers: {
        Accept: accept,
        "User-Agent": "OpenTorrentSearch/1.0 (+legal open-source torrent aggregator)",
      },
      redirect: "follow",
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const text = await response.text();
    if (text.length > MAX_RESPONSE_BYTES) throw new Error("Response too large");
    return text;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchJson(url, options) {
  const text = await fetchText(url, { ...options, accept: "application/json" });
  return JSON.parse(text);
}

// ---------- Internet Archive adapter ----------

const ARCHIVE_CATEGORY_BY_MEDIATYPE = {
  movies: "movies",
  audio: "audio",
  texts: "books",
  software: "software",
  data: "data",
  image: "other",
  collection: "other",
  web: "other",
  etree: "audio",
};
const ARCHIVE_MEDIATYPE_BY_CATEGORY = {
  movies: "movies",
  audio: "audio",
  books: "texts",
  software: "software",
  data: "data",
};

function escapeLucene(value) {
  return value.replace(/([+\-!(){}[\]^"~*?:\\/])/g, "\\$1");
}

export function buildArchiveUrl({ q, category, mode, sort, limit }) {
  const parts = [];
  if (q) parts.push(`(${escapeLucene(q)})`);
  const mediatype = ARCHIVE_MEDIATYPE_BY_CATEGORY[category];
  if (mediatype) parts.push(`mediatype:${mediatype}`);
  else if (category === "other") parts.push("mediatype:(image OR web OR collection)");
  // Collections are containers, not downloadable titles; their download counts
  // (hundreds of billions) would otherwise dominate "most downloaded".
  else parts.push("NOT mediatype:collection");
  parts.push("btih:*"); // only items that expose a BitTorrent infohash

  const url = new URL("https://archive.org/advancedsearch.php");
  url.searchParams.set("q", parts.join(" AND "));
  for (const field of [
    "identifier", "title", "description", "creator", "mediatype",
    "publicdate", "addeddate", "downloads", "item_size", "btih",
  ]) {
    url.searchParams.append("fl[]", field);
  }
  if (mode === "downloads" || sort === "downloads") url.searchParams.append("sort[]", "downloads desc");
  else if (mode === "newest" || sort === "newest") url.searchParams.append("sort[]", "publicdate desc");
  url.searchParams.set("rows", String(Math.min(MAX_LIMIT, Math.max(limit, 20))));
  url.searchParams.set("page", "1");
  url.searchParams.set("output", "json");
  return url.toString();
}

export function mapArchiveDoc(doc) {
  const identifier = typeof doc?.identifier === "string" ? doc.identifier.trim() : "";
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(identifier)) return null;
  const rawBtih = Array.isArray(doc.btih) ? doc.btih[0] : doc.btih;
  const infoHash = isValidInfoHash(rawBtih) ? rawBtih.toLowerCase() : null;
  const title = cleanText(doc.title || identifier, 300);
  const description = Array.isArray(doc.description) ? doc.description.join(" ") : doc.description;
  return baseResult({
    id: `archive:${identifier}`,
    title,
    infoHash,
    // Standard Internet Archive torrent URL pattern for items with a torrent.
    torrentUrl: infoHash
      ? `https://archive.org/download/${encodeURIComponent(identifier)}/${encodeURIComponent(identifier)}_archive.torrent`
      : null,
    sourceUrl: `https://archive.org/details/${encodeURIComponent(identifier)}`,
    sizeBytes: parseSizeToBytes(doc.item_size),
    seeders: null, // Internet Archive search does not report peers
    leechers: null,
    downloads: parseCount(doc.downloads),
    publishedAt: parseDateToIso(doc.publicdate || doc.addeddate),
    category: ARCHIVE_CATEGORY_BY_MEDIATYPE[doc.mediatype] || "other",
    source: "archive",
    description,
    fileCount: null,
  });
}

export async function searchArchive(params, options = {}) {
  const data = await fetchJson(buildArchiveUrl(params), options);
  const docs = data?.response?.docs;
  if (!Array.isArray(docs)) throw new Error("Unexpected Internet Archive response");
  return docs.map(mapArchiveDoc).filter(Boolean);
}

// ---------- generic RSS parsing (FOSS Torrents + LinuxTracker feed) ----------

export function parseRssItems(xml) {
  const items = [];
  const itemRegex = /<item\b[^>]*>([\s\S]*?)<\/item>/gi;
  let match;
  while ((match = itemRegex.exec(String(xml ?? ""))) !== null) {
    const block = match[1];
    const field = (tag) => {
      const m = block.match(new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)</${tag}>`, "i"));
      return m ? decodeEntities(m[1]).trim() : "";
    };
    items.push({
      title: stripTags(field("title")),
      link: field("link"),
      description: stripTags(field("description")),
      guid: field("guid"),
      pubDate: field("pubDate"),
      category: stripTags(field("category")),
    });
  }
  return items;
}

// ---------- FOSS Torrents adapter ----------

export function mapFossItem(item) {
  const torrentUrl = validateHttpsUrl(item.link);
  if (!item.title || !torrentUrl) return null;
  // The feed GUID is a 64-char hex value, NOT a BitTorrent v1 infohash.
  // It is used only as a stable id; infoHash/magnet stay null.
  const guid = /^[a-fA-F0-9]{16,64}$/.test(item.guid || "") ? item.guid.toLowerCase() : null;
  return baseResult({
    id: `foss:${guid || normalizeForMatch(item.title).replace(/\s+/g, "-")}`,
    title: item.title,
    infoHash: null,
    magnet: null,
    torrentUrl,
    sourceUrl: "https://fosstorrents.com/",
    sizeBytes: null, // not provided by the feed
    seeders: null,
    leechers: null,
    downloads: null,
    publishedAt: parseDateToIso(item.pubDate),
    category: "software",
    source: "foss",
    description: item.description,
    fileCount: null,
  });
}

export async function searchFoss(params, options = {}) {
  if (params.category !== "all" && params.category !== "software") return [];
  const xml = await fetchText("https://fosstorrents.com/feed/torrents.xml", {
    ...options,
    accept: "application/rss+xml, application/xml, text/xml",
  });
  const items = parseRssItems(xml).map(mapFossItem).filter(Boolean);
  const filtered = params.q
    ? items.filter((r) => matchesQuery(`${r.title} ${r.description || ""}`, params.q))
    : items;
  // Feed has no download counts; newest first is the only honest ordering here.
  return sortResults(filtered, "newest").slice(0, Math.max(params.limit, 20));
}

// ---------- LinuxTracker adapter ----------

const LINUX_ANCHOR_REGEX =
  /<a\b[^>]*href=["'](?:https?:\/\/(?:www\.)?linuxtracker\.org)?\/torrents\/([a-fA-F0-9]{40})\/?["'][^>]*>([\s\S]*?)<\/a>/gi;

export function parseLinuxListing(html) {
  const results = [];
  const rows = String(html ?? "").match(/<tr\b[^>]*>[\s\S]*?<\/tr>/gi) || [];
  for (const row of rows) {
    const anchor = new RegExp(LINUX_ANCHOR_REGEX.source, "i").exec(row);
    if (!anchor) continue;
    const infoHash = anchor[1].toLowerCase();
    const title = stripTags(anchor[2]);
    if (!title) continue;
    const cells = [...row.matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/gi)].map((m) => stripTags(m[1]));
    // Verified listing columns: Torrent | Category | Added | Size | Seeds | Leech | Done
    // Counts look like "6 +350 ext": we keep the tracker's own count and ignore
    // the external total, which may double-count the same peers.
    results.push(
      baseResult({
        id: `linuxtracker:${infoHash}`,
        title,
        infoHash,
        torrentUrl: null, // no verified direct .torrent pattern; magnet is provided
        sourceUrl: `https://linuxtracker.org/torrents/${infoHash}/`,
        sizeBytes: parseSizeToBytes(cells[3] || row),
        seeders: parseCount(cells[4]),
        leechers: parseCount(cells[5]),
        downloads: parseCount(cells[6]),
        publishedAt: parseDateToIso(cells[2]),
        category: "software",
        source: "linuxtracker",
        description: cells[1] ? `LinuxTracker · ${cells[1]}` : "LinuxTracker",
        fileCount: null,
      }),
    );
  }
  return results;
}

export function parseLinuxTop(html, section /* "seeders" | "completed" */) {
  const text = String(html ?? "");
  const heading = section === "completed" ? /Most Completed/i : /Most Seeders/i;
  const start = text.search(heading);
  const segment = start >= 0 ? text.slice(start) : text;
  // Cut at the next section heading so metrics are not mixed between sections.
  const nextHeading = segment.slice(20).search(/Most (Seeders|Active|Completed)|Newest Torrents/i);
  const scoped = nextHeading >= 0 ? segment.slice(0, nextHeading + 20) : segment;

  const anchors = [...scoped.matchAll(new RegExp(LINUX_ANCHOR_REGEX.source, "gi"))];
  const results = [];
  anchors.forEach((anchor, index) => {
    const infoHash = anchor[1].toLowerCase();
    const title = stripTags(anchor[2]);
    if (!title) return;
    const from = anchor.index + anchor[0].length;
    const to = index + 1 < anchors.length ? anchors[index + 1].index : scoped.length;
    const nearby = stripTags(scoped.slice(from, Math.min(to, from + 600)));
    const metricMatch = nearby.match(
      section === "completed" ? /(\d[\d,]*)\s*completed/i : /(\d[\d,]*)\s*seeders/i,
    );
    const categoryMatch = nearby.match(/^([^·]{1,60})·/);
    results.push(
      baseResult({
        id: `linuxtracker:${infoHash}`,
        title,
        infoHash,
        torrentUrl: null,
        sourceUrl: `https://linuxtracker.org/torrents/${infoHash}/`,
        sizeBytes: parseSizeToBytes(nearby),
        seeders: section === "seeders" ? parseCount(metricMatch?.[1]) : null,
        leechers: null,
        downloads: section === "completed" ? parseCount(metricMatch?.[1]) : null,
        publishedAt: null,
        category: "software",
        source: "linuxtracker",
        description: categoryMatch ? `LinuxTracker · ${categoryMatch[1].trim()}` : "LinuxTracker",
        fileCount: null,
      }),
    );
  });
  return results;
}

export async function searchLinuxTracker(params, options = {}) {
  if (params.category !== "all" && params.category !== "software") return [];
  let url;
  let parser;
  if (params.q) {
    url = `https://linuxtracker.org/torrents/?q=${encodeURIComponent(params.q)}`;
    parser = parseLinuxListing;
  } else if (params.mode === "downloads" || params.sort === "downloads") {
    url = "https://linuxtracker.org/torrents/top/";
    parser = (html) => parseLinuxTop(html, "completed");
  } else if (params.sort === "seeders") {
    url = "https://linuxtracker.org/torrents/top/";
    parser = (html) => parseLinuxTop(html, "seeders");
  } else {
    url = "https://linuxtracker.org/torrents/";
    parser = parseLinuxListing;
  }
  const html = await fetchText(url, { ...options, accept: "text/html" });
  const results = parser(html);
  if (!results.length && params.q) return []; // a real "no matches" page is not an error
  return results;
}

// ---------- aggregation handler ----------

const ADAPTERS = {
  archive: searchArchive,
  linuxtracker: searchLinuxTracker,
  foss: searchFoss,
};

export async function aggregateSearch(params, options = {}) {
  const startedAt = Date.now();
  const settled = await Promise.allSettled(
    params.sources.map(async (sourceId) => {
      const sourceStarted = Date.now();
      const results = await ADAPTERS[sourceId](params, options);
      return { sourceId, results, durationMs: Date.now() - sourceStarted };
    }),
  );

  const all = [];
  const sourceMeta = settled.map((entry, index) => {
    const sourceId = params.sources[index];
    if (entry.status === "fulfilled") {
      all.push(...entry.value.results);
      return {
        id: sourceId,
        label: SOURCE_DEFS[sourceId].label,
        status: "ok",
        count: entry.value.results.length,
        durationMs: entry.value.durationMs,
      };
    }
    return {
      id: sourceId,
      label: SOURCE_DEFS[sourceId].label,
      status: "error",
      count: 0,
      // Generic message only; upstream error details are not leaked to clients.
      error: "تعذر جلب النتائج من هذا المصدر حاليًا",
    };
  });

  const deduped = dedupeResults(all);
  const filtered = applyFilters(deduped, params);
  const sorted = sortResults(filtered, params.sort, params.q);
  const results = sorted.slice(0, params.limit);

  return {
    ok: true,
    query: params.q,
    mode: params.mode,
    category: params.category,
    sort: params.sort,
    total: filtered.length,
    results,
    meta: {
      sources: sourceMeta,
      partial: sourceMeta.some((s) => s.status === "error"),
      durationMs: Date.now() - startedAt,
      generatedAt: new Date().toISOString(),
      notes: [
        "الأرقام غير المتوفرة من المصدر تظهر كـ — ولا يتم تقديرها.",
        "عدد Seeders عند دمج التكرار هو أكبر قيمة مُبلَّغة من مصدر واحد، وليس مجموع المصادر.",
      ],
    },
  };
}

export async function onRequestGet(context) {
  const url = new URL(context.request.url);
  const params = parseSearchParams(url.searchParams);
  try {
    const payload = await aggregateSearch(params);
    return new Response(JSON.stringify(payload), {
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "public, max-age=120, s-maxage=300, stale-while-revalidate=600",
        "Access-Control-Allow-Origin": "*",
        "X-Content-Type-Options": "nosniff",
      },
    });
  } catch {
    return new Response(
      JSON.stringify({ ok: false, error: "حدث خطأ غير متوقع أثناء البحث" }),
      {
        status: 500,
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
        },
      },
    );
  }
}
