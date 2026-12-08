import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "content-type, x-editor-code, authorization, apikey",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
  auth: { persistSession: false },
});
const MODEL = "claude-sonnet-5";
const BUCKET = "rcm";

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { ...CORS, "Content-Type": "application/json" } });
}

// Long AI steps: keep the connection alive with whitespace, then send the JSON on the last line.
function streamed(work: () => Promise<unknown>) {
  const enc = new TextEncoder();
  const body = new ReadableStream({
    async start(ctrl) {
      const beat = setInterval(() => ctrl.enqueue(enc.encode(" ")), 5000);
      try {
        const out = await work();
        ctrl.enqueue(enc.encode("\n" + JSON.stringify({ ok: true, data: out })));
      } catch (e) {
        ctrl.enqueue(enc.encode("\n" + JSON.stringify({ ok: false, error: String((e as Error)?.message || e) })));
      } finally {
        clearInterval(beat);
        ctrl.close();
      }
    },
  });
  return new Response(body, { headers: { ...CORS, "Content-Type": "text/plain; charset=utf-8" } });
}

// Passcodes: the Balita editor (full access), the Secretariat (meetings and sign-ups only) and an optional
// Balita staff passcode (uploading and publishing the Balita only), which the editor sets on the editor page.
let codes: Record<string, string> | null = null;
let codesAt = 0;
async function roleFor(code: string | null): Promise<"editor" | "secretariat" | "balita" | null> {
  if (!codes || Date.now() - codesAt > 60000) {
    const { data } = await db.from("rcm_settings").select("key,value").in("key", ["editor_code", "secretariat_code", "librarian_code", "balita_code"]);
    codes = Object.fromEntries((data || []).map((r: { key: string; value: string }) => [r.key, r.value]));
    codesAt = Date.now();
  }
  if (!code) return null;
  if (code === codes.editor_code) return "editor";
  if (code === codes.secretariat_code) return "secretariat";
  if (codes.balita_code && code === codes.balita_code) return "balita";
  return null;
}
const BALITA_ACTIONS = new Set(["login", "issues", "start", "delete-issue", "check-issue", "sign", "plan", "clean-part", "save-draft", "finish", "get", "save-article", "publish", "unpublish", "heyzine"]);

function manilaToday() {
  return new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
}
const clean = (v: unknown, max: number) => (typeof v === "string" ? v.replace(/\s+/g, " ").trim().slice(0, max) : "");

const MEETING_FIELDS = ["label", "topic", "speaker", "speaker_title", "speaker_bio", "time_text", "registration_text", "venue", "notes", "poster_path", "status", "rsvp_open", "invite_only"];

// Members-and-invited-guests-only meetings: the venue is kept off the public website (and out of the public database
// table) in rcm_meeting_private. The Secretariat still sees and edits it as the meeting's venue.
// deno-lint-ignore no-explicit-any
async function syncPrivateVenue(m: any) {
  if (!m) return m;
  if (m.invite_only) {
    if (m.venue) {
      await db.from("rcm_meeting_private").upsert({ meeting_id: m.id, venue: m.venue, updated_at: new Date().toISOString() });
      await db.from("rcm_meetings").update({ venue: null }).eq("id", m.id);
      return m;
    }
    const { data: pv } = await db.from("rcm_meeting_private").select("venue").eq("meeting_id", m.id).maybeSingle();
    return { ...m, venue: pv?.venue || null };
  }
  const { data: pv } = await db.from("rcm_meeting_private").select("venue").eq("meeting_id", m.id).maybeSingle();
  if (pv) {
    const venue = m.venue || pv.venue || null;
    if (venue !== m.venue) await db.from("rcm_meetings").update({ venue }).eq("id", m.id);
    await db.from("rcm_meeting_private").delete().eq("meeting_id", m.id);
    return { ...m, venue };
  }
  return m;
}

const PARSE_SYSTEM = `You read an announcement for a weekly meeting of the Rotary Club of Manila (usually a Viber message, sometimes text from a poster) and pull out the details for the Club's website. Copy wording from the announcement; never invent details. Reply with JSON only.`;
const PARSE_TASK = `Return exactly this JSON shape (use null when the announcement does not say):
{"meeting_date":"YYYY-MM-DD","label":"e.g. 12th Weekly Membership Meeting","topic":"talk title","speaker":"speaker's full name with honorific as written","speaker_title":"speaker's position","speaker_bio":"short paragraph about the speaker taken from the announcement, plus any career milestones as lines starting with • ","time_text":"meeting time, e.g. 12:30 PM–2:00 PM","registration_text":"registration or lunch time if given","venue":"room and hotel","notes":"anything else members need to know that week (elections, special events, dress code, Zoom), in one or two plain sentences"}
Do not include the list of people attending.`;

// Hidden leftover text from old layout templates (e.g. "3 2 | M I X E D • O C T O B E R 2 0 1 9") that the PDF carries
// but print never shows. It made the AI think issues were from 2019, so it is removed before any AI step or search.
const MONTHS = "JANUARY|FEBRUARY|MARCH|APRIL|MAY|JUNE|JULY|AUGUST|SEPTEMBER|OCTOBER|NOVEMBER|DECEMBER";
const spaced = (w: string) => w.split("").join("\\s*");
const TEMPLATE_JUNK = new RegExp(
  "(?:\\d\\s*){1,3}\\|\\s*" + spaced("MIXED") + "\\s*[•·]?\\s*(?:" + MONTHS.split("|").map(spaced).join("|") + ")\\s*(?:\\d\\s*){4}",
  "gi",
);
function scrubPageText(t: string) {
  return String(t || "").replace(TEMPLATE_JUNK, " ").replace(/[ \t]{2,}/g, " ");
}

// Newspaper columns reprinted in "In the News": one member's column is often printed as a clipping (a picture, so its page
// has only a label like "...Panganiban's Column in Philippine Daily Inquirer"), and the next column follows as text on the
// next pages. The AI planner keeps merging the two, so the code splits them: a short labelled page at the start of a
// longer article becomes its own article, and the pages after it become a second article whose title and byline the
// clean-up step reads from the text.
const PAPERS = /column|inquirer|philippine star|philstar|manila bulletin|manila times|businessworld|business world|daily tribune|manila standard|business mirror/i;
function bodyLen(t: string) {
  return scrubPageText(t).replace(/IN THE NEWS/gi, "").replace(/Rotary Club of Manila\s*\d*/gi, "").replace(/\d*\s*Balita\s*-\s*[A-Za-z]+ \d{1,2}, \d{4}/g, "").replace(/\s+/g, " ").trim().length;
}
const isClip = (t: string) => bodyLen(t) < 500 && PAPERS.test(t);
// deno-lint-ignore no-explicit-any
function splitClippings(plan: any, pages: { n: number; text: string }[]) {
  if (!plan || !Array.isArray(plan.articles)) return plan;
  const byN = new Map(pages.map((p) => [Number(p.n), p.text || ""]));
  // deno-lint-ignore no-explicit-any
  const out: any[] = [];
  for (const a of plan.articles) {
    let from = Number(a.from);
    const to = Number(a.to);
    const pr = String(a.printed || "").match(/(\d+)\D+(\d+)/);
    let p1 = pr ? Number(pr[1]) : null;
    let first = true;
    // Peel off every clipping page at the start, not just the first: an issue can carry two clippings in a row
    // (e.g. two Panganiban columns) before the text column (e.g. Romualdez). Every piece that is split off is titled
    // "In the News" with no byline, so the clean-up step reads the real headline and author from that piece itself
    // (from the clipping image, or from the text) instead of inheriting the planner's title for the merged block.
    while (to > from) {
      const page = byN.get(from) || "";
      if (!isClip(page)) break;
      let rest = 0;
      for (let n = from + 1; n <= to; n++) rest += bodyLen(byN.get(n) || "");
      if (rest < 1200 && !isClip(byN.get(from + 1) || "")) break;
      out.push({ ...a, title: "In the News", byline: null, from, to: from, printed: p1 ? `pp. ${p1}\u2013${p1 + 1}` : null, lead: false });
      from += 1; if (p1) p1 += 2; first = false;
    }
    // A clipping page stuck on the END of a text column is its own article too.
    let end = to;
    const tail: number[] = [];
    const last = byN.get(to) || "";
    if (to > from && /in the news/i.test(last) && isClip(last) && bodyLen(byN.get(to - 1) || "") >= 500) { tail.push(to); end = to - 1; }
    if (first && !tail.length) { out.push(a); continue; }
    out.push({ ...a, ...(first ? {} : { title: "In the News", byline: null, lead: false }), from, to: end, ...(first ? {} : { printed: p1 && pr ? `pp. ${p1}\u2013${pr[2]}` : null }) });
    for (const n of tail) out.push({ ...a, title: "In the News", byline: null, from: n, to: n, printed: null, lead: false });
  }
  return { ...plan, articles: out };
}

