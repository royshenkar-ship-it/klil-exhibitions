// Klil Exhibitions - on-demand AI summary for a team member.
// POST {scope:"day"|"exhibitor"|"meeting"|"mine"|"all", question?, event_id, date?, exhibitor_ids?, meeting_id?, lang?}
// with the member's own Bearer token. Uses ONLY notes that member may see: team notes + their own private notes.
// Needs secret ANTHROPIC_API_KEY (entered by Roy in Supabase -> Edge Functions -> Secrets).
import { createClient } from "npm:@supabase/supabase-js@2.45.4";
import { unzipSync, strFromU8 } from "npm:fflate@0.8.2";

const SB_URL = Deno.env.get("SUPABASE_URL")!;
const SB_SERVICE = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || (() => { try { const j = JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS") || "{}"); return j.default || Object.values(j)[0] || ""; } catch { return ""; } })();
const KEY = Deno.env.get("ANTHROPIC_API_KEY") ?? "";
const MODEL = Deno.env.get("SUMMARY_MODEL") || "claude-sonnet-5";
const DAILY_LIMIT = 25;
const sb = createClient(SB_URL, SB_SERVICE, { auth: { persistSession: false } });
const CORS = { "access-control-allow-origin": "*", "access-control-allow-headers": "authorization, content-type, apikey, x-client-info", "access-control-allow-methods": "POST, OPTIONS" };
const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json", ...CORS } });

// --- attached files: PDFs go to Claude as documents; Word/Excel/PowerPoint (new formats) as extracted text ---
const MAX_FILES = 6, MAX_PDF_BYTES = 18 * 1024 * 1024, MAX_TEXT = 40000;
const xmlText = (x: string) => x.replace(/<\/w:p>|<\/a:p>|<\/row>/g, "\n").replace(/<w:tab\/>/g, " ").replace(/<[^>]+>/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/[ \t]+/g, " ").replace(/\n\s+/g, "\n").trim();
function officeText(name: string, buf: Uint8Array): string | null {
  const ext = (name.split(".").pop() || "").toLowerCase();
  if (!["docx", "xlsx", "pptx"].includes(ext)) return null;
  try {
    const z = unzipSync(buf);
    const keys = Object.keys(z);
    let parts: string[] = [];
    if (ext === "docx") parts = keys.filter((k) => /^word\/(document|footnotes|endnotes)\.xml$/.test(k));
    if (ext === "xlsx") parts = keys.filter((k) => k === "xl/sharedStrings.xml" || /^xl\/worksheets\/sheet\d+\.xml$/.test(k));
    if (ext === "pptx") parts = keys.filter((k) => /^ppt\/slides\/slide\d+\.xml$/.test(k)).sort((a, b) => Number(a.match(/\d+/)![0]) - Number(b.match(/\d+/)![0]));
    const txt = parts.map((k) => xmlText(strFromU8(z[k]))).join("\n\n").trim();
    return txt.slice(0, MAX_TEXT);
  } catch { return null; }
}
const b64 = (u: Uint8Array) => { let s = ""; for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode(...u.subarray(i, i + 0x8000)); return btoa(s); };

const munichDate = (iso: string, tz = "Europe/Berlin") => new Date(iso).toLocaleDateString("en-CA", { timeZone: tz });
const munichTime = (iso: string, tz = "Europe/Berlin") => new Date(iso).toLocaleString("en-GB", { timeZone: tz, weekday: "short", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  try {
    if (!KEY) return json({ error: "not_configured" }, 503);
    const jwt = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
    const { data: ud } = await sb.auth.getUser(jwt);
    const user = ud?.user; const email = String(user?.email || "").toLowerCase();
    if (!user || !email) return json({ error: "login" }, 401);
    const { data: mem } = await sb.from("members").select("email,name").ilike("email", email).maybeSingle();
    if (!mem) return json({ error: "not_member" }, 403);

    const body = await req.json().catch(() => ({}));
    const scope = String(body.scope || "day"); const lang = body.lang === "en" ? "en" : "he";
    const question = String(body.question || "").trim().slice(0, 600);
    const eventId = String(body.event_id || "");
    if (!eventId) return json({ error: "event" }, 400);

    // per-person daily limit
    const today = new Date().toISOString().slice(0, 10); const ck = `sumcount:${user.id}:${today}`;
    const { data: cnt } = await sb.from("kx_settings").select("value").eq("key", ck).maybeSingle();
    const used = Number(cnt?.value || 0);
    if (used >= DAILY_LIMIT) return json({ error: "limit", limit: DAILY_LIMIT }, 429);

    const [{ data: ev }, { data: notes }, { data: meetings }, { data: exhibitors }, { data: photos }, { data: members }] = await Promise.all([
      sb.from("events").select("id,data").eq("id", eventId).maybeSingle(),
      sb.from("notes").select("*").eq("event_id", eventId).order("created_at"),
      sb.from("meetings").select("id,data,owner,visibility").eq("event_id", eventId),
      sb.from("exhibitors").select("id,data").eq("event_id", eventId),
      sb.from("photos").select("note_id").eq("event_id", eventId),
      sb.from("members").select("email,name"),
    ]);
    const tz = ev?.data?.tz || "Europe/Berlin";
    const M = Object.fromEntries((meetings ?? []).filter((m) => m.visibility !== "private" || m.owner === user.id).map((m) => [m.id, m.data]));
    const X = Object.fromEntries((exhibitors ?? []).map((x) => [x.id, x.data]));
    const who = (e: string) => (members ?? []).find((m) => m.email.toLowerCase() === String(e || "").toLowerCase())?.name || e;
    // ONLY what this person may see
    // notes this member may see: team notes, own notes, and "people I pick" notes addressed to them (any of their email aliases)
    const { data: allMem } = await sb.from("members").select("email,name");
    const myName = String((allMem ?? []).find((m) => m.email.toLowerCase() === email)?.name || "").trim().toLowerCase();
    const myAl = new Set([email, ...(allMem ?? []).filter((m) => myName && String(m.name || "").trim().toLowerCase() === myName).map((m) => m.email.toLowerCase())]);
    const toMe = (lst: any) => Array.isArray(lst) && lst.some((e: string) => myAl.has(String(e).toLowerCase()));
    let list = (notes ?? []).filter((n) => (n.visibility === "team" || n.author === user.id || (n.visibility === "some" && toMe(n.to_list))) && !String(n.body || "").startsWith("🤖"));
    let title = "";
    if (scope === "day") {
      const d = String(body.date || ""); title = d;
      list = list.filter((n) => munichDate(n.created_at, tz) === d || (n.meeting_id && M[n.meeting_id]?.date === d));
    } else if (scope === "exhibitor") {
      const ids: string[] = (body.exhibitor_ids || []).map(String); const mids = Object.entries(M).filter(([, m]: any) => ids.includes(String(m.exhibitorId || m.exhibitor_id || ""))).map(([id]) => id);
      list = list.filter((n) => ids.includes(String(n.exhibitor_id)) || mids.includes(String(n.meeting_id)) || (body.meeting_ids || []).includes(n.meeting_id));
      title = String(body.title || ids[0] || "");
    } else if (scope === "meeting") {
      list = list.filter((n) => n.meeting_id === body.meeting_id); title = M[body.meeting_id]?.title || "";
    } else if (scope === "all") {
      title = ev?.data?.name || "";
    } else if (scope === "mine") {
      list = list.filter((n) => n.author === user.id); title = mem.name || email;
    } else return json({ error: "scope" }, 400);
    if (!list.length) return json({ text: "", empty: true });

    // files attached to the chosen notes - only ones this person may see
    const noteIds = list.slice(-200).map((n) => n.id);
    const { data: frows } = noteIds.length ? await sb.from("files").select("*").in("note_id", noteIds).order("created_at") : { data: [] as any[] };
    const fileRows = (frows ?? []).filter((f: any) => f.visibility === "team" || f.owner === user.id || (f.visibility === "some" && toMe(f.to_list)));
    const docBlocks: any[] = []; const fileLines: string[] = []; let pdfBytes = 0;
    for (const f of fileRows.slice(-MAX_FILES)) {
      const nm = String(f.name || "file"); const ext = (nm.split(".").pop() || "").toLowerCase();
      const dl = await sb.storage.from("files").download(f.path); if (dl.error || !dl.data) { fileLines.push(`- ${nm}: could not be read`); continue; }
      const buf = new Uint8Array(await dl.data.arrayBuffer());
      if (ext === "pdf" && pdfBytes + buf.length <= MAX_PDF_BYTES) {
        pdfBytes += buf.length;
        docBlocks.push({ type: "document", source: { type: "base64", media_type: "application/pdf", data: b64(buf) }, title: nm.slice(0, 200) });
        fileLines.push(`- ${nm} (attached as a document)`);
      } else {
        const t = officeText(nm, buf);
        if (t) fileLines.push(`- ${nm} (text extracted):\n<<<\n${t}\n>>>`);
        else fileLines.push(`- ${nm}: ${ext === "pdf" ? "too large to include" : "old format, not read - mention it by name only"}`);
      }
    }
    if (fileRows.length > MAX_FILES) fileLines.push(`- ${fileRows.length - MAX_FILES} more older files not read`);

    const fc = (id: string) => fileRows.filter((f: any) => f.note_id === id).map((f: any) => f.name).join(", ");
    const pc = (id: string) => (photos ?? []).filter((p) => p.note_id === id).length;
    const lines = list.slice(-200).map((n) => {
      const m = n.meeting_id ? M[n.meeting_id] : null; const x = n.exhibitor_id ? X[n.exhibitor_id] : null;
      const about = m ? `meeting "${m.title}"${m.stand ? " @" + m.stand : ""}` : x ? `company "${x.name}"${x.stand ? " @" + x.stand : ""}` : (n.exhibitor_id ? `company id ${n.exhibitor_id}` : "general");
      return `- [${munichTime(n.created_at, tz)}] ${who(n.author_email)} (${n.visibility === "team" ? "team" : n.visibility === "some" ? "to chosen people" : "private-own"}, ${n.kind || "fair"}) about ${about}${pc(n.id) ? `, ${pc(n.id)} photos` : ""}${fc(n.id) ? `, files: ${fc(n.id)}` : ""}:\n  ${String(n.body || "").replace(/\n/g, "\n  ")}`;
    }).join("\n");

    const sys = lang === "he"
      ? `אתה מסכם הערות של משלחת קליל תעשיות (מערכות אלומיניום לחלונות, דלתות וחזיתות) בתערוכה ${ev?.data?.name || ""}. כתוב בעברית מקצועית, ידידותית וקצרה. השתמש במקף רגיל (-), לעולם לא במקף ארוך. שמות חברות ואנשים באנגלית כפי שנכתבו. מונחים: "אקסטרוזיה" (לא "מיצוק"), "טבעים" (לא "תבניות"). רק מה שכתוב בהערות - אסור להמציא עובדות, מחירים או מספרים. מספרים, מחירים וזמני אספקה בדיוק כפי שנכתבו. מבנה: שורת כותרת, 3-5 נקודות עיקריות, לפי חברה/פגישה 1-3 נקודות, "משימות להמשך" (מי, מה, עד מתי אם כתוב), ו"פתוח לבירור" אם יש. טקסט פשוט, אפשר *מודגש* כמו בוואטסאפ, בלי סימני markdown אחרים.`
      : `You summarize notes written by the Klil Industries delegation (aluminium window, door and facade systems) at ${ev?.data?.name || "the fair"}. Write short, friendly, professional English. Use plain hyphens, never long dashes. Only what the notes say - never invent facts, prices or numbers; keep numbers exactly as written. Structure: a title line, 3-5 key points, 1-3 points per company/meeting, "Follow-ups" (who, what, by when if stated), and "Open questions" if any. Plain text; *bold* allowed as in WhatsApp, no other markdown.`;
    const bgL = scope === "exhibitor" ? ((body.exhibitor_ids || []).map((i: any) => X[String(i)]).filter(Boolean).map((x: any) => x.bg ? `Background of ${x.name}: ownership ${x.bg.own_en || "-"}; management ${x.bg.ceo_en || "-"}` : "").filter(Boolean).join("\n")) : "";
    const qsys = lang === "he"
      ? `אתה עונה על שאלה של חבר במשלחת קליל תעשיות (מערכות אלומיניום לחלונות, דלתות וחזיתות) בתערוכה ${ev?.data?.name || ""}, רק על סמך ההערות והקבצים שמצורפים כאן. כתוב בעברית קצרה וברורה, מקף רגיל בלבד. שמות חברות ואנשים באנגלית כפי שנכתבו. מונחים: "אקסטרוזיה", "טבעים". אחרי כל טענה ציין בסוגריים מאיפה היא: (שם הכותב, תאריך ושעה) או (קובץ: שם). אם ההערות לא עונות על השאלה - כתוב בפשטות שאין על זה מידע ברשומות, ואל תנחש. אם יש סתירה בין הערות - ציין אותה. מספרים, מחירים וזמנים בדיוק כפי שנכתבו. טקסט פשוט, אפשר *מודגש*.`
      : `You answer a question from a member of the Klil Industries delegation (aluminium window, door and facade systems) at ${ev?.data?.name || "the fair"}, using ONLY the notes and files given here. Short, clear English, plain hyphens only. After each claim give its source in brackets: (author, date and time) or (file: name). If the notes do not answer the question, say plainly there is nothing on it in the notes - never guess. Point out contradictions between notes. Keep numbers, prices and times exactly as written. Plain text; *bold* allowed.`;
    const qask = `Question: ${question}\n${bgL ? "\n" + bgL + "\n" : ""}\nNotes (oldest first, each with author and time):\n${lines}${fileLines.length ? `\n\nAttached files:\n${fileLines.join("\n")}` : ""}`;
    const ask = `${scope === "day" ? "Summary of the day " + title : scope === "mine" ? "Summary of my notes" : "Summary for " + title}\n\nNotes (oldest first):\n${lines}${fileLines.length ? `\n\nAttached files (background material added to the notes; use what is relevant, say which file a point comes from):\n${fileLines.join("\n")}` : ""}`;

    const r = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "x-api-key": KEY, "anthropic-version": "2023-06-01", "content-type": "application/json" },
      body: JSON.stringify({ model: MODEL, max_tokens: 1500, system: question ? qsys : sys, messages: [{ role: "user", content: [...docBlocks, { type: "text", text: question ? qask : ask }] }] }),
    });
    const j = await r.json();
    if (!r.ok) return json({ error: "ai", detail: String(j?.error?.message || r.status).slice(0, 200) }, 502);
    const text = (j.content || []).filter((c: any) => c.type === "text").map((c: any) => c.text).join("\n").trim();
    await sb.from("kx_settings").upsert({ key: ck, value: String(used + 1), updated_at: new Date().toISOString() });
    return json({ text, count: list.length, files: fileRows.length, left: DAILY_LIMIT - used - 1 });
  } catch (e) {
    return json({ error: String((e as Error).message || e) }, 500);
  }
});
