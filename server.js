const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');

const PORT = process.env.PORT || 3200;
const HISTORY_PATH = path.join(os.homedir(), '.claude', 'history.jsonl');
const DB_PATH = path.join(__dirname, 'db.jsonl');

const MIME_TYPES = {
  '.html': 'text/html',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.json': 'application/json',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
};

const CLAUDE_DIR = path.join(os.homedir(), '.claude');
const PROJECTS_DIR = path.join(CLAUDE_DIR, 'projects');
const PASTE_CACHE_DIR = path.join(CLAUDE_DIR, 'paste-cache');

function encodeProjectPath(projectPath) {
  return projectPath.replace(/[\/ ._]/g, '-');
}

// Resolve contentHash references in pastedContents by reading from paste-cache
function resolvePastedContents(pastedContents) {
  if (!pastedContents || typeof pastedContents !== 'object') return pastedContents;
  let changed = false;
  const resolved = { ...pastedContents };
  for (const [key, val] of Object.entries(resolved)) {
    if (val && val.contentHash && !val.content) {
      const cachePath = path.join(PASTE_CACHE_DIR, `${val.contentHash}.txt`);
      try {
        const content = fs.readFileSync(cachePath, 'utf8');
        resolved[key] = { ...val, content };
        changed = true;
      } catch (e) {
        // File not found — leave as-is
      }
    }
  }
  return changed ? resolved : pastedContents;
}

function parseJsonl(data) {
  const entries = [];
  for (const line of data.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try { entries.push(JSON.parse(trimmed)); } catch (e) { /* skip */ }
  }
  return entries;
}

function findSessionFile(project, sessionId) {
  const encoded = encodeProjectPath(project);
  const paths = [
    path.join(PROJECTS_DIR, encoded, sessionId, `${sessionId}.jsonl`),
    path.join(PROJECTS_DIR, encoded, `${sessionId}.jsonl`),
  ];
  for (const p of paths) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}

function extractAssistantResponse(messages, userPromptTimestamp) {
  const targetMs = userPromptTimestamp;

  let userMsg = null;
  let bestDiff = Infinity;
  for (const m of messages) {
    if (m.type !== 'user') continue;
    if (m.isMeta) continue;
    const msg = m.message;
    if (!msg || msg.role !== 'user') continue;
    const content = msg.content;
    let text = '';
    if (Array.isArray(content)) {
      for (const c of content) {
        if (c && c.type === 'text') { text += c.text; break; }
      }
    } else if (typeof content === 'string') {
      text = content;
    }
    if (text.startsWith('<')) continue;

    const ts = new Date(m.timestamp).getTime();
    const diff = Math.abs(ts - targetMs);
    if (diff < bestDiff) {
      bestDiff = diff;
      userMsg = m;
    }
  }

  if (!userMsg || bestDiff > 10000) return null;

  const byParent = {};
  for (const m of messages) {
    const p = m.parentUuid;
    if (p) {
      if (!byParent[p]) byParent[p] = [];
      byParent[p].push(m);
    }
  }

  const textParts = [];
  const visited = new Set();
  const startUuid = userMsg.uuid;

  function isNextUserPrompt(m) {
    if (m.type !== 'user' || m.isMeta) return false;
    if (m.uuid === startUuid) return false;
    const msg = m.message;
    if (!msg || msg.role !== 'user') return false;
    const content = msg.content;
    let text = '';
    if (Array.isArray(content)) {
      for (const c of content) {
        if (c && c.type === 'text') { text += c.text; break; }
      }
    } else if (typeof content === 'string') {
      text = content;
    }
    return text.length > 0 && !text.startsWith('<') && !text.startsWith('[');
  }

  function walk(uuid) {
    if (visited.has(uuid)) return;
    visited.add(uuid);
    const children = byParent[uuid] || [];
    for (const c of children) {
      if (c.isSidechain) continue;
      if (isNextUserPrompt(c)) continue;
      if (c.type === 'assistant' && c.message && c.message.role === 'assistant') {
        const content = c.message.content;
        if (Array.isArray(content)) {
          for (const item of content) {
            if (item && item.type === 'text' && item.text) {
              textParts.push(item.text);
            }
          }
        }
      }
      walk(c.uuid);
    }
  }
  walk(userMsg.uuid);

  return textParts.length > 0 ? textParts.join('\n\n') : null;
}

// --- Local DB: stores entries with cached responses ---
// Each line: { display, pastedContents, timestamp, project, sessionId, response }
// `response` is null (not yet fetched), string (fetched), or "__unavailable__"

let db = []; // in-memory mirror of db.jsonl
const dbByKey = new Map(); // "timestamp|sessionId" -> db entry

function entryKey(e) {
  return `${e.timestamp}|${e.sessionId}`;
}

