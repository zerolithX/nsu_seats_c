import * as cheerio from "cheerio";

const SOURCE_URLS = [
  "https://rds4.northsouth.ac.bd/offered_courses",
  "https://rds4.northsouth.ac.bd/index.php/offeredcourses",
];

// NSU can return 403 to Vercel/serverless IPs even though the public page is reachable.
// Jina is used only as a fallback relay when the official server rejects the direct fetch.
const RELAY_URLS = [
  "https://r.jina.ai/https://rds4.northsouth.ac.bd/offered_courses",
  "https://r.jina.ai/http://rds4.northsouth.ac.bd/offered_courses",
];
const TIMEOUT_MS = 12_000;

const BROWSER_HEADERS = {
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36",
  Accept:
    "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
  "Accept-Language": "en-US,en;q=0.9",
  "Cache-Control": "no-cache",
  Pragma: "no-cache",
};

function normalize(value) {
  return String(value ?? "").replace(/\s+/g, " ").trim();
}

function parseRowsFromHtml(html) {
  const $ = cheerio.load(html);
  const bodyText = normalize($("body").text());
  const syncMatch = bodyText.match(/Last Synced:\s*([^\n]+?)(?:\s{2,}|$)/i);
  const lastSynced = syncMatch ? syncMatch[1].trim() : null;
  const rows = [];

  $("table tr").each((_, tr) => {
    const cells = $(tr).find("td");
    if (cells.length < 7) return;

    const vals = cells.map((_, td) => normalize($(td).text())).get();
    const [num, course, section, faculty, time, room, seatsRaw] = vals;
    const seats = parseInt(seatsRaw, 10);

    if (!course || !section || Number.isNaN(seats)) return;

    rows.push({
      num: num || null,
      course,
      section,
      faculty,
      time,
      room,
      seats,
    });
  });

  return { rows, lastSynced };
}

function parseRowsFromMarkdown(markdown) {
  const lines = String(markdown || "").split(/\r?\n/);
  let lastSynced = null;
  const rows = [];

  for (const line of lines) {
    const syncMatch = line.match(/Last Synced:\s*(.+)$/i);
    if (syncMatch) lastSynced = normalize(syncMatch[1]);

    if (!line.includes("|") || !/^\s*\d+\s*\|/.test(line)) continue;

    const cells = line.split("|").map(normalize);
    if (cells[0] === "") cells.shift();
    if (cells[cells.length - 1] === "") cells.pop();

    if (cells.length < 7) continue;

    const [num, course, section, faculty, time, room, seatsRaw] = cells;
    const seats = parseInt(seatsRaw, 10);
    if (!course || !section || Number.isNaN(seats)) continue;

    rows.push({
      num: num || null,
      course,
      section,
      faculty,
      time,
      room,
      seats,
    });
  }

  return { rows, lastSynced };
}

async function fetchWithTimeout(url, options = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);

  try {
    return await fetch(url, {
      ...options,
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }
}

async function tryOfficialSources() {
  const failures = [];

  for (const url of SOURCE_URLS) {
    try {
      const response = await fetchWithTimeout(url, {
        headers: BROWSER_HEADERS,
        redirect: "follow",
      });

      if (!response.ok) {
        failures.push(`${new URL(url).pathname}: ${response.status}`);
        continue;
      }

      const html = await response.text();
      const parsed = parseRowsFromHtml(html);

      if (parsed.rows.length > 0) {
        return {
          ...parsed,
          source: "official",
          sourceUrl: url,
        };
      }

      failures.push(`${new URL(url).pathname}: parsed zero rows`);
    } catch (error) {
      failures.push(`${url}: ${error.name === "AbortError" ? "timeout" : error.message}`);
    }
  }

  const error = new Error("Official NSU feed unavailable");
  error.failures = failures;
  return null;
}

async function tryRelay() {
  const failures = [];

  for (const relayUrl of RELAY_URLS) {
    try {
      const response = await fetchWithTimeout(relayUrl, {
        headers: {
          Accept: "text/plain,text/markdown,text/html;q=0.9,*/*;q=0.8",
          "User-Agent": "NSU-Seat-Watch/1.0",
        },
      });

      if (!response.ok) {
        failures.push(`${relayUrl}: ${response.status}`);
        continue;
      }

      const text = await response.text();
      const parsed = parseRowsFromMarkdown(text);

      if (parsed.rows.length === 0) {
        failures.push(`${relayUrl}: parsed zero rows`);
        continue;
      }

      return {
        ...parsed,
        source: "relay",
        sourceUrl: "https://rds4.northsouth.ac.bd/offered_courses",
      };
    } catch (error) {
      failures.push(`${relayUrl}: ${error.name === "AbortError" ? "timeout" : error.message}`);
    }
  }

  throw new Error(`Fallback relay unavailable (${failures.join("; ")})`);
}

export default async function handler(req, res) {
  try {
    const official = await tryOfficialSources();
    let data = official;

    if (!data) {
      try {
        data = await tryRelay();
      } catch (relayError) {
        res.status(502).json({
          error: "NSU rejected the server request and the fallback relay was unavailable.",
          details: relayError.message,
        });
        return;
      }
    }

    res.setHeader("Cache-Control", "s-maxage=45, stale-while-revalidate=90");
    res.status(200).json({
      lastSynced: data.lastSynced,
      fetchedAt: new Date().toISOString(),
      count: data.rows.length,
      source: data.source,
      sourceUrl: data.sourceUrl,
      rows: data.rows,
    });
  } catch (err) {
    res.status(500).json({ error: err.message || "Unknown error" });
  }
}
