// Сверка накладных: прайс из Checkbox + распознавание фото через Claude API.
// Настройки (коды доступа, аккаунты Checkbox, ключ Claude API) — в таблице sverka_config,
// задаются на странице «Настройки» приложения кодом администратора.
import { createClient } from "npm:@supabase/supabase-js@2";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "content-type, x-key, apikey, authorization",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (d: unknown, status = 200) =>
  new Response(JSON.stringify(d), { status, headers: { ...CORS, "Content-Type": "application/json" } });

type Acc = { name: string; login: string; password: string; license_key?: string };
const CB = "https://api.checkbox.ua/api/v1";
const CB_H = { "X-Client-Name": "Sverka-nakladnyh", "X-Client-Version": "1.0", accept: "application/json" };

type Cfg = { user_key: string; admin_key: string; accounts: Acc[]; anthropic_key: string | null; default_account: string | null };
const db = () => createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);

async function loadGoods(acc: Acc) {
  const h: Record<string, string> = { ...CB_H, "Content-Type": "application/json" };
  if (acc.license_key) h["X-License-Key"] = acc.license_key;
  const s = await fetch(CB + "/cashier/signin", { method: "POST", headers: h, body: JSON.stringify({ login: acc.login, password: acc.password }) });
  if (!s.ok) throw new Error("Checkbox: не удалось войти (" + s.status + ") " + (await s.text()).slice(0, 200));
  const token = (await s.json()).access_token;
  const items: { code: string; name: string; price: number; group: string; w: boolean | null }[] = [];
  const limit = 500;
  for (let offset = 0; offset < 50000; offset += limit) {
    const r = await fetch(`${CB}/goods?offset=${offset}&limit=${limit}`, { headers: { ...h, Authorization: "Bearer " + token } });
    if (!r.ok) throw new Error("Checkbox: ошибка списка товаров (" + r.status + ") " + (await r.text()).slice(0, 200));
    const d = await r.json();
    const res = d.results || [];
    for (const g of res) {
      if (g.price == null || !g.name) continue;
      items.push({
        code: String(g.code ?? ""),
        name: String(g.name),
        price: Math.round(Number(g.price)) / 100, // Checkbox отдаёт цену в копейках
        group: String(g.group?.name ?? g.group_name ?? g.category?.name ?? ""),
        w: weightFlag(g),
      });
    }
    if (res.length < limit) break;
  }
  return items;
}

// Ваговий товар? Ищем булево поле про вес (is_weight, weighted, …) — точное имя поля в API не важно.
function weightFlag(g: Record<string, unknown>): boolean | null {
  for (const [k, v] of Object.entries(g)) {
    if (/weight|ваг/i.test(k) && typeof v === "boolean") return v;
    if (/weight|ваг/i.test(k) && (v === "true" || v === "false")) return v === "true";
  }
  return null;
}