function loadDb() {
  try {
    const data = fs.readFileSync(DB_PATH, 'utf8');
    db = parseJsonl(data);
  } catch (e) {
    db = [];
  }
  dbByKey.clear();
  for (const entry of db) {
    dbByKey.set(entryKey(entry), entry);
  }
}

function appendToDb(entries) {
  if (!entries.length) return;
  const lines = entries.map(e => JSON.stringify(e)).join('\n') + '\n';
  fs.appendFileSync(DB_PATH, lines, 'utf8');
  for (const e of entries) {
    db.push(e);
    dbByKey.set(entryKey(e), e);
  }
}

function updateDbEntry(entry) {
  // Rewrite the full db file (needed when updating a response in-place)
  const key = entryKey(entry);
  const existing = dbByKey.get(key);
  if (existing) {
    Object.assign(existing, entry);
  }
  flushDb();
}

let flushTimer = null;
function flushDb() {
  // Debounce writes when bulk-updating responses
  clearTimeout(flushTimer);
  flushTimer = setTimeout(() => {
    const data = db.map(e => JSON.stringify(e)).join('\n') + '\n';
    fs.writeFileSync(DB_PATH, data, 'utf8');
  }, 500);
}

// Sync: import new entries from history.jsonl into the local DB
function syncFromHistory() {
  let historyEntries;
  try {
    const data = fs.readFileSync(HISTORY_PATH, 'utf8');
    historyEntries = parseJsonl(data);
  } catch (e) {
    return [];
  }

  const newEntries = [];
  const seen = new Set([...dbByKey.keys()]);
  for (const h of historyEntries) {
    const key = entryKey(h);
    if (!seen.has(key)) {
      seen.add(key);
      const entry = {
        display: h.display,
        pastedContents: resolvePastedContents(h.pastedContents),
        timestamp: h.timestamp,
        project: h.project,
        sessionId: h.sessionId,
        response: null,
      };
      newEntries.push(entry);
    }
  }

  if (newEntries.length > 0) {
    appendToDb(newEntries);
  }

  return newEntries;
}

// Resolve any unresolved paste hashes in existing DB entries
function resolveExistingPastes() {
  let changed = false;
  for (const entry of db) {
    if (!entry.pastedContents) continue;
    for (const val of Object.values(entry.pastedContents)) {
      if (val && val.contentHash && !val.content) {
        const cachePath = path.join(PASTE_CACHE_DIR, `${val.contentHash}.txt`);
        try {
          val.content = fs.readFileSync(cachePath, 'utf8');
          changed = true;
        } catch (e) { /* not found */ }
      }
    }
  }
  if (changed) {
    clearTimeout(flushTimer);
    const data = db.map(e => JSON.stringify(e)).join('\n') + '\n';
    fs.writeFileSync(DB_PATH, data, 'utf8');
  }
  return changed;
}

// Background: fetch responses for entries that don't have them yet
const ONE_HOUR_MS = 60 * 60 * 1000;

function isRecent(entry) {
  return (Date.now() - entry.timestamp) < ONE_HOUR_MS;
}

function fetchResponseForEntry(entry) {
  const key = entryKey(entry);
  const dbEntry = dbByKey.get(key);
  if (!dbEntry || dbEntry.response !== null) return;

  const sessionFile = findSessionFile(entry.project, entry.sessionId);
  if (!sessionFile) {
    // Only mark permanently unavailable for old entries
    dbEntry.response = isRecent(entry) ? null : '__unavailable__';
    if (dbEntry.response) flushDb();
    return;
  }

  try {
    const data = fs.readFileSync(sessionFile, 'utf8');
    const messages = parseJsonl(data);
    const response = extractAssistantResponse(messages, entry.timestamp);
    if (response) {
      dbEntry.response = response;
    } else {
      // No response found — only mark permanently unavailable if old
      dbEntry.response = isRecent(entry) ? null : '__unavailable__';
    }
  } catch (e) {
    dbEntry.response = isRecent(entry) ? null : '__unavailable__';
  }
  if (dbEntry.response) flushDb();
}

// Background worker: fetch missing responses in batches
async function fetchMissingResponses() {
  const pending = db.filter(e => e.response === null);
  if (pending.length === 0) return;

  console.log(`Fetching responses for ${pending.length} entries...`);
  let done = 0;
  for (const entry of pending) {
    fetchResponseForEntry(entry);
    done++;
    if (done % 100 === 0) {
      console.log(`  ...${done}/${pending.length}`);
      // Force write to disk every 100 entries and yield to event loop
      clearTimeout(flushTimer);
      const data = db.map(e => JSON.stringify(e)).join('\n') + '\n';
      fs.writeFileSync(DB_PATH, data, 'utf8');
      await new Promise(r => setTimeout(r, 10));
    }
  }
  // Final flush
  clearTimeout(flushTimer);
  const data = db.map(e => JSON.stringify(e)).join('\n') + '\n';
  fs.writeFileSync(DB_PATH, data, 'utf8');
  const cached = db.filter(e => e.response && e.response !== '__unavailable__').length;
  const unavail = db.filter(e => e.response === '__unavailable__').length;
  console.log(`Done: ${cached} responses cached, ${unavail} unavailable.`);
}

