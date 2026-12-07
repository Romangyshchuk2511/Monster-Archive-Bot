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
        { text: "2026", callback_data: "year:2026" },
        { text: "2025", callback_data: "year:2025" },
        { text: "2024", callback_data: "year:2024" },
        { text: "2023", callback_data: "year:2023" },
      ],
      [
        { text: "❓ Невідомо", callback_data: "year:Невідомо" },
        { text: "✍️ Інший рік", callback_data: "year:CUSTOM" },
      ],
    ],
  });
}

async function downloadPhoto(fileId) {
  const infoRes = await fetch(
    `https://api.telegram.org/bot${TELEGRAM_TOKEN}/getFile?file_id=${fileId}`
  );
  const info = await infoRes.json();
  if (!info.ok) return null;

  const imgRes = await fetch(
    `https://api.telegram.org/file/bot${TELEGRAM_TOKEN}/${info.result.file_path}`
  );
  const buf = Buffer.from(await imgRes.arrayBuffer());
  return {
    mimeType: imgRes.headers.get("content-type") || "image/jpeg",
    base64: buf.toString("base64"),
  };
}

async function identifyFlavor(userText, img) {
  if (!GEMINI_API_KEY) return { found: false };
  const url = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${GEMINI_API_KEY}`;
  const instruction =
    "Визнач офіційну назву смаку Monster Energy за фото, описом або назвою через пошук Google. " +
    'Відповідай СТРОГО JSON: {"found": true, "flavor": "Офіційна назва", "notes": "Короткий опис українською у 1 реченні"} або {"found": false}.';

  const parts = [
    { text: userText ? `Запит: ${userText}` : "Визнач смак Monster Energy на цьому фото." },
  ];
  if (img) {
    parts.push({ inline_data: { mime_type: img.mimeType, data: img.base64 } });
  }

  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      system_instruction: { parts: [{ text: instruction }] },
      contents: [{ parts }],
      tools: [{ google_search: {} }],
      generationConfig: { temperature: 0.1 },
    }),
  });

  const json = await res.json();
  const raw = json?.candidates?.[0]?.content?.parts?.[0]?.text || "";
  try {
    const cleaned = raw.replace(/```json|```/gi, "").trim();
    return JSON.parse(cleaned.slice(cleaned.indexOf("{"), cleaned.lastIndexOf("}") + 1));
  } catch {
    return { found: false };
  }
}

async function finalizeAdd(db, chatId, uid, flavor, rawCountry, rawYear) {
  const country = normText(rawCountry);
  const year = normYear(rawYear);
  if (!year) {
    await sendTg(chatId, "Некоректний рік. Введи 4 цифри (наприклад, 2025) або «Невідомо».");
    return;
  }

  const list = db.collections[uid] || [];
  const dup = list.some(
    (x) =>
      x.flavor.toLowerCase() === flavor.toLowerCase() &&
      x.country.toLowerCase() === country.toLowerCase() &&
      String(x.year).toLowerCase() === year.toLowerCase()
  );

  if (dup) {
    await sendTg(
      chatId,
      `🚫 Повторка! *${flavor}* | *${country}* | *${year}* уже є у колекції.`,
      "Markdown"
    );
    return;
  }

  const price = estimatePrice(country, year);
  list.push({ flavor, country, year, price, addedAt: new Date().toISOString() });
  db.collections[uid] = list;
  saveDb(db);

  const total = calcTotal(list);
  await sendTg(
    chatId,
    `🎉 Додано!\n🥫 *${flavor}*\n🌍 *${country}* | 📅 *${year}*\n💵 Оцінка: *~${price} грн*\n📊 Всього: *${list.length} шт.* (~${total} грн)`,
    "Markdown"
  );
}

app.get("/", (req, res) => {
  res.send("Monster TG Bot is running!");
});

app.post("/webhook", async (req, res) => {
  res.status(200).send("ok");

  try {
    const body = req.body;
    if (!body) return;

    const db = loadDb();

    if (body.callback_query) {
      const cb = body.callback_query;
      const chatId = cb.message.chat.id;
      const uid = String(cb.from.id);
      await answerCb(cb.id);
      if (!isAllowed(uid)) return;

      db.users[uid] = formatUser(cb.from);
      const pending = db.pending[uid];
      if (!pending) {
        await sendTg(chatId, "⏳ Час очікування вийшов. Надішли банку ще раз.");
        saveDb(db);
        return;
      }

      const data = cb.data || "";
      if (data.startsWith("country:")) {
        const chosen = data.slice(8);
        if (chosen === "CUSTOM") {
          db.pending[uid] = { ...pending, step: "waiting_country_custom" };
          saveDb(db);
          await sendTg(chatId, "✍️ Напиши країну виробника одним повідомленням:");
        } else {
          db.pending[uid] = { ...pending, step: "waiting_year", country: chosen };
          saveDb(db);
          await sendYearButtons(chatId, `🌍 Країна: *${chosen}*\n📅 Обери *рік випуску*:`);
        }
      } else if (data.startsWith("year:")) {
        const chosenYear = data.slice(5);
        if (chosenYear === "CUSTOM") {
          db.pending[uid] = { ...pending, step: "waiting_year_custom" };
          saveDb(db);
          await sendTg(chatId, "✍️ Напиши рік випуску (наприклад: 2023):");
        } else {
          delete db.pending[uid];
          await finalizeAdd(db, chatId, uid, pending.flavor, pending.country, chosenYear);
        }
      }
      return;
    }

    if (!body.message) return;

    const msg = body.message;
    const chatId = msg.chat.id;
    const uid = String(msg.from.id);
    const text = (msg.text || msg.caption || "").trim();

    if (!isAllowed(uid)) {
      await sendTg(chatId, "🔒 Бот приватний — доступ лише для своїх.");
      return;
    }

    db.users[uid] = formatUser(msg.from);
    saveDb(db);

    if (text === "/start") {
      delete db.pending[uid];
      saveDb(db);
      await sendTg(
        chatId,
        "⚡ Привіт! Кидай фото банки, назву або опис смаку Monster Energy.\n" +
          "Визначу смак, спитаю країну і рік, перевірю повторку і порахую вартість.\n\n" +
          "/collection — твоя колекція\n" +
          "/top — топ друзів за вартістю 🏆\n" +
          "/remove Назва | Країна | Рік — видалити\n" +
          "/cancel — скасувати"
      );
      return;
    }

    if (text === "/cancel") {
      delete db.pending[uid];
      saveDb(db);
      await sendTg(chatId, "❌ Скасовано.");
      return;
    }

    if (text === "/collection") {
      const list = db.collections[uid] || [];
      if (!list.length) {
        await sendTg(chatId, "Колекція порожня. Надішли фото, опис або назву банки!");
      } else {
        const total = calcTotal(list);
        const lines = list.map(
          (x, i) =>
            `${i + 1}. ${x.flavor} | ${x.country} | ${x.year} (~${
              x.price || estimatePrice(x.country, x.year)
            } грн)`
        );
        await sendTg(
          chatId,
          `🥫 *Твоя колекція (${list.length} шт.)*\n💰 Вартість: *~${total} грн*\n\n${lines.join(
            "\n"
          )}`,
          "Markdown"
        );
      }
      return;
    }

    if (text === "/top") {
      const entries = [];
      for (const [id, list] of Object.entries(db.collections)) {
        if (Array.isArray(list) && list.length > 0) {
          entries.push({
            name: db.users[id] || `User ${id}`,
            count: list.length,
            total: calcTotal(list),
          });
        }
      }
      entries.sort((a, b) => b.total - a.total || b.count - a.count);

      if (!entries.length) {
        await sendTg(chatId, "🏆 Топ поки порожній.");
      } else {
        const medals = ["🥇", "🥈", "🥉"];
        const lines = entries.map(
          (e, i) => `${medals[i] || `${i + 1}.`} *${e.name}* — *${e.total} грн* (${e.count} шт.)`
        );
        await sendTg(chatId, `🏆 *ТОП КОЛЕКЦІЙ*\n\n${lines.join("\n")}`, "Markdown");
      }
      return;
    }

    if (text.toLowerCase().startsWith("/remove ")) {
      const parts = text.slice(8).split("|").map((s) => s.trim().toLowerCase());
      const list = db.collections[uid] || [];
      const idx = list.findIndex(
        (x) =>
          (!parts[0] || x.flavor.toLowerCase().includes(parts[0])) &&
          (!parts[1] || x.country.toLowerCase() === parts[1]) &&
          (!parts[2] || String(x.year).toLowerCase() === parts[2])
      );
      if (idx !== -1) {
        list.splice(idx, 1);
        db.collections[uid] = list;
        saveDb(db);
        await sendTg(chatId, "🗑️ Запис видалено.");
      } else {
        await sendTg(chatId, "Не знайшов такого запису.");
      }
      return;
    }

    const pending = db.pending[uid];
    if (pending && text && !text.startsWith("/")) {
      if (pending.step === "waiting_country_custom") {
        const c = normText(text);
        db.pending[uid] = { ...pending, step: "waiting_year", country: c };
        saveDb(db);
        await sendYearButtons(chatId, `🌍 Країна: *${c}*\n📅 Вкажи *рік випуску*:`);
        return;
      }
      if (pending.step === "waiting_year" || pending.step === "waiting_year_custom") {
        delete db.pending[uid];
        await finalizeAdd(db, chatId, uid, pending.flavor, pending.country, text);
        return;
      }
    }

    let img = null;
    if (msg.photo?.length > 0) {
      img = await downloadPhoto(msg.photo[msg.photo.length - 1].file_id);
    }
    if (!text && !img) {
      await sendTg(chatId, "Надішли текст, опис або фото банки Monster Energy.");
      return;
    }

    await sendTg(chatId, "🔍 Шукаю точний смак...");
    const found = await identifyFlavor(text, img);
    if (!found?.found || !found?.flavor) {
      await sendTg(chatId, "😕 Не вдалося визначити смак. Спробуй інше фото або чіткіший опис.");
      return;
    }

    const existing = (db.collections[uid] || []).filter(
      (x) => x.flavor.toLowerCase() === found.flavor.toLowerCase()
    );
    db.pending[uid] = { step: "waiting_country", flavor: found.flavor, country: "" };
    saveDb(db);

    let prompt = `✅ Визначив смак: *${found.flavor}*\n`;
    if (found.notes) prompt += `_${found.notes}_\n\n`;
    if (existing.length > 0) {
      prompt += `ℹ️ У колекції вже є: *${existing.map((e) => `${e.country} (${e.year})`).join(", ")}*.\n`;
    }
    prompt += "🌍 Обери *країну виробника* (або напиши текстом):";

    await sendCountryButtons(chatId, prompt);
  } catch (err) {
    console.error("Webhook error:", err);
  }
});

app.listen(PORT, () => {
  console.log(`Server listening on port ${PORT}`);
});
