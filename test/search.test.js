import { test } from "node:test";
import assert from "node:assert/strict";
import {
  aggregateSearch,
  applyFilters,
  buildArchiveUrl,
  decodeEntities,
  dedupeResults,
  isValidInfoHash,
  magnetFromInfoHash,
  mapArchiveDoc,
  mapFossItem,
  matchesQuery,
  parseCount,
  parseLinuxListing,
  parseLinuxTop,
  parseRssItems,
  parseSearchParams,
  parseSizeToBytes,
  sortResults,
  stripTags,
  validateHttpsUrl,
  validateMagnet,
} from "../functions/api/search.js";

const HASH_A = "0026eef40e742b4a04c7df4e4396921af336a33f";
const HASH_B = "a".repeat(40);

test("decodeEntities + stripTags neutralize markup", () => {
  assert.equal(decodeEntities("a &amp; b &#39;c&#39;"), "a & b 'c'");
  assert.equal(stripTags('<script>alert(1)</script> Hello <b>world</b>'), "alert(1) Hello world");
});

test("infohash / magnet / https validation", () => {
  assert.equal(isValidInfoHash(HASH_A), true);
  assert.equal(isValidInfoHash("xyz"), false);
  assert.equal(isValidInfoHash("a".repeat(64)), false); // FOSS GUID is not a v1 infohash
  assert.match(magnetFromInfoHash(HASH_A, "Test ISO"), /^magnet:\?xt=urn:btih:0026eef4/);
  assert.equal(magnetFromInfoHash("nope"), null);
  assert.equal(validateMagnet(`magnet:?xt=urn:btih:${HASH_A}`), `magnet:?xt=urn:btih:${HASH_A}`);
  assert.equal(validateMagnet("magnet:?xt=urn:btih:short"), null);
  assert.equal(validateMagnet("javascript:alert(1)"), null);
  assert.equal(validateHttpsUrl("https://example.com/x.torrent"), "https://example.com/x.torrent");
  assert.equal(validateHttpsUrl("http://example.com/x.torrent"), null);
  assert.equal(validateHttpsUrl("javascript:alert(1)"), null);
});

test("size and count parsing", () => {
  assert.equal(parseSizeToBytes("2.7 GB"), 2_700_000_000);
  assert.equal(parseSizeToBytes("217.5 MB"), 217_500_000);
  assert.equal(parseSizeToBytes(12345), 12345);
  assert.equal(parseSizeToBytes("unknown"), null);
  assert.equal(parseCount("6 +350 ext"), 6);
  assert.equal(parseCount(null), null);
});

test("query matching is token based and case-insensitive", () => {
  assert.equal(matchesQuery("Debian 13 amd64 ISO", "debian iso"), true);
  assert.equal(matchesQuery("Debian 13 amd64 ISO", "ubuntu"), false);
  assert.equal(matchesQuery("anything", ""), true);
});

test("parseSearchParams clamps and whitelists", () => {
  const params = parseSearchParams(
    new URLSearchParams("q=" + "x".repeat(300) + "&category=hack&sort=nope&sources=archive,evil&limit=9999&minSeeders=5&minSizeMB=100"),
  );
  assert.equal(params.q.length, 100);
  assert.equal(params.category, "all");
  assert.equal(params.sort, "relevance");
  assert.deepEqual(params.sources, ["archive"]);
  assert.equal(params.limit, 60);
  assert.equal(params.minSeeders, 5);
  assert.equal(params.minSizeBytes, 100_000_000);
});

test("Internet Archive URL + doc mapping", () => {
  const url = buildArchiveUrl({ q: "debian (iso)", category: "software", mode: "search", sort: "relevance", limit: 30 });
  assert.match(url, /archive\.org\/advancedsearch\.php/);
  assert.match(decodeURIComponent(url), /btih:\*/);
  assert.match(decodeURIComponent(url), /mediatype:software/);

  const mapped = mapArchiveDoc({
    identifier: "debian-13",
    title: "Debian <b>13</b>",
    description: ["Official", "image"],
    mediatype: "software",
    publicdate: "2026-12-01T00:00:00Z",
    downloads: 1234,
    item_size: 3_800_000_000,
    btih: HASH_B,
  });
  assert.equal(mapped.title, "Debian 13");
  assert.equal(mapped.infoHash, HASH_B);
  assert.match(mapped.magnet, /^magnet:\?xt=urn:btih:a{40}/);
  assert.equal(mapped.torrentUrl, "https://archive.org/download/debian-13/debian-13_archive.torrent");
  assert.equal(mapped.seeders, null); // never invented
  assert.equal(mapped.downloads, 1234);
  assert.equal(mapArchiveDoc({ identifier: "../evil" }), null);
});

const FOSS_XML = `<?xml version="1.0"?><rss><channel>
<item><title>Debian 13.2 amd64</title>
<link>https://fosstorrents.com/direct-files/debian.torrent</link>
<description>Torrent for debian - amd64</description>
<guid>${"b".repeat(64)}</guid><pubDate>Mon, 29 Dec 2026 10:00:00 +0000</pubDate></item>
<item><title>Bad link</title><link>javascript:alert(1)</link><description>x</description>
<guid>zz</guid><pubDate>Mon, 29 Dec 2026 10:00:00 +0000</pubDate></item>
</channel></rss>`;

test("FOSS RSS parsing keeps unknown numbers null", () => {
  const items = parseRssItems(FOSS_XML);
  assert.equal(items.length, 2);
  const mapped = mapFossItem(items[0]);
  assert.equal(mapped.infoHash, null);
  assert.equal(mapped.magnet, null);
  assert.equal(mapped.seeders, null);
  assert.equal(mapped.sizeBytes, null);
  assert.equal(mapped.torrentUrl, "https://fosstorrents.com/direct-files/debian.torrent");
  assert.equal(mapFossItem(items[1]), null); // non-https link rejected
});