// --- Initialize DB ---
loadDb();
const pastesResolved = resolveExistingPastes();
const newFromSync = syncFromHistory();
console.log(`DB loaded: ${db.length} entries (${newFromSync.length} new from history.jsonl${pastesResolved ? ', paste hashes resolved' : ''})`);

// Start background response fetching
fetchMissingResponses();

// --- SSE: watch history.jsonl and push new entries ---
const sseClients = new Set();

function broadcastNewEntries() {
  let historyEntries;
  try {
    const data = fs.readFileSync(HISTORY_PATH, 'utf8');
    historyEntries = parseJsonl(data);
  } catch (e) { return; }

  const newEntries = [];
  for (const h of historyEntries) {
    const key = entryKey(h);
    if (!dbByKey.has(key)) {
      const entry = {
        display: h.display,
        pastedContents: resolvePastedContents(h.pastedContents),
        timestamp: h.timestamp,
        project: h.project,
        sessionId: h.sessionId,
        response: null,
      };
      newEntries.push(entry);
    }
  }

  if (newEntries.length === 0) return;

  // Store in DB immediately (response=null, fetched on demand)
  appendToDb(newEntries);

  // Broadcast to SSE clients
  const withResponses = newEntries.map(e => {
    const dbEntry = dbByKey.get(entryKey(e));
    return dbEntry || e;
  });
  const payload = `data: ${JSON.stringify(withResponses)}\n\n`;
  for (const client of sseClients) {
    client.write(payload);
  }
}

let watchDebounce = null;
fs.watch(HISTORY_PATH, () => {
  clearTimeout(watchDebounce);
  watchDebounce = setTimeout(broadcastNewEntries, 200);
});

// --- HTTP Server ---
const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);

  // SSE stream
  if (req.method === 'GET' && url.pathname === '/api/stream') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive',
    });
    res.write(':\n\n');
    sseClients.add(res);
    req.on('close', () => sseClients.delete(res));
    return;
  }

  // All entries from local DB
  if (req.method === 'GET' && url.pathname === '/api/history') {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-cache' });
    res.end(JSON.stringify(db));
    return;
  }

  // Get response for a specific entry — served from DB
  if (req.method === 'GET' && url.pathname === '/api/response') {
    const project = url.searchParams.get('project');
    const sessionId = url.searchParams.get('sessionId');
    const timestamp = parseInt(url.searchParams.get('timestamp'), 10);

    if (!project || !sessionId || !timestamp) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Missing parameters' }));
      return;
    }

    const key = `${timestamp}|${sessionId}`;
    const dbEntry = dbByKey.get(key);

    if (dbEntry && dbEntry.response && dbEntry.response !== '__unavailable__') {
      // Serve from DB — no file I/O needed
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ response: dbEntry.response, source: 'db' }));
      return;
    }

    // For old entries marked unavailable, don't retry
    if (dbEntry && dbEntry.response === '__unavailable__' && !isRecent(dbEntry)) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ response: null, source: 'db' }));
      return;
    }

    // Try fetching from session file (new entry, or recent retry)
    const sessionFile = findSessionFile(project, sessionId);
    if (!sessionFile) {
      // Don't mark recent entries as permanently unavailable
      if (dbEntry && !isRecent(dbEntry)) {
        dbEntry.response = '__unavailable__';
        flushDb();
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ response: null }));
      return;
    }

    fs.readFile(sessionFile, 'utf8', (err, data) => {
      if (err) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ response: null }));
        return;
      }
      const messages = parseJsonl(data);
      const response = extractAssistantResponse(messages, timestamp);

      // Cache in DB — only mark permanently unavailable for old entries
      if (dbEntry) {
        if (response) {
          dbEntry.response = response;
          flushDb();
        } else if (!isRecent(dbEntry)) {
          dbEntry.response = '__unavailable__';
          flushDb();
        }
        // else: recent with no response yet — leave as null for retry
      }

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ response, source: 'file' }));
    });
    return;
  }

  // Static file serving
  let filePath = url.pathname === '/' ? '/index.html' : url.pathname;
  filePath = path.join(__dirname, filePath);

  const ext = path.extname(filePath);
  const contentType = MIME_TYPES[ext] || 'application/octet-stream';

  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('Not Found');
      return;
    }
    res.writeHead(200, { 'Content-Type': contentType });
    res.end(data);
  });
});

server.listen(PORT, () => {
  console.log(`Server running at http://localhost:${PORT}`);
});
