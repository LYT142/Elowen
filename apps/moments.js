/* =========================================================
   Elowen · 朋友圈 APP（微信朋友圈风格 · 按角色卡 world 隔离）
   ========================================================= */

(function () {
  "use strict";

  const DAILY_GAIN_CAP = { like: 2, comment: 4, reply: 2, total: 6 };

  const momentsUiState = {
    activeActionPostId: null,
    activeCommentPostId: null,
    replyTarget: null, // { commentId, authorId, authorName }
    pendingPublishImages: [], // [{ mediaId, dataUrl, name }]
    batchLocks: new Set(), // cardId
    replyLocks: new Set() // `${cardId}::${postId}`
  };

  function getEngine() {
    return window.ElowenEngine;
  }

  function getCurrentCardId() {
    const E = getEngine();
    return E ? E.globalState.activeCardId : null;
  }

  function ensureMomentsStructures(cardId) {
    const E = getEngine();
    if (!E || !cardId || !E.globalState.cards[cardId]) return null;
    const world = E.globalState.cards[cardId].world;
    if (!Array.isArray(world.contacts)) world.contacts = [];
    if (!Array.isArray(world.events)) world.events = [];
    if (!world.affinityLog || typeof world.affinityLog !== "object") {
      world.affinityLog = { lastDecayDate: "", daily: {}, history: [] };
    }
    if (!world.affinityLog.daily || typeof world.affinityLog.daily !== "object") {
      world.affinityLog.daily = {};
    }
    if (!Array.isArray(world.affinityLog.history)) {
      world.affinityLog.history = [];
    }
    if (!world.moments || typeof world.moments !== "object") {
      world.moments = {
        cursorDate: "",
        coverId: null,
        allowOwnerAuthor: false,
        posts: []
      };
    }
    if (typeof world.moments.cursorDate !== "string") world.moments.cursorDate = "";
    if (typeof world.moments.allowOwnerAuthor !== "boolean") world.moments.allowOwnerAuthor = false;
    if (!Array.isArray(world.moments.posts)) world.moments.posts = [];

    // 确保每个联系人都有 activity / affinity / relations 字段
    const ownerCard = E.globalState.cards[cardId].card;
    world.contacts.forEach((c) => {
      if (!["high", "medium", "low"].includes(c.activity)) {
        c.activity = inferDefaultActivity(c.cardFields || {});
      }
      if (typeof c.affinity !== "number" || Number.isNaN(c.affinity)) {
        c.affinity = E.inferInitialAffinity(c.cardFields || {}, ownerCard);
      }
      c.affinity = Math.max(0, Math.min(100, Math.round(c.affinity)));
      if (!Array.isArray(c.relations)) c.relations = [];
    });
    return world;
  }

  function inferDefaultActivity(fields) {
    const text = `${fields.personality || ""} ${fields.description || ""} ${fields.scenario || ""}`;
    if (/(活泼|话痨|外向|爱分享|社交|网红|热情|粘人|元气)/.test(text)) return "high";
    if (/(寡言|高冷|疏离|沉默|内向|神秘|深居简出|冷淡|失踪)/.test(text)) return "low";
    return "medium";
  }

  function getAuthorPool(cardId) {
    const E = getEngine();
    const world = ensureMomentsStructures(cardId);
    if (!world) return [];
    const pool = world.contacts
      .filter((c) => c.sourceType !== "self")
      .map((c) => ({
        id: c.id,
        name: c.name,
        activity: c.activity || "medium",
        affinity: c.affinity ?? 30,
        relations: Array.isArray(c.relations) ? c.relations : [],
        cardFields: c.cardFields || { name: c.name },
        isOwner: false
      }));

    if (world.moments.allowOwnerAuthor) {
      const ownerCard = E.globalState.cards[cardId].card;
      pool.push({
        id: "owner",
        name: ownerCard.name,
        activity: inferDefaultActivity(ownerCard),
        affinity: 100,
        relations: world.contacts.filter((c) => c.sourceType !== "self").map((c) => ({ contactId: c.id, type: "熟人" })),
        cardFields: {
          name: ownerCard.name,
          description: ownerCard.description || ownerCard.traits || "",
          personality: ownerCard.personality || ownerCard.traits || "",
          scenario: ownerCard.scenario || "",
          mes_example: ownerCard.mes_example || ownerCard.speech_examples || ""
        },
        isOwner: true
      });
    }
    return pool;
  }

  function resolveAuthorDisplay(cardId, authorId) {
    const E = getEngine();
    const entry = E && E.globalState.cards[cardId];
    if (!entry) return { name: "未知", avatarChar: "?" };
    if (authorId === "player") {
      const ownerName = entry.card.name || "我";
      return { name: ownerName, avatarChar: ownerName.slice(0, 1) };
    }
    if (authorId === "owner") {
      const ownerName = entry.card.name || "主人";
      return { name: ownerName, avatarChar: ownerName.slice(0, 1) };
    }
    const contact = (entry.world.contacts || []).find((c) => c.id === authorId);
    const name = contact ? contact.name : "联系人";
    return { name, avatarChar: name.slice(0, 1) };
  }

  /* -------------------- 媒体库：封面图 & 玩家配图 -------------------- */
  function getMomentMedia(mediaId) {
    const E = getEngine();
    if (!E || !mediaId) return null;
    const list = E.mediaLibrary.momentImages || [];
    return list.find((m) => m.id === mediaId) || null;
  }

  function saveMomentImageToMediaLibrary(file, maxDim, prefix) {
    const E = getEngine();
    return new Promise((resolve, reject) => {
      if (!file) return reject(new Error("未选择图片"));
      const reader = new FileReader();
      reader.onerror = () => reject(new Error("图片读取失败"));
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
          const dataUrl = canvas.toDataURL("image/webp", 0.78);
          if (!Array.isArray(E.mediaLibrary.momentImages)) E.mediaLibrary.momentImages = [];
          const id = `media_mom_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
          const item = {
            id,
            name: `${prefix || ""}${file.name}`,
            dataUrl,
            uploadedAt: E.realityBridge.now().hm
          };
          E.mediaLibrary.momentImages.unshift(item);
          E.saveMediaLibrary();
          resolve(item);
        };
        img.src = reader.result;
      };
      reader.readAsDataURL(file);
    });
  }

  /* -------------------- 好感度系统（每日衰减 + 上限保护） -------------------- */
  function applyDailyAffinityDecay(cardId, todayIso) {
    const E = getEngine();
    const world = ensureMomentsStructures(cardId);
    if (!world) return;
    const log = world.affinityLog;
    if (!log.lastDecayDate) {
      log.lastDecayDate = todayIso;
      E.persistCardArchive(cardId);
      return;
    }
    if (log.lastDecayDate >= todayIso) return;

    const prevMs = Date.parse(log.lastDecayDate);
    const currMs = Date.parse(todayIso);
    const diffDays = (!Number.isNaN(prevMs) && !Number.isNaN(currMs))
      ? Math.max(1, Math.min(3, Math.round((currMs - prevMs) / 86400000)))
      : 1;

    const prevDaily = log.daily[log.lastDecayDate] || {};
    let changed = false;
    world.contacts.forEach((c) => {
      if (c.sourceType === "self") return;
      const hadActivity = prevDaily[c.id] && (prevDaily[c.id].like > 0 || prevDaily[c.id].comment > 0);
      if (!hadActivity && c.affinity > 20) {
        const nextVal = Math.max(20, c.affinity - diffDays);
        if (nextVal !== c.affinity) {
          log.history.push({
            date: todayIso,
            contactId: c.id,
            delta: nextVal - c.affinity,
            reason: "每日未互动衰减",
            after: nextVal
          });
          c.affinity = nextVal;
          changed = true;
        }
      }
    });

    log.lastDecayDate = todayIso;
    if (log.history.length > 60) log.history = log.history.slice(-60);
    if (changed) E.persistCardArchive(cardId);
    else E.persistCardArchive(cardId);
  }

  function addContactAffinity(cardId, contactId, kind, delta, reason) {
    const E = getEngine();
    if (!cardId || !contactId || contactId === "player" || contactId === "owner") return 0;
    const world = ensureMomentsStructures(cardId);
    if (!world) return 0;
    const contact = world.contacts.find((c) => c.id === contactId);
    if (!contact || contact.sourceType === "self") return 0;

    const todayIso = E.realityBridge.now().isoDate;
    const log = world.affinityLog;
    if (!log.daily[todayIso]) log.daily[todayIso] = {};
    if (!log.daily[todayIso][contactId]) {
      log.daily[todayIso][contactId] = { like: 0, comment: 0, reply: 0, total: 0 };
    }
    const bucket = log.daily[todayIso][contactId];
    const kindUsed = bucket[kind] || 0;
    const totalUsed = bucket.total || 0;
    const kindRemain = Math.max(0, (DAILY_GAIN_CAP[kind] || 2) - kindUsed);
    const totalRemain = Math.max(0, DAILY_GAIN_CAP.total - totalUsed);
    const applied = Math.min(delta, kindRemain, totalRemain, 100 - contact.affinity);

    if (applied <= 0) return 0;

    contact.affinity = Math.max(0, Math.min(100, contact.affinity + applied));
    bucket[kind] = kindUsed + applied;
    bucket.total = totalUsed + applied;
    log.history.push({
      date: todayIso,
      contactId,
      delta: applied,
      reason,
      after: contact.affinity
    });
    if (log.history.length > 60) log.history = log.history.slice(-60);
    E.persistCardArchive(cardId);
    return applied;
  }

  /* -------------------- 关系边校验工具 -------------------- */
  function hasRelationBetween(pool, authorId, otherId) {
    if (!authorId || !otherId || authorId === otherId) return false;
    const a = pool.find((p) => p.id === authorId);
    const b = pool.find((p) => p.id === otherId);
    const aHas = a && Array.isArray(a.relations) && a.relations.some((r) => r.contactId === otherId);
    const bHas = b && Array.isArray(b.relations) && b.relations.some((r) => r.contactId === authorId);
    return !!(aHas || bHas);
  }

  function getMutualFriends(pool, authorId) {
    return pool.filter((p) => p.id !== authorId && hasRelationBetween(pool, authorId, p.id));
  }

  /* -------------------- 按日期批量生成朋友圈 -------------------- */
  function buildBatchMomentsPrompt(pool, dateStr, recentEvents) {
    const contactsBrief = pool.map((a) => ({
      authorId: a.id,
      name: a.name,
      personality: a.cardFields.personality || a.cardFields.description || "日常克制",
      activity: a.activity,
      relations: a.relations
    }));
    const eventsText = recentEvents.length > 0
      ? recentEvents.slice(-8).map((ev) => `[${ev.date}] ${ev.summary}`).join("\n")
      : "暂无";

    return `作者池：${JSON.stringify(contactsBrief)}
当前日期：${dateStr}
最近事件：${eventsText}
请决定今天哪些角色发朋友圈。返回 JSON：
{"posts":[{"authorId":"...","text":"...","images":[{"desc":"..."}],"likes":["contactId"],"comments":[{"authorId":"...","text":"..."}]}]}
规则：内容符合各角色人设；不是每个角色都发；图片只给 desc，不生成真实文件；共同好友评论仅在 relations 存在时生成；不得复述设定原文。`;
  }

  function shouldPostByActivity(activity, seedStr) {
    const E = getEngine();
    const hashVal = parseInt(E.fnv1aHash(seedStr).slice(0, 4), 16) / 65535;
    if (activity === "high") return hashVal < 0.78;
    if (activity === "low") return hashVal < 0.2;
    return hashVal < 0.48;
  }

  function generateLocalBatchMoments(pool, dateStr, recentEvents) {
    const E = getEngine();
    const posts = [];

    pool.forEach((author, idx) => {
      if (!shouldPostByActivity(author.activity, `${dateStr}|${author.id}|${author.name}`)) {
        return;
      }

      const fields = author.cardFields || {};
      const pers = `${fields.personality || ""} ${fields.description || ""}`.trim();
      const isCool = /冷|克制|寡言|疏离|冷静|理性/.test(pers);
      const isWarm = /温柔|软|活泼|热情|开朗|体贴/.test(pers);
      const relEvent = recentEvents.find((ev) => Array.isArray(ev.contactIds) && ev.contactIds.includes(author.id));

      let text = "";
      let imgDesc = "";
      if (relEvent) {
        text = isCool
          ? `刚处理完那件事。`
          : `今天忙完了一阵，想起${relEvent.summary.slice(0, 18)}。`;
      } else if (isCool) {
        const opts = [
          "今天风有点凉，把窗关小了一格。",
          "刚翻完手头这叠纸，桌面顺手清干净了。",
          "路过巷口那家店，灯还亮着。"
        ];
        text = opts[idx % opts.length];
      } else if (isWarm) {
        const opts = [
          "买到了一盒很香的热可可，今天也算圆满啦。",
          "下午太阳晒到阳台上，差点睡着。",
          "出门的时候抬头看了一眼，云刚好散开。"
        ];
        text = opts[idx % opts.length];
      } else {
        const opts = [
          "晚饭稍微吃晚了点，出去走了十分钟。",
          "换了一支新的笔芯，写字手感还不错。",
          "傍晚的天色灰蓝灰蓝的，适合放空。"
        ];
        text = opts[idx % opts.length];
      }

      const hashPic = parseInt(E.fnv1aHash(`${dateStr}|pic|${author.id}`).slice(0, 2), 16);
      if (hashPic % 2 === 0) {
        imgDesc = isCool
          ? "桌角的一杯黑咖啡和折起来的草稿纸"
          : isWarm
            ? "窗台上被夕阳照亮的一小盆绿植"
            : "夜色下安静的街角路灯与水洼倒影";
      }

      const mutuals = getMutualFriends(pool, author.id);
      const likes = mutuals.slice(0, 2).map((m) => m.id);
      const comments = [];
      if (mutuals.length > 0 && idx % 2 === 0) {
        const friend = mutuals[0];
        comments.push({
          authorId: friend.id,
          text: "刚看见这条，早点休息。"
        });
      }

      posts.push({
        authorId: author.id,
        text,
        images: imgDesc ? [{ desc: imgDesc }] : [],
        likes,
        comments
      });
    });

    return posts;
  }

  function sanitizeGeneratedPosts(rawPosts, pool, dateStr) {
    if (!Array.isArray(rawPosts)) return [];
    const poolIds = new Set(pool.map((p) => p.id));
    const baseTs = Date.now();
    const out = [];

    rawPosts.forEach((p, idx) => {
      if (!p || typeof p !== "object") return;
      const authorId = String(p.authorId || "").trim();
      if (!poolIds.has(authorId)) return;
      const text = String(p.text || "").trim();
      if (!text) return;

      const images = Array.isArray(p.images)
        ? p.images
            .map((im) => (typeof im === "string" ? im : (im && im.desc ? String(im.desc) : "")))
            .map((d) => d.trim())
            .filter(Boolean)
            .slice(0, 9)
            .map((desc) => ({ kind: "placeholder", desc }))
        : [];

      const mutualIds = new Set(getMutualFriends(pool, authorId).map((m) => m.id));

      // 点赞：优先关系好友；无关系边时至多 1 个轻量点赞
      const rawLikes = Array.isArray(p.likes) ? p.likes.map((x) => String(x || "").trim()) : [];
      const likes = [];
      rawLikes.forEach((lid) => {
        if (!poolIds.has(lid) || lid === authorId || likes.includes(lid)) return;
        if (mutualIds.has(lid)) likes.push(lid);
        else if (mutualIds.size === 0 && likes.length < 1) likes.push(lid);
      });

      // 评论：严格仅限有 relations 关系的共同好友！没有关系数据时不生成互评
      const rawComments = Array.isArray(p.comments) ? p.comments : [];
      const comments = [];
      rawComments.forEach((c, cIdx) => {
        if (!c || typeof c !== "object") return;
        const cid = String(c.authorId || "").trim();
        const cText = String(c.text || "").trim();
        if (!cText || !poolIds.has(cid) || cid === authorId) return;
        if (!mutualIds.has(cid)) return;
        const cAuthor = pool.find((x) => x.id === cid);
        comments.push({
          id: `cmt_${baseTs}_${idx}_${cIdx}_${Math.random().toString(36).slice(2, 5)}`,
          authorId: cid,
          authorName: cAuthor ? cAuthor.name : "好友",
          text: cText,
          replyToCommentId: null,
          replyToAuthorName: null,
          time: baseTs - (idx * 600000) + (cIdx + 1) * 60000
        });
      });

      const authorObj = pool.find((x) => x.id === authorId);
      out.push({
        id: `mom_${baseTs}_${idx}_${Math.random().toString(36).slice(2, 6)}`,
        authorId,
        authorName: authorObj ? authorObj.name : "联系人",
        date: dateStr,
        time: baseTs - idx * 1200000,
        text,
        images,
        likes,
        comments
      });
    });

    return out;
  }

  async function maybeRunDailyMomentsBatch(cardId, forceDateStr) {
    const E = getEngine();
    if (!E || !cardId || !E.globalState.cards[cardId]) return;
    const world = ensureMomentsStructures(cardId);
    const targetDate = forceDateStr || E.realityBridge.now().isoDate;

    applyDailyAffinityDecay(cardId, targetDate);

    if (world.moments.cursorDate && world.moments.cursorDate >= targetDate) {
      return;
    }

    const pool = getAuthorPool(cardId);
    if (pool.length === 0) {
      return;
    }

    if (momentsUiState.batchLocks.has(cardId)) return;
    momentsUiState.batchLocks.add(cardId);

    try {
      const userPrompt = buildBatchMomentsPrompt(pool, targetDate, world.events || []);
      const cfg = E.loadLlmConfig();
      let generatedRawPosts = null;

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
                  content: "你是朋友圈生态调度器。严格按各角色自己的性格生成朋友圈动态与关系内互动，只输出合法 JSON。"
                },
                { role: "user", content: userPrompt }
              ],
              temperature: 0.78
            })
          });
          if (res.ok) {
            const data = await res.json();
            const raw = (data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content) || "";
            const cleaned = raw.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();
            const m = cleaned.match(/\{[\s\S]*\}/);
            if (m) {
              const parsed = JSON.parse(m[0]);
              if (parsed && Array.isArray(parsed.posts)) {
                generatedRawPosts = parsed.posts;
              }
            }
          }
        } catch (err) {
          console.warn("[Elowen][Moments] 批量补发 LLM 请求失败，回退本地生成:", err);
        }
      }

      if (!generatedRawPosts) {
        generatedRawPosts = generateLocalBatchMoments(pool, targetDate, world.events || []);
      }

      // 重新核验目标卡仍存在并写入当前卡 world
      const recheckWorld = ensureMomentsStructures(cardId);
      if (!recheckWorld) return;
      const newPosts = sanitizeGeneratedPosts(generatedRawPosts, pool, targetDate);
      if (newPosts.length > 0) {
        recheckWorld.moments.posts.unshift(...newPosts);
      }
      recheckWorld.moments.cursorDate = targetDate;
      E.persistCardArchive(cardId);

      if (getCurrentCardId() === cardId) {
        renderMoments();
      }
    } finally {
      momentsUiState.batchLocks.delete(cardId);
    }
  }

  /* -------------------- 玩家发帖后：按 affinity + events 触发角色互动 -------------------- */
  async function evaluateNpcReactionsToPlayerPost(targetCardId, postId) {
    const E = getEngine();
    const world = ensureMomentsStructures(targetCardId);
    if (!world) return;
    const post = world.moments.posts.find((p) => p.id === postId);
    if (!post) return;

    const pool = getAuthorPool(targetCardId);
    if (pool.length === 0) return;

    const recentEvents = world.events || [];
    const ownerName = E.globalState.cards[targetCardId].card.name || "手机主人";

    const selectedReactors = [];
    pool.forEach((actor) => {
      const aff = actor.affinity ?? 30;
      const involvedInEvent = recentEvents.slice(-6).some(
        (ev) => Array.isArray(ev.contactIds) && ev.contactIds.includes(actor.id)
      );
      const roll = parseInt(E.fnv1aHash(`${post.id}|${actor.id}`).slice(0, 4), 16) / 65535;
      const boost = involvedInEvent ? 0.25 : 0;

      if (aff < 20) {
        // affinity < 20：大概率不互动
        if (roll < 0.08 + (involvedInEvent ? 0.1 : 0)) {
          selectedReactors.push({ actor, wantLike: true, wantComment: false, involvedInEvent });
        }
      } else if (aff <= 50) {
        // 20–50：可能点赞，少评论
        const wantLike = roll < 0.55 + boost;
        const wantComment = roll < 0.2 + boost * 0.8;
        if (wantLike || wantComment) {
          selectedReactors.push({ actor, wantLike, wantComment, involvedInEvent });
        }
      } else {
        // > 50：大概率点赞并可能评论
        const wantLike = roll < 0.85 + boost;
        const wantComment = roll < 0.65 + boost;
        if (wantLike || wantComment) {
          selectedReactors.push({ actor, wantLike, wantComment, involvedInEvent });
        }
      }
    });

    if (selectedReactors.length === 0) return;

    // 最多挑 2 位有评论意愿的角色，防止刷屏
    const commenters = selectedReactors.filter((r) => r.wantComment).slice(0, 2);
    const likerIds = selectedReactors.filter((r) => r.wantLike).map((r) => r.actor.id);

    const cfg = E.loadLlmConfig();
    const commentResults = [];

    for (const item of commenters) {
      const actor = item.actor;
      let commentText = "";
      if (cfg.endpoint && cfg.apiKey && cfg.model) {
        try {
          const evLines = recentEvents.slice(-5).map((ev) => `[${ev.date}] ${ev.summary}`).join("\n") || "暂无";
          const res = await fetch(cfg.endpoint, {
            method: "POST",
            headers: { "Content-Type": "application/json", Authorization: `Bearer ${cfg.apiKey}` },
            body: JSON.stringify({
              model: cfg.model,
              messages: [
                {
                  role: "system",
                  content: `你是「${actor.name}」。设定：${actor.cardFields.description || ""}；性格：${actor.cardFields.personality || ""}；说话示例：${actor.cardFields.mes_example || ""}。请用你自己的口吻评论「${ownerName}」的朋友圈，1句以内，不复述设定。`
                },
                {
                  role: "user",
                  content: `好感度：${actor.affinity}\n最近事件：\n${evLines}\n帖子正文：${post.text}\n是否带图：${post.images.length > 0 ? `${post.images.length}张` : "无"}\n请直接输出1句评论内容，不要引号或多余解释。`
                }
              ],
              temperature: 0.78
            })
          });
          if (res.ok) {
            const data = await res.json();
            commentText = ((data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content) || "")
              .replace(/^["'「]|["'」]$/g, "")
              .trim()
              .slice(0, 60);
          }
        } catch (_) {}
      }

      if (!commentText) {
        const pers = `${actor.cardFields.personality || ""} ${actor.cardFields.description || ""}`;
        const isCool = /冷|克制|寡言|疏离|冷静/.test(pers);
        const relEv = item.involvedInEvent
          ? recentEvents.slice(-6).find((ev) => Array.isArray(ev.contactIds) && ev.contactIds.includes(actor.id))
          : null;
        if (relEv) {
          commentText = isCool
            ? `刚说完那件事，这就发出来了。`
            : `看到你发这条才反应过来，刚那事总算告一段落啦。`;
        } else {
          commentText = isCool
            ? (post.images.length > 0 ? "角度不错。" : "看到了。")
            : (post.images.length > 0 ? "这张拍得好好看，在哪边呀？" : "刚好刷到你这条，忙完了吗？");
        }
      }

      commentResults.push({
        id: `cmt_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        authorId: actor.id,
        authorName: actor.name,
        text: commentText,
        replyToCommentId: null,
        replyToAuthorName: null,
        time: Date.now()
      });
    }

    const recheckWorld = ensureMomentsStructures(targetCardId);
    if (!recheckWorld) return;
    const recheckPost = recheckWorld.moments.posts.find((p) => p.id === postId);
    if (!recheckPost) return;

    likerIds.forEach((lid) => {
      if (!recheckPost.likes.includes(lid)) recheckPost.likes.push(lid);
    });
    commentResults.forEach((c) => recheckPost.comments.push(c));
    E.persistCardArchive(targetCardId);

    if (getCurrentCardId() === targetCardId) {
      renderMoments();
    }
  }

  /* -------------------- 玩家评论后：作者回复 & 共同好友互动 -------------------- */
  async function generateAuthorAndMutualReplies(targetCardId, postId, playerCommentObj, targetActorId) {
    const E = getEngine();
    const lockKey = `${targetCardId}::${postId}`;
    if (momentsUiState.replyLocks.has(lockKey)) return;

    const world = ensureMomentsStructures(targetCardId);
    if (!world) return;
    const post = world.moments.posts.find((p) => p.id === postId);
    if (!post) return;

    const pool = getAuthorPool(targetCardId);
    const primaryId = targetActorId && targetActorId !== "player" ? targetActorId : post.authorId;
    if (primaryId === "player") return;

    const author = pool.find((a) => a.id === primaryId);
    if (!author) return;

    momentsUiState.replyLocks.add(lockKey);

    try {
      const ownerName = E.globalState.cards[targetCardId].card.name || "手机主人";
      const fields = author.cardFields || {};
      const recentEventsText = (world.events || []).slice(-6).map((ev) => `[${ev.date}] ${ev.summary}`).join("\n") || "暂无";
      const threadHistory = (post.comments || [])
        .slice(-6)
        .map((c) => `${c.authorName}${c.replyToAuthorName ? ` 回复 ${c.replyToAuthorName}` : ""}：${c.text}`)
        .join("\n");

      const cfg = E.loadLlmConfig();
      let replyText = "";

      if (cfg.endpoint && cfg.apiKey && cfg.model) {
        try {
          const userPrompt = `角色设定：名字 ${fields.name} / 描述 ${fields.description || "无"} / 性格 ${fields.personality || "无"} / 场景 ${fields.scenario || "无"} / 说话示例 ${fields.mes_example || "无"}
当前对「${ownerName}」的好感度：${author.affinity ?? 30}
最近事件：
${recentEventsText}
原朋友圈内容：${post.text}
当前评论区：
${threadHistory}
玩家最新评论：${playerCommentObj.text}

请以「${author.name}」身份回复这条评论，必须贴合人设并自然回应帖子内容和玩家评论，1–2句（≤50字），只输出回复正文，不要引号或复述设定。`;

          const res = await fetch(cfg.endpoint, {
            method: "POST",
            headers: { "Content-Type": "application/json", Authorization: `Bearer ${cfg.apiKey}` },
            body: JSON.stringify({
              model: cfg.model,
              messages: [
                {
                  role: "system",
                  content: `你是「${fields.name}」。严格按照自己的性格和说话示例回复，不模仿他人，不替玩家发言。`
                },
                { role: "user", content: userPrompt }
              ],
              temperature: 0.78
            })
          });
          if (res.ok) {
            const data = await res.json();
            replyText = ((data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content) || "")
              .replace(/^["'「]|["'」]$/g, "")
              .trim()
              .slice(0, 65);
          }
        } catch (err) {
          console.warn("[Elowen][Moments] 作者回复生成失败，回退本地:", err);
        }
      }

      if (!replyText) {
        const pers = `${fields.personality || ""} ${fields.description || ""}`;
        const isCool = /冷|克制|寡言|疏离|冷静/.test(pers);
        const aff = author.affinity ?? 30;
        if (aff > 55) {
          replyText = isCool
            ? `嗯，刚发完就看见你留了言。`
            : `哈哈果然是你最先看见呀，晚点细聊。`;
        } else {
          replyText = isCool
            ? `看到了，多谢。`
            : `谢谢，正好随手记了一笔。`;
        }
      }

      const recheckWorld = ensureMomentsStructures(targetCardId);
      if (!recheckWorld) return;
      const recheckPost = recheckWorld.moments.posts.find((p) => p.id === postId);
      if (!recheckPost) return;

      recheckPost.comments.push({
        id: `cmt_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        authorId: author.id,
        authorName: author.name,
        text: replyText,
        replyToCommentId: playerCommentObj.id,
        replyToAuthorName: ownerName,
        time: Date.now()
      });

      addContactAffinity(targetCardId, author.id, "reply", 1, "回复玩家朋友圈评论");

      // 共同好友选择性加入评论（必须与作者存在 relations 边且好感达标，最多 1 位）
      const mutuals = getMutualFriends(pool, post.authorId).filter((m) => m.id !== author.id && (m.affinity ?? 30) >= 30);
      if (mutuals.length > 0) {
        const roll = parseInt(E.fnv1aHash(`${playerCommentObj.id}|mutual`).slice(0, 4), 16) / 65535;
        if (roll < 0.45) {
          const mf = mutuals[0];
          const mfText = /冷|克制|寡言/.test(mf.cardFields.personality || "")
            ? `你们俩倒是聊得挺快。`
            : `路过围观一下你们俩的对话哈哈。`;
          recheckPost.comments.push({
            id: `cmt_${Date.now() + 1}_${Math.random().toString(36).slice(2, 5)}`,
            authorId: mf.id,
            authorName: mf.name,
            text: mfText,
            replyToCommentId: null,
            replyToAuthorName: null,
            time: Date.now() + 600
          });
        }
      }

      E.persistCardArchive(targetCardId);
      if (getCurrentCardId() === targetCardId) {
        renderMoments();
      }
    } finally {
      momentsUiState.replyLocks.delete(lockKey);
    }
  }

  /* -------------------- 关系候选推断（世界书 / 角色卡） -------------------- */
  async function inferRelationCandidates(cardId) {
    const E = getEngine();
    const world = ensureMomentsStructures(cardId);
    if (!world) return [];
    const pool = getAuthorPool(cardId).filter((p) => !p.isOwner);
    if (pool.length < 2) return [];

    const entry = E.globalState.cards[cardId];
    const contextText = [
      entry.card.description || "",
      entry.card.scenario || "",
      ...((entry.card.character_book && entry.card.character_book.entries) || []).map((e) => `${e.comment}: ${e.content}`),
      ...(world.worldbooks || []).map((e) => `${e.comment}: ${e.content}`),
      ...pool.map((c) => `${c.name}: ${c.cardFields.description || ""} ${c.cardFields.scenario || ""}`)
    ].join("\n");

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
                content: "根据人物列表与设定文本推断可能存在交集的共同好友关系边，仅输出 JSON 数组：[{\"fromId\":\"...\",\"toId\":\"...\",\"type\":\"关系类型\",\"reason\":\"依据\"}]。没有明确依据则返回 []。"
              },
              {
                role: "user",
                content: `人物列表：${JSON.stringify(pool.map((p) => ({ id: p.id, name: p.name })))}\n\n设定文本：\n${contextText.slice(0, 3200)}`
              }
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
              const idSet = new Set(pool.map((p) => p.id));
              return arr.filter((x) => x && idSet.has(x.fromId) && idSet.has(x.toId) && x.fromId !== x.toId);
            }
          }
        }
      } catch (_) {}
    }

    // 本地共现推断：若 A 的描述或世界书同一段出现 B 的名字，提出候选关系
    const candidates = [];
    for (let i = 0; i < pool.length; i++) {
      for (let j = i + 1; j < pool.length; j++) {
        const a = pool[i];
        const b = pool[j];
        if (hasRelationBetween(pool, a.id, b.id)) continue;
        const aText = `${a.cardFields.description || ""} ${a.cardFields.scenario || ""}`;
        const bText = `${b.cardFields.description || ""} ${b.cardFields.scenario || ""}`;
        const coMention = aText.includes(b.name) || bText.includes(a.name);
        const sameScene = contextText.split(/\n+/).some((line) => line.includes(a.name) && line.includes(b.name));
        if (coMention || sameScene) {
          candidates.push({
            fromId: a.id,
            toId: b.id,
            type: "熟人",
            reason: coMention ? "一方设定中提及另一方" : "同处于设定文本同一段落"
          });
        }
      }
    }
    return candidates;
  }

  /* -------------------- 微信朋友圈主界面渲染 -------------------- */
  function formatMomentTime(ts, dateStr) {
    if (!ts) return dateStr || "";
    const d = new Date(ts);
    if (Number.isNaN(d.getTime())) return dateStr || "";
    const diffMin = Math.floor((Date.now() - ts) / 60000);
    if (diffMin < 1) return "刚刚";
    if (diffMin < 60) return `${diffMin}分钟前`;
    const hh = String(d.getHours()).padStart(2, "0");
    const mm = String(d.getMinutes()).padStart(2, "0");
    const today = new Date();
    const isToday = d.getFullYear() === today.getFullYear() && d.getMonth() === today.getMonth() && d.getDate() === today.getDate();
    if (isToday) return `${hh}:${mm}`;
    return `${d.getMonth() + 1}月${d.getDate()}日 ${hh}:${mm}`;
  }

  function renderMoments() {
    const E = getEngine();
    const pageEl = document.getElementById("page-moments");
    const scrollEl = pageEl && pageEl.querySelector(".app-scroll");
    const headerActions = document.getElementById("moments-header-actions");
    if (!E || !pageEl || !scrollEl) return;

    const cardId = getCurrentCardId();
    const headerTitle = pageEl.querySelector(".app-header h2");
    if (headerTitle) {
      headerTitle.textContent = cardId ? `朋友圈 · ${E.getActiveCard().name}` : "朋友圈";
    }

    if (headerActions) {
      headerActions.innerHTML = `
        <button class="pill-btn" id="mom-rel-btn" type="button" ${!cardId ? "disabled" : ""}>关系</button>
        <button class="pill-btn primary-mono" id="mom-publish-btn" type="button" ${!cardId ? "disabled" : ""}>发布</button>
      `;
      document.getElementById("mom-rel-btn").addEventListener("click", openRelationsAndSettingsSheet);
      document.getElementById("mom-publish-btn").addEventListener("click", openPublishMomentSheet);
    }

    if (!cardId) {
      scrollEl.innerHTML = `
        <div class="chat-empty-state" style="margin-top:20px;">
          <div class="chat-empty-title">尚未挂载角色卡</div>
          <div class="chat-empty-desc">尚未挂载角色卡，无法加载该世界的朋友圈、关系网与事件记录。</div>
          <button class="pill-btn primary-mono" id="mom-goto-char-btn" type="button">前往 CHAR 挂载角色卡</button>
        </div>
      `;
      document.getElementById("mom-goto-char-btn").addEventListener("click", () => E.openApp("settings"));
      return;
    }

    const world = ensureMomentsStructures(cardId);
    const ownerName = E.getActiveCard().name || "主人";
    const coverImg = getMomentMedia(world.moments.coverId);
    const posts = world.moments.posts || [];
    const pool = getAuthorPool(cardId);
    const todayIso = E.realityBridge.now().isoDate;

    const coverStyle = coverImg && coverImg.dataUrl
      ? `background-image:url('${coverImg.dataUrl}');background-size:cover;background-position:center;`
      : `background:linear-gradient(155deg, #27272a 0%, #111114 65%, #09090b 100%);`;

    const isBatching = momentsUiState.batchLocks.has(cardId);

    scrollEl.innerHTML = `
      <div class="wx-cover" id="wx-cover-box" style="${coverStyle}" title="点击更换封面图">
        <span class="wx-cover-tip">点击更换封面 · ${E.escapeHtml(world.moments.cursorDate ? `已同步 ${world.moments.cursorDate}` : "待生成")}</span>
        <input class="upload-file-input" id="wx-cover-upload-input" type="file" accept="image/*" />
        <div class="wx-cover-profile">
          <span class="wx-cover-name">${E.escapeHtml(ownerName)}</span>
          <div class="wx-cover-avatar">${E.escapeHtml(ownerName.slice(0, 1))}</div>
        </div>
      </div>

      ${isBatching ? `<div class="note-gen-hint" style="text-align:center;padding:8px 0;">正在按日期生成今日朋友圈动态…</div>` : ""}

      <div class="wx-feed-list" id="wx-feed-list">
        ${
          posts.length === 0
            ? `<div class="chat-empty-state" style="margin-top:10px;">
                 <div class="chat-empty-title">朋友圈暂无动态</div>
                 <div class="chat-empty-desc">${
                   pool.length === 0
                     ? "当前卡的联系人列表为空。你可以先到「社交聊天」添加联系人，或直接点击右上角「发布」第一条动态。"
                     : `今日（${todayIso}）作者池角色暂未发表动态，你也可以点击「发布」由自己先发一条。`
                 }</div>
                 <div class="chat-empty-actions">
                   <button class="pill-btn primary-mono" id="wx-empty-pub-btn" type="button">发布朋友圈</button>
                   ${pool.length === 0 ? `<button class="pill-btn" id="wx-empty-chat-btn" type="button">去添加联系人</button>` : ""}
                 </div>
               </div>`
            : posts.map((post) => renderSingleMomentPostHtml(cardId, post)).join("")
        }
      </div>
    `;

    const coverBox = document.getElementById("wx-cover-box");
    const coverInput = document.getElementById("wx-cover-upload-input");
    coverBox.addEventListener("click", (e) => {
      if (e.target === coverInput) return;
      coverInput.click();
    });
    coverInput.addEventListener("change", async (e) => {
      const f = e.target.files && e.target.files[0];
      if (!f) return;
      try {
        const item = await saveMomentImageToMediaLibrary(f, 820, "COVER_");
        world.moments.coverId = item.id;
        E.persistCardArchive(cardId);
        renderMoments();
        E.showInPhoneToast("封面图已更换并存入 mediaLibrary");
      } catch (err) {
        E.showInPhoneToast(err.message || "封面图上传失败");
      } finally {
        e.target.value = "";
      }
    });

    const emptyPub = document.getElementById("wx-empty-pub-btn");
    if (emptyPub) emptyPub.addEventListener("click", openPublishMomentSheet);
    const emptyChat = document.getElementById("wx-empty-chat-btn");
    if (emptyChat) emptyChat.addEventListener("click", () => E.openApp("chat"));

    bindFeedEvents(cardId);
  }

  function renderSingleMomentPostHtml(cardId, post) {
    const E = getEngine();
    const author = resolveAuthorDisplay(cardId, post.authorId);
    const likedByPlayer = Array.isArray(post.likes) && post.likes.includes("player");
    const imgs = Array.isArray(post.images) ? post.images : [];
    const gridClass = imgs.length === 1 ? "cols-1" : (imgs.length === 2 || imgs.length === 4 ? "cols-2" : "cols-3");

    const imagesHtml = imgs.length > 0
      ? `<div class="wx-img-grid ${gridClass}">
          ${imgs
            .map((im, idx) => {
              if (im.kind === "media") {
                const media = getMomentMedia(im.mediaId);
                return media && media.dataUrl
                  ? `<button class="wx-img-thumb" data-view-media="${E.escapeAttr(im.mediaId)}" type="button"><img src="${media.dataUrl}" alt="配图${idx + 1}" /></button>`
                  : `<div class="wx-img-placeholder"><span>[图片已移除]</span></div>`;
              }
              return `<button class="wx-img-placeholder" data-view-desc="${E.escapeAttr(im.desc || "")}" type="button"><span class="wx-ph-badge">图</span><span class="wx-ph-desc">${E.escapeHtml(im.desc || "描述占位")}</span></button>`;
            })
            .join("")}
         </div>`
      : "";

    const likeNames = (post.likes || []).map((lid) => resolveAuthorDisplay(cardId, lid).name);
    const comments = Array.isArray(post.comments) ? post.comments : [];
    const hasInteractions = likeNames.length > 0 || comments.length > 0;

    const likesRowHtml = likeNames.length > 0
      ? `<div class="wx-likes-row">♡ ${likeNames.map((n) => E.escapeHtml(n)).join("、")}</div>`
      : "";

    const commentsHtml = comments.length > 0
      ? `<div class="wx-comments-list">
          ${comments
            .map((c) => {
              const cAuthor = resolveAuthorDisplay(cardId, c.authorId);
              const replyPrefix = c.replyToAuthorName
                ? ` <span class="wx-reply-word">回复</span> <strong>${E.escapeHtml(c.replyToAuthorName)}</strong>`
                : "";
              return `
                <div class="wx-comment-item ${c.replyToCommentId ? "is-indented" : ""}" data-post-id="${E.escapeAttr(post.id)}" data-cmt-id="${E.escapeAttr(c.id)}" data-cmt-author-id="${E.escapeAttr(c.authorId)}" data-cmt-author-name="${E.escapeAttr(cAuthor.name)}">
                  <strong>${E.escapeHtml(cAuthor.name)}</strong>${replyPrefix}：<span>${E.escapeHtml(c.text)}</span>
                </div>`;
            })
            .join("")}
         </div>`
      : "";

    const isCommenting = momentsUiState.activeCommentPostId === post.id;
    const replyHint = momentsUiState.replyTarget && isCommenting
      ? `回复 ${momentsUiState.replyTarget.authorName}：`
      : "评论…";

    return `
      <article class="wx-post-card" data-post-id="${E.escapeAttr(post.id)}">
        <div class="wx-post-avatar">${E.escapeHtml(author.avatarChar)}</div>
        <div class="wx-post-body">
          <div class="wx-post-author">${E.escapeHtml(author.name)}</div>
          <div class="wx-post-text">${E.escapeHtml(post.text)}</div>
          ${imagesHtml}
          <div class="wx-post-footer">
            <div class="wx-post-time-row">
              <span>${E.escapeHtml(formatMomentTime(post.time, post.date))}</span>
              ${post.authorId === "player" ? `<button class="wx-del-btn" data-del-post="${E.escapeAttr(post.id)}" type="button">删除</button>` : ""}
            </div>
            <div class="wx-post-actions">
              <button class="wx-act-btn ${likedByPlayer ? "is-liked" : ""}" data-like-post="${E.escapeAttr(post.id)}" type="button">${likedByPlayer ? "♥ 赞" : "♡ 赞"}</button>
              <button class="wx-act-btn" data-comment-post="${E.escapeAttr(post.id)}" type="button">💬 评论</button>
            </div>
          </div>
          ${
            hasInteractions
              ? `<div class="wx-interactions-box">
                   ${likesRowHtml}
                   ${commentsHtml}
                 </div>`
              : ""
          }
          ${
            isCommenting
              ? `<div class="wx-inline-comment-box">
                   <input type="text" id="wx-comment-input-${E.escapeAttr(post.id)}" placeholder="${E.escapeAttr(replyHint)}" />
                   <button class="pill-btn primary-mono" data-submit-comment="${E.escapeAttr(post.id)}" type="button">发送</button>
                 </div>`
              : ""
          }
        </div>
      </article>
    `;
  }

  function bindFeedEvents(cardId) {
    const E = getEngine();
    const feedEl = document.getElementById("wx-feed-list");
    if (!feedEl) return;

    feedEl.querySelectorAll("[data-like-post]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const pid = btn.getAttribute("data-like-post");
        const world = ensureMomentsStructures(cardId);
        const post = world.moments.posts.find((p) => p.id === pid);
        if (!post) return;
        const idx = post.likes.indexOf("player");
        if (idx === -1) {
          post.likes.push("player");
          if (post.authorId !== "player" && post.authorId !== "owner") {
            addContactAffinity(cardId, post.authorId, "like", 1, "点赞朋友圈");
          }
        } else {
          post.likes.splice(idx, 1);
        }
        E.persistCardArchive(cardId);
        renderMoments();
      });
    });

    feedEl.querySelectorAll("[data-comment-post]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const pid = btn.getAttribute("data-comment-post");
        if (momentsUiState.activeCommentPostId === pid && !momentsUiState.replyTarget) {
          momentsUiState.activeCommentPostId = null;
        } else {
          momentsUiState.activeCommentPostId = pid;
          momentsUiState.replyTarget = null;
        }
        renderMoments();
        const inp = document.getElementById(`wx-comment-input-${pid}`);
        if (inp) inp.focus();
      });
    });

    feedEl.querySelectorAll(".wx-comment-item").forEach((item) => {
      item.addEventListener("click", () => {
        const pid = item.getAttribute("data-post-id");
        const cid = item.getAttribute("data-cmt-id");
        const cAuthorId = item.getAttribute("data-cmt-author-id");
        const cAuthorName = item.getAttribute("data-cmt-author-name");
        momentsUiState.activeCommentPostId = pid;
        momentsUiState.replyTarget = { commentId: cid, authorId: cAuthorId, authorName: cAuthorName };
        renderMoments();
        const inp = document.getElementById(`wx-comment-input-${pid}`);
        if (inp) inp.focus();
      });
    });

    feedEl.querySelectorAll("[data-submit-comment]").forEach((btn) => {
      const submitFn = () => {
        const pid = btn.getAttribute("data-submit-comment");
        const inp = document.getElementById(`wx-comment-input-${pid}`);
        const text = inp ? inp.value.trim() : "";
        if (!text) return;

        const world = ensureMomentsStructures(cardId);
        const post = world.moments.posts.find((p) => p.id === pid);
        if (!post) return;
        const ownerName = E.globalState.cards[cardId].card.name || "我";

        const replyTarget = momentsUiState.replyTarget;
        const cmtObj = {
          id: `cmt_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
          authorId: "player",
          authorName: ownerName,
          text,
          replyToCommentId: replyTarget ? replyTarget.commentId : null,
          replyToAuthorName: replyTarget ? replyTarget.authorName : null,
          time: Date.now()
        };
        post.comments.push(cmtObj);

        const targetActorId = replyTarget && replyTarget.authorId !== "player"
          ? replyTarget.authorId
          : post.authorId;

        if (targetActorId && targetActorId !== "player" && targetActorId !== "owner") {
          addContactAffinity(cardId, targetActorId, "comment", 2, "评论朋友圈");
          E.appendWorldEvent(
            cardId,
            `${ownerName}在${resolveAuthorDisplay(cardId, targetActorId).name}的朋友圈下评论：“${E.truncateField(text, 24)}”`,
            [targetActorId]
          );
        }

        E.persistCardArchive(cardId);
        momentsUiState.activeCommentPostId = null;
        momentsUiState.replyTarget = null;
        renderMoments();

        generateAuthorAndMutualReplies(cardId, pid, cmtObj, targetActorId);
      };

      btn.addEventListener("click", submitFn);
      const pid = btn.getAttribute("data-submit-comment");
      const inp = document.getElementById(`wx-comment-input-${pid}`);
      if (inp) {
        inp.addEventListener("keydown", (e) => {
          if (e.key === "Enter") submitFn();
        });
      }
    });

    feedEl.querySelectorAll("[data-del-post]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const pid = btn.getAttribute("data-del-post");
        const world = ensureMomentsStructures(cardId);
        world.moments.posts = world.moments.posts.filter((p) => p.id !== pid);
        E.persistCardArchive(cardId);
        renderMoments();
      });
    });

    feedEl.querySelectorAll("[data-view-media]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const media = getMomentMedia(btn.getAttribute("data-view-media"));
        if (!media) return;
        openMomentOverlay("图片预览", `<img src="${media.dataUrl}" style="width:100%;border-radius:10px;" alt="预览" />`);
      });
    });

    feedEl.querySelectorAll("[data-view-desc]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const desc = btn.getAttribute("data-view-desc");
        openMomentOverlay("配图描述（占位）", `<div class="note-article">${E.escapeHtml(desc)}</div>`);
      });
    });
  }

  /* -------------------- 浮层工具 -------------------- */
  function openMomentOverlay(title, bodyHtml) {
    const E = getEngine();
    const root = document.getElementById("chat-overlay-root");
    if (!root || !E) return;
    root.innerHTML = `
      <div class="chat-sheet-mask" id="mom-sheet-mask">
        <div class="chat-sheet-card">
          <div class="chat-sheet-head">
            <strong>${E.escapeHtml(title)}</strong>
            <button class="pill-btn" id="mom-sheet-close" type="button">关闭</button>
          </div>
          <div class="chat-sheet-body" id="mom-sheet-body">${bodyHtml}</div>
        </div>
      </div>
    `;
    document.getElementById("mom-sheet-mask").addEventListener("click", (e) => {
      if (e.target.id === "mom-sheet-mask") root.innerHTML = "";
    });
    document.getElementById("mom-sheet-close").addEventListener("click", () => {
      root.innerHTML = "";
    });
  }

  function closeMomentOverlay() {
    const root = document.getElementById("chat-overlay-root");
    if (root) root.innerHTML = "";
  }

  /* -------------------- 发布朋友圈面板 -------------------- */
  function openPublishMomentSheet() {
    const E = getEngine();
    const cardId = getCurrentCardId();
    if (!E || !cardId) return;

    function renderPubSheet() {
      const thumbsHtml = momentsUiState.pendingPublishImages
        .map(
          (im, idx) => `
          <div class="wx-pub-thumb">
            <img src="${im.dataUrl}" alt="${E.escapeAttr(im.name)}" />
            <button type="button" data-rm-pub-img="${idx}">✕</button>
          </div>`
        )
        .join("");

      openMomentOverlay("发布朋友圈", `
        <div class="kelivo-form">
          <textarea class="persona-textarea" id="wx-pub-text" rows="4" placeholder="这一刻的想法…"></textarea>
          <div class="kelivo-row-between">
            <label class="upload-label-btn" for="wx-pub-img-input">+ 上传图片 (${momentsUiState.pendingPublishImages.length}/9)
              <input class="upload-file-input" id="wx-pub-img-input" type="file" accept="image/*" multiple />
            </label>
            <span class="note-gen-hint">图片存入 mediaLibrary</span>
          </div>
          ${momentsUiState.pendingPublishImages.length > 0 ? `<div class="wx-pub-thumbs-grid">${thumbsHtml}</div>` : ""}
          <button class="pill-btn primary-mono" id="wx-pub-submit-btn" type="button" style="width:100%;padding:9px;margin-top:4px;">发布到当前世界</button>
        </div>
      `);

      const body = document.getElementById("mom-sheet-body");
      body.querySelectorAll("[data-rm-pub-img]").forEach((btn) => {
        btn.addEventListener("click", () => {
          const idx = Number(btn.getAttribute("data-rm-pub-img"));
          momentsUiState.pendingPublishImages.splice(idx, 1);
          renderPubSheet();
        });
      });

      document.getElementById("wx-pub-img-input").addEventListener("change", async (e) => {
        const files = Array.from(e.target.files || []);
        for (const f of files) {
          if (momentsUiState.pendingPublishImages.length >= 9) break;
          try {
            const item = await saveMomentImageToMediaLibrary(f, 720, "MOM_");
            momentsUiState.pendingPublishImages.push({ mediaId: item.id, dataUrl: item.dataUrl, name: item.name });
          } catch (_) {}
        }
        renderPubSheet();
      });

      document.getElementById("wx-pub-submit-btn").addEventListener("click", () => {
        const text = document.getElementById("wx-pub-text").value.trim();
        if (!text && momentsUiState.pendingPublishImages.length === 0) {
          E.showInPhoneToast("请输入文字或选择图片");
          return;
        }
        const world = ensureMomentsStructures(cardId);
        const ownerName = E.getActiveCard().name || "我";
        const todayIso = E.realityBridge.now().isoDate;
        const postObj = {
          id: `mom_p_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
          authorId: "player",
          authorName: ownerName,
          date: todayIso,
          time: Date.now(),
          text: text || "分享图片",
          images: momentsUiState.pendingPublishImages.map((im) => ({ kind: "media", mediaId: im.mediaId })),
          likes: [],
          comments: []
        };
        world.moments.posts.unshift(postObj);
        E.appendWorldEvent(
          cardId,
          `${ownerName}发布了朋友圈：“${E.truncateField(postObj.text, 32)}”`,
          []
        );
        E.persistCardArchive(cardId);

        momentsUiState.pendingPublishImages = [];
        closeMomentOverlay();
        renderMoments();
        evaluateNpcReactionsToPlayerPost(cardId, postObj.id);
      });
    }

    renderPubSheet();
  }

  /* -------------------- 共同好友关系网 & 朋友圈设置面板 -------------------- */
  function openRelationsAndSettingsSheet() {
    const E = getEngine();
    const cardId = getCurrentCardId();
    if (!E || !cardId) return;

    let inferredCandidates = null;
    let inferring = false;

    function renderSheet() {
      const world = ensureMomentsStructures(cardId);
      const pool = getAuthorPool(cardId).filter((p) => !p.isOwner);
      const ownerName = E.getActiveCard().name || "主人";

      const contactOptions = pool.map((p) => `<option value="${E.escapeAttr(p.id)}">${E.escapeHtml(p.name)}</option>`).join("");

      const contactsRows = pool.length === 0
        ? `<div class="note-gen-hint">当前世界暂无联系人。</div>`
        : pool
            .map((p) => {
              const relTags = (p.relations || [])
                .map((r) => {
                  const target = pool.find((x) => x.id === r.contactId);
                  if (!target) return "";
                  return `<span class="rel-chip">${E.escapeHtml(target.name)}(${E.escapeHtml(r.type)}) <button type="button" data-del-rel="${E.escapeAttr(p.id)}::${E.escapeAttr(r.contactId)}">✕</button></span>`;
                })
                .filter(Boolean)
                .join("");

              return `
                <div class="kelivo-settings-group" style="gap:6px;">
                  <div class="kelivo-row-between">
                    <strong style="font-size:12px;">${E.escapeHtml(p.name)} <small style="color:var(--text-muted);font-weight:400;">好感 ${p.affinity}</small></strong>
                    <select class="mono-select" data-act-sel="${E.escapeAttr(p.id)}" style="max-width:110px;padding:4px 8px;">
                      <option value="high" ${p.activity === "high" ? "selected" : ""}>高活跃</option>
                      <option value="medium" ${p.activity === "medium" ? "selected" : ""}>中活跃</option>
                      <option value="low" ${p.activity === "low" ? "selected" : ""}>低活跃</option>
                    </select>
                  </div>
                  <div class="rel-chips-wrap">${relTags || `<span class="note-gen-hint">暂无共同好友关系</span>`}</div>
                </div>`;
            })
            .join("");

      const candHtml = !inferredCandidates
        ? ""
        : inferredCandidates.length === 0
          ? `<div class="note-gen-hint">未从世界书或角色设定中推断出新的人物关系。</div>`
          : `<div class="wb-candidate-list">
              ${inferredCandidates
                .map((c, idx) => {
                  const fromObj = pool.find((x) => x.id === c.fromId);
                  const toObj = pool.find((x) => x.id === c.toId);
                  return `
                    <label class="wb-candidate-item">
                      <input type="checkbox" class="rel-cand-check" value="${idx}" checked />
                      <div class="wb-cand-info">
                        <strong>${E.escapeHtml(fromObj ? fromObj.name : c.fromId)} ↔ ${E.escapeHtml(toObj ? toObj.name : c.toId)}（${E.escapeHtml(c.type)}）</strong>
                        <span>${E.escapeHtml(c.reason || "")}</span>
                      </div>
                    </label>`;
                })
                .join("")}
             </div>
             <button class="pill-btn primary-mono" id="rel-confirm-infer-btn" type="button" style="width:100%;padding:8px;">确认写入选中关系</button>`;

      openMomentOverlay("朋友圈设置与关系网", `
        <div class="kelivo-settings-group">
          <div class="kelivo-setting-row">
            <span>以主人身份发布（${E.escapeHtml(ownerName)}加入作者池）</span>
            <button class="toggle-switch ${world.moments.allowOwnerAuthor ? "on" : ""}" id="mom-owner-author-toggle" type="button"></button>
          </div>
          <div class="kelivo-row-between">
            <span class="note-gen-hint">当前生成日期：${E.escapeHtml(world.moments.cursorDate || "未生成")}</span>
            <button class="pill-btn" id="mom-force-next-day-btn" type="button">模拟次日补发</button>
          </div>
        </div>

        <div class="kelivo-settings-group">
          <div class="kelivo-row-between">
            <strong style="font-size:12px;">共同好友关系网</strong>
            <button class="pill-btn primary-mono" id="rel-infer-btn" type="button" ${inferring || pool.length < 2 ? "disabled" : ""}>${inferring ? "推断中…" : "推断关系候选"}</button>
          </div>
          ${candHtml}
          ${
            pool.length >= 2
              ? `<div class="note-gen-row" style="margin-top:4px;">
                   <select class="mono-select" id="rel-add-a">${contactOptions}</select>
                   <select class="mono-select" id="rel-add-b">${contactOptions}</select>
                   <input type="text" id="rel-add-type" placeholder="关系" value="熟人" style="max-width:74px;" />
                   <button class="pill-btn" id="rel-add-manual-btn" type="button">关联</button>
                 </div>`
              : ""
          }
        </div>

        ${contactsRows}
      `);

      const body = document.getElementById("mom-sheet-body");

      document.getElementById("mom-owner-author-toggle").addEventListener("click", () => {
        world.moments.allowOwnerAuthor = !world.moments.allowOwnerAuthor;
        E.persistCardArchive(cardId);
        renderSheet();
      });

      document.getElementById("mom-force-next-day-btn").addEventListener("click", async () => {
        const base = world.moments.cursorDate || E.realityBridge.now().isoDate;
        const d = new Date(Date.parse(base) || Date.now());
        d.setDate(d.getDate() + 1);
        const nextIso = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
        closeMomentOverlay();
        await maybeRunDailyMomentsBatch(cardId, nextIso);
      });

      body.querySelectorAll("[data-act-sel]").forEach((sel) => {
        sel.addEventListener("change", (e) => {
          const cid = sel.getAttribute("data-act-sel");
          const ct = world.contacts.find((c) => c.id === cid);
          if (ct) {
            ct.activity = e.target.value;
            E.persistCardArchive(cardId);
          }
        });
      });

      body.querySelectorAll("[data-del-rel]").forEach((btn) => {
        btn.addEventListener("click", () => {
          const [aId, bId] = btn.getAttribute("data-del-rel").split("::");
          const ca = world.contacts.find((c) => c.id === aId);
          const cb = world.contacts.find((c) => c.id === bId);
          if (ca && Array.isArray(ca.relations)) ca.relations = ca.relations.filter((r) => r.contactId !== bId);
          if (cb && Array.isArray(cb.relations)) cb.relations = cb.relations.filter((r) => r.contactId !== aId);
          E.persistCardArchive(cardId);
          renderSheet();
        });
      });

      const addManualBtn = document.getElementById("rel-add-manual-btn");
      if (addManualBtn) {
        addManualBtn.addEventListener("click", () => {
          const aId = document.getElementById("rel-add-a").value;
          const bId = document.getElementById("rel-add-b").value;
          const typeVal = document.getElementById("rel-add-type").value.trim() || "熟人";
          if (!aId || !bId || aId === bId) {
            E.showInPhoneToast("请选择两位不同的联系人");
            return;
          }
          addBidirectionalRelation(world, aId, bId, typeVal);
          E.persistCardArchive(cardId);
          renderSheet();
        });
      }

      document.getElementById("rel-infer-btn").addEventListener("click", async () => {
        inferring = true;
        renderSheet();
        inferredCandidates = await inferRelationCandidates(cardId);
        inferring = false;
        renderSheet();
      });

      const confirmInferBtn = document.getElementById("rel-confirm-infer-btn");
      if (confirmInferBtn) {
        confirmInferBtn.addEventListener("click", () => {
          const idxs = Array.from(body.querySelectorAll(".rel-cand-check:checked")).map((el) => Number(el.value));
          let count = 0;
          idxs.forEach((i) => {
            const c = inferredCandidates[i];
            if (!c) return;
            addBidirectionalRelation(world, c.fromId, c.toId, c.type || "熟人");
            count += 1;
          });
          E.persistCardArchive(cardId);
          inferredCandidates = null;
          E.showInPhoneToast(`已写入 ${count} 组共同好友关系`);
          renderSheet();
        });
      }
    }

    renderSheet();
  }

  function addBidirectionalRelation(world, aId, bId, typeStr) {
    const ca = world.contacts.find((c) => c.id === aId);
    const cb = world.contacts.find((c) => c.id === bId);
    if (!ca || !cb) return;
    if (!Array.isArray(ca.relations)) ca.relations = [];
    if (!Array.isArray(cb.relations)) cb.relations = [];
    if (!ca.relations.some((r) => r.contactId === bId)) {
      ca.relations.push({ contactId: bId, type: typeStr });
    }
    if (!cb.relations.some((r) => r.contactId === aId)) {
      cb.relations.push({ contactId: aId, type: typeStr });
    }
  }

  /* -------------------- 生命周期与对外接口 -------------------- */
  function openMomentsApp() {
    const cardId = getCurrentCardId();
    renderMoments();
    if (cardId) {
      maybeRunDailyMomentsBatch(cardId);
    }
  }

  window.addEventListener("cardChanged", () => {
    momentsUiState.activeActionPostId = null;
    momentsUiState.activeCommentPostId = null;
    momentsUiState.replyTarget = null;
    momentsUiState.pendingPublishImages = [];
    renderMoments();
  });

  window.ElowenMoments = {
    render: renderMoments,
    open: openMomentsApp,
    openPublish: openPublishMomentSheet,
    openRelations: openRelationsAndSettingsSheet,
    maybeRunDailyBatch: maybeRunDailyMomentsBatch
  };

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", renderMoments);
  } else {
    renderMoments();
  }
})();
