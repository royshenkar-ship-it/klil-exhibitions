// Klil Exhibitions - turns meeting data passed in the URL into a real .ics file, so iPhone (incl. home-screen app)
// opens the native "Add to Calendar" sheet. No database access, no secrets: it only echoes what the app sends.
// GET ?d=<base64url JSON [{u,t,s,e,l,x}]>&n=<file name>
const esc = (s: string) => String(s || "").replace(/\\/g, "\\\\").replace(/\n/g, "\\n").replace(/([,;])/g, "\\$1");
const fold = (line: string) => { const out: string[] = []; let cur = ""; for (const ch of line) { if (new TextEncoder().encode(cur + ch).length > 73) { out.push(cur); cur = " " + ch; } else cur += ch; } out.push(cur); return out.join("\r\n"); };
const okStamp = (v: string) => /^\d{8}T\d{6}Z$/.test(v);
Deno.serve((req) => {
  try {
    const u = new URL(req.url);
    const b64 = (u.searchParams.get("d") || "").replace(/-/g, "+").replace(/_/g, "/");
    const bin = atob(b64 + "===".slice((b64.length + 3) % 4));
    const items = JSON.parse(new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0))));
    if (!Array.isArray(items) || !items.length || items.length > 60) return new Response("bad request", { status: 400 });
    const now = new Date().toISOString().replace(/[-:]/g, "").slice(0, 15) + "Z";
    const L = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Klil Exhibitions//EN", "CALSCALE:GREGORIAN", "METHOD:PUBLISH"];
    for (const it of items) {
      if (!okStamp(it.s) || !okStamp(it.e)) continue;
      L.push("BEGIN:VEVENT", "UID:" + String(it.u || crypto.randomUUID()).replace(/[^\w@.-]/g, "").slice(0, 120) + "@klil-exhibitions", "DTSTAMP:" + now, "DTSTART:" + it.s, "DTEND:" + it.e,
        fold("SUMMARY:" + esc(String(it.t || "").slice(0, 200))), fold("LOCATION:" + esc(String(it.l || "").slice(0, 200))), fold("DESCRIPTION:" + esc(String(it.x || "").slice(0, 600))),
        "BEGIN:VALARM", "ACTION:DISPLAY", fold("DESCRIPTION:" + esc(String(it.t || "").slice(0, 200))), "TRIGGER:-PT15M", "END:VALARM", "END:VEVENT");
    }
    L.push("END:VCALENDAR");
    const name = (u.searchParams.get("n") || "klil-meeting").replace(/[^\w-]/g, "").slice(0, 60) || "klil-meeting";
    return new Response(L.join("\r\n") + "\r\n", { headers: { "content-type": "text/calendar; charset=utf-8", "content-disposition": `inline; filename="${name}.ics"`, "cache-control": "no-store" } });
  } catch (_e) {
    return new Response("bad request", { status: 400 });
  }
});
