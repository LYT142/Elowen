/* =========================================================
   Elowen · 社交聊天 APP（QQ + Kelivo 混合风格 · 按角色卡 world 隔离）
   ========================================================= */

(function () {
  "use strict";

  const CHAT_UI_KEY = "elowen_chat_ui_v1";
  const DEFAULT_CHAT_UI = {
    themeMode: "dark",
    bubbleColor: "#ececef",
    fontSize: 13,
    radius: 14,
    backgroundId: null,
    bgOpacity: 0.36,
    bgBlur: 4,
    showAvatar: true,
    timeFormat: "24h"
  };

  const EMOJI_LIST = [
    "🙂", "😂", "🥺", "😳", "😤", "😴",
    "❤️", "✨", "🌙", "☕", "🎧", "📷",
    "👍", "🙏", "👀", "💬", "🌧️", "🤍"
  ];

  const BUBBLE_COLOR_PRESETS = [
    { label: "雾白", color: "#ececef" },
    { label: "QQ晴蓝", color: "#0099ff" },
    { label: "深炭", color: "#27272a" },
    { label: "青苔", color: "#2f4f4f" },
    { label: "暖沙", color: "#e5dccb" },
    { label: "绛灰", color: "#523b44" }
  ];

  const chatState = {
    activeContactId: null,
    searchQuery: "",
    replyingTo: null,
    emojiOpen: false,
    generatingKeys: new Set()
  };

  function getEngine() {
    return window.ElowenEngine;
  }

  /* -------------------- Chat UI 设置持久化 -------------------- */
  function loadChatUI() {
    try {
      const raw = localStorage.getItem(CHAT_UI_KEY);
      if (!raw) return { ...DEFAULT_CHAT_UI };
      const parsed = JSON.parse(raw);
      return { ...DEFAULT_CHAT_UI, ...(parsed && typeof parsed === "object" ? parsed : {}) };
    } catch (_) {
      return { ...DEFAULT_CHAT_UI };
    }
  }

  function saveChatUI(nextUi) {
    const merged = { ...DEFAULT_CHAT_UI, ...nextUi };
    localStorage.setItem(CHAT_UI_KEY, JSON.stringify(merged));
    return merged;
  }

  function getEffectiveUI(thread) {
    const globalUi = loadChatUI();
    if (thread && thread.ui && typeof thread.ui === "object") {
      return { ...globalUi, ...thread.ui };
    }
    return globalUi;
  }

  function isLightColor(hex) {
    const clean = String(hex || "").replace("#", "");
    if (clean.length !== 6) return true;
    const r = parseInt(clean.slice(0, 2), 16);
    const g = parseInt(clean.slice(2, 4), 16);
    const b = parseInt(clean.slice(4, 6), 16);
    const lum = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
    return lum > 0.62;
  }

  /* -------------------- 世界书与联系人工具 -------------------- */
  function inferDefaultActivity(fields) {
    const text = `${(fields && fields.personality) || ""} ${(fields && fields.description) || ""} ${(fields && fields.scenario) || ""}`;
    if (/(活泼|话痨|外向|爱分享|社交|网红|热情|粘人|元气)/.test(text)) return "high";
    if (/(寡言|高冷|疏离|沉默|内向|神秘|深居简出|冷淡|失踪)/.test(text)) return "low";
    return "medium";
  }

  function buildNewContactRecord(E, cardId, baseObj) {
    const ownerCard = (E.globalState.cards[cardId] && E.globalState.cards[cardId].card) || {};
    const fields = baseObj.cardFields || { name: baseObj.name };
    return {
      pinned: false,
      muted: false,
      unread: 0,
      onlineStatus: "在线",
      activity: inferDefaultActivity(fields),
      affinity: E.inferInitialAffinity ? E.inferInitialAffinity(fields, ownerCard) : 30,
      relations: [],
      ...baseObj
    };
  }

  function ensureWorldChatStructures(cardId) {
    const E = getEngine();
    if (!E || !cardId || !E.globalState.cards[cardId]) return null;
    const world = E.globalState.cards[cardId].world;
    if (!Array.isArray(world.contacts)) world.contacts = [];
    if (!world.chatThreads || typeof world.chatThreads !== "object") world.chatThreads = {};
    if (!Array.isArray(world.worldbooks)) world.worldbooks = [];
    if (typeof world.includeSelfAsContact !== "boolean") world.includeSelfAsContact = false;
    return world;
  }

  function getCurrentCardId() {
    const E = getEngine();
    return E ? E.globalState.activeCardId : null;
  }

  function buildCardFieldsSnapshot(card) {
    const c = card || {};
    return {
      name: String(c.name || "").trim(),
      description: String(c.description || "").trim(),
      personality: String(c.personality || c.traits || "").trim(),
      scenario: String(c.scenario || "").trim(),
      mes_example: String(c.mes_example || c.speech_examples || "").trim()
    };
  }

  function getContactResolvedFields(contact) {
    const E = getEngine();
    if (!contact) return buildCardFieldsSnapshot({});
    if (contact.sourceType === "boundCard" && contact.boundCardId && E.globalState.cards[contact.boundCardId]) {
      const boundCard = E.globalState.cards[contact.boundCardId].card;
      const snap = buildCardFieldsSnapshot(boundCard);
      contact.cardFields = snap;
      if (snap.name) contact.name = snap.name;
      return snap;
    }
    if (contact.sourceType === "self" && E.globalState.activeCardId && E.globalState.cards[E.globalState.activeCardId]) {
      const ownerCard = E.globalState.cards[E.globalState.activeCardId].card;
      const snap = buildCardFieldsSnapshot(ownerCard);
      contact.cardFields = snap;
      if (snap.name) contact.name = snap.name;
      return snap;
    }
    return buildCardFieldsSnapshot(contact.cardFields || { name: contact.name });
  }

  function ensureThread(world, contactId) {
    if (!world.chatThreads) world.chatThreads = {};
    if (!world.chatThreads[contactId]) {
      world.chatThreads[contactId] = {
        contactId,
        summary: "",
        summarizedCount: 0,
        ui: null,
        messages: []
      };
    }
    const t = world.chatThreads[contactId];
    if (!Array.isArray(t.messages)) t.messages = [];
    if (typeof t.summary !== "string") t.summary = "";
    if (typeof t.summarizedCount !== "number") t.summarizedCount = 0;
    return t;
  }

  function syncSelfContactForCard(cardId, enabled) {
    const E = getEngine();
    if (!E || !cardId || !E.globalState.cards[cardId]) return;
    const entry = E.globalState.cards[cardId];
    const world = ensureWorldChatStructures(cardId);
    world.includeSelfAsContact = !!enabled;

    const existingIdx = world.contacts.findIndex((c) => c.sourceType === "self");
    if (enabled) {
      const snap = buildCardFieldsSnapshot(entry.card);
      if (existingIdx === -1) {
        world.contacts.push(buildNewContactRecord(E, cardId, {
          id: `ct_self_${cardId}`,
          name: snap.name || "我",
          sourceType: "self",
          boundCardId: cardId,
          onlineStatus: "本人分身",
          cardFields: snap
        }));
      } else {
        world.contacts[existingIdx].name = snap.name || "我";
        world.contacts[existingIdx].cardFields = snap;
      }
    } else if (existingIdx !== -1) {
      const removed = world.contacts.splice(existingIdx, 1)[0];
      if (chatState.activeContactId === removed.id) {
        chatState.activeContactId = null;
      }
    }
    E.persistCardArchive(cardId);
  }

  function syncBoundContactsAcrossAllCards(updatedCardId) {
    const E = getEngine();
    if (!E || !updatedCardId || !E.globalState.cards[updatedCardId]) return;
    const updatedCard = E.globalState.cards[updatedCardId].card;
    const snap = buildCardFieldsSnapshot(updatedCard);

    Object.keys(E.globalState.cards).forEach((cid) => {
      const w = ensureWorldChatStructures(cid);
      let changed = false;
      w.contacts.forEach((ct) => {
        if (
          (ct.sourceType === "boundCard" && ct.boundCardId === updatedCardId) ||
          (ct.sourceType === "self" && cid === updatedCardId)
        ) {
          ct.name = snap.name || ct.name;
          ct.cardFields = snap;
          changed = true;
        }
      });
      if (changed) E.persistCardArchive(cid);
    });
  }

  /* -------------------- 世界书解析与关键词触发 -------------------- */
  function parseWorldbookJson(rawObj, fileName) {
    const entries = [];
    if (!rawObj || typeof rawObj !== "object") return entries;
    const rawEntries = Array.isArray(rawObj.entries)
      ? rawObj.entries
      : (rawObj.entries && typeof rawObj.entries === "object" ? Object.values(rawObj.entries) : []);

    const bookName = String(rawObj.name || fileName || "上传世界书").replace(/\.json$/i, "");
    rawEntries.forEach((item, idx) => {
      if (!item || typeof item !== "object") return;
      const content = String(item.content || "").trim();
      if (!content) return;
      const keys = Array.isArray(item.keys)
        ? item.keys.map((k) => String(k || "").trim()).filter(Boolean)
        : (typeof item.key === "string" ? item.key.split(/[,，]/).map((k) => k.trim()).filter(Boolean) : []);
      const secKeys = Array.isArray(item.secondary_keys)
        ? item.secondary_keys.map((k) => String(k || "").trim()).filter(Boolean)
        : (Array.isArray(item.keysecondary) ? item.keysecondary.map((k) => String(k || "").trim()).filter(Boolean) : []);
      const comment = String(item.comment || item.name || keys[0] || `条目 ${idx + 1}`).trim();
      const enabled = item.disable === true ? false : (item.enabled !== false);

      entries.push({
        id: `wb_${Date.now()}_${idx}_${Math.random().toString(36).slice(2, 6)}`,
        bookName,
        comment,
        keys,
        secondary_keys: secKeys,
        content,
        constant: Boolean(item.constant),
        enabled,
        selective: Boolean(item.selective)
      });
    });
    return entries;
  }

  function getCardAllWorldbookEntries(cardId) {
    const E = getEngine();
    if (!E || !cardId || !E.globalState.cards[cardId]) return [];
    const entry = E.globalState.cards[cardId];
    const embedded = (entry.card.character_book && Array.isArray(entry.card.character_book.entries))
      ? entry.card.character_book.entries.map((e, i) => ({
          ...e,
          id: e.id || `emb_${i}`,
          sourceLabel: "角色卡世界书"
        }))
      : [];
    const uploaded = Array.isArray(entry.world.worldbooks)
      ? entry.world.worldbooks.map((e, i) => ({
          ...e,
          id: e.id || `up_${i}`,
          sourceLabel: e.bookName || "上传世界书"
        }))
      : [];
    return [...embedded, ...uploaded];
  }

  function isLikelyCharacterEntry(wbEntry) {
    const title = String(wbEntry.comment || "");
    const text = `${title}\n${wbEntry.content || ""}`;
    if (/(人物|角色|好友|联系人|同学|同事|伴侣|哥哥|姐姐|弟弟|妹妹|老师|医生|上司|邻居|性格|外貌|说话|口癖|NPC|character|person)/i.test(text)) {
      return true;
    }
    if (title.length >= 2 && title.length <= 12 && !/(规则|背景|地点|世界观|系统|rule|setting|lore)/i.test(title)) {
      return true;
    }
    return false;
  }

  function extractCardFieldsFromWbEntry(wbEntry) {
    const raw = String(wbEntry.content || "").trim();
    const nameGuess = String(wbEntry.comment || (wbEntry.keys && wbEntry.keys[0]) || "未命名")
      .replace(/^(人物|角色|NPC)[：:\s-]*/i, "")
      .trim()
      .slice(0, 24);

    const persMatch = raw.match(/(?:性格|Personality)\s*[:：]\s*([^\n]+)/i);
    const scenMatch = raw.match(/(?:场景|关系|Scenario|背景)\s*[:：]\s*([^\n]+)/i);
    const exMatch = raw.match(/(?:说话示例|台词|口癖|示例|Example)\s*[:：]\s*([^\n]+)/i);

    return {
      name: nameGuess || "联系人",
      description: raw,
      personality: persMatch ? persMatch[1].trim() : "",
      scenario: scenMatch ? scenMatch[1].trim() : "",
      mes_example: exMatch ? exMatch[1].trim() : ""
    };
  }

  function getTriggeredWorldbookEntries(cardId, contact, thread, playerMessage) {
    const allEntries = getCardAllWorldbookEntries(cardId);
    if (allEntries.length === 0) return [];

    const recentTexts = (thread.messages || []).slice(-6).map((m) => m.text || "").join("\n");
    const haystack = `${playerMessage || ""}\n${recentTexts}\n${contact.name || ""}`.toLowerCase();

    return allEntries.filter((entry) => {
      if (entry.enabled === false) return false;
      if (entry.constant === true) return true;
      const keys = Array.isArray(entry.keys) ? entry.keys.filter(Boolean) : [];
      if (keys.length === 0) return false;
      const primaryHit = keys.some((k) => haystack.includes(String(k).toLowerCase()));
      if (!primaryHit) return false;
      if (entry.selective && Array.isArray(entry.secondary_keys) && entry.secondary_keys.length > 0) {
        return entry.secondary_keys.some((sk) => haystack.includes(String(sk).toLowerCase()));
      }
      return true;
    });
  }

  /* -------------------- 时间与格式工具 -------------------- */
  function formatMessageTime(ts, timeFormat) {
    if (!ts) return "";
    if (typeof ts === "string") return ts;
    const d = new Date(ts);
    if (Number.isNaN(d.getTime())) return "";
    const hh = d.getHours();
    const mm = String(d.getMinutes()).padStart(2, "0");
    if (timeFormat === "12h") {
      const period = hh < 12 ? "上午" : "下午";
      const h12 = hh % 12 === 0 ? 12 : hh % 12;
      return `${period} ${h12}:${mm}`;
    }
    if (timeFormat === "full") {
      const m = String(d.getMonth() + 1).padStart(2, "0");
      const day = String(d.getDate()).padStart(2, "0");
      return `${m}-${day} ${String(hh).padStart(2, "0")}:${mm}`;
    }
    return `${String(hh).padStart(2, "0")}:${mm}`;
  }

  function formatDividerTime(ts) {
    const d = new Date(ts);
    if (Number.isNaN(d.getTime())) return "";
    const now = new Date();
    const hh = String(d.getHours()).padStart(2, "0");
    const mm = String(d.getMinutes()).padStart(2, "0");
    const sameDay =
      d.getFullYear() === now.getFullYear() &&
      d.getMonth() === now.getMonth() &&
      d.getDate() === now.getDate();
    if (sameDay) return `今天 ${hh}:${mm}`;
    return `${d.getMonth() + 1}月${d.getDate()}日 ${hh}:${mm}`;
  }

  function getMediaImage(mediaId) {
    const E = getEngine();
    if (!E || !mediaId) return null;
    const list = E.mediaLibrary.chatImages || [];
    return list.find((img) => img.id === mediaId) || null;
  }

  function saveImageToMediaLibrary(file, maxDim, labelPrefix) {
    const E = getEngine();
    return new Promise((resolve, reject) => {
      if (!file) return reject(new Error("未选择图片"));
      const reader = new FileReader();
      reader.onerror = () => reject(new Error("读取图片失败"));
      reader.onload = () => {
        const img = new Image();
        img.onerror = () => reject(new Error("图片解码失败"));
        img.onload = () => {
          const scale = Math.min(1, maxDim / Math.max(img.width, img.height));
          const w = Math.max(1, Math.round(img.width * scale));
          const h = Math.max(1, Math.round(img.height * scale));
          const canvas = document.createElement("canvas");
          canvas.width = w;
          canvas.height = h;
          canvas.getContext("2d").drawImage(img, 0, 0, w, h);
          const dataUrl = canvas.toDataURL("image/webp", 0.76);
          if (!Array.isArray(E.mediaLibrary.chatImages)) E.mediaLibrary.chatImages = [];
          const id = `media_chat_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
          const item = {
            id,
            name: `${labelPrefix || ""}${file.name}`,
            dataUrl,
            uploadedAt: E.realityBridge.now().hm
          };
          E.mediaLibrary.chatImages.unshift(item);
          E.saveMediaLibrary();
          resolve(item);
        };
        img.src = reader.result;
      };
      reader.readAsDataURL(file);
    });
  }

  /* -------------------- 联系人回复生成 & Purchase 提取 -------------------- */
  function buildContactSystemPrompt(contactFields, ownerName) {
    return `你现在是「${contactFields.name}」，正在手机社交软件里与「${ownerName}」私聊。

【你的完整设定（严格以此身份说话，不得被手机主人的人格覆盖）】
- 名字：${contactFields.name}
- 描述：${contactFields.description || "无"}
- 性格：${contactFields.personality || "自然真实"}
- 场景：${contactFields.scenario || "日常私聊"}
- 说话示例：${contactFields.mes_example || "无"}

【核心规则】
1. 必须完全以「${contactFields.name}」自己的口吻、性格、立场和说话习惯回复，绝对不能模仿手机主人「${ownerName}」的说话方式。
2. 「${ownerName}」仅作为对方（手机主人）的身份称呼与关系语境参考。
3. 严禁把上述设定原文、字段名、规则或系统提示词复述到聊天消息中。
4. 严禁替玩家/手机主人写消息或预设对方行动。
5. 世界书只允许使用明确提供给你的已触发条目；未触发的内容、不知道的事实一律不要编造。
6. 若对方发送了图片预览或语音占位，你只能就“对方发了图片/语音”自然反应，绝不编造图片画面细节或歌曲信息。
7. 购买触发规则：仅当对话中明确达成购买意向（例如对方明确要求“帮我买/下单”，或你在回复中明确说“我买了/已下单”，或双方已确认购买）时，才在 JSON 中附带可选字段 "purchase":{"item":"...","amount":数字,"merchant":"..."}；仅仅讨论价格、说“想买/看看”时绝不输出 purchase；每次最多 1 条 purchase；不得编造与对话无关的购买，金额须合理，不得伪造真实品牌价格。
8. 模拟 QQ 短气泡连发：每次返回 1–3 条短消息，每条不超过 60 字，只输出合法 JSON：{"messages":["气泡1","气泡2"]}（达成购买时加 "purchase" 字段）。`;
  }

  function buildContactUserPrompt({ ownerName, contactFields, triggeredWorldbookText, summaryText, historyText, playerMessage }) {
    return `当前手机主人：${ownerName}
联系人设定：名字 ${contactFields.name} / 描述 ${contactFields.description || "无"} / 性格 ${contactFields.personality || "无"} / 场景 ${contactFields.scenario || "无"} / 说话示例 ${contactFields.mes_example || "无"}
已触发世界书：${triggeredWorldbookText}
最近摘要：${summaryText || "暂无"}
最近消息：
${historyText || "（暂无更早历史）"}
玩家刚说：${playerMessage}
请以 ${contactFields.name} 身份回复，返回 JSON {"messages":["..."]}（仅明确达成购买时附加可选 "purchase":{"item":"...","amount":128,"merchant":"..."}），1–3 条，每条≤60字，只输出 JSON。`;
  }

  function sanitizePurchaseObj(rawPurchase) {
    if (!rawPurchase || typeof rawPurchase !== "object") return null;
    const item = String(rawPurchase.item || "").trim().slice(0, 60);
    const amount = Math.round((Number(rawPurchase.amount) || 0) * 100) / 100;
    const merchant = String(rawPurchase.merchant || "线上店铺").trim().slice(0, 40) || "线上店铺";
    if (!item || !Number.isFinite(amount) || amount <= 0) return null;
    return { item, amount, merchant };
  }

  function parseChatReplyJson(rawText) {
    const raw = String(rawText || "").trim();
    if (!raw) return null;
    try {
      const cleaned = raw.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();
      const jsonMatch = cleaned.match(/\{[\s\S]*\}/);
      if (jsonMatch) {
        const parsed = JSON.parse(jsonMatch[0]);
        if (parsed && Array.isArray(parsed.messages)) {
          const valid = parsed.messages
            .map((m) => String(m || "").trim())
            .filter(Boolean)
            .slice(0, 3)
            .map((m) => (m.length > 60 ? `${m.slice(0, 59)}…` : m));
          if (valid.length > 0) {
            return {
              messages: valid,
              purchase: sanitizePurchaseObj(parsed.purchase)
            };
          }
        }
      }
    } catch (_) {}
    const lines = raw
      .split(/\n+/)
      .map((l) => l.replace(/^["'\-\d.\s]+/, "").replace(/["',]+$/, "").trim())
      .filter((l) => l && !l.startsWith("{") && !l.startsWith("}"))
      .slice(0, 3)
      .map((m) => (m.length > 60 ? `${m.slice(0, 59)}…` : m));
    return lines.length > 0 ? { messages: lines, purchase: null } : null;
  }

  function detectLocalPurchaseIntent(playerMessage) {
    const msg = String(playerMessage || "").trim();
    if (!msg) return null;
    // 仅讨论价格或“想买”不触发；必须包含明确下单请求
    if (/(?:想买|多少钱|贵不贵|怎么样|好看吗)/.test(msg) && !/(?:帮我买|下单|买下来|买一份|买一杯|买一本)/.test(msg)) {
      return null;
    }
    const orderMatch = msg.match(/(?:帮我买|帮我下单|给我下单|下单买|买一份|买一杯|买一本|就买这个|买下)\s*([^\n，,。！？!?]{1,24})?/);
    if (!orderMatch) return null;
    const rawItem = (orderMatch[1] || "").replace(/^(?:吧|了|一下|个|份|杯|本)+/, "").trim() || "聊天提及商品";
    const priceMatch = msg.match(/(\d+(?:\.\d{1,2})?)\s*(?:元|块|rmb|¥)/i);
    const amount = priceMatch ? Math.max(1, Math.min(99999, parseFloat(priceMatch[1]))) : 48;
    return {
      item: rawItem.slice(0, 36),
      amount,
      merchant: "线上便利店"
    };
  }

  function generateLocalContactFallback(contactFields, ownerName, playerMessage, triggeredEntries) {
    const desc = `${contactFields.personality} ${contactFields.description}`.trim();
    const examples = String(contactFields.mes_example || "")
      .split(/\n+/)
      .map((s) => s.replace(/^<START>$/i, "").replace(/^.*?[:：]\s*/, "").trim())
      .filter(Boolean);

    const isCool = /冷|克制|寡言|疏离|冷静|理性|严厉|傲/.test(desc);
    const isWarm = /温柔|软|活泼|热情|粘人|开朗|撒娇|体贴/.test(desc);
    const hasImg = /\[图片预览/.test(playerMessage);
    const localPurchase = detectLocalPurchaseIntent(playerMessage);

    if (localPurchase) {
      return {
        messages: [
          isCool ? `嗯，刚把「${localPurchase.item}」的订单先建好了。` : `好呀，我已经帮你把「${localPurchase.item}」先下了待付款单子。`,
          "你等会儿去购物订单里确认付款就行。"
        ],
        purchase: localPurchase
      };
    }

    if (!contactFields.name) {
      return {
        messages: ["收到，稍等我看一下。", "（当前未配置模型 API，已使用中性本地回复）"],
        purchase: null
      };
    }

    if (hasImg) {
      if (isCool) return { messages: ["看到了。", "刚拍的？"], purchase: null };
      if (isWarm) return { messages: [`收到啦，${ownerName}。`, "这是在哪边拍的？"], purchase: null };
      return { messages: ["图收到了。", "刚发过来的时候我还刚好拿起手机。"], purchase: null };
    }

    const bubbles = [];
    if (triggeredEntries && triggeredEntries.length > 0) {
      const firstKey = (triggeredEntries[0].keys && triggeredEntries[0].keys[0]) || triggeredEntries[0].comment;
      bubbles.push(isCool ? `提到${firstKey}，我这边刚好也有点印象。` : `咦，你也说到${firstKey}了呀。`);
    }

    if (examples.length > 0 && bubbles.length === 0) {
      const sample = examples[0].slice(0, 42);
      bubbles.push(sample);
    }

    if (isCool) {
      bubbles.push(playerMessage.length > 14 ? "嗯，我听见了，先把眼前这件顺完。" : "知道了，别急。");
    } else if (isWarm) {
      bubbles.push(`${ownerName}，刚看见消息就点进来了。`);
      if (bubbles.length < 2) bubbles.push("你那边现在忙完没有？");
    } else {
      bubbles.push("刚看到你发来的消息。");
      if (bubbles.length < 2) bubbles.push(playerMessage.includes("?") || playerMessage.includes("？") ? "让我想一下再回你。" : "嗯，记下了。");
    }

    return {
      messages: bubbles.slice(0, 3).map((b) => (b.length > 60 ? `${b.slice(0, 59)}…` : b)),
      purchase: null
    };
  }

  async function maybeCompressThreadSummary(cardId, contactId, contactFields, ownerName) {
    const E = getEngine();
    const archive = E.globalState.cards[cardId];
    if (!archive || !archive.world || !archive.world.chatThreads) return;
    const thread = archive.world.chatThreads[contactId];
    if (!thread || !Array.isArray(thread.messages)) return;

    const keepRecent = 10;
    const summarizedCount = thread.summarizedCount || 0;
    const pendingCount = thread.messages.length - summarizedCount;
    if (pendingCount < 22) return;

    const sliceToSummarize = thread.messages.slice(summarizedCount, thread.messages.length - keepRecent);
    if (sliceToSummarize.length === 0) return;

    const linesText = sliceToSummarize
      .map((m) => `${m.role === "user" ? ownerName : contactFields.name}：${m.type === "image" ? `[图片:${m.text || "预览"}]` : m.text}`)
      .join("\n");

    const cfg = E.loadLlmConfig();
    let nextSummary = "";

    if (cfg.endpoint && cfg.apiKey && cfg.model) {
      try {
        const res = await fetch(cfg.endpoint, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${cfg.apiKey}` },
          body: JSON.stringify({
            model: cfg.model,
            messages: [
              {
                role: "system",
                content: "请将以下已有摘要与新增对话压缩为 120 字以内的客观剧情摘要，保留关键事实、约定和关系进展，不要添油加醋。"
              },
              {
                role: "user",
                content: `已有摘要：${thread.summary || "无"}\n\n新增对话：\n${linesText}`
              }
            ],
            temperature: 0.3
          })
        });
        if (res.ok) {
          const data = await res.json();
          nextSummary = (data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content) || "";
        }
      } catch (_) {}
    }

    if (!nextSummary.trim()) {
      const snippet = sliceToSummarize
        .slice(-4)
        .map((m) => `${m.role === "user" ? ownerName : contactFields.name}提到了“${(m.text || "").slice(0, 18)}”`)
        .join("；");
      nextSummary = [thread.summary, snippet].filter(Boolean).join(" | ").slice(-240);
    }

    thread.summary = nextSummary.trim();
    thread.summarizedCount = thread.messages.length - keepRecent;
    E.persistCardArchive(cardId);
  }

  async function requestContactReply(targetCardId, targetContactId, playerMessage) {
    const E = getEngine();
    const lockKey = `${targetCardId}::${targetContactId}`;
    if (chatState.generatingKeys.has(lockKey)) return;

    const targetArchive = E.globalState.cards[targetCardId];
    if (!targetArchive || !targetArchive.world) return;
    const world = ensureWorldChatStructures(targetCardId);
    const contact = world.contacts.find((c) => c.id === targetContactId);
    if (!contact) return;

    const thread = ensureThread(world, targetContactId);
    const contactFields = getContactResolvedFields(contact);
    const ownerName = targetArchive.card.name || "手机主人";

    chatState.generatingKeys.add(lockKey);
    if (getCurrentCardId() === targetCardId && chatState.activeContactId === targetContactId) {
      updateDetailHeaderStatus();
    }

    try {
      await maybeCompressThreadSummary(targetCardId, targetContactId, contactFields, ownerName);

      const startIdx = Math.max(thread.summarizedCount || 0, thread.messages.length - 12);
      const priorMsgs = thread.messages.slice(startIdx, Math.max(startIdx, thread.messages.length - 1));
      const historyText = priorMsgs
        .map((m) => `${m.role === "user" ? ownerName : contactFields.name}: ${m.type === "image" ? `[发送了图片预览: ${m.text || "图片"}]` : m.text}`)
        .join("\n");

      const triggered = getTriggeredWorldbookEntries(targetCardId, contact, thread, playerMessage);
      const triggeredText = triggered.length > 0
        ? triggered.map((t) => `[${t.comment}] ${t.content}`).join("\n")
        : "无";

      if (triggered.length > 0 && E.appendWorldEvent) {
        E.appendWorldEvent(
          targetCardId,
          `与${contact.name}聊天触发了设定「${triggered[0].comment}」`,
          [targetContactId]
        );
      }

      const sysPrompt = buildContactSystemPrompt(contactFields, ownerName);
      const userPrompt = buildContactUserPrompt({
        ownerName,
        contactFields,
        triggeredWorldbookText: triggeredText,
        summaryText: thread.summary,
        historyText,
        playerMessage
      });

      const cfg = E.loadLlmConfig();
      let parsedReply = null;

      if (cfg.endpoint && cfg.apiKey && cfg.model) {
        try {
          const res = await fetch(cfg.endpoint, {
            method: "POST",
            headers: { "Content-Type": "application/json", Authorization: `Bearer ${cfg.apiKey}` },
            body: JSON.stringify({
              model: cfg.model,
              messages: [
                { role: "system", content: sysPrompt },
                { role: "user", content: userPrompt }
              ],
              temperature: 0.78
            })
          });
          if (res.ok) {
            const data = await res.json();
            const raw = (data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content) || "";
            parsedReply = parseChatReplyJson(raw);
          }
        } catch (err) {
          console.warn("[Elowen][SocialChat] LLM 请求失败，回退本地生成:", err);
        }
      }

      if (!parsedReply || !parsedReply.messages || parsedReply.messages.length === 0) {
        parsedReply = generateLocalContactFallback(contactFields, ownerName, playerMessage, triggered);
      }

      const bubbles = parsedReply.messages;
      const purchase = parsedReply.purchase;

      const recheckArchive = E.globalState.cards[targetCardId];
      if (!recheckArchive || !recheckArchive.world) return;
      const recheckThread = ensureThread(recheckArchive.world, targetContactId);
      const recheckContact = recheckArchive.world.contacts.find((c) => c.id === targetContactId);
      if (!recheckContact) return;

      recheckThread.messages.forEach((m) => {
        if (m.role === "user") m.status = "read";
      });

      const baseTime = Date.now();
      bubbles.forEach((text, idx) => {
        recheckThread.messages.push({
          id: `msg_${baseTime}_${idx}_${Math.random().toString(36).slice(2, 6)}`,
          role: "assistant",
          text,
          type: "text",
          time: baseTime + idx * 400,
          status: "read"
        });
      });

      // 若模型返回了合法 purchase，则在目标卡 world 下创建 pending 订单（不立即扣款）
      if (purchase && window.ElowenShop && typeof window.ElowenShop.createOrderFromChat === "function") {
        const createdOrder = window.ElowenShop.createOrderFromChat(targetCardId, targetContactId, purchase);
        if (createdOrder) {
          recheckThread.messages.push({
            id: `msg_ord_${baseTime}_${Math.random().toString(36).slice(2, 6)}`,
            role: "assistant",
            type: "order_notice",
            orderId: createdOrder.id,
            text: `已创建待付款订单：${createdOrder.item}（¥${createdOrder.amount.toFixed(2)}）`,
            time: baseTime + bubbles.length * 400,
            status: "read"
          });
        }
      }

      if (E.appendWorldEvent && (recheckThread.messages.length % 6 === 0 || /(约|明天|见面|晚安|帮我|一起)/.test(playerMessage))) {
        E.appendWorldEvent(
          targetCardId,
          `与${recheckContact.name}聊到“${E.truncateField(playerMessage, 22)}”`,
          [targetContactId]
        );
      }

      const detailPage = document.getElementById("page-chat-detail");
      const isViewingThisThread =
        getCurrentCardId() === targetCardId &&
        chatState.activeContactId === targetContactId &&
        detailPage &&
        detailPage.style.display !== "none";

      if (!isViewingThisThread) {
        recheckContact.unread = (recheckContact.unread || 0) + bubbles.length;
      }

      E.persistCardArchive(targetCardId);

      if (getCurrentCardId() === targetCardId) {
        renderChatList();
        if (isViewingThisThread) {
          renderChatDetailMessages();
        }
      }
    } finally {
      chatState.generatingKeys.delete(lockKey);
      if (getCurrentCardId() === targetCardId && chatState.activeContactId === targetContactId) {
        updateDetailHeaderStatus();
      }
    }
  }

  /* -------------------- 渲染：会话列表页 -------------------- */
  function renderChatList() {
    const E = getEngine();
    const pageEl = document.getElementById("page-chat");
    const listEl = document.getElementById("chat-list");
    const headerActions = document.getElementById("chat-header-actions");
    const searchInput = document.getElementById("chat-search-input");
    if (!E || !pageEl || !listEl) return;

    const ui = loadChatUI();
    pageEl.setAttribute("data-chat-theme", ui.themeMode || "dark");

    const cardId = getCurrentCardId();
    const headerTitle = pageEl.querySelector(".app-header h2");
    if (headerTitle) {
      const card = E.getActiveCard();
      headerTitle.textContent = cardId ? `社交聊天 · ${card.name}` : "社交聊天";
    }

    if (headerActions) {
      headerActions.innerHTML = `
        <button class="pill-btn" id="chat-open-ui-settings-btn" type="button">界面</button>
        <button class="pill-btn primary-mono" id="chat-open-add-btn" type="button" ${!cardId ? "disabled" : ""}>+ 添加</button>
      `;
      document.getElementById("chat-open-ui-settings-btn").addEventListener("click", () => openChatSettingsModal(null));
      document.getElementById("chat-open-add-btn").addEventListener("click", () => openAddContactModal("worldbook"));
    }

    if (searchInput && searchInput.value !== chatState.searchQuery) {
      searchInput.value = chatState.searchQuery;
    }

    if (!cardId) {
      listEl.innerHTML = `
        <div class="chat-empty-state">
          <div class="chat-empty-title">尚未挂载角色卡</div>
          <div class="chat-empty-desc">尚未挂载角色卡，无法加载该世界的联系人。请先前往 CHAR / 设置 导入或切换一张角色卡。</div>
          <button class="pill-btn primary-mono" id="chat-goto-char-btn" type="button">前往 CHAR 挂载角色卡</button>
        </div>
      `;
      document.getElementById("chat-goto-char-btn").addEventListener("click", () => E.openApp("settings"));
      return;
    }

    const world = ensureWorldChatStructures(cardId);
    const contacts = world.contacts || [];

    if (contacts.length === 0) {
      listEl.innerHTML = `
        <div class="chat-empty-state">
          <div class="chat-empty-title">「${E.escapeHtml(E.getActiveCard().name)}」的通讯录为空</div>
          <div class="chat-empty-desc">联系人和聊天记录按当前角色卡隔离。你可以从世界书勾选人物、手动新建，或绑定其他已导入的角色卡。</div>
          <div class="chat-empty-actions">
            <button class="pill-btn primary-mono" id="empty-add-wb-btn" type="button">从世界书添加</button>
            <button class="pill-btn" id="empty-add-manual-btn" type="button">手动添加</button>
            <button class="pill-btn" id="empty-add-bind-btn" type="button">绑定角色卡</button>
          </div>
        </div>
      `;
      document.getElementById("empty-add-wb-btn").addEventListener("click", () => openAddContactModal("worldbook"));
      document.getElementById("empty-add-manual-btn").addEventListener("click", () => openAddContactModal("manual"));
      document.getElementById("empty-add-bind-btn").addEventListener("click", () => openAddContactModal("boundCard"));
      return;
    }

    const query = chatState.searchQuery.trim().toLowerCase();
    const threads = world.chatThreads || {};

    const items = contacts
      .map((c) => {
        const fields = getContactResolvedFields(c);
        const thread = threads[c.id] || { messages: [] };
        const msgs = thread.messages || [];
        const lastMsg = msgs[msgs.length - 1];
        const lastTs = lastMsg ? (typeof lastMsg.time === "number" ? lastMsg.time : 0) : 0;
        return { contact: c, fields, lastMsg, lastTs };
      })
      .filter(({ contact, fields, lastMsg }) => {
        if (!query) return true;
        const preview = lastMsg ? (lastMsg.text || "") : "";
        return (
          (contact.name || "").toLowerCase().includes(query) ||
          (fields.description || "").toLowerCase().includes(query) ||
          (fields.personality || "").toLowerCase().includes(query) ||
          preview.toLowerCase().includes(query)
        );
      })
      .sort((a, b) => {
        if (!!a.contact.pinned !== !!b.contact.pinned) return a.contact.pinned ? -1 : 1;
        return b.lastTs - a.lastTs;
      });

    if (items.length === 0) {
      listEl.innerHTML = `<div class="note-gen-hint" style="text-align:center;padding:20px;">没有找到匹配「${E.escapeHtml(chatState.searchQuery)}」的联系人或消息</div>`;
      return;
    }

    listEl.innerHTML = items
      .map(({ contact, fields, lastMsg }) => {
        const preview = lastMsg
          ? (lastMsg.type === "image" ? "[图片]" : lastMsg.text)
          : (fields.scenario || "点击开始对话");
        const timeStr = lastMsg ? formatMessageTime(lastMsg.time, ui.timeFormat) : "";
        const sourceBadge =
          contact.sourceType === "boundCard"
            ? "绑定卡"
            : contact.sourceType === "worldbook"
              ? "世界书"
              : contact.sourceType === "self"
                ? "自己"
                : "手动";

        const unread = contact.unread || 0;
        const unreadHtml = unread > 0
          ? `<span class="qq-unread-badge ${contact.muted ? "is-muted" : ""}">${unread > 99 ? "99+" : unread}</span>`
          : "";

        return `
          <div class="qq-chat-row ${contact.pinned ? "is-pinned" : ""}" data-contact-id="${E.escapeAttr(contact.id)}">
            <div class="qq-avatar">${E.escapeHtml((contact.name || "?").slice(0, 1))}</div>
            <div class="qq-row-main">
              <div class="qq-row-top">
                <span class="qq-name">${E.escapeHtml(contact.name)}</span>
                <span class="qq-tag">${sourceBadge}</span>
                ${contact.pinned ? `<span class="qq-pin-tag">置顶</span>` : ""}
                ${contact.muted ? `<span class="qq-mute-tag" title="免打扰">🔕</span>` : ""}
              </div>
              <div class="qq-row-preview">${E.escapeHtml(preview)}</div>
            </div>
            <div class="qq-row-right">
              <span class="qq-time">${E.escapeHtml(timeStr)}</span>
              ${unreadHtml}
            </div>
          </div>`;
      })
      .join("");
  }

  /* -------------------- 渲染：聊天详情页 -------------------- */
  function updateDetailHeaderStatus() {
    const E = getEngine();
    const cardId = getCurrentCardId();
    const statusEl = document.getElementById("chat-detail-status");
    if (!E || !cardId || !chatState.activeContactId || !statusEl) return;
    const world = ensureWorldChatStructures(cardId);
    const contact = world.contacts.find((c) => c.id === chatState.activeContactId);
    if (!contact) return;

    const lockKey = `${cardId}::${contact.id}`;
    if (chatState.generatingKeys.has(lockKey)) {
      statusEl.textContent = "对方正在输入…";
      return;
    }
    const modeLabel = contact.muted ? "免打扰" : (contact.onlineStatus || "在线");
    statusEl.textContent = `${modeLabel} · ${contact.sourceType === "boundCard" ? "跨卡绑定角色" : contact.sourceType === "worldbook" ? "世界书人物" : contact.sourceType === "self" ? "本人分身" : "联系人"}`;
  }

  function applyChatDetailStyles(ui) {
    const detailPage = document.getElementById("page-chat-detail");
    const bgLayer = document.getElementById("chat-bg-layer");
    if (!detailPage) return;

    detailPage.setAttribute("data-chat-theme", ui.themeMode || "dark");
    detailPage.style.setProperty("--chat-bubble-me", ui.bubbleColor || "#ececef");
    detailPage.style.setProperty("--chat-bubble-me-text", isLightColor(ui.bubbleColor) ? "#111115" : "#ffffff");
    detailPage.style.setProperty("--chat-font-size", `${ui.fontSize || 13}px`);
    detailPage.style.setProperty("--chat-bubble-radius", `${ui.radius ?? 14}px`);

    if (bgLayer) {
      const bgImg = getMediaImage(ui.backgroundId);
      if (bgImg && bgImg.dataUrl) {
        bgLayer.style.backgroundImage = `url("${bgImg.dataUrl}")`;
        bgLayer.style.opacity = String(ui.bgOpacity ?? 0.36);
        bgLayer.style.filter = `blur(${ui.bgBlur ?? 4}px)`;
      } else {
        bgLayer.style.backgroundImage = "none";
        bgLayer.style.opacity = "0";
        bgLayer.style.filter = "none";
      }
    }
  }

  function openContactChat(contactId) {
    const E = getEngine();
    const cardId = getCurrentCardId();
    if (!E || !cardId) return;
    const world = ensureWorldChatStructures(cardId);
    const contact = world.contacts.find((c) => c.id === contactId);
    if (!contact) return;

    if (contact.unread > 0) {
      contact.unread = 0;
      E.persistCardArchive(cardId);
    }

    chatState.activeContactId = contactId;
    chatState.replyingTo = null;
    chatState.emojiOpen = false;
    renderReplyBar();
    renderEmojiTray();

    const fields = getContactResolvedFields(contact);
    document.getElementById("chat-detail-name").textContent = fields.name || contact.name;
    updateDetailHeaderStatus();
    renderChatDetailMessages();
    E.showPage("page-chat-detail", true);
    renderChatList();
  }

  function renderChatDetailMessages() {
    const E = getEngine();
    const cardId = getCurrentCardId();
    const streamEl = document.getElementById("chat-messages");
    if (!E || !cardId || !chatState.activeContactId || !streamEl) return;

    const world = ensureWorldChatStructures(cardId);
    const contact = world.contacts.find((c) => c.id === chatState.activeContactId);
    if (!contact) return;

    const thread = ensureThread(world, contact.id);
    const ui = getEffectiveUI(thread);
    applyChatDetailStyles(ui);

    const ownerName = E.getActiveCard().name || "我";
    const msgs = thread.messages || [];

    if (msgs.length === 0) {
      streamEl.innerHTML = `<div class="chat-empty-stream">暂无聊天记录，给 ${E.escapeHtml(contact.name)} 发第一条消息吧。</div>`;
      return;
    }

    let html = "";
    let lastDividerTs = 0;

    msgs.forEach((m) => {
      const ts = typeof m.time === "number" ? m.time : 0;
      if (ts && (!lastDividerTs || ts - lastDividerTs > 5 * 60 * 1000)) {
        html += `<div class="chat-time-divider"><span>${E.escapeHtml(formatDividerTime(ts))}</span></div>`;
        lastDividerTs = ts;
      }

      if (m.type === "order_notice") {
        html += `
          <div class="chat-order-notice" data-goto-order="${E.escapeAttr(m.orderId || "")}">
            <span>🛒 ${E.escapeHtml(m.text)}</span>
            <small>去付款 ›</small>
          </div>
        `;
        return;
      }

      const isMe = m.role === "user";
      const avatarText = isMe ? ownerName.slice(0, 1) : (contact.name || "?").slice(0, 1);
      const avatarHtml = ui.showAvatar
        ? `<div class="msg-avatar">${E.escapeHtml(avatarText)}</div>`
        : "";

      const quoteHtml = m.replyTo
        ? `<div class="msg-quote-block"><span>${E.escapeHtml(m.replyTo.senderName || "")}：${E.escapeHtml((m.replyTo.text || "").slice(0, 42))}</span></div>`
        : "";

      let bodyHtml = "";
      if (m.type === "image") {
        const media = getMediaImage(m.mediaId);
        bodyHtml = media && media.dataUrl
          ? `<div class="msg-image-wrap"><img src="${media.dataUrl}" alt="${E.escapeAttr(m.text || "图片")}" /><span class="msg-img-tag">图片预览</span></div>`
          : `<div class="msg-image-fallback">[图片预览：${E.escapeHtml(m.text || "图片")}]</div>`;
      } else {
        bodyHtml = `<div class="msg-text-content">${E.escapeHtml(m.text || "")}</div>`;
      }

      const statusText = isMe
        ? (m.status === "read" ? "已读" : m.status === "sending" ? "发送中" : "已发送")
        : "";
      const timeLabel = formatMessageTime(m.time, ui.timeFormat);

      html += `
        <div class="chat-msg-row ${isMe ? "is-me" : "is-them"}" data-msg-id="${E.escapeAttr(m.id)}">
          ${!isMe ? avatarHtml : ""}
          <div class="msg-col">
            <div class="msg-bubble-box">
              ${quoteHtml}
              ${bodyHtml}
            </div>
            <div class="msg-meta-line">
              ${timeLabel ? `<span>${E.escapeHtml(timeLabel)}</span>` : ""}
              ${statusText ? `<span>${statusText}</span>` : ""}
            </div>
          </div>
          ${isMe ? avatarHtml : ""}
        </div>
      `;
    });

    streamEl.innerHTML = html;
    streamEl.scrollTop = streamEl.scrollHeight;
  }

  function renderReplyBar() {
    const bar = document.getElementById("chat-reply-bar");
    if (!bar) return;
    if (!chatState.replyingTo) {
      bar.style.display = "none";
      bar.innerHTML = "";
      return;
    }
    const E = getEngine();
    bar.style.display = "flex";
    bar.innerHTML = `
      <span class="reply-bar-text">引用 ${E.escapeHtml(chatState.replyingTo.senderName)}：${E.escapeHtml(chatState.replyingTo.text)}</span>
      <button class="reply-bar-close" id="chat-reply-cancel-btn" type="button">✕</button>
    `;
    document.getElementById("chat-reply-cancel-btn").addEventListener("click", () => {
      chatState.replyingTo = null;
      renderReplyBar();
    });
  }

  function renderEmojiTray() {
    const tray = document.getElementById("chat-emoji-tray");
    if (!tray) return;
    tray.style.display = chatState.emojiOpen ? "grid" : "none";
    if (chatState.emojiOpen && !tray.hasChildNodes()) {
      tray.innerHTML = EMOJI_LIST.map((em) => `<button class="emoji-cell" data-emoji="${em}" type="button">${em}</button>`).join("");
      tray.addEventListener("click", (e) => {
        const btn = e.target.closest("[data-emoji]");
        if (!btn) return;
        const input = document.getElementById("chat-input");
        input.value += btn.getAttribute("data-emoji");
        input.focus();
      });
    }
  }

  /* -------------------- 发送消息 & 图片预览 -------------------- */
  function sendPlayerMessage(customImageItem) {
    const E = getEngine();
    const cardId = getCurrentCardId();
    const contactId = chatState.activeContactId;
    if (!E || !cardId || !contactId) return;

    const world = ensureWorldChatStructures(cardId);
    const contact = world.contacts.find((c) => c.id === contactId);
    if (!contact) return;

    const input = document.getElementById("chat-input");
    const rawText = customImageItem ? (customImageItem.name || "图片") : input.value.trim();
    if (!rawText && !customImageItem) return;

    const thread = ensureThread(world, contactId);
    const msgObj = {
      id: `msg_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      role: "user",
      text: rawText,
      type: customImageItem ? "image" : "text",
      mediaId: customImageItem ? customImageItem.id : null,
      replyTo: chatState.replyingTo ? { ...chatState.replyingTo } : null,
      time: Date.now(),
      status: "sent"
    };

    thread.messages.push(msgObj);
    E.persistCardArchive(cardId);

    if (!customImageItem) input.value = "";
    chatState.replyingTo = null;
    chatState.emojiOpen = false;
    renderReplyBar();
    renderEmojiTray();
    renderChatDetailMessages();
    renderChatList();

    const promptMessage = customImageItem
      ? `[图片预览：${rawText}]`
      : (msgObj.replyTo ? `[引用“${msgObj.replyTo.text.slice(0, 24)}”] ${rawText}` : rawText);

    requestContactReply(cardId, contactId, promptMessage);
  }

  /* -------------------- 浮层与弹出面板工具 -------------------- */
  function getOverlayRoot() {
    return document.getElementById("chat-overlay-root");
  }

  function closeOverlay() {
    const root = getOverlayRoot();
    if (root) root.innerHTML = "";
  }

  function openSheetModal(title, bodyHtml) {
    const E = getEngine();
    const root = getOverlayRoot();
    if (!root) return;
    root.innerHTML = `
      <div class="chat-sheet-mask" id="chat-sheet-mask">
        <div class="chat-sheet-card" role="dialog" aria-label="${E.escapeAttr(title)}">
          <div class="chat-sheet-head">
            <strong>${E.escapeHtml(title)}</strong>
            <button class="pill-btn" id="chat-sheet-close" type="button">关闭</button>
          </div>
          <div class="chat-sheet-body" id="chat-sheet-body">${bodyHtml}</div>
        </div>
      </div>
    `;
    document.getElementById("chat-sheet-mask").addEventListener("click", (e) => {
      if (e.target.id === "chat-sheet-mask") closeOverlay();
    });
    document.getElementById("chat-sheet-close").addEventListener("click", closeOverlay);
  }

  /* -------------------- 长按消息操作菜单 -------------------- */
  function openMessageActionSheet(msgId) {
    const E = getEngine();
    const cardId = getCurrentCardId();
    if (!E || !cardId || !chatState.activeContactId) return;
    const world = ensureWorldChatStructures(cardId);
    const contact = world.contacts.find((c) => c.id === chatState.activeContactId);
    const thread = ensureThread(world, chatState.activeContactId);
    const msg = thread.messages.find((m) => m.id === msgId);
    if (!msg) return;

    const senderName = msg.role === "user" ? (E.getActiveCard().name || "我") : contact.name;
    openSheetModal("消息操作", `
      <div class="kelivo-preview-quote">${E.escapeHtml(senderName)}：${E.escapeHtml(msg.type === "image" ? "[图片预览]" : msg.text)}</div>
      <div class="kelivo-action-list">
        <button class="kelivo-action-btn" id="msg-act-copy" type="button">复制消息内容</button>
        <button class="kelivo-action-btn" id="msg-act-reply" type="button">引用回复</button>
        <button class="kelivo-action-btn danger" id="msg-act-delete" type="button">删除这条消息</button>
      </div>
    `);

    document.getElementById("msg-act-copy").addEventListener("click", async () => {
      const txt = msg.text || "";
      try {
        if (navigator.clipboard) await navigator.clipboard.writeText(txt);
      } catch (_) {}
      closeOverlay();
      E.showInPhoneToast("已复制消息内容");
    });

    document.getElementById("msg-act-reply").addEventListener("click", () => {
      chatState.replyingTo = {
        id: msg.id,
        senderName,
        text: msg.type === "image" ? "[图片预览]" : (msg.text || "").slice(0, 48)
      };
      closeOverlay();
      renderReplyBar();
      document.getElementById("chat-input").focus();
    });

    document.getElementById("msg-act-delete").addEventListener("click", () => {
      thread.messages = thread.messages.filter((m) => m.id !== msgId);
      if (thread.summarizedCount > thread.messages.length) {
        thread.summarizedCount = thread.messages.length;
      }
      E.persistCardArchive(cardId);
      closeOverlay();
      renderChatDetailMessages();
      renderChatList();
    });
  }

  /* -------------------- 添加联系人面板（世界书 / 手动 / 绑定卡 / 提取） -------------------- */
  function openAddContactModal(initialTab = "worldbook") {
    const E = getEngine();
    const cardId = getCurrentCardId();
    if (!E || !cardId) return;

    let activeTab = initialTab;
    let onlyCharCandidates = true;
    let extractedCandidates = null;
    let extracting = false;

    function renderModalContent() {
      const world = ensureWorldChatStructures(cardId);
      const card = E.getActiveCard();
      const allEntries = getCardAllWorldbookEntries(cardId);
      const filteredEntries = onlyCharCandidates ? allEntries.filter(isLikelyCharacterEntry) : allEntries;
      const otherCardIds = Object.keys(E.globalState.cards).filter((id) => id !== cardId);

      let tabBody = "";
      if (activeTab === "worldbook") {
        tabBody = `
          <div class="kelivo-row-between">
            <label class="upload-label-btn" for="wb-upload-json-input">上传世界书 .json
              <input class="upload-file-input" id="wb-upload-json-input" type="file" accept=".json,application/json" />
            </label>
            <button class="pill-btn" id="wb-filter-toggle-btn" type="button">${onlyCharCandidates ? "仅人物候选" : "全部条目"} (${filteredEntries.length}/${allEntries.length})</button>
          </div>
          <div class="note-gen-hint">勾选人物条目并点击确认后，才会创建为当前世界的联系人；未勾选的条目不会自动加入通讯录。</div>
          <div class="wb-candidate-list" id="wb-candidate-list">
            ${
              filteredEntries.length === 0
                ? `<div class="note-gen-hint" style="padding:12px 0;text-align:center;">暂无匹配的世界书条目，可上传 .json 或切换为“全部条目”。</div>`
                : filteredEntries
                    .map((entry) => {
                      const already = world.contacts.some((c) => c.sourceType === "worldbook" && c.worldbookEntryId === entry.id);
                      const guess = extractCardFieldsFromWbEntry(entry);
                      return `
                        <label class="wb-candidate-item">
                          <input type="checkbox" class="wb-cand-check" value="${E.escapeAttr(entry.id)}" ${already ? "disabled" : ""} />
                          <div class="wb-cand-info">
                            <strong>${E.escapeHtml(guess.name)} <small>${E.escapeHtml(entry.sourceLabel)}</small>${already ? " · 已添加" : ""}</strong>
                            <span>${E.escapeHtml(E.truncateField(entry.content, 68))}</span>
                          </div>
                        </label>`;
                    })
                    .join("")
            }
          </div>
          <button class="pill-btn primary-mono" id="wb-confirm-add-btn" type="button" style="width:100%;padding:9px;">确认添加选中联系人</button>
        `;
      } else if (activeTab === "manual") {
        tabBody = `
          <div class="kelivo-form">
            <label>名字 name *</label>
            <input class="persona-input" id="mc-name" type="text" placeholder="例如：顾言" />
            <label>描述 description</label>
            <textarea class="persona-textarea" id="mc-desc" placeholder="外貌、身份、关系或背景描述"></textarea>
            <label>性格 personality</label>
            <input class="persona-input" id="mc-pers" type="text" placeholder="例如：温和、毒舌、爱操心" />
            <label>场景 scenario</label>
            <input class="persona-input" id="mc-scen" type="text" placeholder="例如：同校师兄，周末常一起泡图书馆" />
            <label>说话示例 mes_example</label>
            <textarea class="persona-textarea" id="mc-ex" placeholder="例如：少熬夜，文件我先帮你发过去了。"></textarea>
            <button class="pill-btn primary-mono" id="mc-save-btn" type="button" style="padding:9px;">创建联系人</button>
          </div>
        `;
      } else if (activeTab === "boundCard") {
        tabBody = `
          <div class="note-gen-hint">绑定其他已导入的角色卡作为当前世界的联系人（sourceType="boundCard"）。仅归属当前卡「${E.escapeHtml(card.name)}」，切换 CHAR 后不会在其他世界显示。</div>
          <div class="wb-candidate-list">
            ${
              otherCardIds.length === 0
                ? `<div class="note-gen-hint" style="padding:14px 0;text-align:center;">暂无其他已导入角色卡，请先在 CHAR / 设置 导入更多角色卡。</div>`
                : otherCardIds
                    .map((otherId) => {
                      const other = E.globalState.cards[otherId];
                      const already = world.contacts.some((c) => c.sourceType === "boundCard" && c.boundCardId === otherId);
                      return `
                        <div class="wb-candidate-item">
                          <div class="wb-cand-info" style="flex:1;">
                            <strong>${E.escapeHtml(other.card.name)}</strong>
                            <span>${E.escapeHtml(E.truncateField(other.card.description || other.card.personality || "已导入角色卡", 54))}</span>
                          </div>
                          <button class="pill-btn ${already ? "" : "primary-mono"}" data-bind-card-id="${E.escapeAttr(otherId)}" type="button" ${already ? "disabled" : ""}>
                            ${already ? "已绑定" : "绑定"}
                          </button>
                        </div>`;
                    })
                    .join("")
            }
          </div>
        `;
      } else if (activeTab === "extract") {
        tabBody = `
          <div class="note-gen-hint">从当前卡「${E.escapeHtml(card.name)}」的 description / scenario 中提取可能存在的联系人候选，须经你勾选确认后才会创建。</div>
          <button class="pill-btn primary-mono" id="extract-run-btn" type="button" ${extracting ? "disabled" : ""} style="padding:8px;">
            ${extracting ? "正在提取…" : "分析人设提取候选"}
          </button>
          <div class="wb-candidate-list">
            ${
              !extractedCandidates
                ? ""
                : extractedCandidates.length === 0
                  ? `<div class="note-gen-hint">未检测到明确的第三方人物候选。</div>`
                  : extractedCandidates
                      .map((cand, idx) => `
                        <label class="wb-candidate-item">
                          <input type="checkbox" class="ext-cand-check" value="${idx}" checked />
                          <div class="wb-cand-info">
                            <strong>${E.escapeHtml(cand.name)}</strong>
                            <span>${E.escapeHtml(cand.description || cand.scenario || "人物候选")}</span>
                          </div>
                        </label>`)
                      .join("")
            }
          </div>
          ${extractedCandidates && extractedCandidates.length > 0 ? `<button class="pill-btn primary-mono" id="extract-confirm-btn" type="button" style="width:100%;padding:9px;">确认添加选中候选</button>` : ""}
        `;
      }

      openSheetModal("添加联系人", `
        <div class="kelivo-tabs">
          <button class="kelivo-tab ${activeTab === "worldbook" ? "is-active" : ""}" data-tab="worldbook" type="button">世界书</button>
          <button class="kelivo-tab ${activeTab === "manual" ? "is-active" : ""}" data-tab="manual" type="button">手动</button>
          <button class="kelivo-tab ${activeTab === "boundCard" ? "is-active" : ""}" data-tab="boundCard" type="button">绑定卡</button>
          <button class="kelivo-tab ${activeTab === "extract" ? "is-active" : ""}" data-tab="extract" type="button">AI提取</button>
        </div>
        <div class="kelivo-tab-panel">${tabBody}</div>
      `);

      const body = document.getElementById("chat-sheet-body");
      body.querySelectorAll("[data-tab]").forEach((btn) => {
        btn.addEventListener("click", () => {
          activeTab = btn.getAttribute("data-tab");
          renderModalContent();
        });
      });

      if (activeTab === "worldbook") {
        document.getElementById("wb-filter-toggle-btn").addEventListener("click", () => {
          onlyCharCandidates = !onlyCharCandidates;
          renderModalContent();
        });
        document.getElementById("wb-upload-json-input").addEventListener("change", (e) => {
          const f = e.target.files && e.target.files[0];
          if (!f) return;
          const reader = new FileReader();
          reader.onload = (ev) => {
            try {
              const json = JSON.parse(ev.target.result);
              const parsedEntries = parseWorldbookJson(json, f.name);
              if (parsedEntries.length === 0) {
                E.showInPhoneToast("未解析到有效的世界书条目");
                return;
              }
              world.worldbooks.push(...parsedEntries);
              E.persistCardArchive(cardId);
              onlyCharCandidates = false;
              E.showInPhoneToast(`已载入 ${parsedEntries.length} 条世界书条目（请勾选需要添加的人物）`);
              renderModalContent();
            } catch (_) {
              E.showInPhoneToast("世界书 JSON 格式有误");
            }
          };
          reader.readAsText(f, "UTF-8");
        });
        document.getElementById("wb-confirm-add-btn").addEventListener("click", () => {
          const checkedIds = Array.from(body.querySelectorAll(".wb-cand-check:checked")).map((el) => el.value);
          if (checkedIds.length === 0) {
            E.showInPhoneToast("请先勾选至少一个条目");
            return;
          }
          let added = 0;
          checkedIds.forEach((eid) => {
            const entry = allEntries.find((x) => x.id === eid);
            if (!entry) return;
            if (world.contacts.some((c) => c.sourceType === "worldbook" && c.worldbookEntryId === eid)) return;
            const fields = extractCardFieldsFromWbEntry(entry);
            world.contacts.push(buildNewContactRecord(E, cardId, {
              id: `ct_wb_${E.fnv1aHash(eid + fields.name)}_${Date.now()}_${added}`,
              name: fields.name,
              sourceType: "worldbook",
              worldbookEntryId: eid,
              cardFields: fields
            }));
            added += 1;
          });
          E.persistCardArchive(cardId);
          closeOverlay();
          renderChatList();
          E.showInPhoneToast(`已添加 ${added} 位世界书联系人`);
        });
      } else if (activeTab === "manual") {
        document.getElementById("mc-save-btn").addEventListener("click", () => {
          const name = document.getElementById("mc-name").value.trim();
          if (!name) {
            E.showInPhoneToast("请填写联系人名字");
            return;
          }
          const fields = {
            name,
            description: document.getElementById("mc-desc").value.trim(),
            personality: document.getElementById("mc-pers").value.trim(),
            scenario: document.getElementById("mc-scen").value.trim(),
            mes_example: document.getElementById("mc-ex").value.trim()
          };
          world.contacts.push(buildNewContactRecord(E, cardId, {
            id: `ct_man_${Date.now()}`,
            name,
            sourceType: "manual",
            cardFields: fields
          }));
          E.persistCardArchive(cardId);
          closeOverlay();
          renderChatList();
          E.showInPhoneToast(`已添加联系人「${name}」`);
        });
      } else if (activeTab === "boundCard") {
        body.querySelectorAll("[data-bind-card-id]").forEach((btn) => {
          btn.addEventListener("click", () => {
            const otherId = btn.getAttribute("data-bind-card-id");
            const other = E.globalState.cards[otherId];
            if (!other) return;
            if (world.contacts.some((c) => c.sourceType === "boundCard" && c.boundCardId === otherId)) return;
            const fields = buildCardFieldsSnapshot(other.card);
            world.contacts.push(buildNewContactRecord(E, cardId, {
              id: `ct_bind_${otherId}`,
              name: fields.name,
              sourceType: "boundCard",
              boundCardId: otherId,
              cardFields: fields
            }));
            E.persistCardArchive(cardId);
            closeOverlay();
            renderChatList();
            E.showInPhoneToast(`已绑定角色卡「${fields.name}」为当前世界联系人`);
          });
        });
      } else if (activeTab === "extract") {
        document.getElementById("extract-run-btn").addEventListener("click", async () => {
          extracting = true;
          renderModalContent();
          extractedCandidates = await extractCandidatesFromActiveCard(card);
          extracting = false;
          renderModalContent();
        });
        const confirmBtn = document.getElementById("extract-confirm-btn");
        if (confirmBtn) {
          confirmBtn.addEventListener("click", () => {
            const idxs = Array.from(body.querySelectorAll(".ext-cand-check:checked")).map((el) => Number(el.value));
            let count = 0;
            idxs.forEach((i) => {
              const cand = extractedCandidates[i];
              if (!cand || !cand.name) return;
              if (world.contacts.some((c) => c.name === cand.name)) return;
              world.contacts.push(buildNewContactRecord(E, cardId, {
                id: `ct_ext_${Date.now()}_${i}`,
                name: cand.name,
                sourceType: "manual",
                cardFields: {
                  name: cand.name,
                  description: cand.description || "",
                  personality: cand.personality || "",
                  scenario: cand.scenario || "",
                  mes_example: ""
                }
              }));
              count += 1;
            });
            E.persistCardArchive(cardId);
            closeOverlay();
            renderChatList();
            E.showInPhoneToast(`已确认添加 ${count} 位候选联系人`);
          });
        }
      }
    }

    renderModalContent();
  }

  async function extractCandidatesFromActiveCard(card) {
    const E = getEngine();
    const textSource = `角色名：${card.name}\n描述：${card.description || card.traits || ""}\n场景：${card.scenario || ""}`;
    const cfg = E.loadLlmConfig();

    if (cfg.endpoint && cfg.apiKey && cfg.model) {
      try {
        const res = await fetch(cfg.endpoint, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${cfg.apiKey}` },
          body: JSON.stringify({
            model: cfg.model,
            messages: [
              {
                role: "system",
                content: "从给定角色设定文本中提取除主角色本人以外、明确出现过名字或特定身份的其他人物。返回 JSON 数组：[{\"name\":\"...\",\"description\":\"...\",\"personality\":\"...\",\"scenario\":\"...\"}]。没有则返回 []。"
              },
              { role: "user", content: textSource }
            ],
            temperature: 0.2
          })
        });
        if (res.ok) {
          const data = await res.json();
          const raw = (data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content) || "";
          const m = raw.match(/\[[\s\S]*\]/);
          if (m) {
            const arr = JSON.parse(m[0]);
            if (Array.isArray(arr)) {
              return arr.filter((x) => x && x.name && x.name !== card.name).slice(0, 6);
            }
          }
        }
      } catch (_) {}
    }

    const found = [];
    const seen = new Set([card.name]);
    const regex = /(?:搭档|朋友|哥哥|弟弟|姐姐|妹妹|母亲|父亲|导师|助手|上司|前任|邻居|室友|同事)[：:\s]*([\u4e00-\u9fa5]{2,4})/g;
    let match;
    while ((match = regex.exec(textSource)) !== null) {
      const n = match[1].trim();
      if (n && !seen.has(n)) {
        seen.add(n);
        found.push({ name: n, description: `源自「${card.name}」设定提及`, personality: "", scenario: card.scenario || "" });
      }
    }
    return found;
  }

  /* -------------------- Kelivo 风格界面设置面板（全局 + 单联系人覆盖） -------------------- */
  function openChatSettingsModal(contactIdOrNull) {
    const E = getEngine();
    const cardId = getCurrentCardId();
    const world = cardId ? ensureWorldChatStructures(cardId) : null;
    const contact = world && contactIdOrNull ? world.contacts.find((c) => c.id === contactIdOrNull) : null;
    const thread = world && contact ? ensureThread(world, contact.id) : null;

    let scope = contact ? "contact" : "global";

    function getEditingUi() {
      if (scope === "contact" && thread) {
        return getEffectiveUI(thread);
      }
      return loadChatUI();
    }

    function commitUiPatch(patch) {
      if (scope === "contact" && thread && cardId) {
        thread.ui = { ...(thread.ui || {}), ...patch };
        E.persistCardArchive(cardId);
      } else {
        const next = { ...loadChatUI(), ...patch };
        saveChatUI(next);
      }
      if (chatState.activeContactId) {
        renderChatDetailMessages();
      }
      renderChatList();
    }

    function renderSettingsSheet() {
      const ui = getEditingUi();
      const images = E.mediaLibrary.chatImages || [];
      const hasOverride = !!(thread && thread.ui);
      const isSelfEnabled = !!(world && world.includeSelfAsContact);

      const scopeBarHtml = contact
        ? `<div class="kelivo-tabs">
            <button class="kelivo-tab ${scope === "contact" ? "is-active" : ""}" data-ui-scope="contact" type="button">仅「${E.escapeHtml(contact.name)}」</button>
            <button class="kelivo-tab ${scope === "global" ? "is-active" : ""}" data-ui-scope="global" type="button">全局默认 (chatUI)</button>
          </div>`
        : "";

      const bgThumbsHtml = images.length
        ? images
            .slice(0, 6)
            .map(
              (img) => `
            <button class="bg-thumb-item ${ui.backgroundId === img.id ? "is-active" : ""}" data-pick-bg="${E.escapeAttr(img.id)}" type="button">
              <img src="${img.dataUrl}" alt="${E.escapeAttr(img.name)}" />
            </button>`
            )
            .join("")
        : `<span class="note-gen-hint">暂无背景图，可点击下方上传</span>`;

      openSheetModal(contact ? "界面与外观设置" : "聊天外观设置 (chatUI)", `
        ${scopeBarHtml}
        <div class="kelivo-settings-group">
          <div class="kelivo-setting-row">
            <span>界面主题</span>
            <div class="gen-btn-group">
              <button class="pill-btn ${ui.themeMode === "light" ? "primary-mono" : ""}" data-theme-mode="light" type="button">浅色</button>
              <button class="pill-btn ${ui.themeMode === "dark" ? "primary-mono" : ""}" data-theme-mode="dark" type="button">深色</button>
            </div>
          </div>

          <div class="kelivo-setting-row">
            <span>己方气泡颜色</span>
            <div class="kelivo-color-swatches">
              ${BUBBLE_COLOR_PRESETS.map(
                (p) => `<button class="color-dot ${ui.bubbleColor === p.color ? "is-active" : ""}" data-bubble-color="${p.color}" style="background:${p.color};" title="${p.label}" type="button"></button>`
              ).join("")}
              <input type="color" id="ui-bubble-color-picker" value="${E.escapeAttr(ui.bubbleColor || "#ececef")}" class="color-picker-mini" title="自定义颜色" />
            </div>
          </div>

          <div class="kelivo-setting-row">
            <span>字体大小 (<strong id="ui-font-val">${ui.fontSize}px</strong>)</span>
            <input type="range" id="ui-font-range" min="12" max="16" step="1" value="${ui.fontSize}" />
          </div>

          <div class="kelivo-setting-row">
            <span>气泡圆角 (<strong id="ui-radius-val">${ui.radius}px</strong>)</span>
            <input type="range" id="ui-radius-range" min="4" max="22" step="1" value="${ui.radius}" />
          </div>

          <div class="kelivo-setting-row">
            <span>显示头像</span>
            <button class="toggle-switch ${ui.showAvatar ? "on" : ""}" id="ui-avatar-toggle" type="button"></button>
          </div>

          <div class="kelivo-setting-row">
            <span>消息时间格式</span>
            <select class="mono-select" id="ui-time-format" style="max-width:136px;">
              <option value="24h" ${ui.timeFormat === "24h" ? "selected" : ""}>24小时 (14:30)</option>
              <option value="12h" ${ui.timeFormat === "12h" ? "selected" : ""}>12小时 (下午 2:30)</option>
              <option value="full" ${ui.timeFormat === "full" ? "selected" : ""}>日期+时间</option>
            </select>
          </div>
        </div>

        <div class="kelivo-settings-group">
          <div class="kelivo-row-between">
            <span style="font-size:12px;font-weight:600;">聊天背景（存入 mediaLibrary）</span>
            <div class="gen-btn-group">
              <label class="upload-label-btn" for="ui-bg-upload">上传背景
                <input class="upload-file-input" id="ui-bg-upload" type="file" accept="image/*" />
              </label>
              <button class="pill-btn" id="ui-bg-clear" type="button">清除</button>
            </div>
          </div>
          <div class="bg-thumb-strip">${bgThumbsHtml}</div>
          <div class="kelivo-setting-row">
            <span>背景透明度 (<strong id="ui-op-val">${Math.round((ui.bgOpacity ?? 0.36) * 100)}%</strong>)</span>
            <input type="range" id="ui-op-range" min="0" max="1" step="0.05" value="${ui.bgOpacity ?? 0.36}" />
          </div>
          <div class="kelivo-setting-row">
            <span>背景模糊度 (<strong id="ui-blur-val">${ui.bgBlur ?? 4}px</strong>)</span>
            <input type="range" id="ui-blur-range" min="0" max="20" step="1" value="${ui.bgBlur ?? 4}" />
          </div>
        </div>

        ${
          cardId
            ? `<div class="kelivo-settings-group">
                <div class="kelivo-setting-row">
                  <span>把自己加为特殊联系人</span>
                  <button class="toggle-switch ${isSelfEnabled ? "on" : ""}" id="ui-self-contact-toggle" type="button"></button>
                </div>
              </div>`
            : ""
        }

        ${
          scope === "contact" && hasOverride
            ? `<button class="pill-btn" id="ui-reset-override" type="button" style="width:100%;padding:8px;">清除单独设置，恢复跟随全局</button>`
            : ""
        }
      `);

      const body = document.getElementById("chat-sheet-body");
      body.querySelectorAll("[data-ui-scope]").forEach((btn) => {
        btn.addEventListener("click", () => {
          scope = btn.getAttribute("data-ui-scope");
          renderSettingsSheet();
        });
      });

      body.querySelectorAll("[data-theme-mode]").forEach((btn) => {
        btn.addEventListener("click", () => {
          commitUiPatch({ themeMode: btn.getAttribute("data-theme-mode") });
          renderSettingsSheet();
        });
      });

      body.querySelectorAll("[data-bubble-color]").forEach((btn) => {
        btn.addEventListener("click", () => {
          commitUiPatch({ bubbleColor: btn.getAttribute("data-bubble-color") });
          renderSettingsSheet();
        });
      });

      document.getElementById("ui-bubble-color-picker").addEventListener("input", (e) => {
        commitUiPatch({ bubbleColor: e.target.value });
      });

      document.getElementById("ui-font-range").addEventListener("input", (e) => {
        const val = Number(e.target.value);
        document.getElementById("ui-font-val").textContent = `${val}px`;
        commitUiPatch({ fontSize: val });
      });

      document.getElementById("ui-radius-range").addEventListener("input", (e) => {
        const val = Number(e.target.value);
        document.getElementById("ui-radius-val").textContent = `${val}px`;
        commitUiPatch({ radius: val });
      });

      document.getElementById("ui-avatar-toggle").addEventListener("click", () => {
        commitUiPatch({ showAvatar: !ui.showAvatar });
        renderSettingsSheet();
      });

      document.getElementById("ui-time-format").addEventListener("change", (e) => {
        commitUiPatch({ timeFormat: e.target.value });
      });

      document.getElementById("ui-bg-upload").addEventListener("change", async (e) => {
        const f = e.target.files && e.target.files[0];
        if (!f) return;
        try {
          const item = await saveImageToMediaLibrary(f, 720, "BG_");
          commitUiPatch({ backgroundId: item.id });
          renderSettingsSheet();
          E.showInPhoneToast("背景图已存入 mediaLibrary");
        } catch (err) {
          E.showInPhoneToast(err.message || "上传背景失败");
        }
      });

      document.getElementById("ui-bg-clear").addEventListener("click", () => {
        commitUiPatch({ backgroundId: null });
        renderSettingsSheet();
      });

      body.querySelectorAll("[data-pick-bg]").forEach((btn) => {
        btn.addEventListener("click", () => {
          commitUiPatch({ backgroundId: btn.getAttribute("data-pick-bg") });
          renderSettingsSheet();
        });
      });

      document.getElementById("ui-op-range").addEventListener("input", (e) => {
        const val = Number(e.target.value);
        document.getElementById("ui-op-val").textContent = `${Math.round(val * 100)}%`;
        commitUiPatch({ bgOpacity: val });
      });

      document.getElementById("ui-blur-range").addEventListener("input", (e) => {
        const val = Number(e.target.value);
        document.getElementById("ui-blur-val").textContent = `${val}px`;
        commitUiPatch({ bgBlur: val });
      });

      const selfBtn = document.getElementById("ui-self-contact-toggle");
      if (selfBtn && cardId) {
        selfBtn.addEventListener("click", () => {
          syncSelfContactForCard(cardId, !isSelfEnabled);
          renderSettingsSheet();
          renderChatList();
        });
      }

      const resetBtn = document.getElementById("ui-reset-override");
      if (resetBtn && thread && cardId) {
        resetBtn.addEventListener("click", () => {
          thread.ui = null;
          E.persistCardArchive(cardId);
          renderSettingsSheet();
          if (chatState.activeContactId) renderChatDetailMessages();
        });
      }
    }

    renderSettingsSheet();
  }

  /* -------------------- 联系人详情与线程管理菜单 -------------------- */
  function openContactMenuSheet(targetContactId) {
    const E = getEngine();
    const cardId = getCurrentCardId();
    const cid = targetContactId || chatState.activeContactId;
    if (!E || !cardId || !cid) return;
    const world = ensureWorldChatStructures(cardId);
    const contact = world.contacts.find((c) => c.id === cid);
    if (!contact) return;

    const thread = ensureThread(world, cid);
    const fields = getContactResolvedFields(contact);

    openSheetModal(`${fields.name || contact.name} · 会话菜单`, `
      <div class="kelivo-settings-group">
        <div class="kelivo-setting-row">
          <span>置顶会话</span>
          <button class="toggle-switch ${contact.pinned ? "on" : ""}" id="cm-pin-toggle" type="button"></button>
        </div>
        <div class="kelivo-setting-row">
          <span>消息免打扰</span>
          <button class="toggle-switch ${contact.muted ? "on" : ""}" id="cm-mute-toggle" type="button"></button>
        </div>
        <div class="kelivo-setting-row">
          <span>单独设置背景与界面</span>
          <button class="pill-btn primary-mono" id="cm-open-ui-btn" type="button">外观</button>
        </div>
      </div>

      <div class="kelivo-settings-group">
        <div style="font-size:12px;font-weight:600;margin-bottom:4px;">联系人设定快照 (${E.escapeHtml(contact.sourceType)}) · 好感 ${contact.affinity ?? 30}</div>
        <div class="note-gen-hint">性格：${E.escapeHtml(fields.personality || "未填写")}</div>
        <div class="note-gen-hint">场景：${E.escapeHtml(fields.scenario || "未填写")}</div>
        <div class="note-gen-hint">描述：${E.escapeHtml(E.truncateField(fields.description, 120) || "未填写")}</div>
      </div>

      <div class="kelivo-settings-group">
        <div style="font-size:12px;font-weight:600;margin-bottom:4px;">对话摘要 (${thread.messages.length} 条消息 · 已压缩 ${thread.summarizedCount || 0} 条)</div>
        <div class="note-gen-hint">${E.escapeHtml(thread.summary || "暂未触发长对话摘要压缩（满 22 条自动压缩）。")}</div>
      </div>

      <div class="kelivo-action-list">
        <button class="kelivo-action-btn" id="cm-clear-msgs-btn" type="button">清空聊天记录（保留联系人）</button>
        <button class="kelivo-action-btn danger" id="cm-delete-contact-btn" type="button">删除该联系人与线程</button>
      </div>
    `);

    document.getElementById("cm-pin-toggle").addEventListener("click", () => {
      contact.pinned = !contact.pinned;
      E.persistCardArchive(cardId);
      renderChatList();
      openContactMenuSheet(cid);
    });

    document.getElementById("cm-mute-toggle").addEventListener("click", () => {
      contact.muted = !contact.muted;
      E.persistCardArchive(cardId);
      renderChatList();
      if (chatState.activeContactId === cid) updateDetailHeaderStatus();
      openContactMenuSheet(cid);
    });

    document.getElementById("cm-open-ui-btn").addEventListener("click", () => {
      openChatSettingsModal(cid);
    });

    document.getElementById("cm-clear-msgs-btn").addEventListener("click", () => {
      thread.messages = [];
      thread.summary = "";
      thread.summarizedCount = 0;
      contact.unread = 0;
      E.persistCardArchive(cardId);
      closeOverlay();
      if (chatState.activeContactId === cid) renderChatDetailMessages();
      renderChatList();
    });

    document.getElementById("cm-delete-contact-btn").addEventListener("click", () => {
      world.contacts = world.contacts.filter((c) => c.id !== cid);
      delete world.chatThreads[cid];
      if (contact.sourceType === "self") world.includeSelfAsContact = false;
      E.persistCardArchive(cardId);
      closeOverlay();
      if (chatState.activeContactId === cid) {
        chatState.activeContactId = null;
        E.goBack();
      }
      renderChatList();
    });
  }

  /* -------------------- 事件绑定（含长按手势） -------------------- */
  function bindEvents() {
    const E = getEngine();
    if (!E) return;

    const searchInput = document.getElementById("chat-search-input");
    if (searchInput) {
      searchInput.addEventListener("input", (e) => {
        chatState.searchQuery = e.target.value;
        renderChatList();
      });
    }

    const listEl = document.getElementById("chat-list");
    if (listEl) {
      let rowLpTimer = null;
      let rowLpTriggered = false;

      listEl.addEventListener("touchstart", (e) => {
        const row = e.target.closest("[data-contact-id]");
        if (!row) return;
        rowLpTriggered = false;
        clearTimeout(rowLpTimer);
        rowLpTimer = setTimeout(() => {
          rowLpTriggered = true;
          openContactMenuSheet(row.getAttribute("data-contact-id"));
        }, 520);
      }, { passive: true });
      listEl.addEventListener("touchmove", () => clearTimeout(rowLpTimer), { passive: true });
      listEl.addEventListener("touchend", () => clearTimeout(rowLpTimer), { passive: true });

      listEl.addEventListener("contextmenu", (e) => {
        const row = e.target.closest("[data-contact-id]");
        if (!row) return;
        e.preventDefault();
        openContactMenuSheet(row.getAttribute("data-contact-id"));
      });

      listEl.addEventListener("click", (e) => {
        if (rowLpTriggered) {
          rowLpTriggered = false;
          return;
        }
        const row = e.target.closest("[data-contact-id]");
        if (row) openContactChat(row.getAttribute("data-contact-id"));
      });
    }

    const backBtn = document.getElementById("chat-detail-back-btn");
    if (backBtn) {
      backBtn.addEventListener("click", () => E.goBack());
    }

    const menuBtn = document.getElementById("chat-detail-menu-btn");
    if (menuBtn) {
      menuBtn.addEventListener("click", () => openContactMenuSheet(chatState.activeContactId));
    }

    const emojiBtn = document.getElementById("chat-emoji-btn");
    if (emojiBtn) {
      emojiBtn.addEventListener("click", () => {
        chatState.emojiOpen = !chatState.emojiOpen;
        renderEmojiTray();
      });
    }

    const voiceBtn = document.getElementById("chat-voice-btn");
    if (voiceBtn) {
      voiceBtn.addEventListener("click", () => {
        E.showInPhoneToast("语音消息为占位按钮，暂不生成音频");
      });
    }

    const imgInput = document.getElementById("chat-img-upload-input");
    if (imgInput) {
      imgInput.addEventListener("change", async (e) => {
        const f = e.target.files && e.target.files[0];
        if (!f) return;
        try {
          const item = await saveImageToMediaLibrary(f, 480, "IMG_");
          sendPlayerMessage(item);
        } catch (err) {
          E.showInPhoneToast(err.message || "图片上传失败");
        } finally {
          e.target.value = "";
        }
      });
    }

    const sendBtn = document.getElementById("chat-send-btn");
    if (sendBtn) {
      sendBtn.addEventListener("click", () => sendPlayerMessage(null));
    }

    const chatInput = document.getElementById("chat-input");
    if (chatInput) {
      chatInput.addEventListener("keydown", (e) => {
        if (e.key === "Enter") sendPlayerMessage(null);
      });
    }

    const streamEl = document.getElementById("chat-messages");
    if (streamEl) {
      streamEl.addEventListener("click", (e) => {
        const ordNotice = e.target.closest("[data-goto-order]");
        if (ordNotice) {
          const oid = ordNotice.getAttribute("data-goto-order");
          if (window.ElowenShop) {
            window.ElowenShop.open(oid);
            E.showPage("page-shop", true);
          }
        }
      });

      let msgLpTimer = null;
      const startLp = (msgRow) => {
        clearTimeout(msgLpTimer);
        msgLpTimer = setTimeout(() => {
          openMessageActionSheet(msgRow.getAttribute("data-msg-id"));
        }, 480);
      };
      streamEl.addEventListener("touchstart", (e) => {
        const row = e.target.closest("[data-msg-id]");
        if (row) startLp(row);
      }, { passive: true });
      streamEl.addEventListener("touchmove", () => clearTimeout(msgLpTimer), { passive: true });
      streamEl.addEventListener("touchend", () => clearTimeout(msgLpTimer), { passive: true });
      streamEl.addEventListener("mousedown", (e) => {
        if (e.button !== 0) return;
        const row = e.target.closest("[data-msg-id]");
        if (row) startLp(row);
      });
      streamEl.addEventListener("mouseup", () => clearTimeout(msgLpTimer));
      streamEl.addEventListener("mouseleave", () => clearTimeout(msgLpTimer));
      streamEl.addEventListener("contextmenu", (e) => {
        const row = e.target.closest("[data-msg-id]");
        if (!row) return;
        e.preventDefault();
        openMessageActionSheet(row.getAttribute("data-msg-id"));
      });
    }

    window.addEventListener("cardChanged", () => {
      chatState.activeContactId = null;
      chatState.searchQuery = "";
      chatState.replyingTo = null;
      chatState.emojiOpen = false;
      closeOverlay();
      renderChatList();
    });
  }

  window.ElowenChat = {
    renderList: renderChatList,
    openChat: openContactChat,
    openSettings: openChatSettingsModal,
    openAddContact: openAddContactModal,
    syncSelfContactForCard,
    syncBoundContactsAcrossAllCards,
    parseWorldbookJson,
    getEffectiveUI,
    loadChatUI
  };

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", () => {
      bindEvents();
      renderChatList();
    });
  } else {
    bindEvents();
    renderChatList();
  }
})();
