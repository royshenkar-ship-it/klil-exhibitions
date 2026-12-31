// Klil Exhibitions - phone notifications (Web Push) for "come to the stand" requests and notes addressed to someone.
// POST {action:"key"}            -> {key}  application server (VAPID) public key; keys are generated once and kept in push_cfg (service only)
// POST {action:"send", note_id}  -> {sent} notify the note's recipients (caller must be the note's author)
// POST {action:"test"}           -> {sent} test notification to the caller's own phones
import { createClient } from "npm:@supabase/supabase-js@2.45.4";
import * as webpush from "jsr:@negrel/webpush@0.5.0";

const SB_URL = Deno.env.get("SUPABASE_URL")!;
const SB_SERVICE = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || (() => { try { const j = JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS") || "{}"); return j.default || Object.values(j)[0] || ""; } catch { return ""; } })();
const APP_URL = "https://royshenkar-ship-it.github.io/klil-exhibitions/";
const DAILY_LIMIT = 60;
const sb = createClient(SB_URL, SB_SERVICE, { auth: { persistSession: false } });
const CORS = { "access-control-allow-origin": "*", "access-control-allow-headers": "authorization, content-type, apikey, x-client-info", "access-control-allow-methods": "POST, OPTIONS" };
const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json", ...CORS } });

let server: webpush.ApplicationServer | null = null; let pubKey = ""; let lastErrors: string[] = [];
async function app() {
  if (server) return server;
  let { data } = await sb.from("push_cfg").select("v").eq("k", "vapid").maybeSingle();
  if (!data?.v) {
    const k = await webpush.generateVapidKeys({ extractable: true });
    await sb.from("push_cfg").insert({ k: "vapid", v: await webpush.exportVapidKeys(k) });
    ({ data } = await sb.from("push_cfg").select("v").eq("k", "vapid").maybeSingle()); // re-read: another call may have won the race
  }
  const keys = await webpush.importVapidKeys(data!.v, { extractable: true });
  pubKey = await webpush.exportApplicationServerKey(keys);
  server = await webpush.ApplicationServer.new({ contactInformation: "mailto:roy@klil.co.il", vapidKeys: keys });
  return server;
}

async function sendTo(emails: string[], msg: (lang: string) => { title: string; body: string; url: string; tag: string }) {
  const as = await app();
  const set = [...new Set(emails.map((e) => e.toLowerCase()))];
  if (!set.length) return 0;
  const { data: subs } = await sb.from("push_subs").select("endpoint,email,sub").in("email", set);
  const { data: mem } = await sb.from("members").select("email,lang");
  const langOf = (e: string) => (mem ?? []).find((m) => m.email.toLowerCase() === e)?.lang === "en" ? "en" : "he";
  let sent = 0; lastErrors = [];
  for (const s of subs ?? []) {
    try {
      await as.subscribe(s.sub as any).pushTextMessage(JSON.stringify(msg(langOf(s.email))), { ttl: 6 * 3600, urgency: "high" as any });
      sent++;
    } catch (e) {
      const st = (e as any)?.response?.status;
      let txt = ""; try { txt = await (e as any)?.response?.text(); } catch { /* */ }
      lastErrors.push(`${st || ""} ${String((e as Error)?.message || e).slice(0, 120)} ${String(txt || "").slice(0, 160)}`.trim());
      if (st === 404 || st === 410) await sb.from("push_subs").delete().eq("endpoint", s.endpoint);
    }
  }
  return sent;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  try {
    const jwt = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
    const { data: ud } = await sb.auth.getUser(jwt);
    const user = ud?.user; const email = String(user?.email || "").toLowerCase();
    if (!user || !email) return json({ error: "login" }, 401);
    const { data: members } = await sb.from("members").select("email,name");
    const me = (members ?? []).find((m) => m.email.toLowerCase() === email);
    if (!me) return json({ error: "not_member" }, 403);
    const aliases = (e: string) => { const m = (members ?? []).find((x) => x.email.toLowerCase() === e.toLowerCase()); if (!m?.name) return [e.toLowerCase()]; return (members ?? []).filter((x) => String(x.name || "").trim().toLowerCase() === String(m.name).trim().toLowerCase()).map((x) => x.email.toLowerCase()); };
    const body = await req.json().catch(() => ({}));

    if (body.action === "key") { await app(); return json({ key: pubKey }); }

    const today = new Date().toISOString().slice(0, 10); const ck = `pushcount:${user.id}:${today}`;
    const { data: cnt } = await sb.from("kx_settings").select("value").eq("key", ck).maybeSingle();
    const used = Number(cnt?.value || 0);
    if (used >= DAILY_LIMIT) return json({ error: "limit" }, 429);
    const bump = () => sb.from("kx_settings").upsert({ key: ck, value: String(used + 1), updated_at: new Date().toISOString() });

    if (body.action === "test") {
      const sent = await sendTo(aliases(email), (l) => ({ title: l === "en" ? "🔔 Klil Fairs - test" : "🔔 קליל תערוכות - בדיקה", body: l === "en" ? "Notifications work on this phone." : "ההתראות עובדות בטלפון הזה.", url: APP_URL, tag: "test" }));
      await bump(); return json({ sent, errors: lastErrors });
    }

    if (body.action === "send") {
      const { data: n } = await sb.from("notes").select("*").eq("id", String(body.note_id || "")).maybeSingle();
      if (!n) return json({ error: "no_note" }, 404);
      if (n.author !== user.id) return json({ error: "not_author" }, 403);
      if (n.visibility === "private") return json({ sent: 0 });
      const mine = new Set(aliases(email));
      let to: string[] = Array.isArray(n.to_list) && n.to_list.length ? n.to_list : (n.to_email ? [n.to_email] : []);
      if (!to.length && n.come && n.visibility === "team") to = (members ?? []).map((m) => m.email);
      to = [...new Set(to.flatMap((e) => aliases(e)))].filter((e) => !mine.has(e));
      if (!to.length) return json({ sent: 0 });
      let stand = "", company = "";
      if (n.exhibitor_id) { const { data: x } = await sb.from("exhibitors").select("data").eq("id", n.exhibitor_id).maybeSingle(); stand = String(x?.data?.stand || ""); company = String(x?.data?.name || ""); }
      if (!stand && n.meeting_id) { const { data: m } = await sb.from("meetings").select("data").eq("id", n.meeting_id).maybeSingle(); const mm = String(m?.data?.stand || "").match(/\b([A-C]\d)\s*\.\s*(\d{2,3})\b/i); stand = mm ? (mm[1] + "." + mm[2]).toUpperCase() : ""; company = company || String(m?.data?.label || m?.data?.title || ""); }
      const who = String(me.name || email).split(" ")[0];
      const text = String(n.body || "").replace(/\s+/g, " ").trim().slice(0, 140);
      const sent = await sendTo(to, (l) => ({
        title: n.come && stand ? (l === "en" ? `📍 ${who}: come to stand ${stand}` : `📍 ${who}: בואו לביתן ${stand}`) : (l === "en" ? `🔔 ${who} - a note for you` : `🔔 ${who} - רשומה בשבילך`),
        body: (company ? company + " - " : "") + text,
        url: APP_URL + "?n=" + encodeURIComponent(n.id),
        tag: "n-" + n.id,
      }));
      await bump(); return json({ sent, recipients: to.length, errors: lastErrors });
    }
    return json({ error: "bad_request" }, 400);
  } catch (e) {
    return json({ error: "server", detail: String((e as Error).message || e).slice(0, 200) }, 500);
  }
});
