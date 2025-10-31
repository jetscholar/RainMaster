// server.js (refactored)
// Node >= 18 (built-in fetch). Run: `node --watch server.js`

import express from "express";
import dotenv from "dotenv";
import path from "node:path";
import { fileURLToPath } from "node:url";
import fs from "node:fs/promises";
import { existsSync } from "node:fs";

// ───────────────────────────────────────────────────────────────────────────────
// Boot
dotenv.config();
const __filename = fileURLToPath(import.meta.url);
const __dirname  = path.dirname(__filename);

// ───────────────────────────────────────────────────────────────────────────────
// Config
const CFG = Object.freeze({
  DEVICE_HOST: process.env.DEVICE_HOST || "172.16.2.202",
  DEVICE_PORT: Number(process.env.DEVICE_PORT || 7005),
  API_KEY:     process.env.API_KEY     || "garden-key",
  HOST:        process.env.HOST        || "127.0.0.1",
  PORT:        Number(process.env.PORT || 8080),

  STORE_DIR:   path.join(__dirname, "store"),
  POLICY_FN:   path.join(__dirname, "store", "policy.json"),
  PROG_FN:     path.join(__dirname, "store", "programs.json"),
});

const DEFAULT_POLICY = {
  watering_windows: {
    mon:["06:00-09:00","18:00-20:00"], tue:["06:00-09:00","18:00-20:00"],
    wed:["06:00-09:00","18:00-20:00"], thu:["06:00-09:00","18:00-20:00"],
    fri:["06:00-09:00","18:00-20:00"], sat:["07:00-10:00"], sun:["07:00-10:00"]
  },
  min_gap_minutes: 10,
  max_daily_minutes_per_zone: 45,
  respect_device_lockouts: true,
  zone_priority: [1,2,3,4]
};

// ───────────────────────────────────────────────────────────────────────────────
// FS helpers
async function ensureStore() {
  await fs.mkdir(CFG.STORE_DIR, { recursive: true });
  if (!existsSync(CFG.POLICY_FN)) await fs.writeFile(CFG.POLICY_FN, JSON.stringify(DEFAULT_POLICY, null, 2));
  if (!existsSync(CFG.PROG_FN))   await fs.writeFile(CFG.PROG_FN,   JSON.stringify([], null, 2));
}
const loadJSON = (file) => fs.readFile(file, "utf8").then(JSON.parse);
const saveJSON = (file, data) => fs.writeFile(file, JSON.stringify(data, null, 2));

// ───────────────────────────────────────────────────────────────────────────────
// HTTP to device
const base = (p) => `http://${CFG.DEVICE_HOST}:${CFG.DEVICE_PORT}${p}`;

async function httpJSON(url) {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`${r.status} ${r.statusText}`);
  return r.json();
}
async function httpPostHeader(url) {
  const r = await fetch(url, { method: "POST", headers: { "x-api-key": CFG.API_KEY } });
  if (!r.ok) throw new Error(await r.text());
  try { return await r.json(); } catch { return {}; }
}
async function httpPostBody(url, body) {
  const r = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ key: CFG.API_KEY, ...body }),
  });
  if (!r.ok) throw new Error(await r.text());
  return r.json();
}

// ───────────────────────────────────────────────────────────────────────────────
// Policy helpers
const DAY_KEYS = ["sun","mon","tue","wed","thu","fri","sat"];
const parseHHMM = (s) => { const [h,m] = s.split(":").map(Number); return h*60 + m; };
function inWindowsNow(windows) {
  const now = new Date();
  const key = DAY_KEYS[now.getDay()];
  const slots = windows?.[key] || [];
  const mins = now.getHours()*60 + now.getMinutes();
  return slots.some(slot => {
    const [a,b] = slot.split("-").map(parseHHMM);
    return mins >= a && mins <= b;
  });
}

// ───────────────────────────────────────────────────────────────────────────────
// Daily usage tracker (in-memory; resets on process restart)
const Daily = {
  date: null,
  perZone: {1:0,2:0,3:0,4:0},
  roll() {
    const d = new Date().toISOString().slice(0,10);
    if (this.date !== d) {
      this.date = d;
      this.perZone = {1:0,2:0,3:0,4:0};
    }
  }
};
let lastRunAtMs = 0;

// ───────────────────────────────────────────────────────────────────────────────
// Express app
const app = express();
app.set("view engine", "ejs");
app.set("views", path.join(__dirname, "views"));
app.use(express.static(path.join(__dirname, "public")));
app.use(express.json());

// small async wrapper to reduce try/catch noise
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

// ── UI ─────────────────────────────────────────────────────────────────────────
app.get("/", wrap(async (_req, res) => {
  try {
    const status = await httpJSON(base("/status"));
    res.render("index", { status, device: { host: CFG.DEVICE_HOST, port: CFG.DEVICE_PORT }, error: null });
  } catch (e) {
    res.render("index", { status: null, device: { host: CFG.DEVICE_HOST, port: CFG.DEVICE_PORT }, error: e.message });
  }
}));

