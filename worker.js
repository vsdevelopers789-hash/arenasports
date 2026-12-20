import { DurableObject } from "cloudflare:workers";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, HEAD, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Range, If-Range, Authorization, X-Requested-With",
  "Access-Control-Expose-Headers": "Content-Length, Content-Range, Accept-Ranges, ETag"
};

const VIEWER_TTL_MS = 15000;

// Optional comma-separated override in Worker Variables: ALLOWED_HOSTS.
// Keep this list aligned with the stream providers used by the ARENA app.
const DEFAULT_ALLOWED_HOSTS = [
  "tapmad.com", "hotstar.com", "msnetworks.net", "fancode.com",
  "akamaized.net", "cloudfront.net", "aiv-cdn.net", "sonyliv.com",
  "slivcdn.com", "jio.com", "jiotv.com", "willow.tv", "tamashaweb.com",
  "pastefy.app", "github.com", "github.io", "githubusercontent.com", "pages.dev",
  "lovable.app", "cricbuzz.com", "espn.com", "espn.in", "espn.net"
];

function hostAllowed(hostname, env) {
  const configured = String(env?.ALLOWED_HOSTS || "").trim();
  const allowed = (configured ? configured.split(",") : DEFAULT_ALLOWED_HOSTS)
    .map(x => x.trim().toLowerCase().replace(/^\*\./, "").replace(/^\.+|\.+$/g, ""))
    .filter(Boolean);
  const host = String(hostname || "").toLowerCase();
  return allowed.some(domain => host === domain || host.endsWith("." + domain));
}

export class ArenaViewerTracker extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
  }

  async loadViewers(now = Date.now()) {
    const stored = await this.ctx.storage.list({ prefix: "viewer:" });
    const active = new Map();
    for (const [key, data] of stored.entries()) {
      if (!data || now - Number(data.lastSeen || 0) > VIEWER_TTL_MS) {
        await this.ctx.storage.delete(key);
      } else {
        active.set(key.slice(7), data);
      }
    }
    return active;
  }

  async ensureCleanupAlarm() {
    const existing = await this.ctx.storage.getAlarm();
    if (existing == null) await this.ctx.storage.setAlarm(Date.now() + VIEWER_TTL_MS);
  }

  async snapshot() {
    const viewers = await this.loadViewers();
    const matches = {};
    const categories = { live: 0, cricket: 0, football: 0, others: 0 };
    let total = 0;
    for (const data of viewers.values()) {
      total++;
      categories.live++;
      const cat = data.category || "others";
      if (categories[cat] !== undefined) categories[cat]++;
      else categories.others++;
      if (data.matchId) matches[data.matchId] = (matches[data.matchId] || 0) + 1;
    }
    return { total, categories, matches };
  }

  async heartbeat(sessionId, matchId, category) {
    const sid = String(sessionId || "").trim();
    const mid = String(matchId || "").trim();
    const cat = String(category || "others").toLowerCase();
    if (sid && mid) {
      await this.ctx.storage.put("viewer:" + sid, { matchId: mid, category: cat, lastSeen: Date.now() });
      await this.ensureCleanupAlarm();
    }
    return { ok: true, ...await this.snapshot() };
  }

  async leave(sessionId) {
    const sid = String(sessionId || "").trim();
    if (sid) await this.ctx.storage.delete("viewer:" + sid);
    return { ok: true, ...await this.snapshot() };
  }

  async counts() { return this.snapshot(); }

  async alarm() {
    const viewers = await this.loadViewers();
    if (viewers.size > 0) await this.ctx.storage.setAlarm(Date.now() + VIEWER_TTL_MS);
  }
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      ...CORS,
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store"
    }
  });
}

function makeProxyUrl(target, requestUrl, cookieParam = "", requestParams = {}) {
  const u = new URL("/api/proxy", requestUrl);
  u.searchParams.set("url", target);
  if (cookieParam) u.searchParams.set("cookie", cookieParam);
  for (const key of ["referer", "origin", "ua"]) {
    if (requestParams[key]) u.searchParams.set(key, requestParams[key]);
  }
  return u.toString();
}

