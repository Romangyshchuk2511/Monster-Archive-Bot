import express from "express";
import fs from "fs";
import path from "path";

const app = express();
app.use(express.json({ limit: "20mb" }));

const PORT = process.env.PORT || 3000;
const TELEGRAM_TOKEN = (process.env.TELEGRAM_TOKEN || "").trim();
const GEMINI_API_KEY = (process.env.GEMINI_API_KEY || "").trim();
const GEMINI_MODEL = (process.env.GEMINI_MODEL || "gemini-3.5-flash-lite").trim();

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
  } catch (err) {
    console.error("loadDb error:", err.message);
    return { users: {}, collections: {}, pending: {} };
  }
}

function saveDb(db) {
  try {
    fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2), "utf8");
  } catch (err) {
    console.error("saveDb error:", err.message);
  }
}

function calcTotal(list = []) {
  return list.reduce((sum, item) => sum + (Number(item.price) || 0), 0);
}

function escapeMd(text = "") {
  return String(text).replace(/([_*`\[])/g, "\\$1");
}

async function sendTg(chatId, text, parseMode = null) {
  if (!TELEGRAM_TOKEN) {
    console.error("Missing TELEGRAM_TOKEN");
    return;
  }

  const url = `https://api.telegram.org/bot${TELEGRAM_TOKEN}/sendMessage`;
  const payload = {
    chat_id: chatId,
    text: String(text),
  };
  if (parseMode) {
    payload.parse_mode = parseMode;
  }

  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const data = await res.json();

    if (!data.ok && parseMode) {
      console.warn(
        "Markdown parse failed, retrying plain text:",
        data.description
      );
      const retryRes = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ chat_id: chatId, text: String(text) }),
      });
      const retryData = await retryRes.json();
      if (!retryData.ok) {
        console.error("Telegram plain text retry failed:", retryData);
      }
    } else if (!data.ok) {
      console.error("Telegram sendMessage error:", data);
    }
  } catch (err) {
    console.error("sendTg network error:", err.message);
  }
}

async function downloadTelegramPhotoAsBase64(fileId) {
  const infoUrl = `https://api.telegram.org/bot${TELEGRAM_TOKEN}/getFile?file_id=${encodeURIComponent(
    fileId
  )}`;
  const infoRes = await fetch(infoUrl);
  const info = await infoRes.json();

  if (!info.ok || !info.result?.file_path) {
    throw new Error("Не вдалося отримати файл фото з Telegram");
  }

  const fileUrl = `https://api.telegram.org/file/bot${TELEGRAM_TOKEN}/${info.result.file_path}`;
  const imgRes = await fetch(fileUrl);
  if (!imgRes.ok) {
    throw new Error(`Помилка завантаження фото: ${imgRes.status}`);
  }

  const arrayBuffer = await imgRes.arrayBuffer();
  const base64 = Buffer.from(arrayBuffer).toString("base64");
  const ext = path.extname(info.result.file_path).toLowerCase();
  const mimeType =
    ext === ".png" ? "image/png" : ext === ".webp" ? "image/webp" : "image/jpeg";

  return { mimeType, data: base64 };
}

function extractJsonObject(rawText = "") {
  const cleaned = rawText
    .replace(/```json\s*/gi, "")
    .replace(/```\s*/g, "")
    .trim();

  try {
    return JSON.parse(cleaned);
  } catch {
    const match = cleaned.match(/\{[\s\S]*\}/);
    if (!match) {
      throw new Error("Gemini повернув відповідь без валідного JSON");
    }
    return JSON.parse(match[0]);
  }
}