async function recognize(key: string | null, images: string[], catalog: { code: string; name: string; w?: boolean | null }[]) {
  if (!key) throw new Error("Не задан ключ Claude API — откройте «Настройки»");
  const prompt = `Это фото приходной накладной (украинский или русский язык), возможно несколько страниц одной накладной.
Извлеки все товарные строки ТОЧНО как в документе и передай их ОДНИМ вызовом инструмента invoice (обязательно вызови инструмент, без текста). Если фото несколько — это страницы одной накладной: объедини строки в один список без повторов; total — итог «Всього/Итого» из документа.
Если поле не видно — null. Не выдумывай строки.
ВАЖНО:
1) "qty", "unit", "unit_price", "sum" — СТРОГО как в накладной, ничего не пересчитывай: количество, единица (кг, шт, ящ, уп, пач, бл…), цена за эту единицу, сумма строки.
2) Фасовка. "pack_kg" — вес одной упаковки из названия или колонки («Голубці 5 кг» → 5, «Масло 200г» → 0.2, «400 г» → 0.4), иначе null. "kg" — сколько кг в ОДНОЙ единице из колонки количества: ед. кг → 1; ящ/уп/пач/шт с известным весом → этот вес; иначе null. "pcs" — сколько штук в ОДНОЙ единице из колонки количества: ед. шт → 1; ящик/блок/упаковка с указанным количеством штук («ящ 20 шт», «бл 10шт», «3 шт.» в названии) → это число; иначе null.
3) Сверь: qty × unit_price должно давать sum. Если не сходится — перечитай цифры; если в документе так и написано, оставь как есть.
4) Вычеркнутые строки (перечёркнуты ручкой, зачёркнуты, помечены «Х»/«нет») НЕ включай в items — перечисли их в "crossed" (name и что видно). Если число в строке исправлено от руки (зачёркнуто и написано другое, дописано поверх) — бери ИСПРАВЛЕННОЕ значение, ставь "corrected": true и в "note" коротко: что было → что стало (например «кол-во 20 → 15»). Внимательно просматривай все рукописные пометки.
Поле "code": код наиболее подходящего товара из справочника ниже (тот же продукт, тот же производитель/ТМ, та же фасовка). Если подходящего нет — null. Пометка [шт] — товар продаётся поштучно, [кг] — на вес.
Справочник (код | название | как продаётся):
${catalog.map((p) => p.code + " | " + p.name + (p.w === false ? " | [шт]" : p.w === true ? " | [кг]" : "")).join("\n")}`;
  const num = { type: ["number", "null"] }, str = { type: ["string", "null"] };
  const tool = {
    name: "invoice",
    description: "Данные приходной накладной",
    input_schema: {
      type: "object",
      properties: {
        supplier: str, number: str, date: str, total: num,
        crossed: { type: "array", items: { type: "object", properties: { name: { type: "string" }, note: str }, required: ["name"] } },
        items: { type: "array", items: { type: "object", properties: { name: { type: "string" }, unit: str, qty: num, unit_price: num, sum: num, pack_kg: num, kg: num, pcs: num, code: str, corrected: { type: "boolean" }, note: str }, required: ["name", "qty", "unit", "unit_price", "sum", "pack_kg", "kg", "pcs", "code", "corrected"] } },
      },
      required: ["items", "total", "crossed"],
    },
  };
  const content: unknown[] = images.map((b) => ({ type: "image", source: { type: "base64", media_type: "image/jpeg", data: b } }));
  content.push({ type: "text", text: prompt });
  const r = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "x-api-key": key, "anthropic-version": "2023-06-01", "content-type": "application/json" },
    body: JSON.stringify({ model: Deno.env.get("CLAUDE_MODEL") || "claude-sonnet-5-5", max_tokens: 16000, tools: [tool], tool_choice: { type: "auto" }, messages: [{ role: "user", content }] }),
  });
  if (!r.ok) throw new Error("Claude API " + r.status + ": " + (await r.text()).slice(0, 300));
  const d = await r.json();
  const t = (d.content || []).find((c: { type: string }) => c.type === "tool_use");
  if (t?.input) return t.input;
  // запасной вариант: JSON в тексте (берём первый целый объект)
  const text = (d.content || []).map((c: { text?: string }) => c.text || "").join("");
  const obj = firstJson(text);
  if (!obj) throw new Error("Не удалось распознать накладную" + (d.stop_reason === "max_tokens" ? " (слишком длинная)" : ""));
  return obj;
}

