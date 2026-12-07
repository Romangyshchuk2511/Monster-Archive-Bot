import express from "express";
import fs from "fs";
import path from "path";

const app = express();
app.use(express.json({ limit: "15mb" }));

const PORT = process.env.PORT || 3000;
const TELEGRAM_TOKEN = process.env.TELEGRAM_TOKEN;
const GEMINI_API_KEY = process.env.GEMINI_API_KEY;

const ALLOWED_USER_IDS = (process.env.ALLOWED_USER_IDS || "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

const DB_FILE = path.resolve("./data/db.json");
fs.mkdirSync(path.dirname(DB_FILE), { recursive: true });

function loadDb() {
  try {
    if (!fs.existsSync(DB_FILE)) {
      return { users: {}, collections: {}, pending: {} };
    }
    const raw = JSON.parse(fs.readFileSync(DB_FILE, "utf8"));
    return {
      users: raw.users || {},
      collections: raw.collections || {},
      pending: raw.pending || {},
    };
  } catch {
    return { users: {}, collections: {}, pending: {} };
  }
}

function saveDb(db) {
  fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2), "utf8");
}

function isAllowed(uid) {
  return ALLOWED_USER_IDS.length === 0 || ALLOWED_USER_IDS.includes(String(uid));
}

function formatUser(from) {
  if (!from) return "Гравець";
  if (from.username) return `@${from.username}`;
  return [from.first_name, from.last_name].filter(Boolean).join(" ") || `User ${from.id}`;
}

async function sendTg(chatId, text, parseMode = "", replyMarkup = null) {
  if (!TELEGRAM_TOKEN) return;
  const payload = { chat_id: chatId, text };
  if (parseMode) payload.parse_mode = parseMode;
  if (replyMarkup) payload.reply_markup = replyMarkup;

  await fetch(`https://api.telegram.org/bot${TELEGRAM_TOKEN}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
}

async function answerCb(cbId) {
  if (!TELEGRAM_TOKEN) return;
  await fetch(`https://api.telegram.org/bot${TELEGRAM_TOKEN}/answerCallbackQuery`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ callback_query_id: cbId }),
  });
}

function estimatePrice(country, year) {
  const c = String(country || "").toLowerCase();
  let base = 85;
  if (
    c.includes("польщ") ||
    c.includes("польш") ||
    c.includes("німеч") ||
    c.includes("немец") ||
    c.includes("герман") ||
    c.includes("нідерланд") ||
    c.includes("нидерланд")
  ) {
    base = 75;
  } else if (c.includes("ірланд") || c.includes("ирланд") || c.includes("великобритан")) {
    base = 95;
  } else if (c.includes("сша") || c.includes("америк") || c.includes("канад")) {
    base = 165;
  } else if (c.includes("япон") || c.includes("коре")) {
    base = 190;
  } else if (c && c !== "не вказано" && c !== "не указано") {
    base = 120;
  }

  const yr = parseInt(year, 10);
  if (!isNaN(yr) && yr <= 2026) base += Math.min(250, Math.max(0, 2026 - yr) * 35);
  return base;
}

function calcTotal(list) {
  return list.reduce(
    (sum, item) => sum + (Number(item.price) || estimatePrice(item.country, item.year)),
    0
  );
}

function normText(s) {
  return String(s || "")
    .trim()
    .replace(/\s+/g, " ")
    .replace(/^./, (ch) => ch.toUpperCase());
}

function normYear(raw) {
  const c = String(raw || "").trim().toLowerCase();
  if (["невідомо", "неизвестно", "хз", "unknown", "-"].includes(c)) return "Невідомо";
  const m = c.match(/\b(19[89]\d|20[0-3]\d)\b/);
  return m ? m[1] : "";
}

async function sendCountryButtons(chatId, text) {
  await sendTg(chatId, text, "Markdown", {
    inline_keyboard: [
      [
        { text: "🇵🇱 Польща", callback_data: "country:Польща" },
        { text: "🇺🇸 США", callback_data: "country:США" },
        { text: "🇩🇪 Німеччина", callback_data: "country:Німеччина" },
      ],
      [
        { text: "🇮🇪 Ірландія", callback_data: "country:Ірландія" },
        { text: "🇳🇱 Нідерланди", callback_data: "country:Нідерланди" },
        { text: "🇯🇵 Японія", callback_data: "country:Японія" },
      ],
      [{ text: "✍️ Інша країна", callback_data: "country:CUSTOM" }],
    ],
  });
}

async function sendYearButtons(chatId, text) {
  await sendTg(chatId, text, "Markdown", {
    inline_keyboard: [
      [
        { text: "2
