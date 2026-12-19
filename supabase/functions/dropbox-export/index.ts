// Klil Exhibitions - hourly export of notes (team + admins' own private notes) and their photos to Roy's Dropbox.
// Routes (verify_jwt OFF; no secret ever passes through the page):
//   GET  ?setup=1            -> redirects to Dropbox consent (only while no Dropbox account is connected)
//   GET  ?code=...&state=... -> Dropbox returns here; stores the refresh token (only if the Dropbox account email is an admin's)
//   POST / GET (no params)   -> runs the export (rate limited to once per 10 minutes)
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

Deno.serve(async (req) => {
  const u = new URL(req.url);
  try {
    if (u.searchParams.get("setup")) {
      if (await getSetting("dropbox_refresh_token")) return html("Dropbox is already connected. Nothing to do.");
      const state = crypto.randomUUID();
      await setSetting("oauth_state", state);
      const q = new URLSearchParams({ client_id: DBX_KEY, response_type: "code", token_access_type: "offline", redirect_uri: SELF, state });
      return Response.redirect("https://www.dropbox.com/oauth2/authorize?" + q, 302);
    }
    if (u.searchParams.get("code")) {
      if (await getSetting("dropbox_refresh_token")) return html("Dropbox is already connected.");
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
    const res = await runExport();
    return new Response(JSON.stringify(res), { headers: { "content-type": "application/json" } });
  } catch (e) {
    return new Response(JSON.stringify({ error: String((e as Error).message || e) }), { status: 500, headers: { "content-type": "application/json" } });
  }
});
