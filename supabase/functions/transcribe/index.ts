// Klil Exhibitions - voice note transcription.
// POST multipart/form-data {file} with the member's own Bearer token -> {text, lang}.
// Uses ElevenLabs Scribe v2. Needs secret ELEVENLABS_API_KEY (entered by Roy in Supabase -> Edge Functions -> Secrets).
// Audio is not stored anywhere: it goes to ElevenLabs and only the text comes back.
import { createClient } from "npm:@supabase/supabase-js@2.45.4";

const SB_URL = Deno.env.get("SUPABASE_URL")!;
const SB_SERVICE = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || (() => { try { const j = JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS") || "{}"); return j.default || Object.values(j)[0] || ""; } catch { return ""; } })();
const KEY = Deno.env.get("ELEVENLABS_API_KEY") ?? "";
const MODEL = Deno.env.get("STT_MODEL") || "scribe_v2";
const DAILY_LIMIT = 40;              // recordings per person per day
const MAX_BYTES = 8 * 1024 * 1024;   // ~3 min at the app's bitrate is well under 2 MB
const sb = createClient(SB_URL, SB_SERVICE, { auth: { persistSession: false } });
const CORS = { "access-control-allow-origin": "*", "access-control-allow-headers": "authorization, content-type, apikey, x-client-info", "access-control-allow-methods": "POST, OPTIONS" };
const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json", ...CORS } });

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  try {
    if (!KEY) return json({ error: "not_configured" }, 503);
    const jwt = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
    const { data: ud } = await sb.auth.getUser(jwt);
    const user = ud?.user; const email = String(user?.email || "").toLowerCase();
    if (!user || !email) return json({ error: "login" }, 401);
    const { data: mem } = await sb.from("members").select("email").ilike("email", email).maybeSingle();
    if (!mem) return json({ error: "not_member" }, 403);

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
