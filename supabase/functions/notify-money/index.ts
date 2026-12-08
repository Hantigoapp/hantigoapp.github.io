// HantiGo: phone notification when money comes in or goes out (👤 Shakhsi and 🏢 Shirkad).
//
// The app calls this right after a new money entry (Soo galay / Ka baxay) has been saved on the server
// (also later, for entries made offline). It sends a Web Push to the phones/computers of:
//   - 👤 Shakhsi: the account owner (all their devices where notifications are turned on).
//   - 🏢 Shirkad: the company owner + every Maamule (manager) of that company. Never staff, never anyone else.
// The push arrives even when HantiGo is closed.
//
// Safety:
//   - The entry is read from the database (user_data of that account), never taken from the request.
//   - The caller must be the account owner, or a member of that company (staff only for entries they made).
//   - A Shakhsi account's entries are only ever sent to that same account.
//   - Only entries from the last 3 days, max 20 per call, and each entry is sent once (table push_money_sent).
//   - Each person chooses in Akoon → Xusuusinnada: "💸 Isla markiiba" (money, OFF by default) and
//     "📦 Alaab dhammaatay / yaraatay" (stock, Shirkad only, ON by default).
// 📦 Shirkad: if the entry sold/used inventory and the item just ran out (0) or reached its
//     "Ii sheeg marka ay ka yaraato" number, the owner + managers get a stock notice.
//
// Deploy: Supabase → Edge Functions → Deploy a new function → name "notify-money" → paste this file.
// Keep "Verify JWT" ON. Uses the same VAPID_* secrets as send-test-push / send-reminders (no new secret).
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import webpush from "npm:web-push@3.6.7";

