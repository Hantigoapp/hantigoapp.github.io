import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import webpush from "npm:web-push@3.6.7";

// Runs every minute (pg_cron). Sends, at each person's own local time:
//  1. ✍️ Daily check-in (preferences.daily): only if nothing was entered today.
//  2. 📊 Daily money summary (preferences.summary, ON unless turned off): what came in and went out today.
//     👤 Shakhsi: the person's own account.  🏢 Shirkad: the owner, and every Maamule (manager) for each
//     company they manage. Never staff, never anyone else. Comes even when HantiGo is closed.
//     Shirkad also gets: 📤 who took (deyn / paid out to a person) and 📥 who handed money in today, and 📦 stock low.

function localParts(date: Date, timeZone: string) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone, year: "numeric", month: "2-digit", day: "2-digit",
    weekday: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23"
  }).formatToParts(date);
  return Object.fromEntries(parts.map(p => [p.type, p.value]));
}
type Item = Record<string, unknown>;
function money(n: number, cur: string) {
  const sos = cur === "SOS";
  const s = Math.abs(n).toLocaleString("en-US", { minimumFractionDigits: sos ? 0 : 2, maximumFractionDigits: sos ? 0 : 2 });
  return (n < 0 ? "−" : "") + (sos ? "Sh.So. " : "$") + s;
}
const MONTHS_SO = ["Jan", "Feb", "Mar", "Abr", "May", "Jun", "Lul", "Ago", "Seb", "Okt", "Nof", "Dis"];
const MONTHS_EN = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** Today's money in/out for one account part (person or business). */
function daySummary(items: Item[], mode: "person" | "business", day: string, en: boolean, title: string, r_stock = true, zone = "UTC") {
  const settings = items.find(i => i?.kind === "settings") || {};
  const cur = settings.currency === "SOS" ? "SOS" : "USD";
  const txs = items.filter(i => i?.kind === "tx" && i.date === day && (i.type === "in" || i.type === "out") &&
    i.cat !== "Kayd" && (mode === "business" ? i.mode === "business" : i.mode !== "business"));
  const ins = txs.filter(t => t.type === "in"), outs = txs.filter(t => t.type === "out");
  const sum = (a: Item[]) => a.reduce((s, t) => s + (Number(t.amount) || 0), 0);
  const inn = sum(ins), out = sum(outs);
  const stock = mode === "business" && r_stock ? stockLines(items, en) : "";
  const people = mode === "business" ? peopleLines(items, txs, day, en, cur, zone) : "";
  const extra = (people ? "\n" + people : "") + (stock ? "\n" + stock : "");
  if (!txs.length) return { title, body: (en ? "No money entered today." : "Maanta lacag lama diiwaangelin.") + extra };
  const body = (en ? "💰 Money in: " : "💰 Soo galay: ") + money(inn, cur) + ` (${ins.length})\n` +
    (en ? "💸 Money out: " : "💸 Ka baxay: ") + money(out, cur) + ` (${outs.length})\n` +
    (inn - out >= 0 ? (en ? "📈 Left today: " : "📈 Maanta ku haray: ") : (en ? "📉 Short today: " : "📉 Maanta khasaare: ")) + money(inn - out, cur);
  return { title, body: body + extra };
}

/** 🏢 Shirkad (AM 2026-12-08): who took from the company today and who handed money to it, as recorded.
 *  📤 took: new debts people owe (deyn / qaansheeg, dir "in") + money paid out to a registered customer/employee.
 *  📥 gave: money that came in from a named person (sales, debt paid back…). Per name, biggest first. */
function peopleLines(items: Item[], txs: Item[], day: string, en: boolean, cur: string, zone: string) {
  const dayOf = (iso: unknown) => { try { const p = localParts(new Date(String(iso)), zone); return p.year + "-" + p.month + "-" + p.day; } catch { return ""; } };
  const took = new Map<string, number>(), gave = new Map<string, number>();
  const add = (m: Map<string, number>, n: unknown, v: unknown) => { const k = String(n || "").trim().slice(0, 30); const a = Number(v) || 0; if (k && a > 0) m.set(k, (m.get(k) || 0) + a); };
  for (const d of items) if (d?.kind === "debt" && d.dir === "in" && (d.mode || "business") === "business" && !d.lost && dayOf(d.created) === day) add(took, d.name, d.amount);
  // money paid out to a registered person (customer or employee), e.g. salary or advance; shops/companies are not people
  const key = (v: unknown) => String(v || "").trim().toLowerCase();
  const persons = new Set(items.filter(i => (i?.kind === "cust" && i.name) || (i?.kind === "bill" && i.who)).map(i => key(i.kind === "cust" ? i.name : i.who)));
  for (const t of txs) if (t.type === "out" && !t.debtId && persons.has(key(t.place))) add(took, t.place, t.amount);
  for (const t of txs) if (t.type === "in") add(gave, t.place, t.amount);
  const list = (m: Map<string, number>) => { const a = [...m].sort((x, y) => y[1] - x[1]); return a.slice(0, 5).map(([n, v]) => n + " " + money(v, cur)).join(", ") + (a.length > 5 ? (en ? ` +${a.length - 5} more` : ` +${a.length - 5} kale`) : ""); };
  const out: string[] = [];
  if (took.size) out.push((en ? "📤 People who took: " : "📤 Dadka qaatay: ") + list(took));
  if (gave.size) out.push((en ? "📥 People who paid in: " : "📥 Dadka u dhiibay shirkadda: ") + list(gave));
  return out.join("\n");
}