const LINUX_LISTING = `<table><tbody>
<tr><td><a href="/torrents/${HASH_A}/">NagisinnraLinux-v1.1.4.iso</a> Debian · 2.7 GB · Dec 30, 2026</td>
<td>Debian</td><td>Dec 30, 2026</td><td>2.7 GB</td><td><b>6</b> +350 ext</td><td><b>1</b> +77 ext</td><td><b>5</b> +257 ext</td></tr>
</tbody></table>`;

test("LinuxTracker listing parsing uses tracker counts, ignores ext totals", () => {
  const [r] = parseLinuxListing(LINUX_LISTING);
  assert.equal(r.title, "NagisinnraLinux-v1.1.4.iso");
  assert.equal(r.infoHash, HASH_A);
  assert.equal(r.sizeBytes, 2_700_000_000);
  assert.equal(r.seeders, 6);
  assert.equal(r.leechers, 1);
  assert.equal(r.downloads, 5);
  assert.match(r.magnet, /^magnet:\?xt=urn:btih:/);
  assert.equal(r.sourceUrl, `https://linuxtracker.org/torrents/${HASH_A}/`);
});

const LINUX_TOP = `
<h2>Most Seeders</h2>
<div><a href="/torrents/${HASH_A}/">debian.iso</a> Debian · 6.1 GB <span>52seeders</span></div>
<h2>Most Completed</h2>
<div><a href="/torrents/${HASH_B}/">ubuntu.iso</a> Ubuntu · 5.9 GB <span>1234completed</span></div>
<h2>Newest Torrents</h2>`;

test("LinuxTracker top parsing scopes metrics to their section", () => {
  const seeders = parseLinuxTop(LINUX_TOP, "seeders");
  assert.equal(seeders.length, 1);
  assert.equal(seeders[0].seeders, 52);
  assert.equal(seeders[0].downloads, null);
  const completed = parseLinuxTop(LINUX_TOP, "completed");
  assert.equal(completed.length, 1);
  assert.equal(completed[0].downloads, 1234);
  assert.equal(completed[0].seeders, null);
});

function fakeResult(overrides) {
  return {
    id: "x", title: "Debian ISO", infoHash: HASH_A, magnet: null, torrentUrl: null,
    sourceUrl: null, sizeBytes: 1e9, seeders: 10, leechers: 1, downloads: 100,
    publishedAt: "2026-12-01T00:00:00.000Z", category: "software", source: "archive",
    sources: ["archive"], description: null, fileCount: null, ...overrides,
  };
}

test("dedupe by infohash merges sources without summing seeders", () => {
  const merged = dedupeResults([
    fakeResult({ source: "archive", sources: ["archive"], seeders: 10, downloads: null }),
    fakeResult({ source: "linuxtracker", sources: ["linuxtracker"], seeders: 42, downloads: 7 }),
  ]);
  assert.equal(merged.length, 1);
  assert.deepEqual(merged[0].sources.sort(), ["archive", "linuxtracker"]);
  assert.equal(merged[0].seeders, 42); // max single report, not 52
  assert.equal(merged[0].downloads, 7);
});

test("dedupe fingerprint only when infohash is absent", () => {
  const merged = dedupeResults([
    fakeResult({ infoHash: null, title: "Same Title!", sizeBytes: 1_000_000_000 }),
    fakeResult({ infoHash: null, title: "same title", sizeBytes: 1_000_400_000 }),
    fakeResult({ infoHash: null, title: "same title", sizeBytes: 5_000_000_000 }),
  ]);
  assert.equal(merged.length, 2);
});

test("filters exclude unknown values; sorting puts unknowns last", () => {
  const list = [
    fakeResult({ title: "known", seeders: 5, sizeBytes: 2e9 }),
    fakeResult({ title: "unknown", seeders: null, sizeBytes: null, infoHash: HASH_B }),
  ];
  assert.equal(applyFilters(list, { minSeeders: 1 }).length, 1);
  assert.equal(applyFilters(list, { maxSizeBytes: 3e9 }).length, 1);
  assert.equal(sortResults(list, "seeders")[0].title, "known");
  assert.equal(sortResults(list, "size")[0].title, "known");
});

test("aggregateSearch survives a failing source (partial results)", async () => {
  const fetchImpl = async (url) => {
    const target = String(url);
    if (target.includes("archive.org")) {
      return new Response(
        JSON.stringify({ response: { docs: [{
          identifier: "debian-13", title: "Debian 13", mediatype: "software",
          publicdate: "2026-12-01T00:00:00Z", downloads: 10, item_size: 1000, btih: HASH_B,
        }] } }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (target.includes("fosstorrents.com")) {
      return new Response(FOSS_XML, { status: 200 });
    }
    throw new Error("network down"); // LinuxTracker fails
  };
  const payload = await aggregateSearch(
    parseSearchParams(new URLSearchParams("q=debian&sources=archive,linuxtracker,foss")),
    { fetchImpl },
  );
  assert.equal(payload.ok, true);
  assert.equal(payload.meta.partial, true);
  assert.equal(payload.meta.sources.find((s) => s.id === "linuxtracker").status, "error");
  assert.ok(payload.results.length >= 2);
  for (const r of payload.results) {
    for (const field of ["id", "title", "infoHash", "magnet", "torrentUrl", "sourceUrl",
      "sizeBytes", "seeders", "leechers", "downloads", "publishedAt", "category",
      "source", "sources", "description", "fileCount"]) {
      assert.ok(field in r, `missing field ${field}`);
    }
  }
});
