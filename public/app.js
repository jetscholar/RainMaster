const $ = sel => document.querySelector(sel);
const toast = (msg, good=true) => {
  const t = $("#toast"); t.textContent = msg; t.style.borderColor = good ? "#22c55e" : "#ef4444"; t.hidden = false;
  setTimeout(()=> t.hidden = true, 2200);
};

async function jget(p){ const r = await fetch(p); if(!r.ok) throw new Error(await r.text()); return r.json(); }
async function jpost(p, body){ const r = await fetch(p,{method:"POST",headers:{ "Content-Type":"application/json" },body: JSON.stringify(body||{})}); if(!r.ok) throw new Error(await r.text()); return r.json(); }

async function refresh() {
  try {
    const s = await jget("/api/status");
    const wrap = $("#status");
    wrap.innerHTML = `
      <div class="row">Soil: <b>${s.soilPercent ?? "?"}%</b></div>
      <div class="row">Rain: <b class="${s.rain ? "bad" : "good"}">${s.rain ? "WET" : "dry"}</b></div>
      <div class="row">Wi-Fi RSSI: ${s.wifiRSSI ?? "?"} dBm</div>
      <div class="row">Uptime: ${s.uptime ?? "?"} s</div>
      <div class="zones">
        ${(s.zones||[]).map(z => `<div class="zone ${z.on?"on":""}">Z${z.id}: ${z.on?"ON":"off"}</div>`).join("")}
      </div>
    `;
  } catch(e){ toast("Failed to load status", false); }
}

document.addEventListener("click", async (ev) => {
  const btn = ev.target.closest("button");
  if(!btn) return;

  if (btn.id === "refresh"){ refresh(); return; }
  if (btn.id === "alloff"){
    try { await jpost("/api/alloff"); toast("All zones OFF"); refresh(); } catch(e){ toast("Failed", false); }
    return;
  }
  if (btn.id === "reboot"){
    if (!confirm("Reboot controller now?")) return;
    try { await jpost("/api/reboot"); toast("Rebooting…"); } catch(e){ toast("Failed", false); }
    return;
  }

  const zone = btn.getAttribute("data-zone");
  const state = btn.getAttribute("data-state");
  if (zone && state){
    try { 
      const res = await jpost("/api/zone", { zone: Number(zone), state });
      if (res.blocked){ toast(`Blocked: ${res.blocked}`, false); } else { toast(`Zone ${zone} ${state.toUpperCase()}`); }
      refresh();
    } catch(e){
      try { const j = JSON.parse(e.message); if (j.blocked) toast(`Blocked: ${j.blocked}`, false); else throw e; }
      catch { toast("Failed", false); }
    }
  }
});

$("#runForm")?.addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const zone = Number(ev.target.zone.value);
  const minutes = Number(ev.target.minutes.value);
  try {
    const res = await jpost("/api/run", { zone, minutes });
    if (res.blocked){ toast(`Blocked: ${res.blocked}`, false); } else { toast(`Running Z${zone} for ${res.minutes||minutes} min`); }
    refresh();
  } catch(e){
    try { const j = JSON.parse(await e.text?.() ?? "{}"); if (j.blocked) toast(`Blocked: ${j.blocked}`, false); else throw e; }
    catch { toast("Failed", false); }
  }
});

refresh();

async function loadPrograms(){
  try{
    const list = await jget("/api/programs");
    const box = $("#programList");
    box.innerHTML = list.map(p => `
      <div class="badge">"${p.name}" → Z${p.zone} ${p.minutes}m
        <button data-del="${encodeURIComponent(p.name)}" style="margin-left:8px">✕</button>
        <button data-runp="${encodeURIComponent(p.name)}">Run</button>
      </div>`).join("") || "<div class='row'>No programs yet.</div>";
  }catch{ /* ignore */ }
}

async function loadPolicy(){
  try{
    const pol = await jget("/api/policy");
    const f = $("#policyForm");
    f.min_gap_minutes.value = pol.min_gap_minutes ?? 10;
    f.max_daily_minutes_per_zone.value = pol.max_daily_minutes_per_zone ?? 45;
    f.respect_device_lockouts.checked = !!pol.respect_device_lockouts;
    f.watering_windows.value = JSON.stringify(pol.watering_windows ?? {}, null, 2);
  }catch{}
}

document.addEventListener("submit", async (ev) => {
  const id = ev.target.id;
  if (id === "programForm"){
    ev.preventDefault();
    const fd = new FormData(ev.target);
    try {
      await jpost("/api/programs", {
        name: fd.get("name"),
        zone: Number(fd.get("zone")),
        minutes: Number(fd.get("minutes"))
      });
      ev.target.reset(); toast("Program added"); loadPrograms();
    } catch { toast("Failed", false); }
  }
  if (id === "policyForm"){
    ev.preventDefault();
    const f = ev.target;
    try{
      const win = JSON.parse(f.watering_windows.value || "{}");
      await fetch("/api/policy", { method:"PUT", headers:{ "Content-Type":"application/json" }, body: JSON.stringify({
        min_gap_minutes: Number(f.min_gap_minutes.value),
        max_daily_minutes_per_zone: Number(f.max_daily_minutes_per_zone.value),
        respect_device_lockouts: !!f.respect_device_lockouts.checked,
        watering_windows: win
      })});
      toast("Policy saved");
    }catch{ toast("Bad JSON / save failed", false); }
  }
});

document.addEventListener("click", async (ev) => {
  const btn = ev.target.closest("button"); if(!btn) return;
  // delete program
  if (btn.dataset.del){
    try { await fetch(`/api/programs/${btn.dataset.del}`, { method:"DELETE" }); toast("Program removed"); loadPrograms(); }
    catch { toast("Failed", false); }
  }
  // run program
  if (btn.dataset.runp){
    try { 
      const r = await jpost("/api/run-program", { name: decodeURIComponent(btn.dataset.runp) });
      if (r.blocked) toast(`Blocked: ${r.blocked}`, false); else toast("Program running");
      refresh();
    } catch { toast("Failed", false); }
  }
});

loadPrograms();
loadPolicy();

