// Klil Exhibitions - personal calendar subscription feed (iPhone / Google Calendar subscribe to this address).
// GET ?t=<personal token>  -> .ics with the meetings this person is coming to (all fairs), 15-min reminder.
// The token is random, per person, stored in cal_tokens; the person can reset it in the app.
import { createClient } from "npm:@supabase/supabase-js@2.45.4";
const SB_URL = Deno.env.get("SUPABASE_URL")!;
const SB_SERVICE = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || (() => { try { const j = JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS") || "{}"); return j.default || Object.values(j)[0] || ""; } catch { return ""; } })();
const sb = createClient(SB_URL, SB_SERVICE, { auth: { persistSession: false } });

const esc = (s: string) => String(s || "").replace(/\\/g, "\\\\").replace(/\n/g, "\\n").replace(/([,;])/g, "\\$1");
const fold = (line: string) => { const out: string[] = []; let cur = ""; for (const ch of line) { if (new TextEncoder().encode(cur + ch).length > 73) { out.push(cur); cur = " " + ch; } else cur += ch; } out.push(cur); return out.join("\r\n"); };
function utcStamp(date: string, hhmm: string, tz: string) {
  const [h, mi] = (hhmm || "09:00").split(":").map(Number);
  const guess = new Date(Date.UTC(+date.slice(0, 4), +date.slice(5, 7) - 1, +date.slice(8, 10), h, mi || 0));
  const p = new Intl.DateTimeFormat("en-GB", { timeZone: tz, hour: "2-digit", minute: "2-digit", hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(guess);
  const g = (k: string) => +(p.find((x) => x.type === k)!.value);
  const off = Date.UTC(g("year"), g("month") - 1, g("day"), g("hour"), g("minute")) - guess.getTime();
  return new Date(guess.getTime() - off).toISOString().replace(/[-:]/g, "").slice(0, 15) + "Z";
}
const nameIn = (text: string, first: string) => !!first && new RegExp("(^|[^a-z])" + first.replace(/[^a-z]/g, "") + "([^a-z]|$)", "i").test(String(text || ""));

Deno.serve(async (req) => {
  try {
    const tok = new URL(req.url).searchParams.get("t") || "";
    if (!/^[A-Za-z0-9_-]{20,80}$/.test(tok)) return new Response("not found", { status: 404 });
    const { data: row } = await sb.from("cal_tokens").select("user_id").eq("token", tok).maybeSingle();
    if (!row) return new Response("not found", { status: 404 });
    const uid = row.user_id;
    const { data: ud } = await sb.auth.admin.getUserById(uid);
    const email = String(ud?.user?.email || "").toLowerCase();
    const { data: mem } = await sb.from("members").select("email,name").ilike("email", email).maybeSingle();
    if (!mem) return new Response("not found", { status: 404 });
    const first = String(mem.name || "").trim().split(/\s+/)[0].toLowerCase();
    const [{ data: events }, { data: meetings }, { data: attend }] = await Promise.all([
      sb.from("events").select("id,data"),
      sb.from("meetings").select("id,event_id,data,owner,visibility"),
      sb.from("attend").select("meeting_id,going").eq("user_id", uid),
    ]);
    const E = Object.fromEntries((events ?? []).map((e) => [e.id, e.data]));
    const A = Object.fromEntries((attend ?? []).map((a) => [a.meeting_id, a.going]));
    const mine = (meetings ?? []).filter((r) => {
      const m = r.data || {};
      if (r.visibility === "private" && r.owner !== uid) return false;
      if (r.owner === uid) return true;
      if (r.id in A) return !!A[r.id];
      if (m.invites) return !!m.invites[email];
      return nameIn(m.attendees, first) || /כל המשלחת|whole delegation/i.test(String(m.attendees || ""));
    });
    const now = new Date().toISOString().replace(/[-:]/g, "").slice(0, 15) + "Z";
    const L = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Klil Exhibitions//EN", "CALSCALE:GREGORIAN", "METHOD:PUBLISH",
      "X-WR-CALNAME:Klil Fairs", "X-PUBLISHED-TTL:PT30M", "REFRESH-INTERVAL;VALUE=DURATION:PT30M"];
    for (const r of mine) {
      const m = r.data || {}; if (!m.date || !m.start) continue;
      const ev = E[r.event_id] || {}; const tz = ev.tz || "Europe/Berlin";
      const end = m.end || String(+m.start.slice(0, 2) + 1).padStart(2, "0") + m.start.slice(2);
      const desc = [m.goal, (m.teamQuestions || []).map((q: string) => "- " + q).join("\n"), "Klil Exhibitions app"].filter(Boolean).join("\n");
      L.push("BEGIN:VEVENT", "UID:" + String(r.id).replace(/[^\w@.-]/g, "") + "@klil-exhibitions", "DTSTAMP:" + now,
        "DTSTART:" + utcStamp(m.date, m.start, tz), "DTEND:" + utcStamp(m.date, end, tz),
        fold("SUMMARY:" + esc((ev.name ? ev.name + " - " : "") + (m.title || ""))), fold("LOCATION:" + esc(m.where || m.stand || "")), fold("DESCRIPTION:" + esc(desc)),
        "BEGIN:VALARM", "ACTION:DISPLAY", fold("DESCRIPTION:" + esc(m.title || "")), "TRIGGER:-PT15M", "END:VALARM", "END:VEVENT");
    }
    L.push("END:VCALENDAR");
    return new Response(L.join("\r\n") + "\r\n", { headers: { "content-type": "text/calendar; charset=utf-8", "cache-control": "no-store", "access-control-allow-origin": "*" } });
  } catch (_e) {
    return new Response("error", { status: 500 });
  }
});