function slugify(s: string) {
  return s.toLowerCase().normalize("NFKD").replace(/[\u0300-\u036f]/g, "")
    .replace(/[“”"’']/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 80) || "article";
}

function extractJson(text: string) {
  const s = text.indexOf("{"), e = text.lastIndexOf("}");
  if (s < 0 || e < s) throw new Error("The AI reply had no JSON.");
  return JSON.parse(text.slice(s, e + 1));
}

async function claude(content: unknown, system: string, maxTokens: number) {
  const key = Deno.env.get("ANTHROPIC_API_KEY");
  if (!key) throw new Error("The Anthropic API key is not set yet (Supabase → Edge Functions → Secrets → ANTHROPIC_API_KEY).");
  let last = "";
  for (let attempt = 0; attempt < 3; attempt++) {
    const r = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "x-api-key": key, "anthropic-version": "2023-06-01", "content-type": "application/json" },
      body: JSON.stringify({ model: MODEL, max_tokens: maxTokens, system, messages: [{ role: "user", content }] }),
    });
    if (r.ok) {
      const j = await r.json();
      if (j.stop_reason === "max_tokens") throw new Error("The AI's answer was cut off because this part was too long.");
      return (j.content || []).filter((b: { type: string }) => b.type === "text").map((b: { text: string }) => b.text).join("");
    }
    last = `${r.status} ${await r.text()}`;
    if (![429, 500, 502, 503, 529].includes(r.status)) break;
    await new Promise((res) => setTimeout(res, 3000 * (attempt + 1)));
  }
  throw new Error("The AI service returned an error: " + last.slice(0, 300));
}

const PLAN_SYSTEM = `You read the weekly Balita, the newsletter of the Rotary Club of Manila, from raw PDF text, one PDF page at a time (a PDF page is usually a two-page printed spread; printed page numbers appear in running footers like "Rotary Club of Manila 63 62 Balita - September 17, 2026").
Your job is to list the issue's articles so each can become its own web page. Reply with JSON only, no commentary.`;

const PLAN_TASK = `Return exactly this JSON shape:
{"issue":{"issue_no":number|null,"date":"YYYY-MM-DD"|null,"meeting":"e.g. 11th Weekly Membership Meeting"|null,"guest":"guest speaker name and title"|null,"summary":"one sentence naming the main stories, factual, no hype"},
 "articles":[{"title":"headline as printed","kicker":"one of: Editorial, Guest speaker, Weekly meeting, Service, Feature, Club administration, In Focus, Foundation, District, Fellowship, In the news, Awards, Club news","byline":"as printed or null","from":first PDF page number,"to":last PDF page number,"printed":"printed page range like pp. 62–81, or null","lead":true only for the single strongest story to feature}],
 "skipped":[{"from":n,"to":n,"reason":"advertisement | meeting program | attendance or dues list | roster | cover | contents | blank"}]}
Rules: articles are continuous prose stories, editorials, profiles, speaker introductions, reports and announcements with real text. Photo-only pages that belong to an article go inside that article's page range. Do not invent titles: use the printed headline. Keep articles in reading order. Every PDF page belongs to exactly one article or one skipped range. Keep the JSON compact: merge neighbouring skipped pages into one range.
Start a new article at every new printed headline or column label, even when two stories share a section label such as "In the News". Never merge stories with different authors or headlines into one article. A page whose story is printed as a picture (for example a newspaper column reprinted as a clipping, so the page has a heading or label but little or no body text) is still its own article: use the printed heading as its title. In the "In the News" section each column is its own article, and each clipping page is one column: two clipping pages in a row (for example two Panganiban columns) are two articles, and the text column after them (for example Romualdez) is another.`;

const CLEAN_SYSTEM = `You turn one article from the weekly Balita (newsletter of the Rotary Club of Manila) into clean web text. The input is raw text pulled from PDF pages, so it contains running headers and footers, page numbers, repeated decorative titles, captions mixed into the body, words broken across lines, and drop caps split from their word (e.g. "T" on its own and "HE Rotary Club..." which is "THE Rotary Club..." → write "The Rotary Club...").
Keep the author's wording exactly. Fix only extraction damage: rejoin hyphenated or broken words and drop caps, restore paragraph breaks, remove headers, footers, page numbers and repeated titles, and move photo captions out of the body. Never add facts, never summarize the body, never rewrite sentences. Reply with JSON only.`;

const CLEAN_TASK = `Return exactly this JSON shape:
{"title":"headline as printed","dek":"the printed standfirst/subheading if there is one; otherwise one factual sentence (max 25 words) using only facts from the text","byline":"as printed or null","kicker":"keep the given kicker unless clearly wrong",
 "body":[{"t":"p"|"h"|"q","text":"..."}],
 "photos":[{"id":"photo id","caption":"the caption printed for this photo, or empty string"}],
 "lead_photo":"photo id or null",
 "flag":null or "a short note to the editor in plain words (at most two sentences) about something they should fix before publishing"}
"h" = a printed subheading, "q" = a printed pull quote. Photos: include only real photographs that belong to this article, in reading order; leave out logos, headline art, cover images, advertisements and graphics that are mostly text. Exception: if the story itself is printed as a picture (a reprinted newspaper clipping), include that picture as the lead photo with an empty caption, and leave the body empty rather than flagging it; if you can read the clipping's own headline and author, use them for title and byline. When the given title is just a section label such as "In the News", take the title and byline from the article itself: its printed headline (it may be a small picture of the headline, which you can read from the images) and the author named in or around the text. Match each printed caption to the photo it describes using what you can see in the images; use an empty caption rather than guessing. lead_photo is the best wide photo for the top of the web page.
Flag only real problems the editor must act on: text that is cut off or out of order, or a name, date or title that looks wrong. The editor is not technical: write the way a colleague would ("The photo of a man in a tuxedo on printed page 6 has no caption. Is this the author?"). Never mention photo ids, JSON or the PDF. Do not flag empty captions on group or crowd photos, typos you cannot confirm, or anything that is fine as printed. Never flag dates, page numbers or titles found only in running page headers or footers: the layout file carries hidden leftover text from old templates there (such as "32 | MIXED • OCTOBER 2019") that does not show in print. Also ignore any year such as 2019 that appears inside letter-spaced template text; judge dates only from the dated running footers ("Balita - October 22, 2026") and the article itself. When in doubt, use null.`;