/** 📦 Shirkad: items that ran out or are at/below their "warn me below" number (same rule as the app). */
function stockLines(items: Item[], en: boolean) {
  const moves = items.filter(x => x?.kind === "tx" && x.stk && x.mode === "business" && (x.type === "in" || x.type === "out"));
  const low: string[] = [];
  for (const it of items) {
    if (it?.kind !== "stk" || it.del || (it.mode || "business") !== "business") continue;
    const mv = moves.filter(x => String(x.stk) === String(it.id));
    if (it.pre && !Number(it.q) && !Number(it.buy) && !Number(it.sell) && !mv.length) continue;   // "Weli lama buuxin"
    let q = Number(it.q || 0);
    for (const x of mv) q += (x.type === "out" ? 1 : -1) * Number(x.sq || 0);
    q = Math.round(q * 1000) / 1000;
    const min = Number(it.min || 0);
    if (q <= 0 || (min > 0 && q <= min)) low.push(String(it.name || "").slice(0, 30) + " (" + Math.max(0, q) + ")");
  }
  if (!low.length) return "";
  return (en ? `📦 ${low.length} items out / low: ` : `📦 ${low.length} alaab dhammaatay / yaraatay: `) + low.slice(0, 6).join(", ") + (low.length > 6 ? " …" : "");
}

