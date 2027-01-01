// Klil Exhibitions - hourly export of notes (team + admins' own private notes) and their photos to Roy's Dropbox.
// Routes (verify_jwt OFF; no secret ever passes through the page):
//   GET  ?setup=1            -> redirects to Dropbox consent (only while no Dropbox account is connected)
//   GET  ?code=...&state=... -> Dropbox returns here; stores the refresh token (only if the Dropbox account email is an admin's)
//   POST / GET (no params)   -> imports released team day-summaries, then runs the export (export rate limited to once per 10 minutes)
//   POST {action:"summary_status"|"summary_release", on} with an admin's Bearer token -> read / set the "post nightly summary to team" switch
import { createClient } from "npm:@supabase/supabase-js@2.45.4";

const SB_URL = Deno.env.get("SUPABASE_URL")!;
const SB_SERVICE = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || (() => { try { const j = JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS") || "{}"); return j.default || Object.values(j)[0] || ""; } catch { return ""; } })();
const DBX_KEY = Deno.env.get("DROPBOX_APP_KEY") ?? "";
const DBX_SECRET = Deno.env.get("DROPBOX_APP_SECRET") ?? "";
const sb = createClient(SB_URL, SB_SERVICE, { auth: { persistSession: false } });
const SELF = `${SB_URL}/functions/v1/dropbox-export`;

const html = (msg: string, status = 200) =>
  new Response(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><body style="font-family:Arial;padding:24px;max-width:520px;margin:auto"><h2 style="color:#002447">Klil Exhibitions</h2><p>${msg}</p></body>`, { status, headers: { "content-type": "text/html; charset=utf-8" } });

async function getSetting(k: string) {
  const { data } = await sb.from("kx_settings").select("value").eq("key", k).maybeSingle();
  return data?.value ?? null;
}
async function setSetting(k: string, v: string) {
  await sb.from("kx_settings").upsert({ key: k, value: v, updated_at: new Date().toISOString() });
}
async function adminEmails(): Promise<string[]> {
  const { data } = await sb.from("members").select("email,role").eq("role", "admin");
  return (data ?? []).map((r) => r.email.toLowerCase());
}

async function accessToken(): Promise<string> {
  const rt = await getSetting("dropbox_refresh_token");
  if (!rt) throw new Error("Dropbox not connected");
  const r = await fetch("https://api.dropboxapi.com/oauth2/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", authorization: "Basic " + btoa(`${DBX_KEY}:${DBX_SECRET}`) },
    body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: rt }),
  });
  const j = await r.json();
  if (!j.access_token) throw new Error("Dropbox token refresh failed: " + JSON.stringify(j).slice(0, 200));
  return j.access_token;
}
async function dbxUpload(tok: string, path: string, body: Uint8Array | string) {
  const r = await fetch("https://content.dropboxapi.com/2/files/upload", {
    method: "POST",
    headers: {
      authorization: "Bearer " + tok,
      "content-type": "application/octet-stream",
      // Dropbox-API-Arg must be ASCII: escape non-ASCII (Hebrew) characters
      "Dropbox-API-Arg": JSON.stringify({ path, mode: "overwrite", mute: true }).replace(/[\u007f-\uffff]/g, (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0")),
    },
    body: typeof body === "string" ? new TextEncoder().encode(body) : body,
  });
  if (!r.ok) throw new Error(`upload ${path}: ${r.status} ${(await r.text()).slice(0, 200)}`);
}

const CORS = { "access-control-allow-origin": "*", "access-control-allow-headers": "authorization, content-type, apikey, x-client-info", "access-control-allow-methods": "POST, GET, OPTIONS" };
const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json", ...CORS } });

async function dbxList(tok: string, path: string) {
  const r = await fetch("https://api.dropboxapi.com/2/files/list_folder", { method: "POST", headers: { authorization: "Bearer " + tok, "content-type": "application/json" }, body: JSON.stringify({ path }) });
  if (r.status === 409) return [];
  if (!r.ok) throw new Error("list " + r.status);
  return (await r.json()).entries ?? [];
}
async function dbxDownload(tok: string, path: string) {
  const r = await fetch("https://content.dropboxapi.com/2/files/download", { method: "POST", headers: { authorization: "Bearer " + tok, "Dropbox-API-Arg": JSON.stringify({ path }).replace(/[\u007f-\uffff]/g, (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0")) } });
  if (!r.ok) throw new Error("download " + r.status + " " + (await r.text()).slice(0, 200));
  return await r.text();
}

// Team day-summaries written by Roy's nightly task to /<event>/summaries/team/<date>.md are posted into the app
// as a team note - only while Roy's release switch is on, and only files written after he switched it on.
async function importSummaries(tok: string) {
  const rel = await getSetting("summary_release");
  if (!rel || !rel.startsWith("on|")) return 0;
  const since = Date.parse(rel.slice(3));
  const done = new Set(JSON.parse((await getSetting("summaries_imported")) || "[]"));
  const { data: events } = await sb.from("events").select("id,data");
  const admins = await adminEmails();
  const { data: users } = await sb.auth.admin.listUsers({ perPage: 200 });
  const author = (users?.users ?? []).find((x) => admins.includes(String(x.email || "").toLowerCase()) && String(x.email).toLowerCase() === "roy@klil.co.il") || (users?.users ?? []).find((x) => admins.includes(String(x.email || "").toLowerCase()));
  if (!author) return 0;
  let n = 0;
  for (const ev of events ?? []) {
    const folder = `/${safe(ev.data?.name || ev.id)}/summaries/team`;
    for (const f of await dbxList(tok, folder)) {
      if (f[".tag"] !== "file" || !f.name.endsWith(".md") || done.has(f.path_lower)) continue;
      if (Date.parse(f.server_modified) < since) continue;
      const text = (await dbxDownload(tok, f.path_display)).trim();
      if (!text) continue;
      const { error } = await sb.from("notes").insert({ id: crypto.randomUUID(), author: author.id, author_email: author.email, event_id: ev.id, body: "🤖 סיכום יום אוטומטי\n\n" + text, visibility: "team", kind: "fair" });
      if (error) throw new Error("insert summary: " + error.message);
      done.add(f.path_lower); n++;
    }
  }
  await setSetting("summaries_imported", JSON.stringify([...done]));
  return n;
}

// Roy's own calendar -> app: a daily task reads his Mac calendar and writes /<event>/inbox/roy-calendar.json
// ({events:[{uid,title,date,start,end,location}]}, Munich local times). Each becomes Roy's PRIVATE own meeting (he can share it).
const calDiag: string[] = [];
async function importCalendarInbox(tok: string) {
  // Roy's calendar is the source for his meetings. Each calendar event is linked to one app meeting (data.calUid):
  // an existing plan meeting it matches (same day, start within 45 min, shared word) or a new "cal-" meeting.
  // Times follow the calendar; team members Roy invited in the calendar become "please come" invites;
  // calendar-made meetings that disappear from the calendar are removed from the app.
  // Status: event.agreed=true (the other company sent the invite or accepted it) -> "booked" (Confirmed);
  // agreed=false -> "notbooked" (Waiting for the company) only for calendar-made meetings - a plan meeting
  // already marked confirmed is never downgraded. No agreed field -> status untouched.
  const { data: events } = await sb.from("events").select("id,data");
  const admins = await adminEmails();
  const { data: users } = await sb.auth.admin.listUsers({ perPage: 200 });
  const roy = (users?.users ?? []).find((x) => String(x.email || "").toLowerCase() === "roy@klil.co.il") || (users?.users ?? []).find((x) => admins.includes(String(x.email || "").toLowerCase()));
  if (!roy) { calDiag.push("no roy user"); return 0; }
  const { data: mem } = await sb.from("members").select("email");
  const memberSet = new Set((mem ?? []).map((m) => m.email.toLowerCase()));
  const royEmails = new Set([String(roy.email).toLowerCase(), ...admins]);
  const words = (x: string) => String(x || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").split(/[^a-z\u0590-\u05ff0-9]+/).filter((w) => w.length >= 4 && !["klil", "visit", "meeting", "dinner"].includes(w));
  const toMin = (h: string) => +h.slice(0, 2) * 60 + +h.slice(3, 5);
  let n = 0;
  for (const ev of events ?? []) {
    const path = `/${safe(ev.data?.name || ev.id)}/inbox/roy-calendar.json`;
    let raw = "";
    try { raw = await dbxDownload(tok, path); } catch (e) { calDiag.push(path + ": " + String((e as Error).message)); continue; }
    let j: any = {}; try { j = JSON.parse(raw); } catch { continue; }
    const days = (ev.data?.days || []).map((d: any) => d.date);
    const list = (j.events || []).slice(0, 200).filter((e: any) => e?.uid && /^\d{4}-\d{2}-\d{2}$/.test(e.date || "") && /^\d{2}:\d{2}$/.test(e.start || "") && (!days.length || days.includes(e.date)));
    calDiag.push(`${path}: ${(j.events || []).length} events, ${list.length} in fair days`);
    const { data: all } = await sb.from("meetings").select("id,data,owner,visibility").eq("event_id", ev.id);
    const meetings = all ?? [];
    const seen = new Set<string>();
    const uidsNow = new Set<string>(list.map((e: any) => String(e.uid).slice(0, 200)));
    for (const e of list) {
      const uid = String(e.uid).slice(0, 200); seen.add(uid);
      const end = /^\d{2}:\d{2}$/.test(e.end || "") ? e.end : "";
      const agreed = typeof e.agreed === "boolean" ? e.agreed : undefined;
      const invited = [...new Set((e.attendees || []).map((x: string) => String(x).toLowerCase()))].filter((x) => memberSet.has(x) && !royEmails.has(x)) as string[];
      // optional guests in Roy's calendar -> "optional" invite in the app (the calendar decides required/optional)
      const optional = new Set<string>((e.optional || []).map((x: string) => String(x).toLowerCase()));
      const kind = (x: string) => (optional.has(x) ? "optional" : "required");
      let h = 0; for (const ch of uid) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
      const calId = "cal-" + h.toString(36) + "-" + uid.replace(/[^\w]/g, "").slice(0, 12);
      let row: any = meetings.find((r: any) => r.data?.calUid === uid);
      // a calendar-made meeting with this event's own id (its link may have been lost) - reuse it, never insert twice
      if (!row) row = meetings.find((r: any) => r.id === calId && (!r.data?.calUid || !uidsNow.has(r.data.calUid)));
      if (!row) {
        const ew = words(e.title + " " + (e.location || ""));
        row = meetings.find((r: any) => (!r.data?.calUid || !uidsNow.has(r.data.calUid)) && r.data?.date === e.date && r.data?.start && Math.abs(toMin(r.data.start) - toMin(e.start)) <= 45 && words((r.data.title || "") + " " + (r.data.stand || "")).some((w: string) => ew.includes(w)));
      }
      if (row) {
        const d = row.data || {}; const isCal = String(row.id).startsWith("cal-");
        const inv: Record<string, string> = { ...(d.invites || {}) }; for (const x of invited) inv[x] = Array.isArray(e.optional) ? kind(x) : (inv[x] || "required");
        // statusLock: Roy confirmed the status by hand (e.g. the company confirmed by mail / WeChat) - the calendar never changes it
        const status = d.statusLock ? d.status : agreed === true ? "booked" : agreed === false && isCal ? "notbooked" : d.status;
        const nd = { ...d, status, calRemoved: undefined, calUid: uid, date: e.date, start: e.start, end: end || d.end || "", invites: Object.keys(inv).length ? inv : d.invites, ...(isCal ? { title: String(e.title || "").slice(0, 200), stand: String(e.location || "").slice(0, 120) } : {}) };
        const vis = isCal && invited.length ? "team" : row.visibility;
        if (JSON.stringify(nd) === JSON.stringify(d) && vis === row.visibility) continue;
        const { error } = await sb.from("meetings").update({ data: nd, visibility: vis, updated_at: new Date().toISOString() }).eq("id", row.id);
        if (error) throw new Error("calendar update: " + error.message);
        row.data = nd; n++;
      } else {
        let id = calId;
        if (meetings.some((r: any) => r.id === id)) id = calId + "-" + Date.now().toString(36);
        const data: any = { title: String(e.title || "").slice(0, 200), date: e.date, start: e.start, end, stand: String(e.location || "").slice(0, 120), status: agreed === true ? "booked" : agreed === false ? "notbooked" : "own", source: "calendar", calUid: uid };
        if (invited.length) data.invites = Object.fromEntries(invited.map((x) => [x, kind(x)]));
        let { error } = await sb.from("meetings").insert({ id, event_id: ev.id, owner: roy.id, visibility: invited.length ? "team" : "private", data, updated_at: new Date().toISOString() });
        if (error && /duplicate key/.test(error.message)) { // id taken by a row outside this event - use a unique one
          id = calId + "-" + String(ev.id).replace(/[^\w]/g, "").slice(0, 8) + Date.now().toString(36);
          ({ error } = await sb.from("meetings").insert({ id, event_id: ev.id, owner: roy.id, visibility: invited.length ? "team" : "private", data, updated_at: new Date().toISOString() }));
        }
        if (error) throw new Error("calendar import: " + error.message);
        meetings.push({ id, data, owner: roy.id, visibility: invited.length ? "team" : "private" }); n++;
      }
    }
    // Roy's calendar is the only source for Roy's meetings. After a complete, non-empty read:
    // - calendar-made meetings ("cal-") no longer in the calendar are deleted;
    // - Roy's plan meetings (owner null, not "own-"/"cal-") that are not linked to a calendar event are deleted,
    //   unless notes/photos/files hang on them - then they are only marked calRemoved.
    // Meetings team members made themselves ("own-", owner = that member) are never touched.
    if (j.complete !== false && list.length) {
      for (const r of meetings) {
        const id = String(r.id); const uid = r.data?.calUid;
        if (uid && seen.has(uid)) continue;
        if (id.startsWith("own-")) continue;
        if (id.startsWith("cal-")) { if (!uid) continue; await sb.from("meetings").delete().eq("id", r.id); n++; continue; }
        if (r.owner) continue; // not a plan meeting
        const [nt, ph, fl] = await Promise.all(["notes", "photos", "files"].map((t) => sb.from(t).select("id", { count: "exact", head: true }).eq("meeting_id", r.id)));
        if ((nt.count || 0) + (ph.count || 0) + (fl.count || 0) === 0) {
          await sb.from("attend").delete().eq("meeting_id", r.id);
          await sb.from("meetings").delete().eq("id", r.id); n++;
        } else if (uid || !r.data?.calRemoved) {
          const { calUid, ...rest } = r.data || {}; await sb.from("meetings").update({ data: { ...rest, calRemoved: true }, updated_at: new Date().toISOString() }).eq("id", r.id); n++;
        }
      }
    }
  }
  return n;
}

const safe = (s: string) => String(s || "").replace(/[\\/:*?"<>|]+/g, "-").trim().slice(0, 60);

async function runExport() {
  const last = await getSetting("last_run");
  if (last && Date.now() - Date.parse(last) < 10 * 60 * 1000) return { skipped: "ran less than 10 minutes ago", last };
  await setSetting("last_run", new Date().toISOString());
  const admins = await adminEmails();
  const tok = await accessToken();
  const [{ data: notes }, { data: photos }, { data: meetings }, { data: exhibitors }, { data: events }, { data: members }] = await Promise.all([
    sb.from("notes").select("*").order("created_at"),
    sb.from("photos").select("*").order("created_at"),
    sb.from("meetings").select("id,event_id,data"),
    sb.from("exhibitors").select("id,event_id,data"),
    sb.from("events").select("id,data"),
    sb.from("members").select("email,name"),
  ]);
  // Only team-shared notes and the admins' (Roy's) own private notes - never other people's private notes.
  const keep = (notes ?? []).filter((n) => n.visibility === "team" || admins.includes(String(n.author_email || "").toLowerCase()));
  const M = Object.fromEntries((meetings ?? []).map((r) => [r.id, r.data]));
  const X = Object.fromEntries((exhibitors ?? []).map((r) => [r.id, r.data]));
  const E = Object.fromEntries((events ?? []).map((r) => [r.id, r.data]));
  const who = (e: string) => (members ?? []).find((m) => m.email.toLowerCase() === String(e || "").toLowerCase())?.name || e;
  const { data: done } = await sb.from("kx_exported_photos").select("path");
  const doneSet = new Set((done ?? []).map((r) => r.path));
  const byEvent: Record<string, any[]> = {};
  let newPhotos = 0;
  for (const n of keep) {
    const ev = E[n.event_id]?.name || n.event_id || "General";
    const folder = `/${safe(ev)}`;
    const m = n.meeting_id ? M[n.meeting_id] : null;
    const x = n.exhibitor_id ? X[n.exhibitor_id] : null;
    const ph = (photos ?? []).filter((p) => p.note_id === n.id);
    const files: string[] = [];
    for (let i = 0; i < ph.length; i++) {
      const p = ph[i];
      const label = safe(m?.title || x?.name || "note");
      const dpath = `${folder}/photos/${new Date(n.created_at).toLocaleDateString("en-CA", { timeZone: E[n.event_id]?.tz || "Europe/Berlin" })}_${label}_${n.id.slice(0, 8)}_${i + 1}.jpg`;
      files.push(dpath);
      if (doneSet.has(p.path)) continue;
      const dl = await sb.storage.from("photos").download(p.path);
      if (dl.error || !dl.data) continue;
      await dbxUpload(tok, dpath, new Uint8Array(await dl.data.arrayBuffer()));
      await sb.from("kx_exported_photos").upsert({ path: p.path, dropbox_path: dpath });
      newPhotos++;
    }
    (byEvent[folder] ||= []).push({
      id: n.id, created_at: n.created_at, updated_at: n.updated_at, author: who(n.author_email), author_email: n.author_email, visibility: n.visibility, kind: n.kind || "fair",
      meeting: m ? { id: n.meeting_id, title: m.title, date: m.date, start: m.start, stand: m.stand, attendees: m.attendees } : null,
      exhibitor: x ? { id: n.exhibitor_id, name: x.name, stand: x.stand, country: x.country } : (n.exhibitor_id ? { id: n.exhibitor_id } : null),
      body: n.body, photos: files, _tz: E[n.event_id]?.tz || "Europe/Berlin",
    });
  }
  const stamp = new Date().toISOString();
  for (const [folder, list] of Object.entries(byEvent)) {
    await dbxUpload(tok, `${folder}/notes.json`, JSON.stringify({ app: "Klil Exhibitions", exported_at: stamp, timezone: (list[0] && list[0]._tz) || "Europe/Berlin", count: list.length, notes: list.map(({ _tz, ...r }) => r) }, null, 1));
    const tz = (list[0] && list[0]._tz) || "Europe/Berlin";
    const local = (iso: string) => new Date(iso).toLocaleString("en-GB", { timeZone: tz, weekday: "short", day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
    const tzName = tz === "Europe/Berlin" ? "Munich time" : tz;
    const md = [`# ${folder.slice(1)} - notes`, `Exported ${local(stamp)} (${tzName}) - ${list.length} notes (team + Roy's own)`, ""];
    for (const n of list) {
      md.push(`## ${local(n.created_at)} - ${n.meeting?.title || n.exhibitor?.name || "General"}${n.meeting?.stand ? " (" + n.meeting.stand + ")" : ""}`);
      md.push(`${n.author} - ${n.visibility === "team" ? "team" : "private"}${n.kind === "prep" ? " - PREP" : ""}`, "", n.body || "", "");
      for (const f of n.photos) md.push(`- photo: ${f}`);
      md.push("");
    }
    await dbxUpload(tok, `${folder}/notes.md`, md.join("\n"));
  }
  await setSetting("last_ok", stamp);
  return { ok: true, notes: keep.length, newPhotos, folders: Object.keys(byEvent) };
}

// ---- Company "תקציר" (short AI summary) for the company card ----
// Uses ONLY team-shared notes, team recommendations, meeting titles/dates and the public background.
// Never private notes. Regenerates only when the inputs changed (hash), at most AI_MAX per run.
const AI_KEY = Deno.env.get("ANTHROPIC_API_KEY") ?? "";
const AI_MODEL = Deno.env.get("SUMMARY_MODEL") || "claude-sonnet-5";
const AI_MAX = 12;
async function sha(t: string) { const b = await crypto.subtle.digest("SHA-1", new TextEncoder().encode(t)); return Array.from(new Uint8Array(b)).map((x) => x.toString(16).padStart(2, "0")).join(""); }
async function companySummaries() {
  if (!AI_KEY) return { skipped: "no ANTHROPIC_API_KEY" };
  const [{ data: ex }, { data: notes }, { data: meetings }, { data: recs }, { data: members }] = await Promise.all([
    sb.from("exhibitors").select("id,event_id,data"),
    sb.from("notes").select("id,author_email,exhibitor_id,meeting_id,body,visibility,kind,created_at,to_email").eq("visibility", "team").order("created_at"),
    sb.from("meetings").select("id,event_id,data,visibility"),
    sb.from("recs").select("exhibitor_id,author_email,reason"),
    sb.from("members").select("email,name"),
  ]);
  const who = (e: string) => (members ?? []).find((m) => m.email.toLowerCase() === String(e || "").toLowerCase())?.name || e;
  let made = 0, same = 0, empty = 0; const errors: string[] = []; const ids: string[] = [];
  for (const x of ex ?? []) {
    if (made >= AI_MAX) break;
    const d = x.data || {};
    const ms = (meetings ?? []).filter((m) => m.visibility !== "private" && m.event_id === x.event_id && (m.data?.exhibitor === x.id || (d.stand && m.data?.stand === d.stand)));
    const mids = new Set(ms.map((m) => m.id));
    const ns = (notes ?? []).filter((n) => n.exhibitor_id === x.id || (n.meeting_id && mids.has(n.meeting_id)));
    const rs = (recs ?? []).filter((r) => r.exhibitor_id === x.id);
    if (!ns.length && !rs.length) { empty++; continue; }
    const bg = d.bg ? `Ownership: ${d.bg.own_en || ""}. Management: ${d.bg.ceo_en || ""}.` : "";
    const input = [
      `Company: ${d.name} (${d.country || ""}), stand ${d.stand || ""}`,
      bg,
      (d.contacts || []).length ? "Klil's contacts there: " + d.contacts.map((c: any) => c.n + (c.r ? " (" + c.r + ")" : "")).join(", ") : "",
      ms.length ? "Meetings: " + ms.map((m) => `${m.data?.title} ${m.data?.date || ""} ${m.data?.start || ""}${m.data?.status === "notbooked" ? " (not booked)" : ""}`).join("; ") : "",
      rs.length ? "Team recommendations to visit: " + rs.map((r) => `${who(r.author_email)}: ${r.reason || "(no reason)"}`).join("; ") : "",
      ns.length ? "Team notes (oldest first):\n" + ns.map((n) => `- ${String(n.created_at).slice(0, 10)} ${who(n.author_email)}${n.kind === "prep" ? " [prep]" : ""}${n.to_email ? " [for " + who(n.to_email) + "]" : ""}: ${String(n.body || "").slice(0, 1500)}`).join("\n") : "",
    ].filter(Boolean).join("\n");
    const h = await sha(input);
    if (d.ai && d.ai.h === h) { same++; continue; }
    const sys = `You write a very short company brief for the Klil Industries delegation (aluminium window, door and facade systems) at a trade fair. Use ONLY the information given - never invent facts, names, prices or numbers. Return strict JSON: {"he":"...","en":"..."}. Each value: 3-4 short lines separated by \n, each line one point, plain text, no markdown, plain hyphens (never long dashes). Do NOT repeat ownership, management, stand or country - they are shown separately. "Klil's contacts" are people Klil knows there - never say anyone met them unless a note says so. Notes marked [prep] are plans before the fair, not meetings. Cover: who met them and what came out of it (only if a note says so), what is worth looking at / asking at the stand, and any open point. Hebrew: professional and friendly; company and person names in English as written; write "קליל" for Klil and "ביתן" for a stand; use "אקסטרוזיה" (never "מיצוק") and "טבעים" (never "תבניות").`;
    try {
      const r = await fetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: { "x-api-key": AI_KEY, "anthropic-version": "2023-06-01", "content-type": "application/json" },
        body: JSON.stringify({ model: AI_MODEL, max_tokens: 2000, system: sys, messages: [{ role: "user", content: input }] }),
      });
      const j = await r.json();
      if (!r.ok) { errors.push(String(j?.error?.message || r.status).slice(0, 120)); continue; }
      const txt = (j.content || []).filter((c: any) => c.type === "text").map((c: any) => c.text).join("").trim();
      if (txt.indexOf("{") < 0) { errors.push("no json: " + String(j.stop_reason) + " " + txt.slice(0, 80)); continue; }
      const o = JSON.parse(txt.slice(txt.indexOf("{"), txt.lastIndexOf("}") + 1));
      const { data: cur } = await sb.from("exhibitors").select("data").eq("id", x.id).eq("event_id", x.event_id).maybeSingle();
      const up = await sb.from("exhibitors").update({ data: { ...(cur?.data || d), ai: { he: String(o.he || ""), en: String(o.en || ""), at: new Date().toISOString(), h } }, updated_at: new Date().toISOString() }).eq("id", x.id).eq("event_id", x.event_id).select("id");
      if (up.error || !(up.data || []).length) { errors.push("save " + x.id + ": " + (up.error?.message || "0 rows")); continue; }
      made++; ids.push(x.id);
    } catch (e) { errors.push(String((e as Error).message || e).slice(0, 120)); }
  }
  return { made, same, empty, errors, ids };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  const u = new URL(req.url);
  try {
    if (u.searchParams.get("setup")) {
      if (!u.searchParams.get("reconnect") && await getSetting("dropbox_refresh_token")) return html("Dropbox is already connected. Nothing to do.");
      const state = crypto.randomUUID();
      await setSetting("oauth_state", state);
      const q = new URLSearchParams({ client_id: DBX_KEY, response_type: "code", token_access_type: "offline", redirect_uri: SELF, state });
      return Response.redirect("https://www.dropbox.com/oauth2/authorize?" + q, 302);
    }
    if (u.searchParams.get("code")) {
      if (u.searchParams.get("state") !== (await getSetting("oauth_state"))) return html("Link expired - start again.", 400);
      const r = await fetch("https://api.dropboxapi.com/oauth2/token", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", authorization: "Basic " + btoa(`${DBX_KEY}:${DBX_SECRET}`) },
        body: new URLSearchParams({ grant_type: "authorization_code", code: u.searchParams.get("code")!, redirect_uri: SELF }),
      });
      const j = await r.json();
      if (!j.refresh_token) return html("Dropbox did not return a token. Start again.", 400);
      const acc = await (await fetch("https://api.dropboxapi.com/2/users/get_current_account", { method: "POST", headers: { authorization: "Bearer " + j.access_token } })).json();
      const email = String(acc?.email || "").toLowerCase();
      const allowed = [...(await adminEmails()), "royshen@017.net.il"];
      if (!allowed.includes(email)) return html(`This Dropbox account (${email}) is not allowed.`, 403);
      await setSetting("dropbox_refresh_token", j.refresh_token);
      await setSetting("dropbox_account", email);
      await setSetting("oauth_state", "");
      return html(`Connected to Dropbox (${email}). Exports will go to Dropbox / Apps / Klil Exhibitions Export. You can close this page.`);
    }
    let body: any = {};
    if (req.method === "POST") { try { body = await req.json(); } catch { body = {}; } }
    if (body.action === "summary_status" || body.action === "summary_release") {
      const jwt = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
      const { data: ud } = await sb.auth.getUser(jwt);
      const email = String(ud?.user?.email || "").toLowerCase();
      if (!email || !(await adminEmails()).includes(email)) return json({ error: "admins only" }, 403);
      if (body.action === "summary_release") await setSetting("summary_release", body.on ? "on|" + new Date().toISOString() : "off");
      const v = (await getSetting("summary_release")) || "off";
      return json({ on: v.startsWith("on|"), since: v.startsWith("on|") ? v.slice(3) : null });
    }
    const dtok = await accessToken();
    const imported = await importSummaries(dtok);
    const calendar = await importCalendarInbox(dtok);
    const res = await runExport();
    let ai: any = null;
    try { ai = await companySummaries(); } catch (e) { ai = { error: String((e as Error).message || e) }; }
    return json({ imported, calendar, calDiag, ai, ...res });
  } catch (e) {
    return json({ error: String((e as Error).message || e) }, 500);
  }
});