async function analyzeMonsterWithGemini({ text = "", photo = null }) {
  if (!GEMINI_API_KEY) {
    throw new Error("Відсутній GEMINI_API_KEY");
  }

  const prompt = [
    "Ти експерт з колекціонування банок Monster Energy.",
    "Проаналізуй запит користувача (опис/назву смаку та/або фото банки) і поверни ВИКЛЮЧНО чистий JSON без зайвого тексту та без markdown-блоків:",
    "{",
    '  "is_monster": true,',
    '  "flavor": "точна назва смаку Monster Energy",',
    '  "country": "країна походження або Невідомо",',
    '  "year": "орієнтовний рік або Невідомо",',
    '  "price": 120,',
    '  "rarity": "Звичайна / Рідкісна / Імпорт",',
    '  "notes": "короткий коментар українською (1 речення)"',
    "}",
    'Ціну вказуй орієнтовно в гривнях (UAH) числом для колекційного/ринкового стану в Україні. Якщо це не Monster Energy — постав "is_monster": false.',
    text
      ? `Текст від користувача: ${text}`
      : "Користувач надіслав фото банки без тексту.",
  ].join("\n");

  const parts = [{ text: prompt }];
  if (photo) {
    parts.push({
      inlineData: {
        mimeType: photo.mimeType,
        data: photo.data,
      },
    });
  }

  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
    GEMINI_MODEL
  )}:generateContent?key=${encodeURIComponent(GEMINI_API_KEY)}`;

  const res = await fetch(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      contents: [{ role: "user", parts }],
      generationConfig: {
        temperature: 0.3,
        responseMimeType: "application/json",
      },
    }),
  });

  const data = await res.json();
  if (!res.ok) {
    throw new Error(data?.error?.message || `Gemini API HTTP ${res.status}`);
  }

  const rawText =
    data?.candidates?.[0]?.content?.parts
      ?.map((p) => p.text || "")
      .join("")
      .trim() || "";

  console.log("GEMINI RAW:", rawText);
  return extractJsonObject(rawText);
}

app.get("/", (req, res) => {
  res.send("Monster Archive Bot is running!");
});

app.post("/webhook", async (req, res) => {
  res.status(200).send("ok");

  try {
    const body = req.body;
    if (!body) return;

    console.log("WEBHOOK UPDATE:", body.update_id);

    const msg = body.message || body.edited_message;
    if (!msg || !msg.chat?.id) return;

    const chatId = msg.chat.id;
    const from = msg.from || {};
    const uid = String(from.id || chatId);

    if (ALLOWED_USER_IDS.length > 0 && !ALLOWED_USER_IDS.includes(uid)) {
      console.log("Blocked user:", uid);
      return;
    }

    const db = loadDb();
    const displayName =
      [from.first_name, from.last_name].filter(Boolean).join(" ") ||
      from.username ||
      `User ${uid}`;

    db.users[uid] = {
      id: uid,
      name: displayName,
      username: from.username || null,
    };
    if (!Array.isArray(db.collections[uid])) {
      db.collections[uid] = [];
    }
    saveDb(db);

    const text = (msg.text || msg.caption || "").trim();
    const photos = msg.photo || [];

    if (text === "/start") {
      await sendTg(
        chatId,
        [
          "Привіт! Я *Monster Archive Bot* 🥫",
          "",
          "Надішли мені *фото банки Monster Energy* або *назву смаку текстом* (наприклад, `Ultra Peachy Keen`), і я визначу смак, країну, орієнтовну ціну та додам банку в твою колекцію.",
          "",
          "Команди:",
          "/collection — твоя колекція та загальна вартість",
          "/top — топ колекціонерів",
        ].join("\n"),
        "Markdown"
      );
      return;
    }

    if (text === "/collection") {
      const list = db.collections[uid];
      if (!list.length) {
        await sendTg(
          chatId,
          "Твоя колекція поки порожня 🫙\nСкинь фото банки або напиши назву смаку, щоб додати першу!"
        );
        return;
      }

      const total = calcTotal(list);
      const lines = list
        .slice(-15)
        .map(
          (item, idx) =>
            `${idx + 1}. ${escapeMd(item.flavor)} (${escapeMd(
              item.country || "—"
            )}) — ~${Number(item.price) || 0} грн`
        )
        .join("\n");

      await sendTg(
        chatId,
        `🥫 *Твоя колекція* (${list.length} шт., ~${total} грн):\n\n${lines}`,
        "Markdown"
      );
      return;
    }

    if (text === "/top") {
      const ranking = Object.keys(db.collections)
        .map((userId) => {
          const items = db.collections[userId] || [];
          return {
            name: db.users[userId]?.name || `User ${userId}`,
            count: items.length,
            total: calcTotal(items),
          };
        })
        .filter((r) => r.count > 0)
        .sort((a, b) => b.count - a.count || b.total - a.total)
        .slice(0, 10);

      if (!ranking.length) {
        await sendTg(chatId, "У топі поки немає жодної банки.");
        return;
      }

      const board = ranking
        .map(
          (r, i) =>
            `${i + 1}. *${escapeMd(r.name)}* — ${r.count} шт. (~${r.total} грн)`
        )
        .join("\n");

      await sendTg(chatId, `🏆 *Топ колекціонерів:*\n\n${board}`, "Markdown");
      return;
    }

    if (!text && photos.length === 0) {
      await sendTg(
        chatId,
        "Надішли фото банки Monster Energy або напиши назву смаку текстом."
      );
      return;
    }

    await sendTg(chatId, "⏳ Аналізую банку через Gemini...");

    let photoPayload = null;
    if (photos.length > 0) {
      const bestPhoto = photos[photos.length - 1];
      photoPayload = await downloadTelegramPhotoAsBase64(bestPhoto.file_id);
    }

    const ai = await analyzeMonsterWithGemini({
      text,
      photo: photoPayload,
    });

    if (ai.is_monster === false) {
      await sendTg(
        chatId,
        `Схоже, це не Monster Energy 🤔 ${
          ai.notes || "Спробуй інше фото або назву смаку."
        }`
      );
      return;
    }

    const flavor = String(ai.flavor || text || "Невідомий смак").trim();
    const country = String(ai.country || "Невідомо").trim();
    const year = String(ai.year || "Невідомо").trim();
    const price = Number(ai.price) || 0;
    const rarity = String(ai.rarity || "Звичайна").trim();

    const entry = {
      flavor,
      country,
      year,
      price,
      rarity,
      addedAt: new Date().toISOString(),
    };

    db.collections[uid].push(entry);
    saveDb(db);

    const total = calcTotal(db.collections[uid]);

    await sendTg(
      chatId,
      [
        "🎉 Додано!",
        `🥫 *${escapeMd(flavor)}*`,
        `🌍 *${escapeMd(country)}* (${escapeMd(year)})`,
        `💎 Рідкісність: ${escapeMd(rarity)}`,
        `💰 Орієнтовна ціна: ~${price} грн`,
        `📦 Усього в колекції: ${db.collections[uid].length} шт. (~${total} грн)`,
      ].join("\n"),
      "Markdown"
    );
  } catch (err) {
    console.error("Webhook processing error:", err);
    const chatId =
      req.body?.message?.chat?.id || req.body?.edited_message?.chat?.id;
    if (chatId) {
      await sendTg(
        chatId,
        `⚠️ Сталася помилка під час обробки запиту: ${err.message}`
      );
    }
  }
});

app.listen(PORT, () => {
  console.log(`Server listening on port ${PORT}`);
});