function firstJson(text: string): unknown {
  for (let i = text.indexOf("{"); i >= 0; i = text.indexOf("{", i + 1)) {
    let depth = 0, inStr = false, esc = false;
    for (let j = i; j < text.length; j++) {
      const ch = text[j];
      if (inStr) { if (esc) esc = false; else if (ch === "\\") esc = true; else if (ch === '"') inStr = false; continue; }
      if (ch === '"') inStr = true;
      else if (ch === "{") depth++;
      else if (ch === "}" && --depth === 0) {
        try { const o = JSON.parse(text.slice(i, j + 1)); if (o && Array.isArray(o.items)) return o; } catch { /* дальше */ }
        break;
      }
    }
  }
  return null;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  try {
    const sb = db();
    const { data: cfgRow } = await sb.from("sverka_config").select("*").eq("id", 1).maybeSingle();
    const cfg = cfgRow as Cfg | null;
    const k = req.headers.get("x-key") || "";
    const admin = !!cfg && k === cfg.admin_key;
    if (!cfg || (!admin && k !== cfg.user_key)) return json({ error: "key" }, 401);
    const body = await req.json().catch(() => ({}));
    const accs: Acc[] = Array.isArray(cfg.accounts) ? cfg.accounts : [];

    if (body.action === "config_get") {
      if (!admin) return json({ error: "Только для администратора" }, 403);
      return json({ accounts: accs.map((a) => ({ name: a.name, login: a.login, license_key: a.license_key || "", has_password: !!a.password })), has_claude: !!cfg.anthropic_key });
    }
    if (body.action === "config_set") {
      if (!admin) return json({ error: "Только для администратора" }, 403);
      const next: Acc[] = [];
      for (const a of (Array.isArray(body.accounts) ? body.accounts : [])) {
        const name = String(a.name || "").trim(); if (!name) continue;
        const old = accs.find((o) => o.name === (a.old_name || name));
        next.push({ name, login: String(a.login || "").trim(), password: a.password ? String(a.password) : (old?.password || ""), license_key: String(a.license_key || "").trim() });
      }
      const upd: Record<string, unknown> = { accounts: next, updated_at: new Date().toISOString() };
      if (body.anthropic_key) upd.anthropic_key = String(body.anthropic_key).trim();
      const { error } = await sb.from("sverka_config").update(upd).eq("id", 1);
      if (error) throw new Error(error.message);
      return json({ ok: true });
    }

    if (body.action === "accounts") {
      const { data } = await sb.from("sverka_prices").select("account,updated_at,items");
      const info = Object.fromEntries((data || []).map((r) => [r.account, { at: r.updated_at, n: (r.items || []).length }]));
      return json({ admin, default: cfg.default_account || (accs[0]?.name ?? null), accounts: accs.map((a) => ({ name: a.name, ...(info[a.name] || {}) })) });
    }
    if (body.action === "prices") {
      if (body.account && body.account !== cfg.default_account && accs.some((a) => a.name === body.account))
        await sb.from("sverka_config").update({ default_account: body.account }).eq("id", 1);
      const { data } = await sb.from("sverka_prices").select("items,updated_at").eq("account", body.account).maybeSingle();
      return json({ items: data?.items || [], at: data?.updated_at || null });
    }
    if (body.action === "refresh") {
      const acc = accs.find((a) => a.name === body.account);
      if (!acc) return json({ error: "Аккаунт не найден" }, 400);
      const items = await loadGoods(acc);
      const at = new Date().toISOString();
      const { error } = await sb.from("sverka_prices").upsert({ account: acc.name, items, updated_at: at });
      if (error) throw new Error(error.message);
      return json({ items, at });
    }
    if (body.action === "goods_raw") {
      if (!admin) return json({ error: "Только для администратора" }, 403);
      const acc = accs.find((a) => a.name === body.account) || accs[0];
      const h: Record<string, string> = { ...CB_H, "Content-Type": "application/json" };
      if (acc.license_key) h["X-License-Key"] = acc.license_key;
      const s = await fetch(CB + "/cashier/signin", { method: "POST", headers: h, body: JSON.stringify({ login: acc.login, password: acc.password }) });
      const token = (await s.json()).access_token;
      const r = await fetch(`${CB}/goods?offset=0&limit=3`, { headers: { ...h, Authorization: "Bearer " + token } });
      return json(await r.json());
    }
    if (body.action === "recognize") {
      if (!Array.isArray(body.images) || !body.images.length) return json({ error: "Нет фото" }, 400);
      return json(await recognize(cfg.anthropic_key, body.images.slice(0, 6), Array.isArray(body.catalog) ? body.catalog : []));
    }
    return json({ error: "Неизвестное действие" }, 400);
  } catch (e) {
    return json({ error: e instanceof Error ? e.message : String(e) }, 500);
  }
});