function rewriteHLS(text, baseUrl, requestUrl, cookieParam = "", requestParams = {}) {
  const rewrite = v => {
    v = v.trim();
    if (!v || /^(data:|skd:|urn:)/i.test(v)) return v;
    try {
      const absolute = new URL(v, baseUrl).toString();
      return makeProxyUrl(absolute, requestUrl, cookieParam, requestParams);
    } catch {
      return v;
    }
  };

  return text.split(/\r?\n/).map(line => {
    const trimmed = line.trim();
    if (!trimmed) return line;
    if (trimmed.startsWith("#")) {
      return line.replace(/\bURI="([^"]+)"/gi, (_, uri) => `URI="${rewrite(uri)}"`);
    }
    return rewrite(trimmed);
  }).join("\n");
}

function rewriteMPD(xml, baseUrl, requestUrl, cookieParam = "", requestParams = {}) {
  const rewrite = v => {
    v = v.trim();
    if (!v || /^(data:|urn:)/i.test(v)) return v;
    try {
      const abs = new URL(v, baseUrl).toString();
      const proxied = makeProxyUrl(abs, requestUrl, cookieParam, requestParams);
      return proxied.replace(/%24([A-Za-z0-9_%-]+)%24/gi, (_, token) => `$${decodeURIComponent(token)}$`);
    } catch {
      return v;
    }
  };

  xml = xml.replace(/(<BaseURL\b[^>]*>)([\s\S]*?)(<\/BaseURL>)/gi, (m, op, val, cl) => op + rewrite(val.replace(/<[^>]*>/g, "")) + cl);
  xml = xml.replace(/\b(media|initialization|sourceURL|href)=("([^"]+)"|'([^']+)')/gi, (m, attr, q, dVal, sVal) => {
    const quote = q[0];
    return attr + "=" + quote + rewrite(dVal || sVal) + quote;
  });
  return xml;
}

function rewriteM3U(text, baseUrl, requestUrl, cookieParam = "", requestParams = {}) {
  return text.split(/\r?\n/).map(line => {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) return line;
    try {
      const abs = new URL(trimmed, baseUrl).toString();
      if (!/^https?:\/\//i.test(abs)) return line;
      return makeProxyUrl(abs, requestUrl, cookieParam, requestParams);
    } catch {
      return line;
    }
  }).join("\n");
}

function extractBalancedJson(str, startIdx, openChar, closeChar) {
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = startIdx; i < str.length; i++) {
    const ch = str[i];
    if (esc) { esc = false; continue; }
    if (ch === "\\") { esc = true; continue; }
    if (ch === '"') { inStr = !inStr; continue; }
    if (!inStr) {
      if (ch === openChar) depth++;
      else if (ch === closeChar) {
        depth--;
        if (depth === 0) return str.slice(startIdx, i + 1);
      }
    }
  }
  return null;
}

function findInObject(obj, predicate, out = [], visited = new Set()) {
  if (!obj || typeof obj !== "object" || visited.has(obj)) return out;
  visited.add(obj);
  if (predicate(obj)) out.push(obj);
  if (Array.isArray(obj)) {
    for (const item of obj) findInObject(item, predicate, out, visited);
  } else {
    for (const val of Object.values(obj)) {
      if (val && typeof val === "object") findInObject(val, predicate, out, visited);
    }
  }
  return out;
}

function fetchWithTimeout(url, options = {}, ms = 6000) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), ms);
  return fetch(url, { ...options, signal: ctl.signal }).finally(() => clearTimeout(t));
}

