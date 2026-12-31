// Klil Exhibitions - voice note transcription.
// POST multipart/form-data {file} with the member's own Bearer token -> {text, lang}.
// Uses ElevenLabs Scribe v2. Needs secret ELEVENLABS_API_KEY (entered by Roy in Supabase -> Edge Functions -> Secrets).
// Audio is not stored anywhere: it goes to ElevenLabs and only the text comes back.
// Also: POST JSON {action:"rewrite", mode:"tidy"|"he"|"en", text} -> {text} - tidies or translates a note with Claude (secret ANTHROPIC_API_KEY).
import { createClient } from "npm:@supabase/supabase-js@2.45.4";

const SB_URL = Deno.env.get("SUPABASE_URL")!;
const SB_SERVICE = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || (() => { try { const j = JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS") || "{}"); return j.default || Object.values(j)[0] || ""; } catch { return ""; } })();
const KEY = Deno.env.get("ELEVENLABS_API_KEY") ?? "";
const AKEY = Deno.env.get("ANTHROPIC_API_KEY") ?? "";
const AMODEL = Deno.env.get("SUMMARY_MODEL") || "claude-sonnet-5";
const RW_LIMIT = 80;
const MODEL = Deno.env.get("STT_MODEL") || "scribe_v2";
const DAILY_LIMIT = 40;              // recordings per person per day
const MAX_BYTES = 8 * 1024 * 1024;   // ~3 min at the app's bitrate is well under 2 MB
const sb = createClient(SB_URL, SB_SERVICE, { auth: { persistSession: false } });
const CORS = { "access-control-allow-origin": "*", "access-control-allow-headers": "authorization, content-type, apikey, x-client-info", "access-control-allow-methods": "POST, OPTIONS" };
const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json", ...CORS } });

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  try {
    const jwt = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
    const { data: ud } = await sb.auth.getUser(jwt);
    const user = ud?.user; const email = String(user?.email || "").toLowerCase();
    if (!user || !email) return json({ error: "login" }, 401);
    const { data: mem } = await sb.from("members").select("email").ilike("email", email).maybeSingle();
    if (!mem) return json({ error: "not_member" }, 403);

    if ((req.headers.get("content-type") || "").includes("application/json")) return await rewrite(req, user.id);
    if (!KEY) return json({ error: "not_configured" }, 503);
    const form = await req.formData().catch(() => null);
    const file = form?.get("file");
    if (!(file instanceof File) || !file.size) return json({ error: "no_audio" }, 400);
    if (file.size > MAX_BYTES) return json({ error: "too_big" }, 413);

    const today = new Date().toISOString().slice(0, 10); const ck = `sttcount:${user.id}:${today}`;
    const { data: cnt } = await sb.from("kx_settings").select("value").eq("key", ck).maybeSingle();
    const used = Number(cnt?.value || 0);
    if (used >= DAILY_LIMIT) return json({ error: "limit", limit: DAILY_LIMIT }, 429);

    const fd = new FormData();
    fd.append("model_id", MODEL);
    fd.append("file", file, file.name || "note.m4a");
    fd.append("tag_audio_events", "false");
    fd.append("diarize", "false");
    if (MODEL === "scribe_v2") fd.append("no_verbatim", "true");
    const r = await fetch("https://api.elevenlabs.io/v1/speech-to-text", { method: "POST", headers: { "xi-api-key": KEY }, body: fd });
    const out = await r.json().catch(() => ({}));
    if (!r.ok) return json({ error: "stt", status: r.status, detail: String(out?.detail?.message || out?.detail?.status || out?.detail || "").slice(0, 200) }, 502);

    await sb.from("kx_settings").upsert({ key: ck, value: String(used + 1), updated_at: new Date().toISOString() });
    return json({ text: String(out.text || "").trim(), lang: out.language_code || "" });
  } catch (e) {
    return json({ error: "server", detail: String((e as Error).message || e).slice(0, 200) }, 500);
  }
});

const RW_SYS: Record<string, string> = {
  tidy: "You tidy up a note written or dictated at a trade fair by a team member of Klil Industries (Israeli aluminium window, door and curtain-wall systems maker). Fix obvious speech-to-text errors, remove filler and repetition, and organise it into short clear lines or bullets (who / what / numbers / follow-ups). Keep EVERY fact, number, name, price, date and commitment exactly. Add nothing that is not in the note. Keep the note's main language; if it mixes Hebrew and English, write it in Hebrew. Company, person and product names and model codes stay as written. Hebrew aluminium terms: אקסטרוזיה (never מיצוק), טבעים for extrusion dies (never תבניות). Use hyphens, never long dashes. Reply with the note text only.",
  he: "Translate this trade-fair note into natural professional Hebrew, all of it, including any English parts. Keep company, person and product names, model codes and numbers as written (Latin letters). Hebrew aluminium terms: אקסטרוזיה (never מיצוק), טבעים for extrusion dies (never תבניות). Keep every fact; add nothing; keep the structure. Use hyphens, never long dashes. Reply with the translated note only.",
  en: "Translate this trade-fair note into clear, natural English, all of it, including any Hebrew parts. Keep names, model codes and numbers exactly. Keep every fact; add nothing; keep the structure. Use hyphens, never long dashes. Reply with the translated note only.",
};
async function rewrite(req: Request, uid: string) {
  if (!AKEY) return json({ error: "not_configured" }, 503);
  const b = await req.json().catch(() => ({}));
  const mode = ["tidy", "he", "en"].includes(b.mode) ? b.mode : "";
  const text = String(b.text || "").trim().slice(0, 8000);
  if (b.action !== "rewrite" || !mode || !text) return json({ error: "bad_request" }, 400);
  const today = new Date().toISOString().slice(0, 10); const ck = `rwcount:${uid}:${today}`;
  const { data: cnt } = await sb.from("kx_settings").select("value").eq("key", ck).maybeSingle();
  const used = Number(cnt?.value || 0);
  if (used >= RW_LIMIT) return json({ error: "limit", limit: RW_LIMIT }, 429);
  const r = await fetch("https://api.anthropic.com/v1/messages", { method: "POST", headers: { "x-api-key": AKEY, "anthropic-version": "2023-06-01", "content-type": "application/json" }, body: JSON.stringify({ model: AMODEL, max_tokens: 3000, system: RW_SYS[mode], messages: [{ role: "user", content: "<note>\n" + text + "\n</note>" }] }) });
  const out = await r.json().catch(() => ({}));
  if (!r.ok) return json({ error: "ai", status: r.status, detail: String(out?.error?.message || "").slice(0, 200) }, 502);
  const res = String((out.content || []).filter((c: any) => c.type === "text").map((c: any) => c.text).join("\n") || "").replace(/^<note>\s*|\s*<\/note>$/g, "").trim();
  if (!res) return json({ error: "empty" }, 502);
  await sb.from("kx_settings").upsert({ key: ck, value: String(used + 1), updated_at: new Date().toISOString() });
  return json({ text: res });
}