const CONT_TASK = `This is a continuation of an article whose beginning was already processed. Return exactly this JSON shape:
{"body":[{"t":"p"|"h"|"q","text":"..."}],
 "photos":[{"id":"photo id","caption":"the caption printed for this photo, or empty string"}],
 "flag":null or "a short note to the editor in plain words (at most two sentences) about something they should fix before publishing"}
If the first paragraph continues a sentence cut off at the end of the previous part, start with the continuing words as they appear. Same rules for photos as before: only real photographs that belong to this article, in reading order.
Flag only real problems the editor must act on: text that is cut off or out of order, or a name, date or title that looks wrong. The editor is not technical: write the way a colleague would ("The photo of a man in a tuxedo on printed page 6 has no caption. Is this the author?"). Never mention photo ids, JSON or the PDF. Do not flag empty captions on group or crowd photos, typos you cannot confirm, or anything that is fine as printed. Never flag dates, page numbers or titles found only in running page headers or footers: the layout file carries hidden leftover text from old templates there (such as "32 | MIXED • OCTOBER 2019") that does not show in print. Also ignore any year such as 2019 that appears inside letter-spaced template text; judge dates only from the dated running footers ("Balita - October 22, 2026") and the article itself. When in doubt, use null.`;

function mapPhotos(list: { id: string; caption: string }[], photos: { id: string; path: string; width: number; height: number }[]) {
  const byId = new Map(photos.map((p) => [p.id, p]));
  return (list || []).filter((p) => byId.has(p.id)).map((p) => {
    const src = byId.get(p.id)!;
    return { id: p.id, path: src.path, caption: p.caption || "", width: src.width, height: src.height, include: true };
  });
}

// Remove every stored file of an issue (pages, photos, cover) so a fresh upload starts clean.
async function clearIssueFiles(issueNo: number) {
  const base = `issues/${issueNo}`;
  const paths: string[] = [];
  for (const sub of ["", "/pages", "/photos"]) {
    let offset = 0;
    for (;;) {
      const { data } = await db.storage.from(BUCKET).list(base + sub, { limit: 1000, offset });
      if (!data || !data.length) break;
      for (const f of data) if (f.id) paths.push(`${base}${sub}/${f.name}`);
      if (data.length < 1000) break;
      offset += 1000;
    }
  }
  for (let i = 0; i < paths.length; i += 500) await db.storage.from(BUCKET).remove(paths.slice(i, i + 500));
  return paths.length;
}

async function uniqueSlug(issueId: string, base: string) {
  const { data } = await db.from("rcm_articles").select("slug").eq("issue_id", issueId);
  const taken = new Set((data || []).map((r: { slug: string }) => r.slug));
  let s = base, k = 2;
  while (taken.has(s)) s = `${base}-${k++}`;
  return s;
}

// ---------- donations: proof-of-payment check ----------
const PRIVATE = "rcm-private";
const PROOF_SYSTEM = `You read one screenshot of a Philippine bank or e-wallet payment confirmation (GCash, Maya, BPI, BDO, RCBC, UnionBank, etc.) for the Secretariat of the Rotary Club of Manila. Copy what the screenshot shows; never guess or fill in. Reply with JSON only.`;
const PROOF_TASK = `Return exactly this JSON shape:
{"is_payment_confirmation":true|false,"amount":number or null (amount paid, in pesos, without fees),"currency":"PHP" or other or null,"recipient":"payee or merchant name as shown, or null","reference":"reference / transaction number as shown, or null","date":"YYYY-MM-DD or null","time":"HH:MM or null","sender":"payer name or account as shown, or null","status":"success" | "pending" | "failed" | "unknown","remark":"one short sentence if anything looks odd (cropped, edited, a different amount field, not a payment), else null"}`;