async function scrapeCricbuzzHomeMatches() {
  const headers = {
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
    "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    "Referer": "https://www.cricbuzz.com/"
  };
  const extraMatches = [];
  for (const url of ["https://www.cricbuzz.com/", "https://www.cricbuzz.com/cricket-match/live-scores"]) {
    try {
      const res = await fetchWithTimeout(url, { headers, redirect: "follow" }, 5500);
      if (!res.ok) continue;
      const html = await res.text();
      const scriptMatches = html.matchAll(/self\.__next_f\.push\(\[\d+,\s*("(?:\\.|[^"\\])*")\s*\]\)/g);
      let decodedStream = "";
      for (const sm of scriptMatches) {
        try { decodedStream += JSON.parse(sm[1]) + "\n"; } catch {}
      }
      const pool = decodedStream || html;
      let pos = pool.indexOf('"matchInfo":');
      while (pos !== -1) {
        const braceIdx = pool.indexOf("{", pos + 12);
        if (braceIdx !== -1 && braceIdx - pos < 25) {
          const rawObj = extractBalancedJson(pool, braceIdx, "{", "}");
          if (rawObj) {
            try {
              const info = JSON.parse(rawObj);
              if (info.matchId && info.team1 && info.team2) {
                extraMatches.push({ matchInfo: info });
              }
            } catch {}
          }
        }
        pos = pool.indexOf('"matchInfo":', pos + 12);
      }
      if (extraMatches.length > 0) break;
    } catch (_) {}
  }
  return extraMatches;
}

async function scrapeCricbuzzLivePage(matchId) {
  const headers = {
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
    "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    "Accept-Language": "en-US,en;q=0.9",
    "Referer": "https://www.cricbuzz.com/"
  };

  const pageUrls = [
    `https://www.cricbuzz.com/live-cricket-scores/${matchId}`,
    `https://m.cricbuzz.com/live-cricket-scores/${matchId}`
  ];

  for (const url of pageUrls) {
    try {
      const res = await fetchWithTimeout(url, { headers, redirect: "follow" }, 5500);
      if (!res.ok) continue;
      const html = await res.text();

      let miniscore = null;
      let commentaryList = [];

      const nextMatch = html.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/i);
      if (nextMatch && nextMatch[1]) {
        try {
          const nextJson = JSON.parse(nextMatch[1]);
          const minis = findInObject(nextJson, o => o.batsmanStriker || o.bowlerStriker);
          if (minis.length) miniscore = minis[0];
          const comms = findInObject(nextJson, o => Array.isArray(o.commentaryList) && o.commentaryList.length > 0);
          if (comms.length) commentaryList = comms[0].commentaryList;
        } catch {}
      }

      const scriptMatches = html.matchAll(/self\.__next_f\.push\(\[\d+,\s*("(?:\\.|[^"\\])*")\s*\]\)/g);
      let decodedStream = "";
      for (const sm of scriptMatches) {
        try {
          decodedStream += JSON.parse(sm[1]) + "\n";
        } catch {}
      }
      const searchPool = decodedStream || html;

      if (!miniscore) {
        const miniKeys = ['"miniscore":', '"miniScore":'];
        for (const mk of miniKeys) {
          let pos = searchPool.indexOf(mk);
          while (pos !== -1) {
            const braceIdx = searchPool.indexOf("{", pos + mk.length);
            if (braceIdx !== -1 && braceIdx - pos < 25) {
              const rawObj = extractBalancedJson(searchPool, braceIdx, "{", "}");
              if (rawObj) {
                try {
                  const parsed = JSON.parse(rawObj);
                  if (parsed.batsmanStriker || parsed.bowlerStriker || parsed.batTeam) {
                    miniscore = parsed;
                    break;
                  }
                } catch {}
              }
            }
            pos = searchPool.indexOf(mk, pos + mk.length);
          }
          if (miniscore) break;
        }
      }

      if (!miniscore) {
        const strikerPos = searchPool.indexOf('"batsmanStriker":');
        if (strikerPos !== -1) {
          const openBrace = searchPool.lastIndexOf("{", strikerPos);
          if (openBrace !== -1) {
            const rawObj = extractBalancedJson(searchPool, openBrace, "{", "}");
            if (rawObj) {
              try {
                const parsed = JSON.parse(rawObj);
                if (parsed.batsmanStriker) miniscore = parsed;
              } catch {}
            }
          }
        }
      }

      if (!commentaryList.length) {
        const commKeys = ['"commentaryList":', '"commLines":'];
        for (const ck of commKeys) {
          let pos = searchPool.indexOf(ck);
          while (pos !== -1) {
            const arrIdx = searchPool.indexOf("[", pos + ck.length);
            if (arrIdx !== -1 && arrIdx - pos < 25) {
              const rawArr = extractBalancedJson(searchPool, arrIdx, "[", "]");
              if (rawArr) {
                try {
                  const parsedArr = JSON.parse(rawArr);
                  if (Array.isArray(parsedArr) && parsedArr.length > 0 && (parsedArr[0].commText || parsedArr[0].commentary || parsedArr[0].overNumber !== undefined)) {
                    commentaryList = parsedArr;
                    break;
                  }
                } catch {}
              }
            }
            pos = searchPool.indexOf(ck, pos + ck.length);
          }
          if (commentaryList.length) break;
        }
      }

      const starNames = [];
      const plainText = html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
      const starRegex = /([A-Z][a-zA-Z.'-]+(?:\s+[A-Z][a-zA-Z.'-]+){0,3})\s*\*/g;
      let sm;
      while ((sm = starRegex.exec(plainText)) !== null) {
        const nm = sm[1].trim();
        if (nm.length >= 3 && !/^(Batter|Bowler|Extras|Total|Did not|Yet to)/i.test(nm) && !starNames.includes(nm)) {
          starNames.push(nm);
        }
      }

      if (miniscore || commentaryList.length > 0 || starNames.length > 0) {
        return { miniscore, commentaryList, starNames };
      }
    } catch (_) {}
  }
  return null;
}

async function scrapeCricbuzzFullCommentary(matchId, inningsId = "") {
  const headers = {
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
    "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    "Accept-Language": "en-US,en;q=0.9",
    "Referer": "https://www.cricbuzz.com/"
  };

  try {
    const res = await fetchWithTimeout(`https://www.cricbuzz.com/live-cricket-full-commentary/${matchId}`, { headers, redirect: "follow" }, 6000);
    if (!res.ok) return { commentaryList: [], previewLines: [] };
    const html = await res.text();

    const scriptMatches = html.matchAll(/self\.__next_f\.push\(\[\d+,\s*("(?:\\.|[^"\\])*")\s*\]\)/g);
    let decodedStream = "";
    for (const sm of scriptMatches) {
      try { decodedStream += JSON.parse(sm[1]) + "\n"; } catch {}
    }
    const pool = decodedStream || html;

    let jsonComm = [];
    for (const ck of ['"commentaryList":', '"commLines":']) {
      let pos = pool.indexOf(ck);
      while (pos !== -1) {
        const arrIdx = pool.indexOf("[", pos + ck.length);
        if (arrIdx !== -1 && arrIdx - pos < 25) {
          const rawArr = extractBalancedJson(pool, arrIdx, "[", "]");
          if (rawArr) {
            try {
              const arr = JSON.parse(rawArr);
              if (Array.isArray(arr) && arr.length > 0 && (arr[0].commText || arr[0].commentary || arr[0].overNumber !== undefined)) {
                jsonComm = arr;
                break;
              }
            } catch {}
          }
        }
        pos = pool.indexOf(ck, pos + ck.length);
      }
      if (jsonComm.length) break;
    }

    const lines = [];
    const cleanText = html
      .replace(/<script[\s\S]*?<\/script>/gi, " ")
      .replace(/<style[\s\S]*?<\/style>/gi, " ")
      .replace(/<(?:br|\/p|\/div|\/li|\/tr|\/h[1-6])\b[^>]*>/gi, "\n")
      .replace(/<[^>]+>/g, " ")
      .replace(/&nbsp;/gi, " ")
      .replace(/&amp;/gi, "&")
      .replace(/\r/g, "");

    const rowRegex = /(?:^|\n)\s*(\d{1,3}\.[1-9])\s+([A-Za-z][A-Za-z0-9\s.'()-]{2,90}\s+to\s+[A-Za-z][A-Za-z0-9\s.'()-]{2,90}[^\n]*)/g;
    let m;
    while ((m = rowRegex.exec(cleanText)) !== null) {
      const overNumber = m[1].trim();
      const commText = m[2].replace(/\s+/g, " ").trim();
      if (commText.length > 6 && !lines.some(x => x.overNumber === overNumber && x.commText === commText)) {
        lines.push({ overNumber, commText, inningsId: inningsId || "1" });
      }
    }

    const previewLines = [];
    for (const rawLine of cleanText.split("\n")) {
      const t = rawLine.replace(/\s+/g, " ").trim();
      if (/^(Toss|Venue|Date|Time|Match|Umpires|Playing XI|Squad|Series)\b/i.test(t) && t.length > 6 && t.length < 280) {
        if (!previewLines.includes(t)) previewLines.push(t);
      }
    }

    return {
      commentaryList: jsonComm.length ? jsonComm : lines,
      previewLines: previewLines.slice(0, 20)
    };
  } catch (_) {
    return { commentaryList: [], previewLines: [] };
  }
}

async function cricbuzzFetchPaths(paths, matchIdForScrape = "", inningsId = "") {
  const headers = {
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
    "Referer": "https://www.cricbuzz.com/",
    "Accept": "application/json, text/plain, */*",
    "Accept-Language": "en-US,en;q=0.9"
  };

  let apiResult = null;
  for (const p of paths) {
    try {
      const res = await fetchWithTimeout("https://www.cricbuzz.com" + p, { headers }, 3500);
      const text = await res.text();
      if (text && !text.trim().startsWith("<")) {
        try {
          const parsed = JSON.parse(text);
          if (parsed && (parsed.scoreCard || parsed.scorecard || parsed.miniscore || Array.isArray(parsed.matches) || Array.isArray(parsed.commentaryList) || Array.isArray(parsed.commentaryPacketList))) {
            apiResult = parsed;
            break;
          }
        } catch {}
      }
    } catch (_) {}
  }

  if (paths.includes("/api/home")) {
    const existingMatches = Array.isArray(apiResult?.matches) ? apiResult.matches : [];
    if (existingMatches.length === 0) {
      const scrapedHome = await scrapeCricbuzzHomeMatches();
      if (scrapedHome.length > 0) {
        return json({ ...(apiResult || {}), matches: scrapedHome }, 200);
      }
    }
  }

  if (matchIdForScrape) {
    const hasValidApiScore = Boolean(apiResult && (apiResult.scoreCard || apiResult.scorecard || apiResult.miniscore));
    if (hasValidApiScore && !paths.some(p => p.includes("commentary") || p.includes("comm"))) {
      return json(apiResult, 200);
    }

    const hasApiComm = (Array.isArray(apiResult?.commentaryList) && apiResult.commentaryList.length > 0)
      || (Array.isArray(apiResult?.commentaryPacketList) && apiResult.commentaryPacketList.length > 0);

    if (paths.some(p => p.includes("commentary") || p.includes("comm")) && !hasApiComm) {
      const fullScraped = await scrapeCricbuzzFullCommentary(matchIdForScrape, inningsId);
      return json({
        ...(apiResult || {}),
        commentaryList: fullScraped.commentaryList || [],
        previewLines: fullScraped.previewLines || []
      }, 200);
    }

    const scraped = await scrapeCricbuzzLivePage(matchIdForScrape);
    if (scraped) {
      return json({
        ...(apiResult || {}),
        miniscore: scraped.miniscore || apiResult?.miniscore || null,
        commentaryList: (scraped.commentaryList?.length ? scraped.commentaryList : apiResult?.commentaryList) || [],
        commentaryPacketList: apiResult?.commentaryPacketList || [],
        starNames: scraped.starNames || []
      }, 200);
    }
  }

  if (apiResult) {
    return json(apiResult, 200);
  }

  return json({ error: "No commentary/scorecard data returned", commentaryList: [] }, 200);
}

export default {
  async fetch(request, env) {
    const reqUrl = new URL(request.url);

    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
    if (!["GET", "HEAD", "POST"].includes(request.method)) return json({ error: "Method not allowed" }, 405);

    if (reqUrl.pathname === "/ping" || reqUrl.pathname === "/health") {
      return json({ ok: true, version: "32.0-DIRECT-FIRST-PROXY-FALLBACK", time: new Date().toISOString() });
    }

    if (reqUrl.pathname.startsWith("/api/viewers/")) {
      const tracker = env.VIEWER_TRACKER.getByName("global");

      if (reqUrl.pathname === "/api/viewers/heartbeat" && request.method === "POST") {
        try {
          const body = await request.json();
          const data = await tracker.heartbeat(body.sessionId, body.matchId, body.category);
          return json(data, 200);
        } catch (_) {
          return json({ error: "Invalid viewer heartbeat payload" }, 400);
        }
      }

      if (reqUrl.pathname === "/api/viewers/leave" && request.method === "POST") {
        try {
          const body = await request.json();
          const data = await tracker.leave(body.sessionId);
          return json(data, 200);
        } catch (_) {
          return json({ error: "Invalid viewer leave payload" }, 400);
        }
      }

      if (reqUrl.pathname === "/api/viewers/counts" && request.method === "GET") {
        return json(await tracker.counts(), 200);
      }

      return json({ error: "Viewer endpoint not found" }, 404);
    }

    // Worker Route: GET /api/cricket/hub?id={matchId}
    if (reqUrl.pathname === "/api/cricket/hub") {
      const id = reqUrl.searchParams.get("id");
      if (!id) return new Response(JSON.stringify({ error: "Missing id" }), {
        status: 400,
        headers: { ...CORS, "Content-Type": "application/json; charset=utf-8" }
      });

      const endpoints = {
        info: `https://www.cricbuzz.com/api/cricket-match/${id}`,
        scard: `https://www.cricbuzz.com/api/cricket-match/${id}/full-scorecard`,
        comm: `https://www.cricbuzz.com/api/cricket-match/${id}/commentary`,
        overs: `https://www.cricbuzz.com/api/cricket-match/${id}/overs`,
        squads: `https://www.cricbuzz.com/api/cricket-match/${id}/squads`,
        highlights: `https://www.cricbuzz.com/api/cricket-match/${id}/highlights`,
        news: `https://www.cricbuzz.com/api/cricket-match/${id}/news`
      };

      const entries = await Promise.all(
        Object.entries(endpoints).map(async ([key, targetUrl]) => {
          try {
            const res = await fetchWithTimeout(targetUrl, {
              headers: {
                "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
                "Accept": "application/json"
              },
              cf: { cacheTtl: 0, cacheEverything: false }
            }, 5000);
            if (!res.ok) return [key, null];
            const parsed = await res.json();
            return [key, parsed && Object.keys(parsed).length ? parsed : null];
          } catch (_) {
            return [key, null];
          }
        })
      );

      return new Response(JSON.stringify(Object.fromEntries(entries)), {
        headers: {
          ...CORS,
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "no-store, no-cache, must-revalidate"
        }
      });
    }

    if (reqUrl.pathname === "/api/cricket/espn") {
      try {
        const espnRes = await fetchWithTimeout("https://site.api.espn.com/apis/personalized/v2/scoreboard/header?sport=cricket&region=in", {
          headers: {
            "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
            "Accept": "application/json"
          }
        }, 5500);
        const text = await espnRes.text();
        const out = new Headers(CORS);
        out.set("Content-Type", "application/json; charset=utf-8");
        out.set("Cache-Control", "no-store");
        return new Response(text, { status: espnRes.status, headers: out });
      } catch (e) {
        return json({ error: e.message || "ESPN Header fetch failed" }, 502);
      }
    }

    if (reqUrl.pathname === "/api/cricket/espn/scorecard") {
      const eventId = encodeURIComponent(reqUrl.searchParams.get("id") || "");
      const leagueId = encodeURIComponent(reqUrl.searchParams.get("leagueId") || "");
      const gameLink = reqUrl.searchParams.get("link") || "";
      if (!eventId) return json({ error: "Missing event id" }, 400);

      const browserHeaders = {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
        "Accept": "application/json, text/html, */*",
        "Referer": "https://www.espn.in/"
      };

      let summaryJson = null;
      const targets = [
        leagueId ? `https://site.web.api.espn.com/apis/site/v2/sports/cricket/${leagueId}/summary?event=${eventId}` : null,
        `https://site.web.api.espn.com/apis/site/v2/sports/cricket/summary?event=${eventId}`,
        leagueId ? `https://site.api.espn.com/apis/site/v2/sports/cricket/${leagueId}/summary?event=${eventId}` : null,
        `https://site.api.espn.com/apis/site/v2/sports/cricket/summary?event=${eventId}`
      ].filter(Boolean);

      for (const targetUrl of targets) {
        try {
          const res = await fetchWithTimeout(targetUrl, { headers: browserHeaders }, 5000);
          if (res.ok) {
            const txt = await res.text();
            if (txt && !txt.trim().startsWith("<")) {
              const parsed = JSON.parse(txt);
              if (parsed && (parsed.matchcards || parsed.rosters || parsed.boxscore || parsed.commentary || parsed.centre)) {
                summaryJson = parsed;
                break;
              }
            }
          }
        } catch (_) {}
      }

      let nextDataPayload = null;
      const pageUrls = [];
      if (gameLink && gameLink.startsWith("http")) {
        const scUrl = gameLink.replace("/game/", "/scorecard/");
        pageUrls.push(scUrl);
        if (scUrl !== gameLink) pageUrls.push(gameLink);
      } else if (leagueId) {
        pageUrls.push(`https://www.espn.in/cricket/series/${leagueId}/scorecard/${eventId}`);
        pageUrls.push(`https://www.espn.in/cricket/series/${leagueId}/game/${eventId}`);
      }

      if (!summaryJson) {
        for (const pUrl of pageUrls) {
          try {
            const pRes = await fetchWithTimeout(pUrl, { headers: browserHeaders }, 5000);
            if (pRes.ok) {
              const html = await pRes.text();
              const match = html.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/i);
              if (match && match[1]) {
                const nextObj = JSON.parse(match[1]);
                const pageProps = nextObj?.props?.pageProps || {};
                const rawData = pageProps.data || pageProps;
                if (rawData) {
                  nextDataPayload = rawData;
                  break;
                }
              }
            }
          } catch (_) {}
        }
      }

      const combined = {
        ...(summaryJson || {}),
        _nextData: nextDataPayload
      };

      const out = new Headers(CORS);
      out.set("Content-Type", "application/json; charset=utf-8");
      out.set("Cache-Control", "no-store");
      return new Response(JSON.stringify(combined), { status: 200, headers: out });
    }

    if (reqUrl.pathname === "/api/cricket/home") {
      return cricbuzzFetchPaths(["/api/home"]);
    }
    if (reqUrl.pathname === "/api/cricket/scorecard") {
      const id = encodeURIComponent(reqUrl.searchParams.get("id") || "");
      return cricbuzzFetchPaths([
        `/api/mcenter/scorecard/${id}`,
        `/api/cricket-match/${id}/scard`
      ], id);
    }
    if (reqUrl.pathname === "/api/cricket/comm") {
      const id = encodeURIComponent(reqUrl.searchParams.get("id") || "");
      return cricbuzzFetchPaths([
        `/api/mcenter/comm/${id}`,
        `/api/cricket-match/commentary/${id}`
      ], id);
    }
    if (reqUrl.pathname === "/api/cricket/commentary") {
      const id = encodeURIComponent(reqUrl.searchParams.get("id") || "");
      const inn = encodeURIComponent(reqUrl.searchParams.get("inningsId") || "1");
      return cricbuzzFetchPaths([
        `/api/mcenter/${id}/full-commentary/${inn}`,
        `/api/mcenter/comm/${id}`,
        `/api/cricket-match/commentary/${id}`
      ], id, inn);
    }

    if (["/api/fetch", "/api/proxy"].includes(reqUrl.pathname)) {
      const rawTarget = reqUrl.searchParams.get("url") || reqUrl.searchParams.get("u");
      if (!rawTarget) return json({ error: "Missing url parameter" }, 400);

      const target = rawTarget.split("|")[0].trim();
      let parsed;
      try {
        parsed = new URL(target);
      } catch {
        return json({ error: "Invalid target URL" }, 400);
      }

      if (!["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password) {
        return json({ error: "Only public HTTP(S) stream URLs are supported" }, 400);
      }
      const host = parsed.hostname.toLowerCase();
      if (!hostAllowed(host, env)) {
        return json({ error: "Host is not in ALLOWED_HOSTS", host, hint: "Add this provider domain to the Worker ALLOWED_HOSTS variable." }, 403);
      }
      let referer = reqUrl.searchParams.get("referer") || "https://www.google.com/";
      let origin = reqUrl.searchParams.get("origin") || "";
      let customUa = reqUrl.searchParams.get("ua") || "";

      if (host.includes("jio.com")) {
        if (!reqUrl.searchParams.get("referer")) referer = "https://www.jiotv.com/";
        if (!origin) origin = "https://www.jiotv.com";
        if (!customUa) customUa = "plaYtv/7.1.5 (Linux;Android 13) ExoPlayerLib/2.18.7";
      } else if (host.includes("fancode.com")) {
        referer = "https://fancode.com/";
        origin = "";
        if (!customUa) {
          customUa = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";
        }
      } else if (host.includes("tamashaweb.com")) {
        referer = "https://tamashaweb.com/";
        origin = "https://tamashaweb.com";
      } else if (host.includes("slivcdn.com") || host.includes("sonyliv.com")) {
        referer = "https://www.sonyliv.com/";
        origin = "https://www.sonyliv.com";
      } else if (host.includes("willow.tv")) {
        referer = "https://www.willow.tv/";
      } else if (host.includes("akamaized.net")) {
        referer = parsed.origin + "/";
      }

      const cookieParam = reqUrl.searchParams.get("cookie") || "";
      const rewriteParams = {
        referer: reqUrl.searchParams.get("referer") || "",
        origin: reqUrl.searchParams.get("origin") || "",
        ua: reqUrl.searchParams.get("ua") || ""
      };
      const headers = new Headers({
        "User-Agent": customUa || "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
        "Accept": "*/*",
        "Referer": referer
      });
      if (origin) headers.set("Origin", origin);
      if (cookieParam) {
        try {
          headers.set("Cookie", decodeURIComponent(cookieParam));
        } catch {
          headers.set("Cookie", cookieParam);
        }
      }

      for (const h of ["Range", "If-Range"]) {
        if (request.headers.has(h)) headers.set(h, request.headers.get(h));
      }

      try {
        const upstreamMethod = request.method === "HEAD" ? "GET" : request.method;
        const upstream = await fetchWithTimeout(parsed.toString(), {
          method: upstreamMethod,
          headers,
          redirect: "follow"
        }, 12000);

        let finalUrl;
        try { finalUrl = new URL(upstream.url || parsed.toString()); }
        catch { return json({ error: "Invalid upstream redirect URL" }, 502); }
        if (!["http:", "https:"].includes(finalUrl.protocol) || !hostAllowed(finalUrl.hostname, env)) {
          try { await upstream.body?.cancel(); } catch (_) {}
          return json({ error: "Upstream redirected to a host outside ALLOWED_HOSTS", host: finalUrl.hostname }, 403);
        }
        const contentType = (upstream.headers.get("Content-Type") || "").toLowerCase();
        const out = new Headers(CORS);

        for (const h of ["Content-Type", "Content-Length", "Content-Range", "Accept-Ranges", "ETag", "Last-Modified"]) {
          if (upstream.headers.has(h)) out.set(h, upstream.headers.get(h));
        }
        out.set("Cache-Control", "no-store");

        if (request.method === "HEAD") {
          try { await upstream.body?.cancel(); } catch (_) {}
          return new Response(null, { status: upstream.status, headers: out });
        }

        if (reqUrl.pathname === "/api/fetch") {
          const text = await upstream.text();
          const isM3U = contentType.includes("mpegurl") || text.trimStart().startsWith("#EXTM3U");
          if (isM3U) {
            out.set("Content-Type", "application/vnd.apple.mpegurl");
            out.delete("Content-Length");
            return new Response(rewriteM3U(text, upstream.url || target, reqUrl, cookieParam, rewriteParams), { status: upstream.status, headers: out });
          }
          return new Response(text, { status: upstream.status, headers: out });
        }

        const isHls = parsed.pathname.endsWith(".m3u8") || parsed.href.includes(".m3u8") || contentType.includes("mpegurl") || contentType.includes("vnd.apple.mpegurl");
        const isDash = parsed.pathname.endsWith(".mpd") || parsed.href.includes(".mpd") || contentType.includes("dash+xml");

        if (isHls && upstream.ok) {
          const text = await upstream.text();
          out.set("Content-Type", "application/vnd.apple.mpegurl");
          out.delete("Content-Length");
          return new Response(rewriteHLS(text, upstream.url || target, reqUrl, cookieParam, rewriteParams), { status: upstream.status, headers: out });
        }

        if (isDash && upstream.ok) {
          const text = await upstream.text();
          out.set("Content-Type", "application/dash+xml");
          out.delete("Content-Length");
          return new Response(rewriteMPD(text, upstream.url || target, reqUrl, cookieParam, rewriteParams), { status: upstream.status, headers: out });
        }

        return new Response(upstream.body, { status: upstream.status, headers: out });
      } catch (err) {
        return json({ error: err.message || "Failed upstream connection" }, 502);
      }
    }

    if (env && env.ASSETS) {
      const assetRes = await env.ASSETS.fetch(request);
      if (assetRes.status === 404 && !reqUrl.pathname.startsWith("/api/")) {
        return env.ASSETS.fetch(new Request(new URL("/", request.url), request));
      }
      return assetRes;
    }

    return json({ error: "Endpoint not found" }, 404);
  }
};