// ── Proxy to device ────────────────────────────────────────────────────────────
app.get("/api/status", wrap(async (_req, res) => {
  res.json(await httpJSON(base("/status")));
}));

app.post("/api/zone", wrap(async (req, res) => {
  const { zone, state } = req.body || {};
  if (![1,2,3,4].includes(Number(zone)) || !["on","off"].includes(state))
    return res.status(400).json({ error: "bad params" });
  res.json(await httpPostHeader(base(`/water/zone?zone=${zone}&state=${state}`)));
}));

app.post("/api/run", wrap(async (req, res) => {
  const { zone, minutes } = req.body || {};
  if (![1,2,3,4].includes(Number(zone)) || !(Number(minutes) >= 1))
    return res.status(400).json({ error: "bad params" });
  res.json(await httpPostBody(base("/water/run"), { zone: Number(zone), minutes: Number(minutes) }));
}));

app.post("/api/all_off", wrap(async (_req, res) => {
  res.json(await httpPostHeader(base("/water/all_off")));
}));

app.post("/api/reboot", wrap(async (_req, res) => {
  res.json(await httpPostHeader(base("/reboot")));
}));

// ── Policy & programs ─────────────────────────────────────────────────────────
app.get("/api/policy", wrap(async (_req, res) => {
  res.json(await loadJSON(CFG.POLICY_FN));
}));

app.put("/api/policy", wrap(async (req, res) => {
  await saveJSON(CFG.POLICY_FN, req.body || {});
  res.json({ ok: true });
}));

app.get("/api/programs", wrap(async (_req, res) => {
  res.json(await loadJSON(CFG.PROG_FN));
}));

app.post("/api/programs", wrap(async (req, res) => {
  const { name, zone, minutes } = req.body || {};
  if (!name || ![1,2,3,4].includes(Number(zone)) || !(Number(minutes) >= 1))
    return res.status(400).json({ error: "bad params" });

  const list = await loadJSON(CFG.PROG_FN);
  list.push({ name, zone: Number(zone), minutes: Number(minutes) });
  await saveJSON(CFG.PROG_FN, list);
  res.json({ ok: true });
}));

app.delete("/api/programs/:name", wrap(async (req, res) => {
  const name = decodeURIComponent(req.params.name);
  const list = await loadJSON(CFG.PROG_FN);
  const next = list.filter(p => p.name !== name);
  if (next.length === list.length) return res.status(404).json({ error: "not found" });
  await saveJSON(CFG.PROG_FN, next);
  res.json({ ok: true });
}));

// ── cisOne trigger endpoints ──────────────────────────────────────────────────
// Enforces: windows, min gap, daily per-zone cap. Device still enforces rain/soil.
app.post("/api/trigger", wrap(async (req, res) => {
  const { zone, minutes, reason } = req.body || {};
  if (![1,2,3,4].includes(Number(zone)) || !(Number(minutes) >= 1))
    return res.status(400).json({ error: "bad params" });

  Daily.roll();
  const pol = await loadJSON(CFG.POLICY_FN);

  if (!inWindowsNow(pol.watering_windows)) {
    return res.status(409).json({ blocked: "outside_window" });
  }

  const now = Date.now();
  if ((now - lastRunAtMs) < (pol.min_gap_minutes * 60 * 1000)) {
    return res.status(409).json({ blocked: "min_gap" });
  }

  const used = Number(Daily.perZone[zone] || 0);
  if (used + Number(minutes) > Number(pol.max_daily_minutes_per_zone || 0)) {
    return res.status(409).json({ blocked: "daily_cap" });
  }

  const out = await httpPostBody(base("/water/run"), { zone: Number(zone), minutes: Number(minutes) });
  if (out?.blocked) return res.status(409).json(out);

  Daily.perZone[zone] = used + Number(minutes);
  lastRunAtMs = now;

  res.json({ ok: true, minutes: out?.minutes ?? Number(minutes), reason: reason || "cisOne" });
}));

app.post("/api/run-program", wrap(async (req, res) => {
  const { name } = req.body || {};
  const list = await loadJSON(CFG.PROG_FN);
  const p = list.find(x => x.name === name);
  if (!p) return res.status(404).json({ error: "not found" });

  // delegate to trigger enforcement
  req.body = { zone: p.zone, minutes: p.minutes, reason: `program:${name}` };
  return app._router.handle({ ...req, url: "/api/trigger", method: "POST" }, res, () => {});
}));

// ── Errors ────────────────────────────────────────────────────────────────────
app.use((err, _req, res, _next) => {
  const msg = typeof err === "string" ? err : (err?.message || "Internal error");
  const code = /blocked|bad params|not found/i.test(msg) ? 400 : 500;
  res.status(code).json({ error: msg });
});

// ───────────────────────────────────────────────────────────────────────────────
// Start
await ensureStore();
app.listen(CFG.PORT, CFG.HOST, () => {
  console.log(`RainMaster UI → http://${CFG.HOST}:${CFG.PORT}  (device ${CFG.DEVICE_HOST}:${CFG.DEVICE_PORT})`);
});