function b64(buf: ArrayBuffer) {
  const bytes = new Uint8Array(buf); let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

async function checkProof(id: string) {
  const { data: d } = await db.from("rcm_donations").select("id,amount,proof_path").eq("id", id).single();
  if (!d || !d.proof_path) return;
  let ai: Record<string, unknown> = {}, status = "unreadable";
  try {
    const file = await db.storage.from(PRIVATE).download(d.proof_path);
    if (file.error || !file.data) throw new Error("Proof file not found");
    const buf = await file.data.arrayBuffer();
    const media = d.proof_path.endsWith(".png") ? "image/png" : d.proof_path.endsWith(".webp") ? "image/webp" : "image/jpeg";
    ai = extractJson(await claude([{ type: "image", source: { type: "base64", media_type: media, data: b64(buf) } }, { type: "text", text: PROOF_TASK }], PROOF_SYSTEM, 800));
    const amt = typeof ai.amount === "number" ? ai.amount : Number(String(ai.amount ?? "").replace(/[^0-9.]/g, "")) || null;
    if (!ai.is_payment_confirmation || amt == null) status = "unreadable";
    else if (ai.status === "failed") status = "failed";
    else if (Math.abs(amt - Number(d.amount)) > 0.5) status = "mismatch";
    else if (ai.recipient && !/rotary/i.test(String(ai.recipient))) status = "check_payee";
    else status = "match";
    if (ai.reference && status !== "unreadable") {
      const { data: dup } = await db.from("rcm_donations").select("id").neq("id", id).eq("ai->>reference", String(ai.reference)).limit(1);
      if (dup && dup.length) status = "duplicate";
    }
  } catch (e) { ai = { error: String((e as Error)?.message || e) }; status = "unreadable"; }
  await db.from("rcm_donations").update({ ai, check_status: status, updated_at: new Date().toISOString() }).eq("id", id);
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "Use POST" }, 405);
  let body: Record<string, any>;
  try { body = await req.json(); } catch { return json({ error: "Bad request" }, 400); }
  const action = body.action;

  // ---------- public: meeting sign-ups (no passcode) ----------
  if (action === "rsvp") {
    try {
      if (body.website) return json({ ok: true, count: 0 }); // hidden field filled in = automated spam
      const name = clean(body.name, 80);
      if (name.length < 2) return json({ error: "Please type your name." }, 400);
      const kind = body.kind === "guest" ? "guest" : "member";
      const guest_of = kind === "guest" ? clean(body.guest_of, 80) || null : null;
      const affiliation = clean(body.affiliation, 100) || null;
      const { data: m } = await db.from("rcm_meetings").select("id,meeting_date,status,rsvp_open,invite_only").eq("id", body.meeting_id).single();
      if (!m || m.status !== "published") return json({ error: "This meeting is not open for sign-ups." }, 400);
      if (!m.rsvp_open || m.meeting_date < manilaToday()) return json({ error: "Sign-ups for this meeting are closed. Please contact the Secretariat." }, 400);
      const { count: total } = await db.from("rcm_signups").select("id", { count: "exact", head: true }).eq("meeting_id", m.id);
      if ((total || 0) >= 400) return json({ error: "The list is full. Please contact the Secretariat." }, 400);
      const { count } = await db.from("rcm_signups").select("id", { count: "exact", head: true }).eq("meeting_id", m.id).eq("status", "ok");
      // Names are checked against the member roster. A sign-up that does not match is still saved, but goes to the
      // Secretariat's "To check" list instead of the list of who is coming, and is not counted on the public site.
      let status = "ok", check_reason: string | null = null;
      if (kind === "member") {
        const { data: isMember } = await db.rpc("rcm_is_member_name", { p_name: name });
        if (!isMember) { status = "check"; check_reason = "Signed up as a member, but the name is not on the member list"; }
      } else if (m.invite_only) {
        status = "check"; check_reason = "Members and invited guests only: guests need your OK";
      } else {
        const { data: hostOk } = await db.rpc("rcm_is_member_host", { p_host: guest_of || "" });
        if (!hostOk) { status = "check"; check_reason = `Host “${guest_of || ""}” is not on the member list`; }
      }
      const { data: existing } = await db.from("rcm_signups").select("id,name").eq("meeting_id", m.id).ilike("name", name.replace(/[%_\\]/g, "\\$&"));
      if (existing && existing.length) return json({ ok: true, already: true, count: count || 0 });
      const { data, error } = await db.from("rcm_signups").insert({ meeting_id: m.id, name, kind, guest_of, affiliation, source: "web", status, check_reason }).select("id,cancel_token").single();
      if (error) throw error;
      return json({ ok: true, id: data.id, token: data.cancel_token, count: (count || 0) + (status === "ok" ? 1 : 0), pending: status !== "ok" });
    } catch (e) {
      return json({ error: String((e as Error)?.message || e) }, 500);
    }
  }
  if (action === "rsvp-cancel") {
    const { error } = await db.from("rcm_signups").delete().eq("id", body.id).eq("cancel_token", body.token);
    return error ? json({ error: error.message }, 500) : json({ ok: true });
  }

  // ---------- public: tell the Club about a donation ----------
  if (action === "donate-sign") {
    const ext = body.type === "image/png" ? "png" : body.type === "image/webp" ? "webp" : "jpg";
    const path = `donations/${manilaToday().slice(0, 7)}/${crypto.randomUUID()}.${ext}`;
    const { data, error } = await db.storage.from(PRIVATE).createSignedUploadUrl(path);
    if (error) return json({ error: error.message }, 500);
    return json({ path, signedUrl: data.signedUrl });
  }
  if (action === "donate") {
    try {
      if (body.website) return json({ ok: true, ref: "THANKYOU" });
      const member_name = clean(body.member_name, 120), receipt_name = clean(body.receipt_name, 160), contact = clean(body.contact, 120);
      const amount = Math.round(Number(String(body.amount ?? "").replace(/[^0-9.]/g, "")) * 100) / 100;
      if (member_name.length < 2) return json({ error: "Please type your name." }, 400);
      if (receipt_name.length < 2) return json({ error: "Please type the name to put on the official receipt." }, 400);
      if (!(amount > 0) || amount > 50000000) return json({ error: "Please type the amount you gave, in pesos." }, 400);
      if (contact.length < 5) return json({ error: "Please give a mobile number or email so the Secretariat can send your receipt." }, 400);
      const proof_path = String(body.proof_path || "");
      if (!/^donations\/\d{4}-\d{2}\/[0-9a-f-]{36}\.(jpg|png|webp)$/.test(proof_path)) return json({ error: "Please attach the screenshot of your payment." }, 400);
      let campaign_id = null, campaign_title = null;
      if (body.campaign_id) {
        const { data: c } = await db.from("rcm_campaigns").select("id,title").eq("id", body.campaign_id).eq("active", true).maybeSingle();
        if (c) { campaign_id = c.id; campaign_title = c.title; }
      }
      const { data, error } = await db.from("rcm_donations").insert({ member_name, receipt_name, amount, contact, notes: clean(body.notes, 500) || null, proof_path, campaign_id, campaign_title }).select("id").single();
      if (error) throw error;
      // Read the screenshot after answering, so the donor is not kept waiting.
      // @ts-ignore EdgeRuntime is provided by Supabase
      EdgeRuntime.waitUntil(checkProof(data.id));
      return json({ ok: true, ref: data.id.slice(0, 8).toUpperCase() });
    } catch (e) {
      return json({ error: String((e as Error)?.message || e) }, 500);
    }
  }

  const role = await roleFor(req.headers.get("x-editor-code"));
  if (!role) return json({ error: "Wrong passcode." }, 401);
  const isMeetingAction = action === "login" || String(action).startsWith("m-");
  if (role === "secretariat" && !isMeetingAction) return json({ error: "This passcode is for the Secretariat page only." }, 403);
  if (role === "balita" && !BALITA_ACTIONS.has(String(action))) return json({ error: "This passcode is for uploading the Balita only." }, 403);

  try {
    if (action === "login") {
      if (body.need === "meetings" && role === "balita") return json({ error: "This passcode is for the Balita editor. Use /admin instead." }, 401);
      if (body.need !== "meetings" && role === "secretariat") return json({ error: "This passcode is for the Secretariat page. Use /secretariat instead." }, 401);
      return json({ ok: true, role });
    }

    // ---------- Balita staff passcode: only the editor sets or removes it; it is never sent back ----------
    if (action === "staff-code-status" || action === "staff-code-set" || action === "staff-code-clear") {
      if (role !== "editor") return json({ error: "Only the editor can manage staff passcodes." }, 403);
      if (action === "staff-code-set") {
        const pc = typeof body.passcode === "string" ? body.passcode.trim() : "";
        if (pc.length < 8) return json({ error: "Use at least 8 characters." }, 400);
        if ([codes?.editor_code, codes?.secretariat_code, codes?.librarian_code].includes(pc)) return json({ error: "Choose a passcode different from the other logins." }, 400);
        const { error } = await db.from("rcm_settings").upsert([{ key: "balita_code", value: pc }, { key: "balita_code_at", value: new Date().toISOString() }], { onConflict: "key" });
        if (error) throw error;
        codes = null;
      }
      if (action === "staff-code-clear") {
        const { error } = await db.from("rcm_settings").upsert([{ key: "balita_code", value: "" }, { key: "balita_code_at", value: new Date().toISOString() }], { onConflict: "key" });
        if (error) throw error;
        codes = null;
      }
      const { data } = await db.from("rcm_settings").select("key,value").in("key", ["balita_code", "balita_code_at"]);
      const m = Object.fromEntries((data || []).map((r: { key: string; value: string }) => [r.key, r.value]));
      return json({ ok: true, set: !!m.balita_code, at: m.balita_code_at || null });
    }

    // ---------- Secretariat: meetings and sign-ups ----------
    if (action === "m-list") {
      const { data, error } = await db.from("rcm_meetings").select("id,meeting_date,label,topic,speaker,status,rsvp_open,rcm_signups(count)").order("meeting_date", { ascending: false }).limit(30);
      if (error) throw error;
      const last = (data || [])[0];
      return json({ today: manilaToday(), meetings: (data || []).map((m: any) => ({ ...m, signups: m.rcm_signups?.[0]?.count ?? 0, rcm_signups: undefined })), last_venue: last ? (await db.from("rcm_meetings").select("venue,time_text,registration_text").eq("id", last.id).single()).data : null });
    }
    if (action === "m-get") {
      const { data: row, error } = await db.from("rcm_meetings").select("*").eq("id", body.id).single();
      if (error) throw error;
      const meeting = await syncPrivateVenue(row);
      const { data: signups } = await db.from("rcm_signups").select("id,name,kind,guest_of,affiliation,source,created_at,status,check_reason").eq("meeting_id", body.id).order("created_at");
      return json({ meeting, signups: signups || [] });
    }
    if (action === "m-save") {
      const f = body.fields || {};
      const row: Record<string, unknown> = { updated_at: new Date().toISOString() };
      for (const k of MEETING_FIELDS) if (k in f) row[k] = typeof f[k] === "string" ? (f[k].trim() || null) : f[k];
      if (row.status && !["draft", "published"].includes(row.status as string)) delete row.status;
      let q;
      if (body.id) q = db.from("rcm_meetings").update({ ...row, ...(f.meeting_date ? { meeting_date: f.meeting_date } : {}) }).eq("id", body.id);
      else {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(f.meeting_date || "")) return json({ error: "Choose the meeting date." }, 400);
        q = db.from("rcm_meetings").insert({ ...row, meeting_date: f.meeting_date });
      }
      const { data, error } = await q.select("*").single();
      if (error) {
        if (String(error.message).includes("duplicate")) return json({ error: "There is already a meeting on that date. Open it from the list instead." }, 400);
        throw error;
      }
      return json({ meeting: await syncPrivateVenue(data) });
    }
    if (action === "m-delete") {
      const { error } = await db.from("rcm_meetings").delete().eq("id", body.id);
      if (error) throw error;
      return json({ ok: true });
    }
    if (action === "m-poster-sign") {
      const date = String(body.meeting_date || "").replace(/[^0-9-]/g, "");
      if (!date) return json({ error: "Save the meeting date first." }, 400);
      const path = `meetings/${date}/poster-${Date.now()}.jpg`;
      const { data, error } = await db.storage.from(BUCKET).createSignedUploadUrl(path, { upsert: true });
      if (error) throw error;
      return json({ path, signedUrl: data.signedUrl });
    }
    if (action === "m-add-names") {
      const lines: string[] = String(body.text || "").split(/\r?\n/).map((l) => l.replace(/^\s*\d+\s*[.)\-]\s*/, "").replace(/\s+/g, " ").trim()).filter((l) => l.length >= 2).slice(0, 300);
      if (!lines.length) return json({ error: "Paste at least one name." }, 400);
      const { data: have } = await db.from("rcm_signups").select("name").eq("meeting_id", body.meeting_id);
      const seen = new Set((have || []).map((r: { name: string }) => r.name.toLowerCase()));
      const t0 = Date.now();
      const rows = lines.filter((l) => { const k = l.toLowerCase(); if (seen.has(k)) return false; seen.add(k); return true; }).map((l, i) => ({
        meeting_id: body.meeting_id, name: l.slice(0, 120), kind: /guest of|^spouse\b/i.test(l) ? "guest" : "member", source: "secretariat",
        created_at: new Date(t0 + i).toISOString(),
      }));
      if (rows.length) { const { error } = await db.from("rcm_signups").insert(rows); if (error) throw error; }
      return json({ added: rows.length, skipped: lines.length - rows.length });
    }
    if (action === "m-confirm-signup") {
      const { error } = await db.from("rcm_signups").update({ status: "ok", check_reason: null }).eq("id", body.id);
      if (error) throw error;
      return json({ ok: true });
    }
    if (action === "m-remove-signup") {
      const { error } = await db.from("rcm_signups").delete().eq("id", body.id);
      if (error) throw error;
      return json({ ok: true });
    }
    // ---------- Secretariat: donations and initiatives ----------
    if (action === "m-don-list") {
      const { data, error } = await db.from("rcm_donations").select("id,created_at,campaign_id,campaign_title,member_name,receipt_name,amount,contact,notes,check_status,status,secretariat_note,verified_at,ai").order("created_at", { ascending: false }).limit(500);
      if (error) throw error;
      return json({ donations: data || [] });
    }
    if (action === "m-don-proof") {
      const { data: d } = await db.from("rcm_donations").select("proof_path").eq("id", body.id).single();
      if (!d?.proof_path) return json({ error: "No screenshot attached." }, 404);
      const { data, error } = await db.storage.from(PRIVATE).createSignedUrl(d.proof_path, 600);
      if (error) throw error;
      return json({ url: data.signedUrl });
    }
    if (action === "m-don-update") {
      const upd: Record<string, unknown> = { updated_at: new Date().toISOString() };
      if (["new", "verified", "receipt_sent", "rejected"].includes(body.status)) { upd.status = body.status; if (body.status === "verified") upd.verified_at = new Date().toISOString(); }
      if ("secretariat_note" in body) upd.secretariat_note = clean(body.secretariat_note, 500) || null;
      for (const k of ["member_name", "receipt_name"]) if (k in body) upd[k] = clean(body[k], 160);
      if ("amount" in body) { const a = Number(body.amount); if (a > 0) upd.amount = a; }
      const { data, error } = await db.from("rcm_donations").update(upd).eq("id", body.id).select("id,status,secretariat_note,verified_at,amount,member_name,receipt_name").single();
      if (error) throw error;
      return json({ donation: data });
    }
    if (action === "m-don-recheck") {
      await checkProof(body.id);
      const { data } = await db.from("rcm_donations").select("id,check_status,ai").eq("id", body.id).single();
      return json({ donation: data });
    }
    if (action === "m-camp-list") {
      const { data, error } = await db.from("rcm_campaigns").select("*").order("sort").order("created_at");
      if (error) throw error;
      return json({ campaigns: data || [] });
    }
    if (action === "m-camp-save") {
      const f = body.fields || {};
      const row: Record<string, unknown> = { updated_at: new Date().toISOString() };
      for (const k of ["title", "blurb", "body", "image_path"]) if (k in f) row[k] = typeof f[k] === "string" ? (f[k].trim() || null) : f[k];
      if ("active" in f) row.active = !!f.active;
      if ("sort" in f) row.sort = Number(f.sort) || 0;
      if ("goal" in f) row.goal = f.goal === "" || f.goal == null ? null : Number(f.goal) || null;
      if (!body.id && !row.title) return json({ error: "Give the initiative a name." }, 400);
      const q = body.id ? db.from("rcm_campaigns").update(row).eq("id", body.id)
        : db.from("rcm_campaigns").insert({ ...row, slug: slugify(String(row.title)) + "-" + Date.now().toString(36).slice(-4) });
      const { data, error } = await q.select("*").single();
      if (error) throw error;
      return json({ campaign: data });
    }
    if (action === "m-camp-delete") {
      const { error } = await db.from("rcm_campaigns").delete().eq("id", body.id);
      if (error) throw error;
      return json({ ok: true });
    }
    if (action === "m-camp-image-sign") {
      const path = `campaigns/${Date.now().toString(36)}.jpg`;
      const { data, error } = await db.storage.from(BUCKET).createSignedUploadUrl(path, { upsert: true });
      if (error) throw error;
      return json({ path, signedUrl: data.signedUrl });
    }

    // ---------- Secretariat: member attendance (private; never shown on the public site) ----------
    if (action === "m-att-list") {
      const today = manilaToday();
      const from = /^\d{4}-\d{2}-\d{2}$/.test(body.from || "") ? body.from : `${Number(today.slice(0, 4)) - (Number(today.slice(5, 7)) < 7 ? 1 : 0)}-07-01`;
      const to = /^\d{4}-\d{2}-\d{2}$/.test(body.to || "") ? body.to : today;
      const { data, error } = await db.rpc("rcm_att_meetings_between", { p_from: from, p_to: to });
      if (error) throw error;
      const { data: first } = await db.from("rcm_att_meetings").select("meeting_date").order("meeting_date").limit(1);
      return json({ today, from, to, meetings: data || [], earliest: first?.[0]?.meeting_date || null });
    }
    if (action === "m-att-get") {
      const date = String(body.date || "");
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return json({ error: "Choose the meeting date." }, 400);
      const [{ data: meeting }, { data: marks }, { data: web }] = await Promise.all([
        db.from("rcm_att_meetings").select("*").eq("meeting_date", date).maybeSingle(),
        db.from("rcm_attendance").select("member_id").eq("meeting_date", date),
        db.from("rcm_meetings").select("id,topic,speaker,label").eq("meeting_date", date).maybeSingle(),
      ]);
      const present = (marks || []).map((r: { member_id: string }) => r.member_id);
      let q = db.from("rcm_members").select("id,full_name,nickname,ri_no,status").order("full_name").limit(1000);
      q = present.length ? q.or(`status.in.("ACTIVE","SR. ACTIVE","EXEMPTED"),id.in.(${present.join(",")})`) : q.in("status", ["ACTIVE", "SR. ACTIVE", "EXEMPTED"]);
      const { data: members, error } = await q;
      if (error) throw error;
      let signups: string[] = [];
      if (web) {
        const { data: s } = await db.from("rcm_signups").select("name,kind").eq("meeting_id", web.id).eq("status", "ok");
        signups = (s || []).filter((x: { kind: string }) => x.kind !== "guest").map((x: { name: string }) => x.name);
      }
      const suggested = meeting?.title || (web ? [web.speaker, web.topic].filter(Boolean).join(" · ") || web.label : null);
      return json({ date, meeting, suggested_title: suggested, members: members || [], present, signups });
    }
    if (action === "m-att-save") {
      const date = String(body.date || "");
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return json({ error: "Choose the meeting date." }, 400);
      if (date > manilaToday()) return json({ error: "You can only record attendance for a meeting that has happened." }, 400);
      const kind = body.kind === "none" ? "none" : "regular";
      const ids: string[] = Array.isArray(body.present) ? [...new Set(body.present.map(String))].slice(0, 600) as string[] : [];
      const { error: e1 } = await db.from("rcm_att_meetings").upsert({ meeting_date: date, title: clean(body.title, 200) || null, kind, updated_at: new Date().toISOString() }, { onConflict: "meeting_date" });
      if (e1) throw e1;
      const { data: have } = await db.from("rcm_attendance").select("member_id").eq("meeting_date", date);
      const had = new Set((have || []).map((r: { member_id: string }) => r.member_id));
      const want = new Set(kind === "none" ? [] : ids);
      const drop = [...had].filter((x) => !want.has(x));
      const add = [...want].filter((x) => !had.has(x)).map((member_id) => ({ meeting_date: date, member_id, source: "secretariat" }));
      if (drop.length) { const { error } = await db.from("rcm_attendance").delete().eq("meeting_date", date).in("member_id", drop); if (error) throw error; }
      if (add.length) { const { error } = await db.from("rcm_attendance").insert(add); if (error) throw error; }
      return json({ ok: true, present: want.size, added: add.length, removed: drop.length });
    }
    if (action === "m-att-makeups") {
      const month = String(body.month || "").slice(0, 7);
      if (!/^\d{4}-\d{2}$/.test(month)) return json({ error: "Choose the month." }, 400);
      if (Array.isArray(body.set)) {
        for (const x of body.set.slice(0, 400)) {
          const n = Math.max(0, Math.min(10, Math.round(Number(x.count) || 0)));
          if (n) { const { error } = await db.from("rcm_makeups").upsert({ member_id: x.member_id, month: month + "-01", count: n, updated_at: new Date().toISOString() }, { onConflict: "member_id,month" }); if (error) throw error; }
          else await db.from("rcm_makeups").delete().eq("member_id", x.member_id).eq("month", month + "-01");
        }
      }
      const { data, error } = await db.from("rcm_makeups").select("member_id,count").eq("month", month + "-01");
      if (error) throw error;
      return json({ month, makeups: data || [] });
    }
    if (action === "m-att-report") {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(body.from || "") || !/^\d{4}-\d{2}-\d{2}$/.test(body.to || "")) return json({ error: "Choose the dates." }, 400);
      const { data, error } = await db.rpc("rcm_att_report", { p_from: body.from, p_to: body.to });
      if (error) throw error;
      return json({ from: body.from, to: body.to, rows: data || [] });
    }
    if (action === "m-att-member-save") {
      const row: Record<string, unknown> = { updated_at: new Date().toISOString() };
      if ("full_name" in body) row.full_name = clean(body.full_name, 160);
      if ("nickname" in body) row.nickname = clean(body.nickname, 80).toUpperCase() || null;
      if ("ri_no" in body) row.ri_no = clean(body.ri_no, 20).replace(/\D/g, "") || null;
      if ("status" in body) {
        const st = String(body.status).toUpperCase();
        if (!["ACTIVE", "SR. ACTIVE", "EXEMPTED", "ON LEAVE", "RESIGNED", "TERMINATED", "DECEASED", "FORMER"].includes(st)) return json({ error: "Unknown status." }, 400);
        row.status = st;
      }
      if (!body.id && !(row.full_name as string)) return json({ error: "Type the member's full name (Surname, First name)." }, 400);
      const q = body.id ? db.from("rcm_members").update(row).eq("id", body.id) : db.from("rcm_members").insert(row);
      const { data, error } = await q.select("id,full_name,nickname,ri_no,status").single();
      if (error) {
        if (String(error.message).includes("duplicate")) return json({ error: "Another member already has that RI number." }, 400);
        throw error;
      }
      return json({ member: data });
    }
    if (action === "m-att-members") {
      const { data, error } = await db.from("rcm_members").select("id,full_name,nickname,ri_no,status").order("full_name").limit(1000);
      if (error) throw error;
      return json({ members: data || [] });
    }

    if (action === "m-parse") {
      const text = String(body.text || "").slice(0, 8000);
      if (text.trim().length < 20) return json({ error: "Paste the announcement first." }, 400);
      return streamed(async () => {
        const reply = await claude([{ type: "text", text: `${PARSE_TASK}\n\nToday is ${manilaToday()} (Manila). The announcement:\n\n${text}` }], PARSE_SYSTEM, 2000);
        return extractJson(reply);
      });
    }

    if (action === "issues") {
      const { data, error } = await db.from("rcm_issues").select("id,issue_no,issue_date,status,publish_at,cover_path,updated_at,source").order("issue_no", { ascending: false }).limit(60);
      if (error) throw error;
      return json({ issues: data });
    }

    if (action === "start") {
      const issue_no = Number(body.issue_no);
      if (!issue_no) return json({ error: "Enter the issue number." }, 400);
      const { data: existing } = await db.from("rcm_issues").select("id,issue_no,status").eq("issue_no", issue_no).maybeSingle();
      if (existing && role === "balita" && existing.status === "published" && !body.keep) return json({ error: "Issue " + issue_no + " is already live. Ask the editor before replacing it." }, 403);
      if (existing && body.keep) {
        const { data: arts } = await db.from("rcm_articles").select("id,title,page_from,page_to,checked").eq("issue_id", existing.id);
        return json({ issue: existing, kept: arts || [] });
      }
      await clearIssueFiles(issue_no);
      const row = { issue_no, issue_date: body.issue_date || null, status: "processing", page_count: body.page_count || null, source: body.source === "legacy" ? "legacy" : "upload", updated_at: new Date().toISOString() };
      const { data, error } = await db.from("rcm_issues").upsert(row, { onConflict: "issue_no" }).select("id,issue_no,status").single();
      if (error) throw error;
      await db.from("rcm_articles").delete().eq("issue_id", data.id);
      return json({ issue: data, kept: [] });
    }

    if (action === "delete-issue") {
      const { data: iss } = await db.from("rcm_issues").select("id,issue_no,status").eq("id", body.issue_id).single();
      if (!iss) return json({ error: "Issue not found." }, 404);
      if (role === "balita" && iss.status === "published") return json({ error: "Unpublish the issue first, or ask the editor to delete it." }, 403);
      const removed = await clearIssueFiles(iss.issue_no);
      const { error } = await db.from("rcm_issues").delete().eq("id", iss.id);
      if (error) throw error;
      return json({ ok: true, removed });
    }

    if (action === "check-issue") {
      const { data: existing } = await db.from("rcm_issues").select("id,issue_no,status,source,page_count").eq("issue_no", Number(body.issue_no)).maybeSingle();
      if (!existing) return json({ exists: false });
      const { count } = await db.from("rcm_articles").select("id", { count: "exact", head: true }).eq("issue_id", existing.id);
      return json({ exists: true, status: existing.status, articles: count || 0, source: existing.source, has_pages: !!existing.page_count });
    }

    if (action === "sign") {
      const issue_no = Number(body.issue_no);
      const names: string[] = (body.names || []).slice(0, 400);
      const out = [];
      for (const name of names) {
        if (!/^[a-z0-9._/-]+$/i.test(name) || name.includes("..")) continue;
        const path = `issues/${issue_no}/${name}`;
        const { data, error } = await db.storage.from(BUCKET).createSignedUploadUrl(path, { upsert: true });
        if (error) throw error;
        out.push({ name, path, token: data.token, signedUrl: data.signedUrl });
      }
      return json({ uploads: out });
    }

    if (action === "plan") {
      const pages: { n: number; text: string }[] = body.pages || [];
      const text = pages.map((p) => `=== PDF page ${p.n} ===\n${scrubPageText(p.text).slice(0, 1800)}`).join("\n\n");
      return streamed(async () => {
        const reply = await claude([{ type: "text", text: `${PLAN_TASK}\n\nThe issue text:\n\n${text}` }], PLAN_SYSTEM, 16000);
        return splitClippings(extractJson(reply), pages);
      });
    }

    if (action === "clean-part") {
      const { article, pages, photos, part, parts } = body as {
        article: { title: string; kicker: string; byline: string | null; from: number; to: number; printed: string | null };
        pages: { n: number; text: string }[];
        photos: { id: string; page: number; path: string; width: number; height: number; preview: string }[];
        part: number; parts: number;
      };
      return streamed(async () => {
        const first = !part;
        const intro = first
          ? `${CLEAN_TASK}\n\nArticle: "${article.title}" (kicker: ${article.kicker}; byline: ${article.byline || "none"}; PDF pages ${article.from}–${article.to}).` + (parts > 1 ? ` This is part 1 of ${parts}; only include the text on these pages.` : "")
          : `${CONT_TASK}\n\nArticle: "${article.title}", part ${part + 1} of ${parts}.`;
        const content: unknown[] = [{
          type: "text",
          text: `${intro}\n\nRaw text:\n\n` + pages.map((p) => `=== PDF page ${p.n} ===\n${scrubPageText(p.text).slice(0, 12000)}`).join("\n\n") +
            (photos.length ? `\n\nThe ${photos.length} images placed on these pages follow, each labelled with its id.` : "\n\nThere are no photos on these pages."),
        }];
        for (const ph of photos.slice(0, 40)) {
          content.push({ type: "text", text: `Image id ${ph.id} (PDF page ${ph.page}):` });
          const b64 = (ph.preview || "").split(",")[1];
          if (b64) content.push({ type: "image", source: { type: "base64", media_type: "image/jpeg", data: b64 } });
        }
        const a = extractJson(await claude(content, CLEAN_SYSTEM, 16000));
        return {
          title: a.title, dek: a.dek, byline: a.byline, kicker: a.kicker, lead_photo: a.lead_photo, flag: a.flag || null,
          body: Array.isArray(a.body) ? a.body.filter((b: { text?: string }) => b && b.text) : [],
          photos: mapPhotos(a.photos, photos),
        };
      });
    }

    if (action === "save-draft") {
      const { issue_id, sort, article, parts } = body as {
        issue_id: string; sort: number;
        article: { title: string; kicker: string; byline: string | null; from: number; to: number; printed: string | null; lead: boolean };
        parts: { title?: string; dek?: string; byline?: string; kicker?: string; lead_photo?: string; flag?: string | null; body: unknown[]; photos: { id: string }[] }[];
      };
      const head = parts[0] || { body: [], photos: [] };
      const photos = parts.flatMap((p) => p.photos || []);
      if (head.lead_photo) { const i = photos.findIndex((p) => p.id === head.lead_photo); if (i > 0) photos.unshift(photos.splice(i, 1)[0]); }
      const flags = parts.map((p) => p.flag).filter(Boolean);
      // A photo that is byte-for-byte the same file as one in an earlier issue is usually a leftover hidden in the layout
      // template (e.g. last week's guest speaker under this week's photo). Keep it out and tell the editor. Editorials are
      // exempt: the editor's own portrait repeats every week.
      const kickerNow = head.kicker || article.kicker;
      if (photos.length && kickerNow !== "Editorial") {
        const { data: rep } = await db.rpc("rcm_photo_repeats", { p_paths: photos.map((p: any) => p.path).filter(Boolean) });
        const seen = new Map((rep || []).map((r: { path: string; prev_issue: number }) => [r.path, r.prev_issue]));
        if (seen.size) {
          for (const p of photos as any[]) if (seen.has(p.path)) p.include = false;
          photos.sort((a: any, b: any) => (a.include === false ? 1 : 0) - (b.include === false ? 1 : 0));
          const n = [...new Set(seen.values())].join(", ");
          flags.push(`${seen.size === 1 ? "One photo is" : seen.size + " photos are"} the same picture used in issue ${n}, probably left over from last week's layout, so ${seen.size === 1 ? "it is" : "they are"} hidden. Check the photos and turn ${seen.size === 1 ? "it" : "them"} back on if ${seen.size === 1 ? "it belongs" : "they belong"} here.`);
        }
      }
      const title = head.title || article.title;
      let lead = !!article.lead;
      if (lead) { const { count } = await db.from("rcm_articles").select("id", { count: "exact", head: true }).eq("issue_id", issue_id).eq("lead", true); if (count) lead = false; }
      const row = {
        issue_id, sort: sort ?? 0, slug: await uniqueSlug(issue_id, slugify(title)),
        kicker: head.kicker || article.kicker, title, dek: head.dek || null, byline: head.byline || article.byline || null,
        body: parts.flatMap((p) => p.body || []), photos, page_from: article.from, page_to: article.to, printed_pages: article.printed || null,
        flag: flags.length ? flags.join(" ") : null, lead,
      };
      const { data, error } = await db.from("rcm_articles").insert(row).select("*").single();
      if (error) throw error;
      return json(data);
    }

    if (action === "finish") {
      const f = body.fields || {};
      const { data: cur } = await db.from("rcm_issues").select("status").eq("id", body.issue_id).single();
      const upd: Record<string, unknown> = { updated_at: new Date().toISOString() };
      if (!cur || cur.status === "processing") upd.status = "draft";
      for (const k of ["issue_date", "meeting", "guest", "summary", "cover_path", "pages", "page_count", "search_text"]) if (k in f) upd[k] = f[k];
      if (typeof upd.search_text === "string") upd.search_text = scrubPageText(upd.search_text);
      const { data, error } = await db.from("rcm_issues").update(upd).eq("id", body.issue_id).select("id,issue_no,status,cover_path,updated_at").single();
      if (error) throw error;
      return json({ issue: data });
    }

    // Articles carried over from the old website, attached to their issue (created as a live, reader-less issue if missing).
    if (action === "legacy-articles") {
      const issue_no = Number(body.issue_no);
      if (!issue_no) return json({ error: "Missing issue number." }, 400);
      let { data: iss } = await db.from("rcm_issues").select("id,issue_no").eq("issue_no", issue_no).maybeSingle();
      if (!iss) {
        const at = body.issue_date ? new Date(body.issue_date + "T12:00:00+08:00").toISOString() : new Date().toISOString();
        const ins = await db.from("rcm_issues").insert({ issue_no, issue_date: body.issue_date || null, status: "published", publish_at: at, source: "legacy", pdf_url: body.pdf_url || null }).select("id,issue_no").single();
        if (ins.error) throw ins.error;
        iss = ins.data;
      }
      const { data: have } = await db.from("rcm_articles").select("legacy_url,sort").eq("issue_id", iss!.id);
      const seen = new Set((have || []).map((r: { legacy_url: string }) => r.legacy_url).filter(Boolean));
      let sort = Math.max(0, ...((have || []).map((r: { sort: number }) => r.sort || 0))) + 1;
      let added = 0;
      for (const a of (body.articles || []).slice(0, 60)) {
        if (!a || !a.title || (a.legacy_url && seen.has(a.legacy_url))) continue;
        const row = {
          issue_id: iss!.id, sort: sort++, slug: await uniqueSlug(iss!.id, slugify(a.slug || a.title)), kicker: clean(a.kicker, 60) || "Balita",
          title: clean(a.title, 300), dek: clean(a.dek, 400) || null, byline: clean(a.byline, 200) || null,
          body: Array.isArray(a.body) ? a.body : [], photos: Array.isArray(a.photos) ? a.photos : [],
          included: true, checked: true, lead: false, source: "legacy", legacy_url: a.legacy_url || null,
        };
        const { error } = await db.from("rcm_articles").insert(row);
        if (error) throw error;
        added++;
      }
      return json({ issue_id: iss!.id, added });
    }

    // Back issues: reader + search only. They go live at once, dated to their own issue day.
    if (action === "legacy-finish") {
      const f = body.fields || {};
      const upd: Record<string, unknown> = { status: "published", updated_at: new Date().toISOString() };
      for (const k of ["issue_date", "cover_path", "pages", "page_count", "search_text", "pdf_url", "summary"]) if (k in f) upd[k] = f[k];
      if (typeof upd.search_text === "string") upd.search_text = scrubPageText(upd.search_text);
      upd.publish_at = f.issue_date ? new Date(f.issue_date + "T12:00:00+08:00").toISOString() : new Date().toISOString();
      if (new Date(upd.publish_at as string) > new Date()) upd.publish_at = new Date().toISOString();
      const { data, error } = await db.from("rcm_issues").update(upd).eq("id", body.issue_id).select("id,issue_no,status").single();
      if (error) throw error;
      return json({ issue: data });
    }

    if (action === "get") {
      const { data: issue, error } = await db.from("rcm_issues").select("id,issue_no,issue_date,meeting,guest,summary,cover_path,pages,page_count,status,publish_at,updated_at,source,pdf_url").eq("id", body.issue_id).single();
      if (error) throw error;
      const { data: articles } = await db.from("rcm_articles").select("*").eq("issue_id", body.issue_id).order("sort");
      return json({ issue, articles });
    }

    if (action === "save-article") {
      const f = body.fields || {};
      const upd: Record<string, unknown> = { updated_at: new Date().toISOString() };
      for (const k of ["title", "dek", "byline", "kicker", "body", "photos", "checked", "included", "lead", "flag"]) if (k in f) upd[k] = f[k];
      if (upd.lead === true) {
        const { data: a } = await db.from("rcm_articles").select("issue_id").eq("id", body.id).single();
        if (a) await db.from("rcm_articles").update({ lead: false }).eq("issue_id", a.issue_id);
      }
      const { data, error } = await db.from("rcm_articles").update(upd).eq("id", body.id).select("*").single();
      if (error) throw error;
      return json({ article: data });
    }

    if (action === "publish") {
      const at = body.publish_at ? new Date(body.publish_at).toISOString() : new Date().toISOString();
      const status = new Date(at) > new Date() ? "scheduled" : "published";
      const { data, error } = await db.from("rcm_issues").update({ status, publish_at: at, updated_at: new Date().toISOString() }).eq("id", body.issue_id).select("*").single();
      if (error) throw error;
      return json({ issue: data });
    }

    // The issue's Heyzine flipbook link (editor or Balita staff).
    if (action === "heyzine") {
      if ("url" in body) {
        const u = String(body.url || "").trim();
        if (u && !/^https:\/\/([a-z0-9-]+\.)*heyzine\.com\/[^\s"'<>]{1,300}$/i.test(u)) return json({ error: "That does not look like a Heyzine link (it should start with https://heyzine.com/)." }, 400);
        const { error } = await db.from("rcm_issues").update({ heyzine_url: u || null }).eq("id", body.issue_id);
        if (error) throw error;
      }
      const { data, error } = await db.from("rcm_issues").select("heyzine_url").eq("id", body.issue_id).single();
      if (error) throw error;
      return json({ heyzine_url: data?.heyzine_url || null });
    }

    if (action === "unpublish") {
      const { data, error } = await db.from("rcm_issues").update({ status: "draft", updated_at: new Date().toISOString() }).eq("id", body.issue_id).select("*").single();
      if (error) throw error;
      return json({ issue: data });
    }

    return json({ error: "Unknown action" }, 400);
  } catch (e) {
    return json({ error: String((e as Error)?.message || e) }, 500);
  }
});