Deno.serve(async (req: Request) => {
  if (req.method !== "POST") return new Response("Method not allowed", { status: 405 });
  const expected = Deno.env.get("CRON_SECRET");
  if (!expected || req.headers.get("x-cron-secret") !== expected) {
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  }
  const url = Deno.env.get("SUPABASE_URL")!;
  const service = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
  const publicKey = Deno.env.get("VAPID_PUBLIC_KEY");
  const privateKey = Deno.env.get("VAPID_PRIVATE_KEY");
  const subject = Deno.env.get("VAPID_SUBJECT") || "mailto:support@hantigo.app";
  if (!publicKey || !privateKey) return Response.json({ error: "Push is not configured" }, { status: 503 });

  const admin = createClient(url, service);
  const [{ data: prefs, error: prefError }, { data: subs, error: subError }] = await Promise.all([
    admin.from("push_preferences").select("user_id,preferences,timezone"),
    admin.from("push_subscriptions").select("*")
  ]);
  if (prefError || subError) return Response.json({ error: "Could not load push settings" }, { status: 500 });
  const prefByUser = new Map((prefs || []).map(p => [p.user_id, p]));
  const now = new Date();
  webpush.setVapidDetails(subject, publicKey, privateKey);
  let sent = 0, skipped = 0, removed = 0;
  const dataCache = new Map<string, Item[] | null>();
  async function itemsOf(userId: string) {
    if (dataCache.has(userId)) return dataCache.get(userId)!;
    const { data: row, error } = await admin.from("user_data").select("items").eq("user_id", userId).maybeSingle();
    const v = error ? null : (Array.isArray(row?.items) ? row!.items as Item[] : []);
    dataCache.set(userId, v);
    return v;
  }
  async function push(s: Record<string, unknown>, payload: Record<string, unknown>) {
    try {
      await webpush.sendNotification({ endpoint: String(s.endpoint), keys: { p256dh: String(s.p256dh), auth: String(s.auth) } },
        JSON.stringify(payload));
      sent++;
      return true;
    } catch (e) {
      const status = Number((e as { statusCode?: number }).statusCode || 0);
      if (status === 404 || status === 410) { await admin.from("push_subscriptions").delete().eq("id", s.id); removed++; }
      else skipped++;
      return false;
    }
  }
  const dayOk = (r: Item, day: string) => !r.when || r.when === "all" || (r.when === "work" && day !== "Fri") ||
    (r.when === "mon" && ["Mon", "Tue", "Wed", "Thu", "Fri"].includes(day));

  for (const s of subs || []) {
    const pref = prefByUser.get(s.user_id);
    const r = (pref?.preferences || {}) as Item;
    const zone = typeof pref?.timezone === "string" ? pref.timezone : "UTC";
    let parts;
    try { parts = localParts(now, zone); } catch { skipped++; continue; }
    const hm = parts.hour + ":" + parts.minute;
    const localDate = parts.year + "-" + parts.month + "-" + parts.day;
    const en = r.lang === "en";

    // 1. ✍️ Daily check-in
    if (pref && r.daily && dayOk(r, parts.weekday) && hm === (r.time || "09:00") && s.last_sent_on !== localDate) {
      const items = await itemsOf(s.user_id);
      if (items) {
        const hasTodayEntry = items.some(item => item?.kind === "tx" && item?.date === localDate);
        if (hasTodayEntry || await push(s, {
          title: "HantiGo",
          body: en ? "Daily reminder: nothing entered today yet. Open HantiGo to add it."
            : "Xusuusin maalinle ah: weli ma gelin dhaqdhaqaaq maanta. Fur HantiGo si aad u diiwaangeliso.",
          tag: "hantigo-daily-" + localDate, url: "./"
        })) await admin.from("push_subscriptions").update({ last_sent_on: localDate }).eq("id", s.id);
      }
    }

    // 2. 📊 Daily money summary (default ON, 21:00)
    if (r.summary === 0 || r.summary === false) continue;
    if (hm !== (typeof r.sumTime === "string" && /^\d\d:\d\d$/.test(r.sumTime) ? r.sumTime : "21:00")) continue;
    if (s.last_summary_on === localDate || s.last_summary_on === undefined) continue;   // undefined: push_notifications.sql not re-run yet
    const dm = Number(parts.month) - 1, dateTxt = Number(parts.day) + " " + (en ? MONTHS_EN : MONTHS_SO)[dm];
    const notes: { title: string; body: string }[] = [];
    const own = await itemsOf(s.user_id);
    if (own) {
      const st = own.find(i => i?.kind === "settings") || {};
      const { data: prof } = await admin.from("profiles").select("email,plan").eq("id", s.user_id).maybeSingle();
      const biz = prof?.plan === "business" || st.mode === "business" ||
        (!own.some(i => i?.kind === "tx" && i.mode !== "business") && own.some(i => i?.kind === "tx" && i.mode === "business"));
      const co = String(st.coName || "").slice(0, 40);
      const head = biz ? "🏢 " + (co || (en ? "Business" : "Shirkad")) : "👤 " + (en ? "Personal" : "Shakhsi");
      // 🏢 companies where this person works (summary only where they are Maamule / manager)
      const email = String(prof?.email || "").toLowerCase();
      const { data: tm } = email ? await admin.from("team_members").select("owner_id,member_email,role").ilike("member_email", email) : { data: [] };
      const mine = (tm || []).filter(x => String(x.member_email || "").toLowerCase() === email);   // exact match only (ilike treats _ as a wildcard)
      // own account: always, unless it is only a staff login with nothing entered in it
      if (!mine.length || own.some(i => i?.kind === "tx")) notes.push(daySummary(own, biz ? "business" : "person", localDate, en, head, r.stock !== 0 && r.stock !== false, zone));
      {
        for (const t of mine.filter(x => x.role === "manager")) {
          if (t.owner_id === s.user_id) continue;
          const ci = await itemsOf(t.owner_id);
          if (!ci) continue;
          const cst = ci.find(i => i?.kind === "settings") || {};
          notes.push(daySummary(ci, "business", localDate, en, "🏢 " + (String(cst.coName || "").slice(0, 40) || (en ? "Business" : "Shirkad")), r.stock !== 0 && r.stock !== false, zone));
        }
      }
    }
    if (!notes.length) { skipped++; continue; }
    const title = notes.length === 1 ? "HantiGo · " + notes[0].title + " · " + (en ? "Today " : "Maanta ") + dateTxt
      : "HantiGo · " + (en ? "Today " : "Maanta ") + dateTxt;
    const body = notes.length === 1 ? notes[0].body : notes.map(n => n.title + "\n" + n.body).join("\n\n");
    if (await push(s, { title, body, tag: "hantigo-sum-" + localDate, url: "./" }))
      await admin.from("push_subscriptions").update({ last_summary_on: localDate }).eq("id", s.id);
  }
  return Response.json({ sent, skipped, removed });
});