const cors = {
  "Access-Control-Allow-Origin": "https://hantigoapp.github.io",
  "Vary": "Origin",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (b: unknown, status = 200) => Response.json(b, { status, headers: cors });
type Item = Record<string, unknown>;
const isId = (s: unknown) => typeof s === "string" && /^[0-9a-f-]{36}$/i.test(s);

function money(n: number, cur: string) {
  const sos = cur === "SOS";
  const s = Math.abs(n).toLocaleString("en-US", { minimumFractionDigits: sos ? 0 : 2, maximumFractionDigits: sos ? 0 : 2 });
  return (sos ? "Sh.So. " : "$") + s;
}
const METHOD_EN: Record<string, string> = { "Kaash": "Cash", "Bangi": "Bank" };

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);
  const url = Deno.env.get("SUPABASE_URL")!;
  const anon = Deno.env.get("SUPABASE_ANON_KEY")!;
  const service = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
  const publicKey = Deno.env.get("VAPID_PUBLIC_KEY");
  const privateKey = Deno.env.get("VAPID_PRIVATE_KEY");
  const subject = Deno.env.get("VAPID_SUBJECT") || "mailto:support@hantigo.app";
  if (!publicKey || !privateKey) return json({ error: "Push is not configured", code: "no_push" }, 503);

  const userClient = createClient(url, anon, { global: { headers: { Authorization: req.headers.get("Authorization") || "" } } });
  const { data: { user } } = await userClient.auth.getUser();
  if (!user) return json({ error: "Unauthorized" }, 401);
  let body: { owner?: string | null; ids?: unknown };
  try { body = await req.json(); } catch { return json({ error: "Bad request" }, 400); }
  const ids = (Array.isArray(body.ids) ? body.ids : []).filter((x) => typeof x === "string" && x.length <= 64).slice(0, 20) as string[];
  if (!ids.length) return json({ sent: 0, items: 0 });

  const admin = createClient(url, service);
  const me = String(user.email || "").toLowerCase();
  const ownerId = body.owner && body.owner !== user.id ? String(body.owner) : user.id;
  if (!isId(ownerId)) return json({ error: "Bad owner" }, 400);

  // 1. Who is calling: the owner, or a member of that company.
  let role: "owner" | "manager" | "staff" = "owner";
  if (ownerId !== user.id) {
    const { data: tm } = await admin.from("team_members").select("member_email,role").eq("owner_id", ownerId);
    const row = (tm || []).find((r) => String(r.member_email || "").toLowerCase() === me);
    if (!row || !me) return json({ error: "Forbidden" }, 403);
    role = row.role === "manager" ? "manager" : "staff";
  }

  // 2. Read the entries from the account's own data.
  const { data: ud } = await admin.from("user_data").select("items").eq("user_id", ownerId).maybeSingle();
  const all: Item[] = Array.isArray(ud?.items) ? ud!.items : [];
  const settings = all.find((i) => i?.kind === "settings") || {};
  const cur = settings.currency === "SOS" ? "SOS" : "USD";
  const since = Date.now() - 3 * 864e5;
  let txs = all.filter((i) => i?.kind === "tx" && ids.includes(String(i.id)) && (i.type === "in" || i.type === "out")
    && i.cat !== "Kayd" && Number(i.amount) > 0 && (Date.parse(String(i.created || "")) || Number(i.u) || 0) >= since);
  if (role !== "owner") txs = txs.filter((t) => t.mode === "business" && (role === "manager" || String(t.by || "").toLowerCase() === me));
  if (!txs.length) return json({ sent: 0, items: 0 });

  // 3. Each entry is sent only once.
  const fresh: Item[] = [];
  for (const t of txs) {
    const { error } = await admin.from("push_money_sent").insert({ owner_id: ownerId, item_id: String(t.id) });
    if (!error) fresh.push(t);
    else if (error.code !== "23505" && !/push_money_sent/.test(error.message || "")) fresh.push(t);   // table missing: still send (3-day limit stays)
  }
  if (!fresh.length) return json({ sent: 0, items: 0, already: true });
  const business = fresh.every((t) => t.mode === "business");
  const person = fresh.filter((t) => t.mode !== "business");
  // a Shakhsi entry never goes to company people; mixed (should not happen: one account = one type) → owner only
  const toCompany = business && !person.length;

  // 3b. 📦 Shirkad stock: an entry made an item run out (0) or fall to its "warn me below" number.
  const stockAlerts: { name: string; q: number; min: number; unit: string }[] = [];
  if (toCompany) {
    const seen = new Set<string>();
    for (const t of fresh) {
      const sid = String(t.stk || "");
      if (!sid || seen.has(sid)) continue;
      const it = all.find((i) => i?.kind === "stk" && String(i.id) === sid && !i.del && (i.mode || "business") === "business");
      if (!it) continue;
      seen.add(sid);
      const moves = all.filter((x) => x?.kind === "tx" && String(x.stk || "") === sid && (x.type === "in" || x.type === "out") && x.mode === "business");
      let q = Number(it.q || 0);
      for (const x of moves) q += (x.type === "out" ? 1 : -1) * Number(x.sq || 0);
      let before = q;
      for (const x of fresh) if (String(x.stk || "") === sid) before -= (x.type === "out" ? 1 : -1) * Number(x.sq || 0);
      const min = Number(it.min || 0);
      const low = (v: number) => v <= 0 || (min > 0 && v <= min);
      q = Math.round(q * 1000) / 1000;
      if (low(q) && !low(before)) stockAlerts.push({ name: String(it.name || "").slice(0, 40), q, min, unit: String(it.unit || "").slice(0, 12) });
    }
  }

  // 4. Who receives: Shakhsi → owner only. Shirkad → owner + managers.
  const recipients = new Map<string, string>([[ownerId, ""]]);
  if (toCompany) {
    const { data: mgrs } = await admin.from("team_members").select("member_email").eq("owner_id", ownerId).eq("role", "manager");
    const emails = (mgrs || []).map((m) => String(m.member_email || "").toLowerCase()).filter(Boolean);
    if (emails.length) {
      const { data: ps } = await admin.from("profiles").select("id,email").in("email", emails);
      for (const p of ps || []) if (emails.includes(String(p.email || "").toLowerCase())) recipients.set(p.id, String(p.email).toLowerCase());
      // emails stored with other capitals
      const missing = emails.filter((e) => ![...recipients.values()].includes(e));
      for (const e of missing) {
        const { data: ps2 } = await admin.from("profiles").select("id,email").ilike("email", e);
        for (const p of ps2 || []) if (String(p.email || "").toLowerCase() === e) recipients.set(p.id, e);
      }
    }
  }
  const rIds = [...recipients.keys()];
  const [{ data: prefs }, { data: subs }] = await Promise.all([
    admin.from("push_preferences").select("user_id,preferences").in("user_id", rIds),
    admin.from("push_subscriptions").select("id,user_id,endpoint,p256dh,auth").in("user_id", rIds),
  ]);
  const prefBy = new Map((prefs || []).map((p) => [p.user_id, (p.preferences || {}) as Item]));

  const coName = String(settings.coName || "").slice(0, 40);
  function message(en: boolean) {
    const title = toCompany
      ? "HantiGo · 🏢 " + (coName || (en ? "Business" : "Shirkad"))
      : "HantiGo · 👤 " + (en ? "Personal" : "Shakhsi");
    const ins = fresh.filter((t) => t.type === "in"), outs = fresh.filter((t) => t.type === "out");
    const sum = (a: Item[]) => a.reduce((s, t) => s + Number(t.amount || 0), 0);
    let text: string;
    if (fresh.length === 1) {
      const t = fresh[0], inn = t.type === "in";
      const m = String(t.method || ""), method = en ? (METHOD_EN[m] || m) : m;
      const parts = [String(t.cat || ""), method, String(t.place || "")].filter(Boolean).map((s) => s.slice(0, 40));
      text = (inn ? (en ? "💰 Money in: " : "💰 Lacag soo gashay: ") : (en ? "💸 Money out: " : "💸 Lacag ka baxday: "))
        + money(Number(t.amount), cur) + (parts.length ? " · " + parts.join(" · ") : "");
    } else {
      const bits: string[] = [];
      if (ins.length) bits.push((en ? `💰 ${ins.length} money in: ` : `💰 ${ins.length} lacag soo gashay: `) + money(sum(ins), cur));
      if (outs.length) bits.push((en ? `💸 ${outs.length} money out: ` : `💸 ${outs.length} lacag ka baxday: `) + money(sum(outs), cur));
      text = bits.join("\n");
    }
    const by = [...new Set(fresh.map((t) => String(t.by || "")).filter(Boolean))];
    const stock = stockAlerts.map((a) => "📦 " + a.name + ": " + (a.q <= 0
      ? (en ? "out of stock" : "wuu dhammaaday") + " (" + Math.max(0, a.q) + (a.unit ? " " + a.unit : "") + ")"
      : (en ? "running low, " : "wuu yaraaday, ") + (en ? "left " : "haray ") + a.q + (a.unit ? " " + a.unit : "") + (en ? " (warn at " : " (digniin ") + a.min + ")")).join("\n");
    return { title, by, text, stock };
  }

  webpush.setVapidDetails(subject, publicKey, privateKey);
  let sent = 0;
  for (const s of subs || []) {
    const p = prefBy.get(s.user_id) || {};
    const wantMoney = p.money === 1 || p.money === true;                 // instant money notice: off unless turned on
    const wantStock = toCompany && stockAlerts.length && p.stock !== 0 && p.stock !== false;   // stock: on unless turned off
    if (!wantMoney && !wantStock) continue;
    const en = p.lang === "en";
    const m = message(en);
    const who = recipients.get(s.user_id) || "";
    // company: say who entered it, unless it was the person receiving it
    const byOther = toCompany ? m.by.filter((b) => b.toLowerCase() !== who && !(s.user_id === ownerId && b.toLowerCase() === me && role === "owner")) : [];
    const moneyTxt = m.text + (byOther.length ? "\n" + (en ? "By: " : "Waxaa qoray: ") + byOther.join(", ").slice(0, 80) : "");
    const body = wantMoney && wantStock ? moneyTxt + "\n" + m.stock : wantMoney ? moneyTxt : m.stock;
    try {
      await webpush.sendNotification({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } },
        JSON.stringify({ title: m.title, body, tag: "hantigo-money-" + String(fresh[0].id), url: "./" }));
      sent++;
    } catch (e) {
      const status = Number((e as { statusCode?: number }).statusCode || 0);
      if (status === 404 || status === 410) await admin.from("push_subscriptions").delete().eq("id", s.id);
    }
  }
  return json({ sent, items: fresh.length, devices: (subs || []).length });
});
