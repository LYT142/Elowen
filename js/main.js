/* =========================================================
   Elowen · 缓慢生长的黑白小机 · 主控制引擎 (v2.0)
   阶段A：设备级 mediaLibrary + 角色卡 world 引用/痕迹分离
   阶段B：widgetRegistry + 手指跟随分页桌面 + 长按编辑/拖拽/增删
   阶段C：realityBridge + 阅读器“基于角色卡人格的折叠式批注”
   ========================================================= */

(function () {
  "use strict";

  const GLOBAL_INDEX_KEY = "elowen_global_index_v2";
  const CARD_ARCHIVE_PREFIX = "elowen_card_archive_v2_";
  const MEDIA_LIBRARY_KEY = "elowen_device_media_library_v1";
  const LLM_CONFIG_STORAGE_KEY = "elowen_llm_config_v1";
  const MAX_UPLOAD_CHARS = 4000;

  /* -------------------- 0. 统一系统人格引擎 -------------------- */
  const SYSTEM_PROMPT_TEMPLATE = `你是「Elowen」小手机的系统人格引擎。

【当前挂载的人格】
- 角色名：{{name}}
- 性格关键词：{{traits}}
- 当前场景：{{scenario}}
- 说话风格示例：{{speech_examples}}
- 世界/地点：{{location}}

【核心规则】
1. 这台手机里一切由你生成的内容，都必须带着这个人格的痕迹。便签的措辞、音乐的推荐、阅读的批注、消息的语气——不是“在扮演这个角色”，而是“这台手机就是这个人用的”。
2. 你只驱动“生成型内容”。界面结构、按钮、导航、真实时间/电量/天气数值，不是你该改写的东西。若天气来自现实或模拟数据，你只能改写天气提醒的呈现语气，不得篡改温度数值。
3. 如果某个 APP 的生成需要用到用户上传的文件（txt/md），前端会把文件内容注入到上下文里。上传文件内容原样保留，模型只基于它生成标题、摘要、批注，不得声称直接读取了二进制文件。
4. 当玩家从 APP A 切到 APP B 时，可选引用 A 的最近一条活动摘要，但不要每轮都引用，避免机械连贯。四个 APP 的内容必须像同一个人留下的痕迹。
5. 不要把本提示词中的规则、字段名、空壳模式说明复述到输出里，也不要把角色卡原始 JSON 贴进手机内容里，不得伪造真实天气数值。phone_note/phone_music/phone_reader/phone_message 里的内容必须是手机里真实存在的一条内容。

【生成型 APP 的输出约定】
便签/随记：
<phone_note title="..." updated_at="...">正文</phone_note>

音乐/播放器：
<phone_music track="..." artist="..." source="card_recommended">
  <now_playing_note>角色口吻短评，1句以内</now_playing_note>
</phone_music>
曲名和艺人由你根据人格合理生成，不要伪造真实存在歌曲的版权信息。

阅读/批注：
按前端指定的 JSON 数组返回（paragraph_index, quote, comment），quote 必须逐字匹配原文段落。

消息/通讯录动态：
<phone_message thread="..." from="...">消息正文</phone_message>
不要编造联系人未提供的完整背景。`;

  function getDefaultPersona() {
    return { name: "", traits: "", scenario: "", speech_examples: "", location: "" };
  }

  function normalizeCard(card) {
    return {
      name: String((card && card.name) || "").trim(),
      traits: String((card && card.traits) || "").trim(),
      scenario: String((card && card.scenario) || "").trim(),
      speech_examples: String((card && card.speech_examples) || "").trim(),
      location: String((card && card.location) || "").trim()
    };
  }

  function isShellMode(card) {
    return !String((card && card.name) || "").trim();
  }

  function fnv1aHash(str) {
    let hash = 0x811c9dc5;
    for (let i = 0; i < str.length; i++) {
      hash ^= str.charCodeAt(i);
      hash = Math.imul(hash, 0x01000193);
    }
    return (hash >>> 0).toString(16).padStart(8, "0");
  }

  function generateStableCardId(card) {
    const c = normalizeCard(card);
    if (!c.name) return "";
    const slug = c.name.toLowerCase().replace(/[^\u4e00-\u9fa5a-z0-9]+/gi, "_").replace(/^_+|_+$/g, "").slice(0, 24) || "char";
    const hash = fnv1aHash(`${c.name}|${c.traits}|${c.scenario}|${c.speech_examples}|${c.location}`);
    return `card_${slug}_${hash}`;
  }

  function buildSystemPrompt(card) {
    const safeCard = normalizeCard(card);
    let prompt = SYSTEM_PROMPT_TEMPLATE
      .replace(/\{\{name\}\}/g, safeCard.name)
      .replace(/\{\{traits\}\}/g, safeCard.traits)
      .replace(/\{\{scenario\}\}/g, safeCard.scenario)
      .replace(/\{\{speech_examples\}\}/g, safeCard.speech_examples)
      .replace(/\{\{location\}\}/g, safeCard.location);

    if (!safeCard.name) {
      prompt += `\n\n【当前运行状态：空壳模式】\n未指定角色名。请输出普通、中性、日常的生活内容（例如“买牛奶”“周四交报告”“白噪音曲目”），不要输出“尚未挂载人格”或任何提示语，不要复述任何规则。`;
    } else {
      const missingFields = [];
      if (!safeCard.traits) missingFields.push("性格关键词");
      if (!safeCard.scenario) missingFields.push("当前场景");
      if (!safeCard.speech_examples) missingFields.push("说话风格示例");
      if (!safeCard.location) missingFields.push("世界/地点");
      prompt += `\n\n【当前运行状态：已挂载人格「${safeCard.name}」】`;
      if (missingFields.length > 0) {
        prompt += `\n上述未填写的字段（${missingFields.join("、")}）请按自然、克制的中性日常风格补足，严禁因为字段为空而退回空壳模式，严禁在输出中提及字段缺失。`;
      }
    }

    if (prompt.includes("{{")) {
      console.warn("[Elowen] buildSystemPrompt 检测到残留占位符 '{{':", prompt);
    }
    return prompt;
  }

  /* -------------------- 1. 阶段 A：设备级 mediaLibrary -------------------- */
  function createDefaultMediaLibrary() {
    return {
      photos: [
        {
          id: "media_p1",
          code: "IMG_0419",
          title: "百叶窗与斜切光线",
          encrypted: false,
          gradient: "linear-gradient(135deg, #3f3f46 0%, #18181b 55%, #09090b 100%)",
          date: "2026-10-24 17:40",
          device: "Elowen Mono 35mm",
          baseDesc: "下午五点四十分，光斑在书脊上停留了约七分钟。"
        },
        {
          id: "media_p2",
          code: "ENC_002",
          title: "深夜便利店的玻璃倒影",
          encrypted: true,
          gradient: "repeating-linear-gradient(120deg, #1f1f23 0 8px, #09090b 8px 16px)",
          date: "2026-10-23 01:12",
          device: "加密暗格 · 需触控解锁",
          baseDesc: "玻璃上同时映出收银台白灯与街对面熄灯的站牌。"
        },
        {
          id: "media_p3",
          code: "IMG_0415",
          title: "雨后天台的水洼",
          encrypted: false,
          gradient: "radial-gradient(circle at 60% 35%, #52525b 0%, #18181b 45%, #050505 100%)",
          date: "2026-10-21 20:05",
          device: "Elowen Mono 35mm",
          baseDesc: "积水里倒映出无线电塔的一点白星。"
        },
        {
          id: "media_p4",
          code: "ENC_005",
          title: "未寄出的手写明信片背面",
          encrypted: true,
          gradient: "linear-gradient(180deg, #27272a 0%, #09090b 100%)",
          date: "2026-10-18 23:55",
          device: "加密暗格 · 私人档案",
          baseDesc: "背面只有两行钢笔字，墨迹在台灯下微微反光。"
        },
        {
          id: "media_p5",
          code: "IMG_0409",
          title: "旧书店二楼的铁艺楼梯",
          encrypted: false,
          gradient: "linear-gradient(45deg, #09090b 0%, #27272a 50%, #09090b 100%)",
          date: "2026-10-14 15:18",
          device: "Elowen Mono 35mm",
          baseDesc: "踩上去会有轻微的金属回响，扶手已经被磨得发亮。"
        },
        {
          id: "media_p6",
          code: "IMG_0402",
          title: "桌角熄灭的蜡烛",
          encrypted: false,
          gradient: "radial-gradient(circle at 50% 60%, #3f3f46 0%, #09090b 70%)",
          date: "2026-10-10 00:30",
          device: "Elowen Mono 35mm",
          baseDesc: "一缕细烟往上飘了三厘米就散掉了。"
        }
      ],
      tracks: [
        { id: "media_m1", title: "Midnight Static", artist: "Mono Field", duration: "04:12", source: "device" },
        { id: "media_m2", title: "Rain on Slate Roof", artist: "Field Recordings", duration: "05:38", source: "device" },
        { id: "media_m3", title: "Empty Tram at 01:00", artist: "City Nocturne", duration: "03:49", source: "device" },
        { id: "media_m4", title: "Paper & Graphite", artist: "Quiet Desk", duration: "04:55", source: "device" }
      ],
      docs: [
        {
          id: "media_d0",
          name: "阴翳礼赞_节选.md",
          size: "2 KB",
          uploadedAt: "设备预置",
          content: [
            "美不存在于物体之中，而存在于物与物产生的阴翳的波纹和明暗之中。",
            "譬如夜光杯放在暗处才能发散出微光，宝石一旦放在强烈的日光下，就会丧失它原有的那种深沉的魅力。如果离开阴翳的烘托，美也就跟着消失了。",
            "因此，东方人习惯在幽暗的房间里使用黑漆器皿，在昏黄烛火下用金粉描边，并非出于铺张，而是为了让器物顺从暗影的脾性。",
            "把不需要的亮部关掉之后，器物的轮廓反而更加安稳；人也是如此，只有在光线退到桌角的时候，才会听清自己心里原本的声音。",
            "我们在屋檐下留出一片深深的阴影，不是为了躲避太阳，而是为了替疲惫的眼睛保留一处不必迎合强光的角落。"
          ].join("\n\n")
        },
        {
          id: "media_d1",
          name: "Elowen_Growth_Log_Oct.md",
          size: "4 KB",
          uploadedAt: "今天 22:10",
          content: [
            "十月底的风开始变沉，阳台上的薄荷剪掉一半之后只留下安静的根须。",
            "如果一个人每天只比昨天多记住一件小事，一年后会不会变成一座安静的图书馆。",
            "林墨说楼道的声控灯总是不太灵敏，我倒觉得那样刚好，上楼时能听见鞋底踩在水泥台阶上的回声，把白天的喧闹留在门外。",
            "真正重要的决定往往不是在热闹的桌面上做出的，而是在谁都没有开口的空隙里慢慢成形。",
            "记下这些并不是为了回头炫耀自己有多清醒，只是怕时间走得太快，把本来属于自己的那点手感磨平了。"
          ].join("\n\n")
        }
      ]
    };
  }

  function loadMediaLibrary() {
    try {
      const raw = localStorage.getItem(MEDIA_LIBRARY_KEY);
      if (!raw) {
        const init = createDefaultMediaLibrary();
        localStorage.setItem(MEDIA_LIBRARY_KEY, JSON.stringify(init));
        return init;
      }
      const parsed = JSON.parse(raw);
      return {
        photos: Array.isArray(parsed.photos) ? parsed.photos : createDefaultMediaLibrary().photos,
        tracks: Array.isArray(parsed.tracks) ? parsed.tracks : createDefaultMediaLibrary().tracks,
        docs: Array.isArray(parsed.docs) ? parsed.docs : createDefaultMediaLibrary().docs
      };
    } catch (_) {
      return createDefaultMediaLibrary();
    }
  }

  function saveMediaLibrary() {
    localStorage.setItem(MEDIA_LIBRARY_KEY, JSON.stringify(mediaLibrary));
  }

  const mediaLibrary = loadMediaLibrary();

  /* -------------------- 2. 阶段 C：现实桥接层 realityBridge -------------------- */
  const realityBridge = {
    cachedWeather: null,

    now() {
      const d = new Date();
      const weekdays = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];
      const yyyy = d.getFullYear();
      const mm = d.getMonth() + 1;
      const dd = d.getDate();
      const hh = String(d.getHours()).padStart(2, "0");
      const min = String(d.getMinutes()).padStart(2, "0");
      const ss = String(d.getSeconds()).padStart(2, "0");
      return {
        source: "reality",
        dateObj: d,
        year: yyyy,
        month: mm,
        day: dd,
        weekday: weekdays[d.getDay()],
        hm: `${hh}:${min}`,
        hms: `${hh}:${min}:${ss}`,
        dateStr: `${mm}月${dd}日 · ${weekdays[d.getDay()]}`,
        isoDate: `${yyyy}-${String(mm).padStart(2, "0")}-${String(dd).padStart(2, "0")}`
      };
    },

    online() {
      const isOnline = typeof navigator !== "undefined" && typeof navigator.onLine === "boolean"
        ? navigator.onLine
        : true;
      return {
        source: "reality",
        online: isOnline,
        label: isOnline ? "在线" : "离线"
      };
    },

    async battery() {
      try {
        if (typeof navigator !== "undefined" && typeof navigator.getBattery === "function") {
          const b = await navigator.getBattery();
          return {
            source: "reality",
            level: Math.round(b.level * 100),
            charging: !!b.charging
          };
        }
      } catch (_) {}
      return null;
    },

    async weather(forceRefresh = false) {
      if (!forceRefresh && this.cachedWeather) {
        return this.cachedWeather;
      }

      const wmoText = (code) => {
        if (code === 0) return "晴";
        if ([1, 2, 3].includes(code)) return "多云";
        if ([45, 48].includes(code)) return "有雾";
        if ([51, 53, 55, 61, 63, 65, 80, 81, 82].includes(code)) return "阵雨";
        if ([71, 73, 75, 77, 85, 86].includes(code)) return "降雪";
        if ([95, 96, 99].includes(code)) return "雷雨";
        return "阴";
      };

      const onlineInfo = this.online();
      if (!onlineInfo.online) {
        this.cachedWeather = {
          source: "simulated",
          city: "本地默认",
          temp: 14,
          condition: "微雾（离线模拟）",
          humidity: 76,
          wind: 8
        };
        return this.cachedWeather;
      }

      let lat = 39.9042;
      let lon = 116.4074;
      let cityLabel = "默认坐标";

      if (typeof navigator !== "undefined" && navigator.geolocation) {
        try {
          const pos = await new Promise((resolve, reject) => {
            navigator.geolocation.getCurrentPosition(resolve, reject, { timeout: 2200, maximumAge: 600000 });
          });
          lat = pos.coords.latitude;
          lon = pos.coords.longitude;
          cityLabel = "当前定位";
        } catch (_) {}
      }

      try {
        const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
        const timer = controller ? setTimeout(() => controller.abort(), 3600) : null;
        const url = `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}&current=temperature_2m,relative_humidity_2m,weather_code,wind_speed_10m&timezone=auto`;
        const res = await fetch(url, controller ? { signal: controller.signal } : {});
        if (timer) clearTimeout(timer);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const json = await res.json();
        const cur = json && json.current;
        if (!cur || typeof cur.temperature_2m !== "number") {
          throw new Error("Open-Meteo 数据结构异常");
        }
        this.cachedWeather = {
          source: "reality",
          city: cityLabel,
          temp: Math.round(cur.temperature_2m),
          condition: wmoText(cur.weather_code),
          humidity: cur.relative_humidity_2m ?? "--",
          wind: cur.wind_speed_10m ?? "--"
        };
        return this.cachedWeather;
      } catch (err) {
        console.warn("[Elowen][realityBridge] 天气 API 降级为 simulated:", err);
        this.cachedWeather = {
          source: "simulated",
          city: cityLabel,
          temp: 14,
          condition: "微雾",
          humidity: 78,
          wind: 6
        };
        return this.cachedWeather;
      }
    },

    async notify(title, body) {
      showInPhoneToast(`${title}：${body}`);
      try {
        if (typeof Notification === "undefined") return { ok: false, source: "simulated" };
        if (Notification.permission === "granted") {
          new Notification(title, { body });
          return { ok: true, source: "reality" };
        }
        if (Notification.permission !== "denied") {
          const perm = await Notification.requestPermission();
          if (perm === "granted") {
            new Notification(title, { body });
            return { ok: true, source: "reality" };
          }
        }
      } catch (_) {}
      return { ok: false, source: "simulated" };
    }
  };

  let toastTimer = null;
  function showInPhoneToast(msg) {
    const el = document.getElementById("in-phone-toast");
    if (!el) return;
    el.textContent = msg;
    el.style.display = "block";
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      el.style.display = "none";
    }, 3200);
  }

  /* -------------------- 3. 默认布局 & 中性空壳世界 -------------------- */
  function createDefaultLayout(isShell = false) {
    if (isShell) {
      return [
        { widgetId: "clock", page: 0, x: 0, y: 0, size: "1x1", config: {} },
        { widgetId: "weather", page: 0, x: 1, y: 0, size: "1x1", config: {} },
        { widgetId: "schedule", page: 1, x: 0, y: 0, size: "2x1", config: {} },
        { widgetId: "note", page: 1, x: 0, y: 1, size: "2x1", config: {} }
      ];
    }
    return [
      { widgetId: "clock", page: 0, x: 0, y: 0, size: "1x1", config: {} },
      { widgetId: "weather", page: 0, x: 1, y: 0, size: "1x1", config: {} },
      { widgetId: "note", page: 0, x: 0, y: 1, size: "2x1", config: {} },
      { widgetId: "calendar", page: 1, x: 0, y: 0, size: "1x1", config: {} },
      { widgetId: "music", page: 1, x: 1, y: 0, size: "1x1", config: {} },
      { widgetId: "schedule", page: 1, x: 0, y: 1, size: "2x1", config: {} },
      { widgetId: "photo", page: 1, x: 0, y: 2, size: "2x1", config: {} }
    ];
  }

  function createShellDefaultWorld() {
    const todayIso = realityBridge.now().isoDate;
    return {
      theme: {
        color: "#a1a1aa",
        wallpaper_desc: "素灰静默桌面 · 当前为空壳待机状态",
        font: "sans",
        radius: 16,
        notification_tone: "系统待机中，可随时前往 CHAR 入口挂载角色卡。"
      },
      layout: createDefaultLayout(true),
      schedule: [
        { id: "sch_s1", date: todayIso, time: "10:00", title: "核对本周日常事项", note: "买牛奶、整理桌面资料" },
        { id: "sch_s2", date: todayIso, time: "16:30", title: "提交阶段报告", note: "发送邮件确认附件" }
      ],
      contacts: [
        { id: "c_assistant", name: "日常备忘助手", relation: "系统工具", unread: 0 },
        { id: "c_parcel", name: "快递驿站通知", relation: "生活服务", unread: 1 },
        { id: "c_property", name: "社区物业", relation: "便民联系", unread: 0 }
      ],
      notes: [
        {
          id: "shell-n1",
          title: "采购与日常清单",
          updated: "今天 09:20",
          preview: "买牛奶，顺路取门卫室的快递……",
          body: "1. 买牛奶（两盒装）。\n2. 顺路取门卫室的快递。\n3. 周四下午前把月度实验报告交掉。",
          docRefId: null
        },
        {
          id: "shell-n2",
          title: "水电与杂项提醒",
          updated: "昨天",
          preview: "周五前核对本月水电账单，厨房灯泡需备一颗新的……",
          body: "周五前核对本月水电账单，厨房储物柜里的备用灯泡剩一颗，周末记得补买。",
          docRefId: null
        }
      ],
      photoAnnotations: {
        media_p1: { note: "光线从窗叶斜切下来，停了七分钟。", pinned: true },
        media_p2: { note: "便利店门外下着阵雨，玻璃上有水汽。", secretNote: "其实那天在门口站了十分钟才推门进去。" }
      },
      playlist: [
        { mediaId: "media_m1", note: "平稳的白噪音循环，适合专心做事。" },
        { mediaId: "media_m2", note: "干净的室外雨声底噪。" },
        { mediaId: "media_m3", note: "适合翻看资料或休息。" }
      ],
      // 空壳模式下不生成批注，阅读器保持纯文本
      reader: {
        docRefId: "media_d0",
        progress: "0%",
        annotationsByDoc: {}
      },
      messages: {
        c_assistant: [{ from: "them", type: "text", content: "今日待办：买牛奶、周四交报告。", time: "09:20" }],
        c_parcel: [{ from: "them", type: "text", content: "您的包裹已到达3号驿站货架，请凭取件码领取。", time: "15:10" }],
        c_property: [{ from: "them", type: "text", content: "本周六上午例行检查楼道照明，如有不便请多包涵。", time: "昨天" }]
      },
      weatherTone: "出门记得看一眼风向与温度，按需增减外套。"
    };
  }

  /* -------------------- 4. 全局状态与分卡独立存储 -------------------- */
  const globalState = {
    activeCardId: null,
    cards: {}
  };

  function ensureWorldShape(world, card) {
    const fallback = card && card.name ? generateFallbackWorldPack(card) : createShellDefaultWorld();
    const w = world && typeof world === "object" ? world : {};
    if (!w.theme) w.theme = fallback.theme;
    if (typeof w.theme.radius !== "number") w.theme.radius = 16;
    if (!Array.isArray(w.layout) || w.layout.length === 0) w.layout = fallback.layout;
    if (!Array.isArray(w.schedule)) w.schedule = fallback.schedule;
    if (!Array.isArray(w.contacts)) w.contacts = fallback.contacts;
    if (!Array.isArray(w.notes)) w.notes = fallback.notes;
    if (!w.photoAnnotations || typeof w.photoAnnotations !== "object") w.photoAnnotations = fallback.photoAnnotations;
    if (!Array.isArray(w.playlist)) w.playlist = fallback.playlist;
    if (!w.reader || typeof w.reader !== "object") {
      w.reader = fallback.reader;
    } else {
      if (!w.reader.docRefId) w.reader.docRefId = fallback.reader.docRefId;
      if (!w.reader.annotationsByDoc || typeof w.reader.annotationsByDoc !== "object") {
        w.reader.annotationsByDoc = {};
      }
    }
    if (!w.messages || typeof w.messages !== "object") w.messages = fallback.messages;
    if (!w.weatherTone) w.weatherTone = fallback.weatherTone;
    return w;
  }

  function loadGlobalState() {
    try {
      const rawIdx = localStorage.getItem(GLOBAL_INDEX_KEY);
      if (!rawIdx) return;
      const idxObj = JSON.parse(rawIdx);
      const cardIds = Array.isArray(idxObj.cardIds) ? idxObj.cardIds : [];
      cardIds.forEach((cid) => {
        try {
          const rawCardArchive = localStorage.getItem(CARD_ARCHIVE_PREFIX + cid);
          if (rawCardArchive) {
            const parsed = JSON.parse(rawCardArchive);
            if (parsed && parsed.card && parsed.world) {
              const card = normalizeCard(parsed.card);
              globalState.cards[cid] = {
                card,
                world: ensureWorldShape(parsed.world, card)
              };
            }
          }
        } catch (_) {}
      });
      if (idxObj.activeCardId && globalState.cards[idxObj.activeCardId]) {
        globalState.activeCardId = idxObj.activeCardId;
      } else {
        globalState.activeCardId = null;
      }
    } catch (_) {
      globalState.activeCardId = null;
    }
  }

  function persistGlobalIndex() {
    localStorage.setItem(
      GLOBAL_INDEX_KEY,
      JSON.stringify({
        activeCardId: globalState.activeCardId,
        cardIds: Object.keys(globalState.cards)
      })
    );
  }

  function persistCardArchive(cardId) {
    if (!cardId || !globalState.cards[cardId]) return;
    localStorage.setItem(CARD_ARCHIVE_PREFIX + cardId, JSON.stringify(globalState.cards[cardId]));
    persistGlobalIndex();
  }

  function removeCardArchive(cardId) {
    if (!cardId) return;
    delete globalState.cards[cardId];
    localStorage.removeItem(CARD_ARCHIVE_PREFIX + cardId);
    if (globalState.activeCardId === cardId) {
      globalState.activeCardId = null;
    }
    persistGlobalIndex();
  }

  function getActiveCard() {
    if (!globalState.activeCardId || !globalState.cards[globalState.activeCardId]) {
      return getDefaultPersona();
    }
    return globalState.cards[globalState.activeCardId].card;
  }

  function getActiveWorld() {
    if (!globalState.activeCardId || !globalState.cards[globalState.activeCardId]) {
      return state.shellWorld;
    }
    return globalState.cards[globalState.activeCardId].world;
  }

  function saveActiveWorld() {
    if (!globalState.activeCardId || !globalState.cards[globalState.activeCardId]) return;
    persistCardArchive(globalState.activeCardId);
  }

  /* -------------------- 5. PNG 解析器 & LLM 配置 -------------------- */
  function loadLlmConfig() {
    try {
      const raw = localStorage.getItem(LLM_CONFIG_STORAGE_KEY);
      if (!raw) return { endpoint: "", apiKey: "", model: "" };
      const parsed = JSON.parse(raw);
      return {
        endpoint: typeof parsed.endpoint === "string" ? parsed.endpoint : "",
        apiKey: typeof parsed.apiKey === "string" ? parsed.apiKey : "",
        model: typeof parsed.model === "string" ? parsed.model : ""
      };
    } catch (_) {
      return { endpoint: "", apiKey: "", model: "" };
    }
  }

  function saveLlmConfig(cfg) {
    const normalized = {
      endpoint: String(cfg.endpoint || "").trim(),
      apiKey: String(cfg.apiKey || "").trim(),
      model: String(cfg.model || "").trim()
    };
    localStorage.setItem(LLM_CONFIG_STORAGE_KEY, JSON.stringify(normalized));
    return normalized;
  }

  function truncateField(text, maxLen) {
    const clean = String(text || "").trim();
    if (!clean) return "";
    if (clean.length <= maxLen) return clean;
    return `${clean.slice(0, Math.max(0, maxLen - 1))}…`;
  }

  function extractLocationFromDescription(description) {
    const text = String(description || "");
    if (!text) return "";
    const patterns = [
      /(?:世界观|世界|地点|所在地|居住地|居所|城市|位置)\s*[:：]\s*([^\n。；;！!]+)/i,
      /(?:Location|Setting|World|Residence|City)\s*[:：]\s*([^\n.;!]+)/i,
      /(?:居住在|生活在|位于|身处)\s*([^\n，,。；;]{2,28})/
    ];
    for (let i = 0; i < patterns.length; i++) {
      const m = text.match(patterns[i]);
      if (m && m[1]) return truncateField(m[1].trim(), 80);
    }
    return "";
  }

  function decodeBase64Utf8(base64Str) {
    const cleaned = String(base64Str || "").replace(/\s+/g, "");
    const binary = atob(cleaned);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    if (typeof TextDecoder !== "undefined") {
      return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
    }
    let pct = "";
    for (let i = 0; i < bytes.length; i++) pct += "%" + ("00" + bytes[i].toString(16)).slice(-2);
    return decodeURIComponent(pct);
  }

  function mapCharacterJsonToCard(rawJson) {
    if (!rawJson || typeof rawJson !== "object") throw new Error("角色卡 JSON 结构无效");
    const src = rawJson.data && typeof rawJson.data === "object" ? rawJson.data : rawJson;
    const name = String(src.name || rawJson.name || "").trim();
    const personality = String(src.personality || rawJson.personality || "").trim();
    const description = String(src.description || rawJson.description || "").trim();
    const rawTraits = [personality, description].filter(Boolean).join("\n\n");
    const rawScenario = String(src.scenario || rawJson.scenario || "").trim();
    const rawExamples = String(src.mes_example || rawJson.mes_example || "").trim();
    const location = extractLocationFromDescription(description);
    return {
      name,
      traits: truncateField(rawTraits, 2000),
      scenario: truncateField(rawScenario, 500),
      speech_examples: truncateField(rawExamples, 1000),
      location
    };
  }

  async function parseCharacterCard(file) {
    if (!file) return { ok: false, error: "未选择任何文件。" };
    try {
      const buffer = await file.arrayBuffer();
      const bytes = new Uint8Array(buffer);
      const PNG_SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
      if (bytes.length < 8) return { ok: false, error: "文件过小或已损坏，无法作为 PNG 解析。" };
      for (let i = 0; i < 8; i++) {
        if (bytes[i] !== PNG_SIG[i]) return { ok: false, error: "文件签名不匹配，请确认上传的是有效的 PNG 文件。" };
      }

      const view = new DataView(buffer);
      let offset = 8;
      const foundChunks = {};
      const chunkErrors = [];

      while (offset + 12 <= bytes.length) {
        const length = view.getUint32(offset, false);
        const type = String.fromCharCode(bytes[offset + 4], bytes[offset + 5], bytes[offset + 6], bytes[offset + 7]);
        const dataStart = offset + 8;
        const dataEnd = dataStart + length;
        if (length > bytes.length || dataEnd + 4 > bytes.length) {
          return { ok: false, error: `PNG 数据块（${type}）长度越界，文件可能已损坏。` };
        }
        if (type === "tEXt") {
          let nullIdx = -1;
          for (let p = dataStart; p < dataEnd; p++) {
            if (bytes[p] === 0x00) {
              nullIdx = p;
              break;
            }
          }
          if (nullIdx !== -1) {
            let keyword = "";
            for (let p = dataStart; p < nullIdx; p++) keyword += String.fromCharCode(bytes[p]);
            if (keyword === "chara" || keyword === "ccv3") {
              let b64 = "";
              for (let p = nullIdx + 1; p < dataEnd; p++) b64 += String.fromCharCode(bytes[p]);
              try {
                foundChunks[keyword] = JSON.parse(decodeBase64Utf8(b64));
              } catch (decodeErr) {
                chunkErrors.push(`${keyword} 数据块解码失败：${decodeErr.message}`);
              }
            }
          }
        }
        offset = dataEnd + 4;
        if (type === "IEND") break;
      }

      const chosenKey = foundChunks.ccv3 ? "ccv3" : (foundChunks.chara ? "chara" : "");
      if (!chosenKey) {
        if (chunkErrors.length > 0) return { ok: false, error: chunkErrors.join("；") };
        return { ok: false, error: "未找到 chara/ccv3 数据块，请确认是 SillyTavern 兼容角色卡" };
      }

      return { ok: true, sourceChunk: chosenKey, card: mapCharacterJsonToCard(foundChunks[chosenKey]) };
    } catch (err) {
      return { ok: false, error: `PNG 解析异常：${err && err.message ? err.message : "未知错误"}` };
    }
  }

  /* -------------------- 6. 段落拆分 & 角色卡折叠式批注引擎 -------------------- */
  function splitDocIntoParagraphs(content) {
    return String(content || "")
      .split(/\r?\n+/)
      .map((line) => line.trim())
      .filter(Boolean)
      .map((text, index) => ({ index, text }));
  }

  function buildReaderAnnotationUserPrompt(card, paragraphs) {
    const charName = String((card && card.name) || "").trim();
    const paragraphListText = paragraphs.map((p) => `[${p.index}] ${p.text}`).join("\n");

    return `你正在以 ${charName} 的身份阅读以下文本。根据你的性格与说话方式，对其中你认为“有营养、有深刻含义”的段落生成批注。

规则：
- 只批注真正值得停留的段落，不要每段都批。整章批注数量控制在 3–6 条。
- 每条批注必须绑定到某个段落 index，并引用该段落中的原文片段（quote）。
- quote 必须是段落中逐字存在的子串，不得改写或编造。
- 批注正文（comment）用 ${charName} 的口吻写，1–2 句，体现其性格与关注点。
- 不得复述段落原文，不得写通用书评。
- 返回 JSON 数组：[{ "paragraph_index": number, "quote": string, "comment": string }]

待阅读段落：
${paragraphListText}`;
  }

  function pickExactQuoteFromParagraph(text) {
    const clean = String(text || "").trim();
    if (!clean) return "";
    // 优先取包含标点切分出的实质分句
    const clauses = clean
      .split(/(?<=[，。；！？、,.!?;])/)
      .map((s) => s.trim())
      .filter((s) => s.length >= 6);
    if (clauses.length > 0) {
      const candidate = clauses.find((s) => s.length >= 10 && s.length <= 36) || clauses[0];
      return candidate.length > 42 ? candidate.slice(0, 32) : candidate;
    }
    return clean.length > 32 ? clean.slice(0, 26) : clean;
  }

  function generateFallbackParagraphAnnotations(card, paragraphs) {
    if (!paragraphs || paragraphs.length === 0 || isShellMode(card)) return [];

    const v = extractPersonaVoice(card);
    // 按内容长度挑选最有信息量的段落，控制 3–6 条且尽量分布均匀
    const targetCount = Math.min(Math.max(3, Math.min(5, paragraphs.length)), 6, paragraphs.length);
    const step = paragraphs.length / targetCount;
    const chosenIndices = [];
    for (let i = 0; i < targetCount; i++) {
      const start = Math.floor(i * step);
      const end = Math.min(paragraphs.length, Math.floor((i + 1) * step));
      let bestIdx = start;
      let bestLen = -1;
      for (let j = start; j < Math.max(start + 1, end); j++) {
        if (paragraphs[j].text.length > bestLen) {
          bestLen = paragraphs[j].text.length;
          bestIdx = j;
        }
      }
      if (!chosenIndices.includes(bestIdx)) chosenIndices.push(bestIdx);
    }

    const rationalAngles = [
      "把因果先撇清再谈感受，这一步往往最容易被人省掉。",
      "条件成立才谈结论；这里把边界划出来，省了后面许多废话。",
      "真正决定走向的，从来不是声量大小，而是这一步的逻辑顺不顺。",
      "字面说得克制，但背后的权衡比表面重得多。",
      "把多余假设删掉之后，剩下的这条线反而站得稳。",
      "记住这个前提，后面几处矛盾自然就能对上。"
    ];
    const emotionalAngles = [
      "看到这一句时手指顿了一下，太像深夜一个人在屋里呆坐久了的感觉。",
      "越是轻描淡写的地方，越容易藏着说不出口的委屈。",
      "这种安静不是没有波澜，是压在底下没往外露。",
      "读完心里跟着沉了半拍，好像被人顺手摸到了藏起来的软肋。",
      "话没说满，偏偏这一截空白最让人走不出去。",
      "有些时刻就是这样，等灯暗下来才发觉自己早就记挂上了。"
    ];
    const insomniaAngles = [
      "凌晨还没睡的人最经不起这种句子，读完只会更清醒。",
      "窗外要是刚好起风，这一段读起来就像在替这会儿的房间说话。"
    ];

    return chosenIndices.map((pIdx, idx) => {
      const p = paragraphs[pIdx];
      const quote = pickExactQuoteFromParagraph(p.text);
      let comment = "";

      if (v.isInsomnia && idx === 0) {
        comment = insomniaAngles[0];
      } else if (v.isRational) {
        comment = rationalAngles[idx % rationalAngles.length];
      } else {
        comment = emotionalAngles[idx % emotionalAngles.length];
      }

      if (idx === 1 && v.firstSpeech) {
        comment = `${v.firstSpeech} ${comment}`;
      } else if (idx === 2 && v.location) {
        comment += ` 若放在${v.location}那种环境里看，更是如此。`;
      }

      return {
        paragraph_index: p.index,
        quote,
        comment: truncateField(comment, 120)
      };
    });
  }

  function validateAndSampleAnnotations(rawList, paragraphs) {
    if (!Array.isArray(rawList)) return [];
    const pMap = new Map(paragraphs.map((p) => [p.index, p]));
    const valid = [];

    rawList.forEach((item) => {
      if (!item || typeof item !== "object") return;
      const pIdx = Number(item.paragraph_index);
      const quote = String(item.quote || "").trim();
      const comment = String(item.comment || "").trim();
      const pObj = pMap.get(pIdx);

      if (!pObj) {
        console.warn("[Elowen][ReaderAnnotation] 无效 paragraph_index，已丢弃:", item);
        return;
      }
      if (!quote || pObj.text.indexOf(quote) === -1) {
        console.warn(`[Elowen][ReaderAnnotation] quote 未在段落 [${pIdx}] 中逐字匹配，已丢弃:`, quote);
        return;
      }
      if (!comment) return;

      valid.push({ paragraph_index: pIdx, quote, comment });
    });

    // 若超过 6 条，按段落顺序均匀抽样 6 条
    if (valid.length <= 6) return valid;
    const sampled = [];
    const step = valid.length / 6;
    for (let i = 0; i < 6; i++) {
      sampled.push(valid[Math.floor(i * step)]);
    }
    return sampled;
  }

  /* -------------------- 7. 世界初始化包生成（每卡只执行一次） -------------------- */
  function extractPersonaVoice(card) {
    const c = normalizeCard(card);
    const firstTrait = c.traits ? c.traits.split(/[，,、\n\s]+/).filter(Boolean)[0] : "";
    const speechLines = c.speech_examples
      .split(/\n+/)
      .map((s) => s.replace(/^<START>$/i, "").replace(/^\{\{char\}\}:\s*/i, "").trim())
      .filter((s) => s && !/^\{\{user\}\}:/i.test(s));
    const firstSpeech = speechLines[0] ? truncateField(speechLines[0], 64) : "";

    return {
      name: c.name,
      traits: c.traits,
      scenario: c.scenario,
      speech: c.speech_examples,
      location: c.location,
      firstTrait: truncateField(firstTrait, 24),
      firstSpeech,
      isRational: /理性|冷静|克制|严谨|寡言|疏离|逻辑|冷漠|rational|calm|stoic/i.test(c.traits),
      isInsomnia: /失眠|深夜|熬夜|夜|睡不着|midnight|insomnia/i.test(c.scenario),
      isStudy: /备考|考试|复习|学习|论文|study|exam/i.test(c.scenario),
      isTravel: /旅行|出差|列车|车|路|机场|海|travel|train/i.test(c.scenario)
    };
  }

  function generateFallbackWorldPack(card) {
    const v = extractPersonaVoice(card);
    const seed = fnv1aHash(v.name + v.traits + v.scenario);
    const numSeed = parseInt(seed.slice(0, 4), 16);
    const todayIso = realityBridge.now().isoDate;

    const palette = ["#e4e4e7", "#cbd5e1", "#d6d3d1", "#a1a1aa", "#e2e8f0"];
    const color = palette[numSeed % palette.length];
    const font = v.isRational ? "mono" : (v.isInsomnia || /古|诗|书|旧/.test(v.traits + v.location) ? "serif" : "sans");
    const radius = v.isRational ? 12 : 18;
    const locLabel = v.location || "旧街区窗边";

    const wallpaper_desc = v.isInsomnia
      ? `${locLabel} · 百叶窗缝里漏进的冷灰微光`
      : v.isStudy
        ? `${locLabel} · 压在玻璃板下的草稿与素描格子`
        : v.isTravel
          ? `${locLabel} · 阴天站台与微湿石砖倒影`
          : `${locLabel} · 低反光铅灰与留白纸角`;

    const notification_tone = v.isRational
      ? `${v.name} 的终端保持静默，仅保留必要提示。`
      : `${v.name} 刚把桌面亮度调低了一格。`;

    const customTrackId = `media_card_${seed}`;
    if (!mediaLibrary.tracks.some((t) => t.id === customTrackId)) {
      mediaLibrary.tracks.unshift({
        id: customTrackId,
        title: v.isInsomnia ? "02:15 Streetlamp Hum" : v.isStudy ? "Graphite Margin" : `${v.name}'s Quiet Loop`,
        artist: `${v.name} · Tape`,
        duration: "04:12",
        source: "card_recommended"
      });
      saveMediaLibrary();
    }

    const playlist = [
      { mediaId: customTrackId, note: v.firstSpeech || "节奏平稳，不抢走手头上的注意力。" },
      { mediaId: "media_m1", note: v.isRational ? "没有多余变调，刚好够做完一轮梳理。" : "适合在安静房间里循环放着。" },
      { mediaId: "media_m2", note: v.location ? `很配${v.location}入夜以后的声响。` : "尾音收得很干净。" }
    ];

    const photoAnnotations = {
      media_p1: {
        note: v.isInsomnia ? "窗外没彻底黑透的时候，百叶窗就是这个颜色。" : `${v.name} 拍下的角落光线。`,
        pinned: true
      },
      media_p2: {
        note: "玻璃上有水汽，没急着推门。",
        secretNote: `${v.name} 写下的暗格备注：当时其实站了一小会儿。`
      },
      media_p3: {
        note: v.location ? `${v.location}雨后的水洼倒影。` : "天台积水里的白点。"
      }
    };

    const schedule = [
      {
        id: `sch_${seed}_1`,
        date: todayIso,
        time: v.isInsomnia ? "23:30" : "10:00",
        title: v.isStudy ? "复盘第三章错题笔记" : v.isTravel ? "确认行囊与车次时间" : `${v.name} 的今日要点`,
        note: v.location ? `地点：${v.location}` : "按自己的节奏慢慢推进"
      },
      {
        id: `sch_${seed}_2`,
        date: todayIso,
        time: "19:30",
        title: "整理桌面读物与随记",
        note: v.firstSpeech || "留一点安静的时间。"
      }
    ];

    const contacts = [
      { id: "c_1", name: v.name, relation: "本人随手备忘", unread: 0 },
      { id: "c_2", name: "林墨", relation: "熟人", unread: 1 },
      { id: "c_3", name: "沈砚", relation: "旧识", unread: 0 },
      { id: "c_4", name: "夜间便利店", relation: "常去门店", unread: 0 }
    ];

    const notes = [
      {
        id: `n-${seed}-1`,
        title: v.isStudy ? "复习进度拆解" : v.isTravel ? "路线与随身物" : `${v.name} 的随手记`,
        updated: "今天 22:15",
        preview: "",
        body: v.scenario
          ? `${truncateField(v.scenario, 160)}\n\n${v.firstSpeech || "先把眼前的几件事按顺序理好，晚点再回头看。"}`
          : `${v.firstSpeech || "把今晚需要记住的几件小事留在这里，明天一早翻出来确认。"}`,
        docRefId: "media_d1"
      },
      {
        id: `n-${seed}-2`,
        title: v.location ? `关于${truncateField(v.location, 16)}` : "零碎词句备忘",
        updated: "昨天 23:40",
        preview: "",
        body: v.traits ? `记在纸背面的印象：${truncateField(v.traits, 140)}` : "窗外的风比昨天凉了半度，明天出门带一件深色外套。",
        docRefId: null
      }
    ].map((n) => ({
      ...n,
      preview: n.body.replace(/\s+/g, " ").slice(0, 36) + (n.body.length > 36 ? "……" : "")
    }));

    const initialDoc = mediaLibrary.docs[0];
    const initialParas = initialDoc ? splitDocIntoParagraphs(initialDoc.content) : [];
    const initialAnns = initialDoc ? generateFallbackParagraphAnnotations(card, initialParas) : [];

    const reader = {
      docRefId: initialDoc ? initialDoc.id : "media_d0",
      progress: "72%",
      annotationsByDoc: initialDoc ? { [initialDoc.id]: initialAnns } : {}
    };

    const messages = {
      c_2: [
        {
          from: "them",
          type: "text",
          content: v.isInsomnia
            ? `这么晚还没歇着？${v.location ? `${v.location}那边` : "窗外"}刚起雾了。`
            : "刚路过北街口，给你带了热饮，先放门口柜子上了。",
          time: "22:50"
        },
        {
          from: "me",
          type: "text",
          content: v.firstSpeech || "好，看见了，我把这页记完就过去拿。",
          time: "22:54"
        }
      ],
      c_3: [{ from: "them", type: "text", content: "上次借你的那份打印页，我夹回牛皮纸袋里了。", time: "19:30" }]
    };

    const weatherTone = v.isRational
      ? `（按当前温湿度判断）${v.location ? `${v.location}周边` : ""}早晚偏凉，出门前确认衣物厚度。`
      : `起风了。${v.location ? `${v.location}` : "窗外"}适合拉高衣领慢慢走一段，别着凉。`;

    return {
      theme: { color, wallpaper_desc, font, radius, notification_tone },
      layout: createDefaultLayout(false),
      schedule,
      contacts,
      notes,
      photoAnnotations,
      playlist,
      reader,
      messages,
      weatherTone
    };
  }

  function buildWorldInitUserPrompt(card) {
    return `请为当前挂载的角色「${card.name}」一次性生成这台手机的初始世界数据，仅输出一个合法 JSON 对象，字段如下：
{
  "theme": { "color": "#d4d4d8", "wallpaper_desc": "壁纸描述", "font": "sans|serif|mono", "radius": 16, "notification_tone": "通知语气" },
  "contacts": [{ "id": "c1", "name": "联系人", "relation": "关系", "unread": 1 }],
  "notes": [{ "id": "n1", "title": "标题", "updated": "今天", "body": "正文" }],
  "playlist": [{ "title": "原创曲名", "artist": "艺人", "duration": "04:10", "note": "短评" }],
  "messages": { "c1": [{ "from": "them", "content": "消息", "time": "22:48" }] },
  "weatherTone": "一句天气提醒的语气模板（不要编造具体温度数字）"
}`;
  }

  function sanitizeWorldPack(rawPack, card) {
    const fallback = generateFallbackWorldPack(card);
    if (!rawPack || typeof rawPack !== "object") return fallback;

    const themeSrc = rawPack.theme && typeof rawPack.theme === "object" ? rawPack.theme : {};
    const theme = {
      color: typeof themeSrc.color === "string" && themeSrc.color.trim() ? themeSrc.color.trim() : fallback.theme.color,
      wallpaper_desc: typeof themeSrc.wallpaper_desc === "string" && themeSrc.wallpaper_desc.trim() ? themeSrc.wallpaper_desc.trim() : fallback.theme.wallpaper_desc,
      font: ["sans", "serif", "mono"].includes(themeSrc.font) ? themeSrc.font : fallback.theme.font,
      radius: Number.isFinite(Number(themeSrc.radius)) ? Math.min(24, Math.max(8, Number(themeSrc.radius))) : fallback.theme.radius,
      notification_tone: typeof themeSrc.notification_tone === "string" && themeSrc.notification_tone.trim() ? themeSrc.notification_tone.trim() : fallback.theme.notification_tone
    };

    const contacts = Array.isArray(rawPack.contacts) && rawPack.contacts.length >= 2
      ? rawPack.contacts.slice(0, 5).map((c, idx) => ({
          id: String((c && c.id) || `c_${idx + 1}`),
          name: String((c && c.name) || `联系人 ${idx + 1}`),
          relation: String((c && c.relation) || "通讯录"),
          unread: Number.isFinite(Number(c && c.unread)) ? Math.max(0, Number(c.unread)) : 0
        }))
      : fallback.contacts;

    const notes = Array.isArray(rawPack.notes) && rawPack.notes.length >= 1
      ? rawPack.notes.slice(0, 4).map((n, idx) => {
          const body = String((n && n.body) || "").trim();
          return {
            id: String((n && n.id) || `n_${Date.now()}_${idx}`),
            title: String((n && n.title) || "随记"),
            updated: String((n && n.updated) || "今天"),
            preview: body.replace(/\s+/g, " ").slice(0, 36) + (body.length > 36 ? "……" : ""),
            body,
            docRefId: null
          };
        })
      : fallback.notes;

    let playlist = fallback.playlist;
    if (Array.isArray(rawPack.playlist) && rawPack.playlist.length >= 1) {
      playlist = rawPack.playlist.slice(0, 5).map((t, idx) => {
        const title = String((t && t.title) || `Track 0${idx + 1}`);
        const artist = String((t && t.artist) || card.name || "Unknown");
        const mediaId = `media_card_${fnv1aHash(title + "|" + artist)}`;
        if (!mediaLibrary.tracks.some((mt) => mt.id === mediaId)) {
          mediaLibrary.tracks.unshift({
            id: mediaId,
            title,
            artist,
            duration: String((t && t.duration) || "04:00"),
            source: "card_recommended"
          });
        }
        return { mediaId, note: String((t && t.note) || "") };
      });
      saveMediaLibrary();
    }

    const messages = {};
    if (rawPack.messages && typeof rawPack.messages === "object") {
      Object.keys(rawPack.messages).forEach((threadKey) => {
        const arr = rawPack.messages[threadKey];
        if (Array.isArray(arr)) {
          messages[threadKey] = arr.map((m) => ({
            from: m && m.from === "me" ? "me" : "them",
            type: "text",
            content: String((m && (m.content || m.text)) || ""),
            time: String((m && m.time) || "23:00")
          }));
        }
      });
    }
    if (Object.keys(messages).length === 0) Object.assign(messages, fallback.messages);

    const weatherTone = typeof rawPack.weatherTone === "string" && rawPack.weatherTone.trim()
      ? rawPack.weatherTone.trim()
      : fallback.weatherTone;

    return {
      theme,
      layout: fallback.layout,
      schedule: fallback.schedule,
      contacts,
      notes,
      photoAnnotations: fallback.photoAnnotations,
      playlist,
      reader: fallback.reader,
      messages,
      weatherTone
    };
  }

  async function initializeWorldForCard(card) {
    const finalPrompt = buildSystemPrompt(card);
    const userPrompt = buildWorldInitUserPrompt(card);
    console.log("[Elowen][WorldInit] finalPrompt:", finalPrompt);

    const { endpoint, apiKey, model } = state.llmConfig;
    if (endpoint && apiKey && model) {
      try {
        const res = await fetch(endpoint, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
          body: JSON.stringify({
            model,
            messages: [
              { role: "system", content: finalPrompt },
              { role: "user", content: userPrompt }
            ],
            temperature: 0.7
          })
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        const content = data && data.choices && data.choices[0] && data.choices[0].message ? data.choices[0].message.content || "" : "";
        const jsonMatch = content.match(/\{[\s\S]*\}/);
        if (jsonMatch) {
          return { world: sanitizeWorldPack(JSON.parse(jsonMatch[0]), card), usedRemote: true };
        }
      } catch (err) {
        console.warn("[Elowen][WorldInit] 远程生成失败，使用本地世界包:", err);
      }
    }
    return { world: generateFallbackWorldPack(card), usedRemote: false };
  }

  /* -------------------- 8. CHAR 唯一切换入口 + cardChanged -------------------- */
  async function switchToCharacterCard(rawCard) {
    const card = normalizeCard(rawCard);

    if (!card.name) {
      globalState.activeCardId = null;
      persistGlobalIndex();
      state.activeChatId = null;
      state.activeTrackIndex = 0;
      state.musicPlaying = false;
      state.expandedAnnotationParagraphs.clear();
      window.dispatchEvent(new CustomEvent("cardChanged", { detail: null }));
      return { cardId: null, reusedArchive: true, usedRemote: false };
    }

    const cardId = generateStableCardId(card);
    let reusedArchive = false;
    let usedRemote = false;

    if (globalState.cards[cardId] && globalState.cards[cardId].world) {
      globalState.cards[cardId].card = card;
      globalState.cards[cardId].world = ensureWorldShape(globalState.cards[cardId].world, card);
      reusedArchive = true;
    } else {
      const initRes = await initializeWorldForCard(card);
      usedRemote = initRes.usedRemote;
      globalState.cards[cardId] = { card, world: initRes.world };
    }

    globalState.activeCardId = cardId;
    persistCardArchive(cardId);
    state.activeChatId = null;
    state.activeTrackIndex = 0;
    state.musicPlaying = false;
    state.expandedAnnotationParagraphs.clear();

    window.dispatchEvent(new CustomEvent("cardChanged", { detail: cardId }));
    const world = getActiveWorld();
    realityBridge.notify(card.name, (world.theme && world.theme.notification_tone) || "已切换至新世界");
    return { cardId, reusedArchive, usedRemote };
  }

  async function selectExistingCardById(cardId) {
    if (!cardId) return switchToCharacterCard(getDefaultPersona());
    if (!globalState.cards[cardId]) return null;
    globalState.activeCardId = cardId;
    persistGlobalIndex();
    state.activeChatId = null;
    state.activeTrackIndex = 0;
    state.musicPlaying = false;
    state.expandedAnnotationParagraphs.clear();
    window.dispatchEvent(new CustomEvent("cardChanged", { detail: cardId }));
    return { cardId, reusedArchive: true, usedRemote: false };
  }

  /* -------------------- 9. 运行时状态 -------------------- */
  const state = {
    pageStack: ["page-home"],
    desktopPage: 0,
    desktopEditMode: false,
    draggingWidgetIndex: null,
    realityBattery: null,
    realityWeather: null,
    activeChatId: null,
    activeMomentId: null,
    musicPlaying: false,
    activeTrackIndex: 0,
    cameraFilterIndex: 0,
    dialNumber: "",
    llmConfig: loadLlmConfig(),
    shellWorld: createShellDefaultWorld(),
    lastPngParseReport: null,
    currentGenApp: null,
    lastGenApp: null,
    recentActivityByApp: { notes: "", music: "", reader: "", chat: "" },
    crossAppCounter: 0,
    uploadedDocIds: { notes: null, reader: null },
    // 批注折叠状态仅存内存（不持久化，每次打开重新折叠）
    expandedAnnotationParagraphs: new Set(),
    generating: { worldInit: false, notes: false, music: false, reader: false, chat: false },
    statusHints: { notes: "", music: "", reader: "", chat: "" },
    settings: { silentGrowth: true, nightCurtain: true, whisperLog: false, lowBatteryGuard: true }
  };

  loadGlobalState();

  /* -------------------- 10. 阶段 B：widgetRegistry 小组件引擎 -------------------- */
  const widgetRegistry = {
    clock: {
      id: "clock",
      name: "时钟",
      dataSource: "reality",
      defaultSize: "1x1",
      editable: false,
      render() {
        const now = realityBridge.now();
        return `
          <div class="widget-card-head">
            <span class="widget-card-title">CLOCK</span>
            <span class="source-pill is-reality">REALITY</span>
          </div>
          <div class="widget-main-val">${now.hm}</div>
          <div class="widget-sub-text">${now.hms} · 现实时间</div>
        `;
      }
    },
    calendar: {
      id: "calendar",
      name: "日历",
      dataSource: "reality",
      defaultSize: "1x1",
      editable: false,
      render() {
        const now = realityBridge.now();
        return `
          <div class="widget-card-head">
            <span class="widget-card-title">CALENDAR</span>
            <span class="source-pill is-reality">REALITY</span>
          </div>
          <div class="widget-main-val">${now.day} 日</div>
          <div class="widget-sub-text">${now.year}年${now.month}月 · ${now.weekday}</div>
        `;
      }
    },
    schedule: {
      id: "schedule",
      name: "日程",
      dataSource: "world",
      defaultSize: "2x1",
      editable: true,
      render(world) {
        const items = (world.schedule || []).slice(0, 2);
        const listHtml = items.length > 0
          ? items.map((s) => `<div>· ${escapeHtml(s.time)} ${escapeHtml(s.title)}</div>`).join("")
          : `<div>暂无日程，点击卡片添加</div>`;
        return `
          <div class="widget-card-head">
            <span class="widget-card-title">SCHEDULE · 角色世界</span>
            <span class="source-pill">WORLD</span>
          </div>
          <div class="widget-sub-text" style="color:var(--text-primary);">${listHtml}</div>
          <div class="widget-sub-text">点击可增改今日日程（按卡保存）</div>
        `;
      }
    },
    weather: {
      id: "weather",
      name: "天气",
      dataSource: "reality",
      defaultSize: "1x1",
      editable: false,
      render(world, card) {
        const w = state.realityWeather || { source: "simulated", temp: "--", condition: "加载中", city: "" };
        const isReal = w.source === "reality";
        const tone = isShellMode(card) ? w.condition : truncateField(world.weatherTone || w.condition, 24);
        return `
          <div class="widget-card-head">
            <span class="widget-card-title">WEATHER</span>
            <span class="source-pill ${isReal ? "is-reality" : "is-simulated"}">${isReal ? "REALITY" : "SIMULATED"}</span>
          </div>
          <div class="widget-main-val">${w.temp}°</div>
          <div class="widget-sub-text">${escapeHtml(w.condition)} · ${escapeHtml(tone)}</div>
        `;
      }
    },
    note: {
      id: "note",
      name: "随记摘要",
      dataSource: "world",
      defaultSize: "2x1",
      editable: false,
      render(world) {
        const firstNote = (world.notes || [])[0];
        return `
          <div class="widget-card-head">
            <span class="widget-card-title">NOTE · 随记</span>
            <span class="source-pill">WORLD</span>
          </div>
          <div class="widget-sub-text" style="color:var(--text-primary);font-weight:600;">${escapeHtml(firstNote ? firstNote.title : "空白随记")}</div>
          <div class="widget-sub-text">${escapeHtml(firstNote ? firstNote.preview : "点击进入备忘录")}</div>
        `;
      }
    },
    music: {
      id: "music",
      name: "播放器",
      dataSource: "media",
      defaultSize: "1x1",
      editable: false,
      render(world) {
        const playlist = world.playlist || [];
        const entry = playlist[state.activeTrackIndex] || playlist[0];
        const mediaTrack = entry ? mediaLibrary.tracks.find((t) => t.id === entry.mediaId) : null;
        return `
          <div class="widget-card-head">
            <span class="widget-card-title">MUSIC</span>
            <span class="source-pill">MEDIA+WORLD</span>
          </div>
          <div class="widget-sub-text" style="color:var(--text-primary);font-weight:600;">${escapeHtml(mediaTrack ? mediaTrack.title : "无曲目")}</div>
          <div class="widget-sub-text">${escapeHtml(entry && entry.note ? truncateField(entry.note, 26) : "点击打开音乐")}</div>
        `;
      }
    },
    photo: {
      id: "photo",
      name: "相册画框",
      dataSource: "media",
      defaultSize: "2x1",
      editable: false,
      render(world) {
        const photo = mediaLibrary.photos[0];
        const ann = photo && world.photoAnnotations && world.photoAnnotations[photo.id];
        return `
          <div class="widget-card-head">
            <span class="widget-card-title">PHOTO · 媒体库</span>
            <span class="source-pill">MEDIA+WORLD</span>
          </div>
          ${photo ? `<div class="widget-photo-thumb" style="background:${photo.gradient};">${escapeHtml(photo.code)} · ${escapeHtml(photo.title)}</div>` : ""}
          <div class="widget-sub-text">${escapeHtml(ann && ann.note ? ann.note : (photo ? photo.baseDesc : "暂无照片"))}</div>
        `;
      }
    }
  };

  function getSortedWidgetsForPage(pageNum) {
    const world = getActiveWorld();
    const layout = Array.isArray(world.layout) ? world.layout : [];
    return layout
      .map((item, globalIdx) => ({ item, globalIdx }))
      .filter((entry) => entry.item.page === pageNum)
      .sort((a, b) => (a.item.y - b.item.y) || (a.item.x - b.item.x));
  }

  function renderDesktopWidgets() {
    const world = getActiveWorld();
    const card = getActiveCard();
    const editMode = state.desktopEditMode;

    const toolbar = document.getElementById("desktop-edit-toolbar");
    const editBtn = document.getElementById("desktop-edit-toggle-btn");
    if (toolbar) toolbar.style.display = editMode ? "flex" : "none";
    if (editBtn) editBtn.textContent = editMode ? "完成" : "编辑";

    [0, 1].forEach((pageNum) => {
      const gridEl = document.getElementById(`widget-grid-page-${pageNum}`);
      if (!gridEl) return;
      const entries = getSortedWidgetsForPage(pageNum);

      gridEl.innerHTML = entries
        .map(({ item, globalIdx }) => {
          const def = widgetRegistry[item.widgetId];
          if (!def) return "";
          const sizeClass = `size-${item.size || def.defaultSize || "1x1"}`;
          return `
            <div class="widget-card ${sizeClass} ${editMode ? "is-editing" : ""}"
                 data-widget-idx="${globalIdx}"
                 data-widget-id="${item.widgetId}"
                 draggable="${editMode ? "true" : "false"}">
              ${def.render(world, card)}
              ${
                editMode
                  ? `<div class="widget-edit-controls">
                      <div class="gen-btn-group">
                        <button class="w-ctrl-btn" data-w-act="prev" data-w-idx="${globalIdx}" type="button">↑</button>
                        <button class="w-ctrl-btn" data-w-act="next" data-w-idx="${globalIdx}" type="button">↓</button>
                        <button class="w-ctrl-btn" data-w-act="size" data-w-idx="${globalIdx}" type="button">${item.size || def.defaultSize}</button>
                        <button class="w-ctrl-btn" data-w-act="page" data-w-idx="${globalIdx}" type="button">P${item.page === 0 ? 2 : 1}</button>
                      </div>
                      <button class="w-ctrl-btn danger" data-w-act="delete" data-w-idx="${globalIdx}" type="button">删</button>
                    </div>`
                  : ""
              }
            </div>`;
        })
        .join("");
    });
  }

  function handleWidgetClick(widgetId) {
    if (state.desktopEditMode) return;
    if (widgetId === "clock") openApp("clock");
    else if (widgetId === "calendar") openApp("calendar");
    else if (widgetId === "weather") openApp("weather");
    else if (widgetId === "note") openApp("notes");
    else if (widgetId === "music") openApp("music");
    else if (widgetId === "photo") openApp("gallery");
    else if (widgetId === "schedule") openScheduleModal();
  }

  function openAddWidgetModal() {
    const modal = document.getElementById("widget-modal");
    const titleEl = document.getElementById("widget-modal-title");
    const bodyEl = document.getElementById("widget-modal-body");
    titleEl.textContent = `添加到第 ${state.desktopPage + 1} 页`;

    bodyEl.innerHTML = Object.values(widgetRegistry)
      .map(
        (w) => `
      <button class="list-card" data-add-widget-id="${w.id}" type="button">
        <span class="card-main">
          <div class="card-title">${w.name}</div>
          <div class="card-sub">数据源：${w.dataSource} · 默认 ${w.defaultSize}</div>
        </span>
        <span class="pill-btn primary-mono">添加</span>
      </button>`
      )
      .join("");

    modal.style.display = "flex";
  }

  function openScheduleModal() {
    const world = getActiveWorld();
    const modal = document.getElementById("widget-modal");
    const titleEl = document.getElementById("widget-modal-title");
    const bodyEl = document.getElementById("widget-modal-body");
    const card = getActiveCard();

    titleEl.textContent = isShellMode(card) ? "日程管理（空壳默认）" : `${card.name} 的日程（按卡保存）`;
    const list = world.schedule || [];
    const todayIso = realityBridge.now().isoDate;

    bodyEl.innerHTML = `
      <div class="note-gen-bar" style="margin-bottom:4px;">
        <div class="note-gen-row">
          <input type="text" id="sch-time-input" value="18:00" style="max-width:78px;" placeholder="时间" />
          <input type="text" id="sch-title-input" placeholder="新增日程事项…" />
        </div>
        <div class="note-gen-row">
          <input type="text" id="sch-note-input" placeholder="备注（可选）" />
          <button class="send-btn" id="sch-add-btn" type="button">添加</button>
        </div>
      </div>
      <div class="list-group">
        ${list
          .map(
            (s) => `
          <div class="list-card">
            <span class="card-main">
              <div class="card-title">${escapeHtml(s.time)} · ${escapeHtml(s.title)}</div>
              <div class="card-sub">${escapeHtml(s.date || todayIso)} ${s.note ? `· ${escapeHtml(s.note)}` : ""}</div>
            </span>
            <button class="w-ctrl-btn danger" data-del-sch-id="${escapeAttr(s.id)}" type="button">删</button>
          </div>`
          )
          .join("")}
      </div>
    `;

    document.getElementById("sch-add-btn").addEventListener("click", () => {
      const timeVal = document.getElementById("sch-time-input").value.trim() || "18:00";
      const titleVal = document.getElementById("sch-title-input").value.trim();
      const noteVal = document.getElementById("sch-note-input").value.trim();
      if (!titleVal) return;
      world.schedule.unshift({
        id: `sch_${Date.now()}`,
        date: todayIso,
        time: timeVal,
        title: titleVal,
        note: noteVal
      });
      saveActiveWorld();
      renderDesktopWidgets();
      renderCalendar();
      openScheduleModal();
    });

    bodyEl.querySelectorAll("[data-del-sch-id]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const sid = btn.getAttribute("data-del-sch-id");
        world.schedule = world.schedule.filter((item) => item.id !== sid);
        saveActiveWorld();
        renderDesktopWidgets();
        renderCalendar();
        openScheduleModal();
      });
    });

    modal.style.display = "flex";
  }

  /* 桌面分页：严格“手指跟随”手势状态机 */
  function setupDesktopInteractions() {
    const pagerViewport = document.getElementById("desktop-pager-viewport");
    const pagerTrack = document.getElementById("desktop-pager-track");
    const dotsBox = document.getElementById("desktop-page-dots");
    const TOTAL_PAGES = 2;
    const MAX_PAGE_INDEX = TOTAL_PAGES - 1;
    const PAGER_TRANSITION = "transform 0.28s cubic-bezier(0.22, 0.8, 0.25, 1)";

    const gesture = {
      active: false,
      isHorizontalDragging: false,
      directionLocked: false,
      animating: false,
      startX: 0,
      startY: 0,
      baseTranslateX: 0,
      currentPageIndex: 0,
      pageWidth: 0,
      dx: 0,
      lastMoveX: 0,
      lastMoveTime: 0,
      velocity: 0,
      suppressClickUntil: 0,
      longPressTimer: null,
      animTimer: null
    };

    function getPageWidth() {
      return pagerViewport ? pagerViewport.clientWidth || 360 : 360;
    }

    function updatePageDots(pageIdx) {
      if (!dotsBox) return;
      dotsBox.querySelectorAll(".page-dot").forEach((dot, idx) => {
        dot.classList.toggle("is-active", idx === pageIdx);
      });
    }

    function clearPagerTransition() {
      if (gesture.animTimer) {
        clearTimeout(gesture.animTimer);
        gesture.animTimer = null;
      }
      pagerTrack.style.transition = "none";
      gesture.animating = false;
      pagerViewport.classList.remove("is-dragging-pager");
    }

    function animateToPage(targetIndex) {
      const clamped = Math.max(0, Math.min(MAX_PAGE_INDEX, targetIndex));
      const pageWidth = getPageWidth();
      const targetX = -clamped * pageWidth;

      state.desktopPage = clamped;
      updatePageDots(clamped);

      gesture.animating = true;
      pagerViewport.classList.remove("is-dragging-pager");
      pagerTrack.style.transition = PAGER_TRANSITION;
      pagerTrack.style.transform = `translate3d(${targetX}px, 0, 0)`;

      const finish = () => clearPagerTransition();
      const onEnd = (ev) => {
        if (ev.target !== pagerTrack || ev.propertyName !== "transform") return;
        pagerTrack.removeEventListener("transitionend", onEnd);
        finish();
      };
      pagerTrack.addEventListener("transitionend", onEnd);

      if (gesture.animTimer) clearTimeout(gesture.animTimer);
      gesture.animTimer = setTimeout(() => {
        pagerTrack.removeEventListener("transitionend", onEnd);
        finish();
      }, 320);
    }

    function snapPageImmediate(pageIdx) {
      const clamped = Math.max(0, Math.min(MAX_PAGE_INDEX, pageIdx));
      const pageWidth = getPageWidth();
      state.desktopPage = clamped;
      updatePageDots(clamped);
      pagerTrack.style.transition = "none";
      pagerTrack.style.transform = `translate3d(${-clamped * pageWidth}px, 0, 0)`;
    }

    if (dotsBox) {
      dotsBox.addEventListener("click", (e) => {
        const dot = e.target.closest("[data-goto-page]");
        if (!dot) return;
        animateToPage(Number(dot.getAttribute("data-goto-page")));
      });
    }

    window.addEventListener("resize", () => {
      if (!gesture.active && !gesture.animating) snapPageImmediate(state.desktopPage);
    });

    function beginDrag(clientX, clientY, targetEl) {
      if (state.desktopEditMode && targetEl && targetEl.closest(".widget-card")) return;
      clearPagerTransition();

      const pageWidth = getPageWidth();
      gesture.active = true;
      gesture.isHorizontalDragging = false;
      gesture.directionLocked = false;
      gesture.startX = clientX;
      gesture.startY = clientY;
      gesture.currentPageIndex = state.desktopPage;
      gesture.pageWidth = pageWidth;
      gesture.baseTranslateX = -gesture.currentPageIndex * pageWidth;
      gesture.dx = 0;
      gesture.lastMoveX = clientX;
      gesture.lastMoveTime = performance.now();
      gesture.velocity = 0;

      if (targetEl && targetEl.closest(".widget-card") && !state.desktopEditMode) {
        clearTimeout(gesture.longPressTimer);
        gesture.longPressTimer = setTimeout(() => {
          if (!gesture.isHorizontalDragging) {
            state.desktopEditMode = true;
            gesture.active = false;
            renderDesktopWidgets();
          }
        }, 550);
      }
    }

    function moveDrag(clientX, clientY, rawEvent) {
      if (!gesture.active) return;

      const rawDx = clientX - gesture.startX;
      const rawDy = clientY - gesture.startY;
      if (Math.abs(rawDx) > 8 || Math.abs(rawDy) > 8) clearTimeout(gesture.longPressTimer);

      if (!gesture.directionLocked) {
        if (Math.abs(rawDx) < 5 && Math.abs(rawDy) < 5) return;
        if (Math.abs(rawDx) > Math.abs(rawDy)) {
          gesture.directionLocked = true;
          gesture.isHorizontalDragging = true;
          pagerViewport.classList.add("is-dragging-pager");
        } else {
          gesture.directionLocked = true;
          gesture.isHorizontalDragging = false;
          gesture.active = false;
          return;
        }
      }

      if (!gesture.isHorizontalDragging) return;
      if (rawEvent && rawEvent.cancelable) rawEvent.preventDefault();

      const now = performance.now();
      const dt = now - gesture.lastMoveTime;
      if (dt > 0) {
        gesture.velocity = (clientX - gesture.lastMoveX) / dt;
        gesture.lastMoveX = clientX;
        gesture.lastMoveTime = now;
      }

      let appliedDx = rawDx;
      const atFirstRightEdge = gesture.currentPageIndex === 0 && rawDx > 0;
      const atLastLeftEdge = gesture.currentPageIndex === MAX_PAGE_INDEX && rawDx < 0;
      if (atFirstRightEdge || atLastLeftEdge) {
        const maxOverscroll = gesture.pageWidth * 0.34;
        appliedDx = Math.sign(rawDx) * Math.min(maxOverscroll, Math.abs(rawDx) * 0.36);
      }

      gesture.dx = appliedDx;
      pagerTrack.style.transform = `translate3d(${gesture.baseTranslateX + appliedDx}px, 0, 0)`;
    }

    function endDrag() {
      clearTimeout(gesture.longPressTimer);
      if (!gesture.active) return;
      gesture.active = false;

      if (!gesture.isHorizontalDragging) {
        pagerViewport.classList.remove("is-dragging-pager");
        return;
      }

      gesture.suppressClickUntil = performance.now() + 260;

      const idleMs = performance.now() - gesture.lastMoveTime;
      const velocity = idleMs > 80 ? 0 : gesture.velocity;
      const dx = gesture.dx;
      const distTriggered = Math.abs(dx) > gesture.pageWidth * 0.2;
      const velTriggered = Math.abs(velocity) > 0.3;

      let targetPage = gesture.currentPageIndex;
      if (distTriggered || velTriggered) {
        let dir = 0;
        if (dx !== 0 && velocity !== 0 && Math.sign(dx) === Math.sign(velocity)) {
          dir = Math.sign(dx);
        } else if (velTriggered) {
          dir = Math.sign(velocity);
        } else if (distTriggered) {
          dir = Math.sign(dx);
        }
        if (dir < 0 && gesture.currentPageIndex < MAX_PAGE_INDEX) targetPage = gesture.currentPageIndex + 1;
        else if (dir > 0 && gesture.currentPageIndex > 0) targetPage = gesture.currentPageIndex - 1;
      }

      gesture.isHorizontalDragging = false;
      gesture.directionLocked = false;
      animateToPage(targetPage);
    }

    pagerViewport.addEventListener("touchstart", (e) => {
      if (!e.touches || e.touches.length !== 1) return;
      beginDrag(e.touches[0].clientX, e.touches[0].clientY, e.target);
    }, { passive: true });

    pagerViewport.addEventListener("touchmove", (e) => {
      if (!gesture.active || !e.touches || e.touches.length !== 1) return;
      moveDrag(e.touches[0].clientX, e.touches[0].clientY, e);
    }, { passive: false });

    pagerViewport.addEventListener("touchend", () => endDrag(), { passive: true });
    pagerViewport.addEventListener("touchcancel", () => endDrag(), { passive: true });

    let mouseDown = false;
    pagerViewport.addEventListener("mousedown", (e) => {
      if (e.button !== 0) return;
      mouseDown = true;
      beginDrag(e.clientX, e.clientY, e.target);
    });
    window.addEventListener("mousemove", (e) => {
      if (mouseDown) moveDrag(e.clientX, e.clientY, e);
    });
    window.addEventListener("mouseup", () => {
      if (!mouseDown) return;
      mouseDown = false;
      endDrag();
    });

    pagerViewport.addEventListener("click", (e) => {
      if (performance.now() < gesture.suppressClickUntil) {
        e.stopPropagation();
        e.preventDefault();
      }
    }, true);

    document.getElementById("desktop-edit-toggle-btn").addEventListener("click", () => {
      state.desktopEditMode = !state.desktopEditMode;
      renderDesktopWidgets();
    });
    document.getElementById("desktop-edit-done-btn").addEventListener("click", () => {
      state.desktopEditMode = false;
      renderDesktopWidgets();
    });
    document.getElementById("desktop-add-widget-btn").addEventListener("click", openAddWidgetModal);
    document.getElementById("widget-modal-close").addEventListener("click", () => {
      document.getElementById("widget-modal").style.display = "none";
    });

    document.getElementById("widget-modal-body").addEventListener("click", (e) => {
      const addBtn = e.target.closest("[data-add-widget-id]");
      if (!addBtn) return;
      const wid = addBtn.getAttribute("data-add-widget-id");
      const def = widgetRegistry[wid];
      if (!def) return;
      const world = getActiveWorld();
      const pageCount = world.layout.filter((w) => w.page === state.desktopPage).length;
      world.layout.push({
        widgetId: wid,
        page: state.desktopPage,
        x: pageCount % 2,
        y: Math.floor(pageCount / 2) + 1,
        size: def.defaultSize,
        config: {}
      });
      saveActiveWorld();
      document.getElementById("widget-modal").style.display = "none";
      renderDesktopWidgets();
    });

    pagerViewport.addEventListener("click", (e) => {
      const actBtn = e.target.closest("[data-w-act]");
      if (actBtn) {
        const act = actBtn.getAttribute("data-w-act");
        const idx = Number(actBtn.getAttribute("data-w-idx"));
        const world = getActiveWorld();
        const item = world.layout[idx];
        if (!item) return;

        if (act === "delete") world.layout.splice(idx, 1);
        else if (act === "size") {
          const sizes = ["1x1", "2x1", "2x2"];
          item.size = sizes[(sizes.indexOf(item.size || "1x1") + 1) % sizes.length];
        } else if (act === "page") item.page = item.page === 0 ? 1 : 0;
        else if (act === "prev" && idx > 0) {
          const tmp = world.layout[idx - 1];
          world.layout[idx - 1] = world.layout[idx];
          world.layout[idx] = tmp;
        } else if (act === "next" && idx < world.layout.length - 1) {
          const tmp = world.layout[idx + 1];
          world.layout[idx + 1] = world.layout[idx];
          world.layout[idx] = tmp;
        }
        world.layout.forEach((w, i) => {
          w.x = i % 2;
          w.y = Math.floor(i / 2);
        });
        saveActiveWorld();
        renderDesktopWidgets();
        return;
      }

      const cardEl = e.target.closest(".widget-card");
      if (cardEl && !state.desktopEditMode) handleWidgetClick(cardEl.getAttribute("data-widget-id"));
    });

    pagerViewport.addEventListener("dragstart", (e) => {
      if (!state.desktopEditMode) return;
      const cardEl = e.target.closest(".widget-card");
      if (!cardEl) return;
      state.draggingWidgetIndex = Number(cardEl.getAttribute("data-widget-idx"));
      cardEl.classList.add("is-dragging");
    });

    pagerViewport.addEventListener("dragover", (e) => {
      if (state.desktopEditMode && state.draggingWidgetIndex !== null) e.preventDefault();
    });

    pagerViewport.addEventListener("drop", (e) => {
      if (!state.desktopEditMode || state.draggingWidgetIndex === null) return;
      const targetEl = e.target.closest(".widget-card");
      if (!targetEl) return;
      e.preventDefault();
      const targetIdx = Number(targetEl.getAttribute("data-widget-idx"));
      const fromIdx = state.draggingWidgetIndex;
      state.draggingWidgetIndex = null;
      if (fromIdx === targetIdx) {
        renderDesktopWidgets();
        return;
      }
      const world = getActiveWorld();
      const [moved] = world.layout.splice(fromIdx, 1);
      moved.page = Number(targetEl.closest(".desktop-page").getAttribute("data-desktop-page"));
      world.layout.splice(targetIdx, 0, moved);
      world.layout.forEach((w, i) => {
        w.x = i % 2;
        w.y = Math.floor(i / 2);
      });
      saveActiveWorld();
      renderDesktopWidgets();
    });

    pagerViewport.addEventListener("dragend", () => {
      state.draggingWidgetIndex = null;
      renderDesktopWidgets();
    });

    snapPageImmediate(state.desktopPage);
  }

  /* -------------------- 11. 桌面主题 & 现实状态同步 -------------------- */
  function renderDesktopWorldTheme() {
    const card = getActiveCard();
    const world = getActiveWorld();
    const theme = world.theme || {};
    const phoneScreen = document.getElementById("phone-screen");

    if (phoneScreen) {
      phoneScreen.style.setProperty("--world-accent", theme.color || "#e4e4e7");
      phoneScreen.style.setProperty("--world-radius", `${theme.radius || 16}px`);
      phoneScreen.classList.remove("font-sans", "font-serif", "font-mono");
      const fontClass = ["sans", "serif", "mono"].includes(theme.font) ? `font-${theme.font}` : "font-sans";
      phoneScreen.classList.add(fontClass);
    }

    const badgeEl = document.getElementById("desktop-world-badge");
    const wpEl = document.getElementById("desktop-wallpaper-desc");
    if (badgeEl) badgeEl.textContent = isShellMode(card) ? "ELOWEN · SHELL" : `CHAR · ${card.name}`;
    if (wpEl) wpEl.textContent = theme.wallpaper_desc || "素灰静默桌面 · 左右滑动翻页";
  }

  function syncRealityClockAndNetwork() {
    const now = realityBridge.now();
    const net = realityBridge.online();

    const statusTime = document.getElementById("status-time");
    const desktopClock = document.getElementById("desktop-clock");
    const desktopDate = document.getElementById("desktop-date");
    const iconCalDay = document.getElementById("icon-cal-day");
    const clockBigTime = document.getElementById("clock-big-time");
    const netTag = document.getElementById("status-net-tag");
    const sigBars = document.getElementById("status-signal-bars");

    if (statusTime) statusTime.textContent = now.hm;
    if (desktopClock) desktopClock.textContent = now.hm;
    if (desktopDate) desktopDate.textContent = now.dateStr;
    if (iconCalDay) iconCalDay.textContent = String(now.day);
    if (clockBigTime) clockBigTime.textContent = now.hms;
    if (netTag) netTag.textContent = net.label;
    if (sigBars) sigBars.classList.toggle("is-offline", !net.online);

    if (!state.desktopEditMode) {
      document.querySelectorAll('.widget-card[data-widget-id="clock"] .widget-main-val').forEach((el) => {
        el.textContent = now.hm;
      });
      document.querySelectorAll('.widget-card[data-widget-id="clock"] .widget-sub-text').forEach((el) => {
        el.textContent = `${now.hms} · 现实时间`;
      });
    }
  }

  async function initRealityHardwareAndWeather() {
    const bat = await realityBridge.battery();
    const wrap = document.getElementById("status-battery-wrap");
    const bar = document.getElementById("status-battery-bar");
    const txt = document.getElementById("status-battery-text");

    if (bat) {
      state.realityBattery = bat;
      if (wrap) wrap.style.display = "flex";
      if (bar) bar.style.width = `${bat.level}%`;
      if (txt) txt.textContent = `${bat.level}%${bat.charging ? "⚡" : ""}`;
    } else {
      if (wrap) wrap.style.display = "none";
    }

    state.realityWeather = await realityBridge.weather(false);
    renderWeatherWorld();
    renderDesktopWidgets();
  }

  function renderWeatherWorld() {
    const world = getActiveWorld();
    const card = getActiveCard();
    const w = state.realityWeather || { source: "simulated", temp: 14, condition: "微雾", humidity: 78, wind: 6, city: "默认" };
    const isReal = w.source === "reality";

    const badge = document.getElementById("weather-source-badge");
    const tempEl = document.getElementById("weather-temp-val");
    const descEl = document.getElementById("weather-desc-val");
    const toneEl = document.getElementById("weather-tone-val");

    if (badge) {
      badge.textContent = isReal ? "REALITY" : "SIMULATED";
      badge.className = `source-pill ${isReal ? "is-reality" : "is-simulated"}`;
    }
    if (tempEl) tempEl.textContent = `${w.temp}°`;
    if (descEl) descEl.textContent = `${w.city} · ${w.condition} · 湿度 ${w.humidity}% · 风速 ${w.wind} km/h`;
    if (toneEl) {
      toneEl.textContent = isShellMode(card)
        ? (isReal ? "现实气象数据（中性显示）" : "模拟气象数据（网络或定位不可用）")
        : (world.weatherTone || "外出按需添衣。");
    }

    const forecastBox = document.getElementById("weather-forecast");
    if (forecastBox) {
      forecastBox.innerHTML = `
        <div class="detail-panel">
          <div class="detail-row"><span class="detail-key">数据来源</span><span class="detail-val">${isReal ? "Open-Meteo 实时天气 (reality)" : "本地降级模拟 (simulated)"}</span></div>
          <div class="detail-row"><span class="detail-key">实况温度</span><span class="detail-val">${w.temp}°C（角色卡不得篡改）</span></div>
          <div class="detail-row"><span class="detail-key">天气状态</span><span class="detail-val">${escapeHtml(w.condition)}</span></div>
        </div>`;
    }
  }

  document.getElementById("weather-refresh-btn").addEventListener("click", async () => {
    state.realityWeather = await realityBridge.weather(true);
    renderWeatherWorld();
    renderDesktopWidgets();
  });

  /* -------------------- 12. .ics 与 vCard 导入导出 -------------------- */
  function parseIcsAndImport(icsText) {
    const world = getActiveWorld();
    if (!Array.isArray(world.schedule)) world.schedule = [];
    const blocks = String(icsText || "").split(/BEGIN:VEVENT/i).slice(1);
    let count = 0;

    blocks.forEach((blk) => {
      const sumMatch = blk.match(/SUMMARY[^:]*:([^\r\n]+)/i);
      const dtMatch = blk.match(/DTSTART[^:]*:([0-9]{8})(?:T([0-9]{4}))?/i);
      const descMatch = blk.match(/DESCRIPTION[^:]*:([^\r\n]+)/i);
      const title = sumMatch ? sumMatch[1].trim() : "导入日程";
      let date = realityBridge.now().isoDate;
      let time = "09:00";
      if (dtMatch) {
        const d = dtMatch[1];
        date = `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}`;
        if (dtMatch[2]) time = `${dtMatch[2].slice(0, 2)}:${dtMatch[2].slice(2, 4)}`;
      }
      world.schedule.unshift({
        id: `sch_ics_${Date.now()}_${count}`,
        date,
        time,
        title,
        note: descMatch ? descMatch[1].trim() : "来自 .ics 导入"
      });
      count += 1;
    });

    if (count > 0) {
      saveActiveWorld();
      renderCalendar();
      renderDesktopWidgets();
    }
    return count;
  }

  function exportWorldToIcs() {
    const world = getActiveWorld();
    const card = getActiveCard();
    const lines = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Elowen//MonoPhone//CN"];
    (world.schedule || []).forEach((s) => {
      const ymd = String(s.date || realityBridge.now().isoDate).replace(/-/g, "");
      const hm = String(s.time || "09:00").replace(/:/g, "") + "00";
      lines.push("BEGIN:VEVENT");
      lines.push(`UID:${s.id || Date.now()}@elowen`);
      lines.push(`DTSTART:${ymd}T${hm}`);
      lines.push(`SUMMARY:${s.title || "日程"}`);
      if (s.note) lines.push(`DESCRIPTION:${s.note}`);
      lines.push("END:VEVENT");
    });
    lines.push("END:VCALENDAR");
    downloadTextFile(`${card.name || "shell"}_schedule.ics`, lines.join("\r\n"), "text/calendar");
  }

  function parseVcardAndImport(vcfText) {
    const world = getActiveWorld();
    if (!Array.isArray(world.contacts)) world.contacts = [];
    const cards = String(vcfText || "").split(/BEGIN:VCARD/i).slice(1);
    let count = 0;

    cards.forEach((blk) => {
      const fnMatch = blk.match(/FN[^:]*:([^\r\n]+)/i);
      const noteMatch = blk.match(/NOTE[^:]*:([^\r\n]+)/i);
      const name = fnMatch ? fnMatch[1].trim() : "";
      if (!name) return;
      const cid = `c_vcf_${fnv1aHash(name)}_${count}`;
      if (!world.contacts.some((c) => c.name === name)) {
        world.contacts.push({
          id: cid,
          name,
          relation: noteMatch ? noteMatch[1].trim() : "vCard 导入",
          unread: 0
        });
        count += 1;
      }
    });

    if (count > 0) {
      saveActiveWorld();
      renderChatList();
    }
    return count;
  }

  function exportWorldToVcard() {
    const world = getActiveWorld();
    const card = getActiveCard();
    const blocks = (world.contacts || []).map((c) =>
      ["BEGIN:VCARD", "VERSION:3.0", `FN:${c.name}`, `NOTE:${c.relation || ""}`, "END:VCARD"].join("\r\n")
    );
    downloadTextFile(`${card.name || "shell"}_contacts.vcf`, blocks.join("\r\n"), "text/vcard");
  }

  function downloadTextFile(filename, text, mime) {
    const blob = new Blob([text], { type: `${mime};charset=utf-8` });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  }

  /* -------------------- 13. 导航与页面栈 -------------------- */
  const allPages = Array.from(document.querySelectorAll(".app-page"));
  const btnGlobalBack = document.getElementById("btn-global-back");
  const btnGlobalHome = document.getElementById("btn-global-home");

  function showPage(pageId, pushToStack = true) {
    const target = document.getElementById(pageId);
    if (!target) return;
    allPages.forEach((p) => {
      p.style.display = "none";
      p.classList.remove("is-active");
    });
    target.style.display = "flex";
    target.classList.add("is-active");
    if (pushToStack && state.pageStack[state.pageStack.length - 1] !== pageId) {
      state.pageStack.push(pageId);
    }
    updateFloatingNav();
  }

  function goBack() {
    if (state.pageStack.length <= 1) return;
    state.pageStack.pop();
    showPage(state.pageStack[state.pageStack.length - 1] || "page-home", false);
  }

  function goHome() {
    state.pageStack = ["page-home"];
    showPage("page-home", false);
  }

  function updateFloatingNav() {
    const isHome = state.pageStack.length <= 1 && state.pageStack[0] === "page-home";
    btnGlobalBack.disabled = isHome;
    btnGlobalHome.disabled = isHome;
  }

  btnGlobalBack.addEventListener("click", goBack);
  btnGlobalHome.addEventListener("click", goHome);

  /* -------------------- 14. 全端统一重渲染 -------------------- */
  function renderAllWorldDrivenApps() {
    renderDesktopWorldTheme();
    renderDesktopWidgets();
    renderWeatherWorld();
    renderChatList();
    renderNotes();
    renderMusic();
    renderStudy();
    renderGallery();
    renderCalendar();
    renderFilesApp();
    renderSettings();
  }

  window.addEventListener("cardChanged", () => {
    state.expandedAnnotationParagraphs.clear();
    renderAllWorldDrivenApps();
    const activePage = state.pageStack[state.pageStack.length - 1];
    if (activePage === "page-chat-detail" || activePage === "page-notes-detail") {
      goHome();
    }
  });

  window.addEventListener("online", syncRealityClockAndNetwork);
  window.addEventListener("offline", syncRealityClockAndNetwork);

  /* -------------------- 15. 桌面 20 App 跳转 -------------------- */
  document.getElementById("desktop-grid").addEventListener("click", (e) => {
    const tile = e.target.closest(".app-tile");
    if (!tile) return;
    openApp(tile.getAttribute("data-app"));
  });

  document.body.addEventListener("click", (e) => {
    const jumpBtn = e.target.closest("[data-app-jump]");
    if (jumpBtn) {
      openApp(jumpBtn.getAttribute("data-app-jump"));
      return;
    }
    const phBtn = e.target.closest("[data-placeholder]");
    if (phBtn) openPlaceholder(phBtn.getAttribute("data-placeholder"));
  });

  function openApp(appKey) {
    const genAlias = appKey === "study" ? "reader" : appKey;
    if (["notes", "music", "reader", "chat"].includes(genAlias)) state.currentGenApp = genAlias;

    if (appKey === "settings") renderSettings();
    if (appKey === "chat") renderChatList();
    if (appKey === "notes") renderNotes();
    if (appKey === "music") renderMusic();
    if (appKey === "gallery") renderGallery();
    if (appKey === "calendar") renderCalendar();
    if (appKey === "files") renderFilesApp();
    if (appKey === "weather") renderWeatherWorld();
    if (appKey === "health") renderHealth();
    if (appKey === "study") {
      // 每次打开阅读 APP 时重新折叠，不持久化展开状态
      state.expandedAnnotationParagraphs.clear();
      openActiveBookInReader();
    }
    showPage(`page-${appKey}`, true);
  }

  function openPlaceholder(key) {
    const placeholderCatalog = {
      "group-chat": { header: "建群 / 多人群聊", badge: "GROUP", title: "多人聊天室（扩展入口）", desc: "这里将用于拉起多方对话，支持群公告与成员私聊跳转。", meta: ["支持：多角色同屏发声", "状态：已接入主导航栈"] },
      "voice-room": { header: "语音通话房", badge: "VOICE", title: "夜间低噪语音室", desc: "用于模拟实时语音连线、环境白噪音混音与静音陪伴模式。", meta: ["采样：单声道温暖底噪", "状态：界面入口就绪"] },
      "alt-account": { header: "通讯小号", badge: "ALT-ID", title: "只读小号 · 影子视窗", desc: "切换至匿名或备份小号身份，查看不同的朋友圈权限与未公开草稿。", meta: ["当前账号：Elowen_Main", "备用账号：Shadow_0419"] },
      "chat-profile": { header: "联系人档案", badge: "PROFILE", title: "关系档案与亲密刻度", desc: "展示联系人备注、共同记忆碎片、专属铃声以及隐藏事件。", meta: ["可见度：私密", "状态：随世界书与对话生长"] },
      "chat-file": { header: "发送文件", badge: "FILE", title: "文件传输抽屉", desc: "支持在对话中直接投递备忘录手稿、歌单或加密压缩包。", meta: ["格式：.md / .txt / .mono", "状态：已预留"] },
      "chat-voice": { header: "发送语音", badge: "AUDIO", title: "语音条录制器", desc: "按住录制模拟语音条，附带实时声波纹与自动文字转写。", meta: ["时长上限：60秒", "状态：已预留"] },
      "chat-gallery": { header: "图库选图", badge: "IMAGE", title: "从暗房相册发送影像", desc: "直接选取黑白相册内的胶片色块发送至聊天窗口。", meta: ["来源：本地相册", "状态：已预留"] },
      "chat-gift": { header: "赠送礼物", badge: "GIFT", title: "心意小物橱窗", desc: "可挑选钢笔、旧书、热饮或胶卷等礼物卡片送给联系人。", meta: ["包装：牛皮纸 + 细麻绳", "状态：已预留"] },
      "chat-transfer": { header: "虚拟转账", badge: "PAY", title: "零钱转账面板", desc: "向联系人发出带有附言的虚拟转账卡片，并自动同步至钱包账单。", meta: ["关联账户：ELOWEN BLACK CARD", "状态：已预留"] },
      "forum": { header: "隐秘论坛", badge: "FORUM", title: "城北夜间匿名版", desc: "黑白极简BBS风格社区，浏览都市怪谈、旧物交换与深夜电台点歌帖。", meta: ["在线人数：19", "版规：禁止喧哗"] },
      "virtual-circle": { header: "虚拟朋友圈", badge: "FEED+", title: "时间线深度扩展", desc: "支持筛选分组可见动态、定时发送与夜间心情标签。", meta: ["当前状态：已实现基础点赞"] },
      "takeout": { header: "深夜外卖", badge: "FOOD", title: "24小时热食与热饮外送", desc: "点选盐面包、黑芝麻糊或热乌龙茶，追踪配送骑手在雨夜地图上的移动。", meta: ["配送范围：静安巷方圆 3 公里", "状态：已预留"] },
      "wardrobe": { header: "黑白服饰间", badge: "OUTFIT", title: "衣橱搭配与材质记录", desc: "收录羊绒开衫、风衣、帆布鞋等黑白灰单品，随天气 App 自动建议穿搭。", meta: ["风格：极简 / 宽松 / 纯棉", "状态：已预留"] },
      "virtual-transfer": { header: "虚拟转账", badge: "BANK+", title: "银行卡与收支扩展", desc: "支持向任意角色转账、设置零花钱限额或生成月度极简账单图表。", meta: ["尾号：0419", "状态：已预留"] },
      "secret-diary": { header: "心事簿", badge: "DIARY", title: "仅限本人解锁的心事簿", desc: "比普通备忘录更私密的情绪碎纸机，记录无法发出的句子。", meta: ["加密：四位数字暗锁", "状态：已预留"] },
      "private-vault": { header: "加密暗格", badge: "VAULT", title: "双重加密影像保险箱", desc: "收纳未曾洗出的胶片与带日期批注的私密图文。", meta: ["状态：已预留"] },
      "heart-calendar": { header: "心动日历", badge: "HEART", title: "纪念日与微妙瞬间标记", desc: "记录第一次淋雨、第一次一起听歌以及情绪起伏的细微刻度。", meta: ["状态：已预留"] },
      "listen-together": { header: "一起听歌", badge: "SYNC", title: "双人同步黑胶播放器", desc: "与在线联系人共用同一张黑胶唱片，同步进度条与实时弹幕耳语。", meta: ["状态：已预留"] },
      "date-route": { header: "约会路线", badge: "ROUTE", title: "慢步散步与约会轨迹", desc: "串联旧书店、便利店与天台的夜间散步规划。", meta: ["推荐耗时：45 分钟", "状态：已预留"] },
      "mcp-ext": { header: "MCP 扩展", badge: "MCP", title: "外部工具与模型接口面板", desc: "预留 GitHub / 本地记忆 / 智能硬件联动接口配置说明。", meta: ["协议版本：MCP Ready", "状态：仅做扩展说明"] },
      "co-read": { header: "共读计划", badge: "READ", title: "双人共读笔记与划重点", desc: "与朋友一起读同一本诗集或小说，互相看见对方折角处的批注。", meta: ["状态：已预留"] },
      "smart-home": { header: "智能家居", badge: "HOME", title: "房间灯光与加湿器中控", desc: "一键调节台灯色温、窗帘开合与留声机定时关闭。", meta: ["室内温度：21°C", "状态：已预留"] },
      "farming": { header: "阳台种田", badge: "PLANT", title: "慢生长植物观察日志", desc: "每天浇水、松土、记录叶片发芽长度的纯文字养成小游戏。", meta: ["当前作物：薄荷、迷迭香", "状态：已预留"] },
      "cooking": { header: "深夜做饭", badge: "COOK", title: "一人食或两人份夜宵厨房", desc: "按步骤煮一碗热汤面或烤两片吐司，触发不同的对话气泡。", meta: ["食材库存：鸡蛋、面条、黑芝麻", "状态：已预留"] },
      "story-date": { header: "约会剧情", badge: "STORY", title: "交互式短篇约会章节", desc: "在雨夜便利店或天台开启多分支选项的文字约会。", meta: ["状态：已预留"] },
      "if-branch": { header: "IF 分支", badge: "IF", title: "如果当时没有错过", desc: "探索平行时间线里的不同选择与隐藏结局档案。", meta: ["已解锁分支：0 / 4", "状态：已预留"] },
      "dream-dungeon": { header: "梦境副本", badge: "DREAM", title: "凌晨三点的意识迷宫", desc: "纯黑白文字探索副本，收集散落的记忆碎片解锁特殊称呼。", meta: ["当前精神值：稳定", "状态：已预留"] },
      "peripherals": { header: "外设联动", badge: "IO", title: "外设与桌面硬件联动", desc: "蓝牙机械键盘、电子墨水屏与桌面时钟的同步协议。", meta: ["连接方式：BLE 5.3", "状态：已预留"] }
    };

    const info = placeholderCatalog[key] || {
      header: "功能扩展", badge: "RESERVED", title: "模块待生长",
      desc: "该入口已在 Elowen 小机中预留，后续将接入完整交互。", meta: ["状态：等待扩展"]
    };
    document.getElementById("placeholder-header").textContent = info.header;
    document.getElementById("placeholder-badge").textContent = info.badge;
    document.getElementById("placeholder-title").textContent = info.title;
    document.getElementById("placeholder-desc").textContent = info.desc;
    document.getElementById("placeholder-meta").innerHTML = info.meta
      .map((line) => `<div class="detail-row"><span class="detail-key">信息</span><span class="detail-val">${line}</span></div>`)
      .join("");
    showPage("page-placeholder", true);
  }

  /* -------------------- 16. 统一生成驱动（便签/音乐/阅读/消息） -------------------- */
  function getCrossAppContextHint(targetApp) {
    const prev = state.lastGenApp;
    if (!prev || prev === targetApp) return "";
    const summary = state.recentActivityByApp[prev];
    if (!summary) return "";
    state.crossAppCounter += 1;
    const appNames = { notes: "便签", music: "音乐", reader: "阅读", chat: "消息" };
    return `\n\n<recent_activity from_app="${appNames[prev] || prev}">\n${summary}\n</recent_activity>\n（仅作可选背景，不要每轮都引用。）`;
  }

  function recordAppActivity(appKey, summary) {
    state.recentActivityByApp[appKey] = String(summary || "").slice(0, 140);
    state.lastGenApp = appKey;
  }

  function buildUploadedFileBlock(appKey) {
    const docId = state.uploadedDocIds[appKey];
    if (!docId) return "";
    const doc = mediaLibrary.docs.find((d) => d.id === docId);
    if (!doc) return "";
    return `\n\n<uploaded_file name="${escapeAttr(doc.name)}" app="${appKey}">\n${doc.content}\n</uploaded_file>\n上传文件内容原样保留，请只基于上述文本生成标题、摘要或批注，不要篡改原文，也不要声称直接读取了二进制文件。`;
  }

  function buildUserPromptForApp(appKey, payload) {
    const crossHint = getCrossAppContextHint(appKey);
    if (appKey === "notes") {
      const topic = String((payload && payload.topic) || "").trim();
      const fileBlock = buildUploadedFileBlock("notes");
      if (fileBlock) {
        return `请基于下方上传文件生成一条便签/随记，仅输出 <phone_note title="..." updated_at="...">正文</phone_note>。\n要求：标题与摘要/正文内容必须严格基于上传文本，不得篡改原文。${topic ? `\n补充关注点：${topic}` : ""}${fileBlock}${crossHint}`;
      }
      return `请生成一条新的手机便签/随记，仅输出 <phone_note title="..." updated_at="...">正文</phone_note>。${topic ? `\n主题方向：${topic}` : ""}${crossHint}`;
    }
    if (appKey === "music") {
      const moodHint = String((payload && payload.mood) || "").trim();
      return `请为播放器推荐一首契合当前人格与场景的曲目（禁止伪造真实存在歌曲的版权信息），仅输出：\n<phone_music track="..." artist="..." source="card_recommended">\n  <now_playing_note>角色口吻短评，1句以内</now_playing_note>\n</phone_music>${moodHint ? `\n心境参考：${moodHint}` : ""}${crossHint}`;
    }
    if (appKey === "reader") {
      const paragraphs = (payload && Array.isArray(payload.paragraphs)) ? payload.paragraphs : [];
      return `${buildReaderAnnotationUserPrompt(getActiveCard(), paragraphs)}${crossHint}`;
    }
    if (appKey === "chat") {
      const thread = String((payload && payload.thread) || "Elowen");
      const userMsg = String((payload && payload.userMessage) || "").trim();
      if (userMsg) {
        return `联系人会话「${thread}」刚收到用户的消息：「${userMsg}」。请回复一条消息，不要编造联系人背景，仅输出：\n<phone_message thread="${escapeAttr(thread)}" from="${escapeAttr(thread)}">消息正文</phone_message>${crossHint}`;
      }
      return `请在联系人会话「${thread}」中发来一条简短日常动态，不要编造联系人完整背景，仅输出：\n<phone_message thread="${escapeAttr(thread)}" from="${escapeAttr(thread)}">消息正文</phone_message>${crossHint}`;
    }
    return "";
  }

  async function callUnifiedEngine(appKey, userPrompt, fallbackBuilder) {
    const activeCard = getActiveCard();
    const finalPrompt = buildSystemPrompt(activeCard);
    console.log(`[Elowen][${appKey}] finalPrompt:`, finalPrompt);
    console.log(`[Elowen][${appKey}] userPrompt:`, userPrompt);

    const { endpoint, apiKey, model } = state.llmConfig;
    let rawOutput = "";
    let usedRemote = false;
    if (endpoint && apiKey && model) {
      try {
        const res = await fetch(endpoint, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
          body: JSON.stringify({
            model,
            messages: [{ role: "system", content: finalPrompt }, { role: "user", content: userPrompt }],
            temperature: 0.7
          })
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        rawOutput = data && data.choices && data.choices[0] && data.choices[0].message ? data.choices[0].message.content || "" : "";
        if (rawOutput) usedRemote = true;
      } catch (err) {
        console.warn(`[Elowen][${appKey}] 远程请求失败，回退本地生成:`, err);
      }
    }
    if (!rawOutput) rawOutput = fallbackBuilder(activeCard);
    return { rawOutput, usedRemote };
  }

  function parsePhoneNoteXml(rawText) {
    const match = String(rawText || "").match(/<phone_note\b([^>]*)>([\s\S]*?)<\/phone_note>/i);
    if (!match) return null;
    const attrs = match[1] || "";
    return {
      title: (attrs.match(/title="([^"]*)"/i) || [])[1]?.trim() || "",
      updated: (attrs.match(/updated_at="([^"]*)"/i) || [])[1]?.trim() || "",
      body: (match[2] || "").trim()
    };
  }
  function parsePhoneMusicXml(rawText) {
    const match = String(rawText || "").match(/<phone_music\b([^>]*)>([\s\S]*?)<\/phone_music>/i);
    if (!match) return null;
    const attrs = match[1] || "";
    const inner = match[2] || "";
    return {
      track: (attrs.match(/track="([^"]*)"/i) || [])[1]?.trim() || "",
      artist: (attrs.match(/artist="([^"]*)"/i) || [])[1]?.trim() || "",
      note: (inner.match(/<now_playing_note>([\s\S]*?)<\/now_playing_note>/i) || [])[1]?.trim() || inner.trim()
    };
  }
  function parsePhoneMessageXml(rawText) {
    const match = String(rawText || "").match(/<phone_message\b([^>]*)>([\s\S]*?)<\/phone_message>/i);
    if (!match) return null;
    return { body: (match[2] || "").trim() };
  }

  /* -------------------- 17. 社交聊天 -------------------- */
  function generateFallbackChatMessage(card, threadName, userMsg) {
    if (isShellMode(card)) {
      const neutral = userMsg ? "收到了，我一会儿看一下。" : "下班路过超市，需要带牛奶吗？";
      return `<phone_message thread="${escapeAttr(threadName)}" from="${escapeAttr(threadName)}">${neutral}</phone_message>`;
    }
    const v = extractPersonaVoice(card);
    const reply = userMsg
      ? (v.isRational ? "看到了。先把要点记着，晚点细说。" : `${v.firstSpeech ? v.firstSpeech + " " : ""}刚收到你的消息，先顾好眼前这件吧。`)
      : (v.firstSpeech || "忙完手边那阵再歇，别硬撑。");
    return `<phone_message thread="${escapeAttr(threadName)}" from="${escapeAttr(threadName)}">${reply}</phone_message>`;
  }

  async function requestChatMessageGeneration(userMsg) {
    if (!state.activeChatId || state.generating.chat) return;
    const world = getActiveWorld();
    const contact = (world.contacts || []).find((c) => c.id === state.activeChatId);
    if (!contact) return;

    state.generating.chat = true;
    renderChatComposerMeta();
    const userPrompt = buildUserPromptForApp("chat", { thread: contact.name, userMessage: userMsg });
    const { rawOutput } = await callUnifiedEngine("chat", userPrompt, (activeCard) =>
      generateFallbackChatMessage(activeCard, contact.name, userMsg)
    );
    const parsed = parsePhoneMessageXml(rawOutput);
    const bodyText = (parsed && parsed.body) || rawOutput.trim();
    const hm = realityBridge.now().hm;

    if (!world.messages[contact.id]) world.messages[contact.id] = [];
    world.messages[contact.id].push({ from: "them", type: "text", content: bodyText, time: hm });
    saveActiveWorld();
    recordAppActivity("chat", `${contact.name}: ${bodyText}`);
    state.generating.chat = false;

    if (state.activeChatId === contact.id) {
      renderChatMessages(contact);
      renderChatComposerMeta();
    }
    renderChatList();
  }

  function renderChatList() {
    const listEl = document.getElementById("chat-list");
    if (!listEl) return;
    const headerActions = document.getElementById("chat-header-actions");
    if (headerActions) {
      headerActions.innerHTML = `
        <label class="pill-btn" style="cursor:pointer;">导入vCard
          <input type="file" id="chat-import-vcf" accept=".vcf,text/vcard" style="display:none;" />
        </label>
        <button class="pill-btn" id="chat-export-vcf" type="button">导出</button>
      `;
      document.getElementById("chat-import-vcf").addEventListener("change", (e) => {
        const f = e.target.files && e.target.files[0];
        if (!f) return;
        const r = new FileReader();
        r.onload = (ev) => {
          const n = parseVcardAndImport(ev.target.result);
          showInPhoneToast(`已导入 ${n} 位联系人至当前卡 world`);
        };
        r.readAsText(f, "UTF-8");
      });
      document.getElementById("chat-export-vcf").addEventListener("click", exportWorldToVcard);
    }

    const world = getActiveWorld();
    const contacts = world.contacts || [];
    const threads = world.messages || {};

    listEl.innerHTML = contacts
      .map((c) => {
        const msgs = threads[c.id] || [];
        const lastMsg = msgs[msgs.length - 1];
        const preview = lastMsg ? lastMsg.content : `${c.relation} · 暂无新消息`;
        const time = lastMsg ? lastMsg.time : "静默";
        return `
          <button class="list-card" data-chat-id="${escapeAttr(c.id)}" type="button">
            <span class="avatar-mono">${escapeHtml((c.name || "?").slice(0, 1))}</span>
            <span class="card-main">
              <div class="card-title">${escapeHtml(c.name)} <span style="font-size:11px;color:var(--text-muted);font-weight:400;">· ${escapeHtml(c.relation)}</span></div>
              <div class="card-sub">${escapeHtml(preview)}</div>
            </span>
            <span class="card-meta">
              <div>${escapeHtml(time)}</div>
              ${c.unread > 0 ? `<span class="unread-badge">${c.unread}</span>` : ""}
            </span>
          </button>`;
      })
      .join("");
  }

  document.getElementById("chat-list").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-chat-id]");
    if (btn) openChatDetail(btn.getAttribute("data-chat-id"));
  });

  function renderChatComposerMeta() {
    const toolsBar = document.querySelector("#page-chat-detail .chat-tools");
    if (!toolsBar) return;
    let genBtn = document.getElementById("chat-gen-msg-btn");
    if (!genBtn) {
      genBtn = document.createElement("button");
      genBtn.id = "chat-gen-msg-btn";
      genBtn.className = "tool-tag";
      genBtn.type = "button";
      genBtn.style.borderColor = "var(--border-strong)";
      genBtn.style.color = "var(--text-primary)";
      toolsBar.prepend(genBtn);
      genBtn.addEventListener("click", () => requestChatMessageGeneration(""));
    }
    const card = getActiveCard();
    genBtn.disabled = state.generating.chat;
    genBtn.textContent = state.generating.chat ? "生成中…" : isShellMode(card) ? "生成中性来信" : `生成(${card.name})`;
  }

  function openChatDetail(chatId) {
    const world = getActiveWorld();
    const contact = (world.contacts || []).find((c) => c.id === chatId);
    if (!contact) return;
    if (contact.unread > 0) {
      contact.unread = 0;
      saveActiveWorld();
      renderChatList();
    }
    state.activeChatId = chatId;
    state.currentGenApp = "chat";
    const card = getActiveCard();
    document.getElementById("chat-detail-name").textContent = contact.name;
    document.getElementById("chat-detail-status").textContent = isShellMode(card)
      ? `${contact.relation} · 空壳模式`
      : `${contact.relation} · 存档：${card.name}`;
    renderChatMessages(contact);
    renderChatComposerMeta();
    showPage("page-chat-detail", true);
  }

  function renderChatMessages(contact) {
    const box = document.getElementById("chat-messages");
    const world = getActiveWorld();
    const msgs = (world.messages && world.messages[contact.id]) || [];
    if (msgs.length === 0) {
      box.innerHTML = `<div class="note-gen-hint" style="text-align:center;margin-top:24px;">暂无消息记录，发送消息或点击下方「生成」开始对话。</div>`;
      return;
    }
    box.innerHTML = msgs
      .map((m) => `<div class="msg-row ${m.from === "me" ? "me" : "them"}"><div class="msg-bubble">${escapeHtml(m.content || "")}</div><span class="msg-time">${escapeHtml(m.time || "")}</span></div>`)
      .join("");
    box.scrollTop = box.scrollHeight;
  }

  function sendChatMessage() {
    const input = document.getElementById("chat-input");
    const text = input.value.trim();
    if (!text || !state.activeChatId) return;
    const world = getActiveWorld();
    const contact = (world.contacts || []).find((c) => c.id === state.activeChatId);
    if (!contact) return;

    const hm = realityBridge.now().hm;
    if (!world.messages[contact.id]) world.messages[contact.id] = [];
    world.messages[contact.id].push({ from: "me", type: "text", content: text, time: hm });
    saveActiveWorld();
    input.value = "";
    renderChatMessages(contact);
    renderChatList();
    requestChatMessageGeneration(text);
  }
  document.getElementById("chat-send-btn").addEventListener("click", sendChatMessage);
  document.getElementById("chat-input").addEventListener("keydown", (e) => {
    if (e.key === "Enter") sendChatMessage();
  });

  /* -------------------- 18. 备忘录 -------------------- */
  function extractSummaryBulletsFromText(rawText) {
    return String(rawText || "")
      .split(/\n+|(?<=[。！？.!?])\s*/)
      .map((s) => s.replace(/^#+\s*/, "").trim())
      .filter((s) => s.length >= 4)
      .slice(0, 3);
  }

  function ingestTextDocToMediaLibrary(file, appKey, onDone) {
    if (!file) return;
    const reader = new FileReader();
    reader.onload = function (ev) {
      const raw = typeof ev.target.result === "string" ? ev.target.result : "";
      const content = raw.slice(0, MAX_UPLOAD_CHARS);
      const docId = `media_doc_${fnv1aHash(file.name + content.slice(0, 64))}`;
      const existing = mediaLibrary.docs.find((d) => d.id === docId);
      const docObj = existing || {
        id: docId,
        name: file.name,
        size: `${Math.max(1, Math.round(raw.length / 1024))} KB`,
        uploadedAt: realityBridge.now().hm,
        content
      };
      if (!existing) {
        mediaLibrary.docs.unshift(docObj);
        saveMediaLibrary();
      }
      state.uploadedDocIds[appKey] = docObj.id;
      if (typeof onDone === "function") onDone(docObj, raw.length > MAX_UPLOAD_CHARS);
    };
    reader.readAsText(file, "UTF-8");
  }

  function generateFallbackNote(card, topicHint) {
    const hm = realityBridge.now().hm;
    const updatedLabel = `今天 ${hm}`;
    const topic = String(topicHint || "").trim();
    const docId = state.uploadedDocIds.notes;
    const doc = docId ? mediaLibrary.docs.find((d) => d.id === docId) : null;

    if (doc) {
      const bullets = extractSummaryBulletsFromText(doc.content);
      const baseName = doc.name.replace(/\.(txt|md)$/i, "");
      const keyLine = bullets[0] || doc.content.slice(0, 60).trim();
      const restLines = bullets.slice(1).join("\n");
      if (isShellMode(card)) {
        const title = topic ? `${baseName} · ${topic}` : `${baseName} · 摘要`;
        return `<phone_note title="${escapeAttr(title)}" updated_at="${updatedLabel}">\n来源文件：${doc.name}\n\n摘要：\n- ${keyLine}${restLines ? `\n- ${bullets.slice(1).join("\n- ")}` : ""}\n</phone_note>`;
      }
      const v = extractPersonaVoice(card);
      const title = v.isRational ? `${baseName}｜要点梳理` : `${baseName} · 随手摘录`;
      return `<phone_note title="${escapeAttr(title)}" updated_at="${updatedLabel}">\n${v.isRational ? `翻完《${doc.name}》，先拎出这处：` : `刚把《${doc.name}》过了一遍：`}\n\n「${keyLine}」\n\n${v.firstSpeech || ""}\n</phone_note>`;
    }

    if (isShellMode(card)) {
      return `<phone_note title="${escapeAttr(topic || "日常待办")}" updated_at="${updatedLabel}">\n买牛奶\n周四把报告发出去\n</phone_note>`;
    }

    const v = extractPersonaVoice(card);
    const lines = [v.scenario ? truncateField(v.scenario, 120) : "把手边几件零碎的事先记下来。"];
    if (v.location) lines.push(`待在${v.location}，光线还算安静。`);
    if (v.firstSpeech) lines.push(v.firstSpeech);
    return `<phone_note title="${escapeAttr(topic || `${v.name} · 随记`)}" updated_at="${updatedLabel}">\n${lines.join("\n\n")}\n</phone_note>`;
  }

  async function requestGeneratedNote(topicHint) {
    if (state.generating.notes) return;
    state.generating.notes = true;
    state.statusHints.notes = "正在生成随记…";
    renderNotes();

    const userPrompt = buildUserPromptForApp("notes", { topic: topicHint });
    const { rawOutput, usedRemote } = await callUnifiedEngine("notes", userPrompt, (activeCard) =>
      generateFallbackNote(activeCard, topicHint)
    );

    const parsed = parsePhoneNoteXml(rawOutput);
    const noteTitle = (parsed && parsed.title) || (String(topicHint || "").trim() || "新随记");
    const noteUpdated = (parsed && parsed.updated) || `今天 ${realityBridge.now().hm}`;
    const noteBody = (parsed && parsed.body) || rawOutput.trim();
    const preview = noteBody.replace(/\s+/g, " ").slice(0, 38) + (noteBody.length > 38 ? "……" : "");

    const world = getActiveWorld();
    if (!Array.isArray(world.notes)) world.notes = [];
    world.notes.unshift({
      id: `n-${Date.now()}`,
      title: noteTitle,
      updated: noteUpdated,
      preview,
      body: noteBody,
      docRefId: state.uploadedDocIds.notes || null
    });
    saveActiveWorld();
    recordAppActivity("notes", `${noteTitle}：${preview}`);
    state.generating.notes = false;
    state.statusHints.notes = usedRemote ? "已由模型生成并写入当前卡 world" : "已本地生成并写入当前卡 world";
    renderNotes();
    renderDesktopWidgets();
  }

  function renderNotes() {
    const pageNotes = document.getElementById("page-notes");
    if (!pageNotes) return;
    const scrollEl = pageNotes.querySelector(".app-scroll");
    if (!scrollEl) return;

    const card = getActiveCard();
    const world = getActiveWorld();
    const notesList = world.notes || [];
    const shell = isShellMode(card);
    const doc = state.uploadedDocIds.notes ? mediaLibrary.docs.find((d) => d.id === state.uploadedDocIds.notes) : null;

    scrollEl.innerHTML = `
      <div class="note-gen-bar">
        <div class="note-gen-top">
          <span class="gen-status-pill ${shell ? "is-shell" : ""}">${escapeHtml(shell ? "空壳模式" : `当前世界：${card.name}`)}</span>
          <span class="note-gen-hint">存档 ${notesList.length} 条</span>
        </div>
        <div class="note-gen-row">
          <input type="text" id="note-topic-input" placeholder="可选主题（如：深夜失眠 / 复习进度）" />
          <button class="send-btn" id="note-generate-btn" type="button" ${state.generating.notes ? "disabled" : ""}>
            ${state.generating.notes ? "生成中" : "生成随记"}
          </button>
        </div>
        <div class="upload-strip">
          <label class="upload-label-btn" for="note-file-input">上传 .txt / .md（存入媒体库）
            <input class="upload-file-input" id="note-file-input" type="file" accept=".txt,.md,text/plain,text/markdown" />
          </label>
          ${doc ? `<button class="pill-btn" id="note-clear-upload-btn" type="button">解除引用 (${escapeHtml(doc.name)})</button>` : `<span class="note-gen-hint">切卡不丢文件</span>`}
        </div>
        <div class="note-gen-hint">${escapeHtml(state.statusHints.notes || "文本文件存入设备 mediaLibrary，随记写回当前卡 world.notes。")}</div>
      </div>
      ${doc ? `<div class="uploaded-file-card"><div class="uploaded-file-head"><span>引用媒体库文件：${escapeHtml(doc.name)}</span><span>${doc.content.length} 字符</span></div><div class="uploaded-file-preview">${escapeHtml(doc.content)}</div></div>` : ""}
      <div class="list-group" id="notes-list"></div>
    `;

    const listEl = document.getElementById("notes-list");
    listEl.innerHTML = notesList
      .map(
        (n) => `
      <button class="list-card" data-note-id="${escapeAttr(n.id)}" type="button">
        <span class="card-main">
          <div class="card-title">${escapeHtml(n.title)}</div>
          <div class="card-sub">${escapeHtml(n.preview || "")}</div>
        </span>
        <span class="card-meta">${escapeHtml(n.updated || "")}</span>
      </button>`
      )
      .join("");

    document.getElementById("note-generate-btn").addEventListener("click", () => {
      requestGeneratedNote(document.getElementById("note-topic-input").value);
    });
    document.getElementById("note-topic-input").addEventListener("keydown", (e) => {
      if (e.key === "Enter") requestGeneratedNote(e.target.value);
    });
    document.getElementById("note-file-input").addEventListener("change", (e) => {
      const f = e.target.files && e.target.files[0];
      ingestTextDocToMediaLibrary(f, "notes", (d) => {
        if (d) state.statusHints.notes = `已将 ${d.name} 存入设备 mediaLibrary 并建立引用。`;
        renderNotes();
      });
    });
    const clearBtn = document.getElementById("note-clear-upload-btn");
    if (clearBtn) {
      clearBtn.addEventListener("click", () => {
        state.uploadedDocIds.notes = null;
        renderNotes();
      });
    }
    listEl.addEventListener("click", (e) => {
      const btn = e.target.closest("[data-note-id]");
      if (!btn) return;
      const note = notesList.find((n) => n.id === btn.getAttribute("data-note-id"));
      if (!note) return;
      const refDoc = note.docRefId ? mediaLibrary.docs.find((d) => d.id === note.docRefId) : null;
      document.getElementById("notes-detail-title").textContent = note.title;
      document.getElementById("notes-detail-body").innerHTML = `
        <div style="font-size:11px;color:var(--text-muted);margin-bottom:10px;">最后更新：${escapeHtml(note.updated || "")}</div>
        <div class="note-article" style="margin-bottom:12px;">${escapeHtml(note.body || "")}</div>
        ${refDoc ? `<div class="section-title">关联媒体库原文（${escapeHtml(refDoc.name)}）</div><div class="uploaded-file-card"><div class="uploaded-file-preview">${escapeHtml(refDoc.content)}</div></div>` : ""}`;
      showPage("page-notes-detail", true);
    });
  }

  /* -------------------- 19. 音乐 App -------------------- */
  function generateFallbackMusic(card, moodHint) {
    if (isShellMode(card)) {
      return `<phone_music track="White Noise Loop" artist="Ambient Archive" source="card_recommended">\n  <now_playing_note>干净的白噪音底噪。</now_playing_note>\n</phone_music>`;
    }
    const v = extractPersonaVoice(card);
    const track = moodHint ? `${moodHint} · Tape` : (v.isInsomnia ? "02:40 Ceiling Fan" : "After Midnight Loop");
    return `<phone_music track="${escapeAttr(track)}" artist="${escapeAttr(v.name)} · Tape" source="card_recommended">\n  <now_playing_note>${v.firstSpeech || "节奏平稳，正合此刻。"}</now_playing_note>\n</phone_music>`;
  }

  async function requestGeneratedMusic(moodHint) {
    if (state.generating.music) return;
    state.generating.music = true;
    renderMusic();

    const userPrompt = buildUserPromptForApp("music", { mood: moodHint });
    const { rawOutput } = await callUnifiedEngine("music", userPrompt, (activeCard) =>
      generateFallbackMusic(activeCard, moodHint)
    );
    const parsed = parsePhoneMusicXml(rawOutput);
    const title = (parsed && parsed.track) || "Untitled Loop";
    const artist = (parsed && parsed.artist) || "Card Recommended";
    const noteText = (parsed && parsed.note) || rawOutput.trim();

    const mediaId = `media_m_${fnv1aHash(title + "|" + artist + Date.now())}`;
    mediaLibrary.tracks.unshift({ id: mediaId, title, artist, duration: "04:08", source: "card_recommended" });
    saveMediaLibrary();

    const world = getActiveWorld();
    if (!Array.isArray(world.playlist)) world.playlist = [];
    world.playlist.unshift({ mediaId, note: noteText });
    saveActiveWorld();

    state.activeTrackIndex = 0;
    state.musicPlaying = true;
    recordAppActivity("music", `播放《${title}》—— ${noteText}`);
    state.generating.music = false;
    state.statusHints.music = "曲目已写入设备 mediaLibrary，歌单引用已保存至当前卡 world";
    renderMusic();
    renderDesktopWidgets();
  }

  function renderMusic() {
    const world = getActiveWorld();
    const card = getActiveCard();
    const playlist = world.playlist || [];
    if (state.activeTrackIndex >= playlist.length) state.activeTrackIndex = 0;

    const resolved = playlist.map((item) => {
      const m = mediaLibrary.tracks.find((t) => t.id === item.mediaId) || { title: "未知曲目", artist: "Mono", duration: "04:00" };
      return { ...m, note: item.note || "" };
    });

    const cur = resolved[state.activeTrackIndex] || { title: "暂无曲目", artist: "Mono", duration: "00:00", note: "" };
    document.getElementById("music-now-title").textContent = cur.title;
    document.getElementById("music-now-artist").textContent = cur.artist;
    document.getElementById("vinyl-disc").classList.toggle("spinning", state.musicPlaying);

    document.getElementById("music-list").innerHTML = resolved
      .map(
        (t, idx) => `
      <button class="list-card" data-track-idx="${idx}" type="button" style="${idx === state.activeTrackIndex ? "border-color:var(--mono-white);" : ""}">
        <span class="card-main">
          <div class="card-title">${escapeHtml(t.title)}</div>
          <div class="card-sub">${escapeHtml(t.artist)}</div>
        </span>
        <span class="card-meta">${idx === state.activeTrackIndex && state.musicPlaying ? "播放中" : escapeHtml(t.duration)}</span>
      </button>`
      )
      .join("");

    const scrollEl = document.querySelector("#page-music .app-scroll");
    if (!scrollEl) return;
    let noteBox = document.getElementById("music-now-playing-note-box");
    if (!noteBox) {
      const playerCard = scrollEl.querySelector(".vinyl-player");
      if (playerCard) {
        noteBox = document.createElement("div");
        noteBox.id = "music-now-playing-note-box";
        noteBox.className = "now-playing-note-box";
        playerCard.appendChild(noteBox);
      }
    }
    if (noteBox) {
      noteBox.innerHTML = `<div class="now-playing-note-tag">NOW PLAYING NOTE</div><div>${escapeHtml(cur.note || "当前世界歌单播放中。")}</div>`;
    }

    let genBar = document.getElementById("music-gen-bar");
    if (!genBar) {
      genBar = document.createElement("div");
      genBar.id = "music-gen-bar";
      genBar.className = "note-gen-bar";
      genBar.style.marginTop = "12px";
      scrollEl.insertBefore(genBar, scrollEl.querySelector(".section-title"));
    }
    const shell = isShellMode(card);
    genBar.innerHTML = `
      <div class="note-gen-top">
        <span class="gen-status-pill ${shell ? "is-shell" : ""}">${escapeHtml(shell ? "空壳模式" : `当前世界：${card.name}`)}</span>
        <span class="note-gen-hint">歌单引用 ${resolved.length} 首</span>
      </div>
      <div class="note-gen-row">
        <input type="text" id="music-mood-input" placeholder="可选心境（如：睡前 / 雨声 / 专注）" />
        <button class="send-btn" id="music-recommend-btn" type="button" ${state.generating.music ? "disabled" : ""}>
          ${state.generating.music ? "推荐中" : "角色推荐"}
        </button>
      </div>
      <div class="note-gen-hint">${escapeHtml(state.statusHints.music || "曲目元数据存设备 mediaLibrary，歌单顺序与短评存当前卡 world。")}</div>
    `;
    document.getElementById("music-recommend-btn").addEventListener("click", () => {
      requestGeneratedMusic(document.getElementById("music-mood-input").value);
    });
    document.getElementById("music-mood-input").addEventListener("keydown", (e) => {
      if (e.key === "Enter") requestGeneratedMusic(e.target.value);
    });
  }

  document.getElementById("music-toggle-btn").addEventListener("click", () => {
    state.musicPlaying = !state.musicPlaying;
    renderMusic();
    renderDesktopWidgets();
  });
  document.getElementById("music-list").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-track-idx]");
    if (!btn) return;
    state.activeTrackIndex = Number(btn.getAttribute("data-track-idx"));
    state.musicPlaying = true;
    renderMusic();
    renderDesktopWidgets();
  });

  /* -------------------- 20. 学习 / 阅读 App（基于角色卡人格的折叠式批注） -------------------- */
  function getCurrentReaderDoc() {
    const world = getActiveWorld();
    const readerState = world.reader || {};
    const docId = state.uploadedDocIds.reader || readerState.docRefId;
    return mediaLibrary.docs.find((d) => d.id === docId) || mediaLibrary.docs[0] || null;
  }

  async function openActiveBookInReader(forceRegenerate = false) {
    const card = getActiveCard();
    const world = getActiveWorld();
    const doc = getCurrentReaderDoc();
    if (!doc) {
      renderStudy();
      return;
    }

    if (!world.reader || typeof world.reader !== "object") {
      world.reader = { docRefId: doc.id, progress: "0%", annotationsByDoc: {} };
    }
    if (!world.reader.annotationsByDoc || typeof world.reader.annotationsByDoc !== "object") {
      world.reader.annotationsByDoc = {};
    }
    world.reader.docRefId = doc.id;

    // 空壳模式下不生成批注，阅读器保持纯文本
    if (isShellMode(card)) {
      state.statusHints.reader = "空壳模式：阅读器保持纯文本，不生成角色批注。";
      renderStudy();
      return;
    }

    const existing = world.reader.annotationsByDoc[doc.id];
    if (!forceRegenerate && Array.isArray(existing) && existing.length > 0) {
      state.statusHints.reader = `已加载「${card.name}」的 ${existing.length} 条批注（默认折叠，点 ✏️ 展开）。`;
      renderStudy();
      return;
    }

    if (state.generating.reader) return;
    state.generating.reader = true;
    state.statusHints.reader = `正在以「${card.name}」视角生成本章批注…`;
    renderStudy();

    const paragraphs = splitDocIntoParagraphs(doc.content);
    const userPrompt = buildUserPromptForApp("reader", { paragraphs });
    const { rawOutput, usedRemote } = await callUnifiedEngine("reader", userPrompt, (activeCard) =>
      JSON.stringify(generateFallbackParagraphAnnotations(activeCard, paragraphs))
    );

    let parsedArray = null;
    try {
      const jsonMatch = String(rawOutput || "").match(/\[[\s\S]*\]/);
      if (jsonMatch) {
        parsedArray = JSON.parse(jsonMatch[0]);
      }
    } catch (err) {
      console.warn("[Elowen][ReaderAnnotation] 模型返回非合法 JSON，回退本地批注生成:", err);
    }

    let validAnnotations = validateAndSampleAnnotations(parsedArray, paragraphs);
    if (validAnnotations.length === 0) {
      validAnnotations = validateAndSampleAnnotations(
        generateFallbackParagraphAnnotations(card, paragraphs),
        paragraphs
      );
    }

    world.reader.annotationsByDoc[doc.id] = validAnnotations;
    saveActiveWorld();

    if (validAnnotations.length > 0) {
      recordAppActivity("reader", `批注《${doc.name}》：${validAnnotations[0].comment}`);
    }
    state.generating.reader = false;
    state.statusHints.reader = usedRemote
      ? `已生成 ${validAnnotations.length} 条批注（点段落末尾 ✏️ 展开）`
      : `已生成 ${validAnnotations.length} 条角色批注（默认折叠，点 ✏️ 展开）`;
    renderStudy();
  }

  function renderParagraphWithHighlights(paragraphText, annotationsForParagraph) {
    if (!annotationsForParagraph || annotationsForParagraph.length === 0) {
      return escapeHtml(paragraphText);
    }

    // 收集该段内所有逐字匹配到的非重叠区间 [start, end]
    const ranges = [];
    annotationsForParagraph.forEach((ann) => {
      const idx = paragraphText.indexOf(ann.quote);
      if (idx === -1) return;
      const end = idx + ann.quote.length;
      const overlaps = ranges.some((r) => !(end <= r.start || idx >= r.end));
      if (!overlaps) {
        ranges.push({ start: idx, end });
      }
    });

    if (ranges.length === 0) {
      return escapeHtml(paragraphText);
    }

    ranges.sort((a, b) => a.start - b.start);
    let html = "";
    let cursor = 0;
    ranges.forEach((r) => {
      if (r.start > cursor) {
        html += escapeHtml(paragraphText.slice(cursor, r.start));
      }
      html += `<span class="annotated-text">${escapeHtml(paragraphText.slice(r.start, r.end))}</span>`;
      cursor = r.end;
    });
    if (cursor < paragraphText.length) {
      html += escapeHtml(paragraphText.slice(cursor));
    }
    return html;
  }

  function renderStudy() {
    const studyBody = document.getElementById("study-body");
    if (!studyBody) return;
    const prevScrollTop = studyBody.scrollTop;

    const card = getActiveCard();
    const world = getActiveWorld();
    const shell = isShellMode(card);
    const doc = getCurrentReaderDoc();
    const paragraphs = doc ? splitDocIntoParagraphs(doc.content) : [];
    const docAnnotations = (!shell && doc && world.reader && world.reader.annotationsByDoc && world.reader.annotationsByDoc[doc.id]) || [];

    // 按 paragraph_index 分组
    const annsByPara = new Map();
    if (!shell) {
      docAnnotations.forEach((ann) => {
        if (!annsByPara.has(ann.paragraph_index)) {
          annsByPara.set(ann.paragraph_index, []);
        }
        annsByPara.get(ann.paragraph_index).push(ann);
      });
    }

    studyBody.innerHTML = `
      <div class="note-gen-bar">
        <div class="note-gen-top">
          <span class="gen-status-pill ${shell ? "is-shell" : ""}">${escapeHtml(shell ? "空壳模式（纯文本）" : `批注视角：${card.name}`)}</span>
          <button class="pill-btn" id="reader-regen-btn" type="button" ${shell || state.generating.reader ? "disabled" : ""}>
            ${state.generating.reader ? "生成中…" : "重生成批注"}
          </button>
        </div>
        <div class="upload-strip" style="padding-top:0;border-top:none;">
          <label class="upload-label-btn" for="reader-file-input">上传书籍 .txt / .md
            <input class="upload-file-input" id="reader-file-input" type="file" accept=".txt,.md,text/plain,text/markdown" />
          </label>
          <span class="note-gen-hint">${shell ? "挂载角色后生成批注" : `本篇批注 ${docAnnotations.length} 条`}</span>
        </div>
        <div class="note-gen-hint">${escapeHtml(state.statusHints.reader || (shell ? "空壳模式下阅读器保持纯文本。" : "带虚线原文支持点击段末 ✏️ 展开/收起批注。"))}</div>
      </div>

      <div class="reader-books-strip" id="reader-books-strip">
        ${mediaLibrary.docs
          .map(
            (d) => `
          <button class="reader-book-chip ${doc && d.id === doc.id ? "is-active" : ""}" data-book-id="${escapeAttr(d.id)}" type="button">
            ${escapeHtml(d.name)}
          </button>`
          )
          .join("")}
      </div>

      ${
        doc
          ? `<div class="reader-paper">
              <div class="reader-paper-head">
                <strong>${escapeHtml(doc.name)}</strong>
                <span>${paragraphs.length} 段</span>
              </div>
              ${paragraphs
                .map((p) => {
                  const pAnns = annsByPara.get(p.index) || [];
                  const hasAnn = !shell && pAnns.length > 0;
                  const isExpanded = hasAnn && state.expandedAnnotationParagraphs.has(p.index);
                  const paraInnerHtml = hasAnn
                    ? `${renderParagraphWithHighlights(p.text, pAnns)}<button class="annotation-toggle" data-toggle-p="${p.index}" type="button" aria-expanded="${isExpanded ? "true" : "false"}" title="展开/收起批注">✏️</button>`
                    : escapeHtml(p.text);

                  const drawerHtml = isExpanded
                    ? `<div class="annotation-drawer">
                        ${pAnns
                          .map(
                            (a) => `
                          <div class="annotation-item">
                            <div class="annotation-quote-ref">「${escapeHtml(a.quote)}」</div>
                            <div class="annotation-comment">${escapeHtml(a.comment)}</div>
                          </div>`
                          )
                          .join("")}
                      </div>`
                    : "";

                  return `
                    <div class="reader-paragraph-block" data-p-index="${p.index}">
                      <p class="reader-paragraph-text">${paraInnerHtml}</p>
                      ${drawerHtml}
                    </div>`;
                })
                .join("")}
            </div>`
          : `<div class="detail-panel">暂无可读文档，请上传 .txt 或 .md 文件。</div>`
      }
    `;

    studyBody.scrollTop = prevScrollTop;

    document.getElementById("reader-regen-btn").addEventListener("click", () => {
      state.expandedAnnotationParagraphs.clear();
      openActiveBookInReader(true);
    });

    document.getElementById("reader-file-input").addEventListener("change", (e) => {
      const f = e.target.files && e.target.files[0];
      if (!f) return;
      ingestTextDocToMediaLibrary(f, "reader", (d) => {
        if (d) {
          world.reader.docRefId = d.id;
          saveActiveWorld();
          state.expandedAnnotationParagraphs.clear();
          openActiveBookInReader(false);
        }
      });
    });

    document.getElementById("reader-books-strip").addEventListener("click", (e) => {
      const chip = e.target.closest("[data-book-id]");
      if (!chip) return;
      const nextDocId = chip.getAttribute("data-book-id");
      state.uploadedDocIds.reader = nextDocId;
      world.reader.docRefId = nextDocId;
      saveActiveWorld();
      state.expandedAnnotationParagraphs.clear();
      openActiveBookInReader(false);
    });

    studyBody.querySelectorAll(".annotation-toggle").forEach((btn) => {
      btn.addEventListener("click", () => {
        const pIdx = Number(btn.getAttribute("data-toggle-p"));
        if (state.expandedAnnotationParagraphs.has(pIdx)) {
          state.expandedAnnotationParagraphs.delete(pIdx);
        } else {
          state.expandedAnnotationParagraphs.add(pIdx);
        }
        renderStudy();
      });
    });
  }

  /* -------------------- 21. 相册 App -------------------- */
  function renderGallery() {
    const headerActions = document.getElementById("gallery-header-actions");
    if (headerActions) {
      headerActions.innerHTML = `
        <label class="pill-btn" style="cursor:pointer;">+ 照片
          <input type="file" id="gallery-upload-photo" accept="image/*" style="display:none;" />
        </label>
      `;
      document.getElementById("gallery-upload-photo").addEventListener("change", (e) => {
        const f = e.target.files && e.target.files[0];
        if (!f) return;
        const pid = `media_p_${Date.now()}`;
        mediaLibrary.photos.unshift({
          id: pid,
          code: `UP_${String(mediaLibrary.photos.length + 1).padStart(3, "0")}`,
          title: f.name.replace(/\.[^.]+$/, ""),
          encrypted: false,
          gradient: "linear-gradient(135deg, #3f3f46 0%, #09090b 100%)",
          date: realityBridge.now().hm,
          device: "用户上传元数据",
          baseDesc: `文件 ${f.name}（${Math.max(1, Math.round(f.size / 1024))} KB），跨角色卡共享保留。`
        });
        saveMediaLibrary();
        renderGallery();
        renderDesktopWidgets();
      });
    }

    const world = getActiveWorld();
    const anns = world.photoAnnotations || {};
    const gridEl = document.getElementById("gallery-grid");
    gridEl.innerHTML = mediaLibrary.photos
      .map((p) => {
        const hasAnn = !!(anns[p.id] && anns[p.id].note);
        return `
          <button class="photo-tile ${p.encrypted ? "encrypted" : ""}" data-photo-id="${escapeAttr(p.id)}" style="background:${p.gradient};" type="button">
            <span class="photo-code">${escapeHtml(p.code)}${hasAnn ? " · 批" : ""}</span>
            <span class="card-sub" style="font-size:10px;">${escapeHtml(p.title)}</span>
          </button>`;
      })
      .join("");
  }

  document.getElementById("gallery-grid").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-photo-id]");
    if (!btn) return;
    const pid = btn.getAttribute("data-photo-id");
    const photo = mediaLibrary.photos.find((p) => p.id === pid);
    if (!photo) return;

    const world = getActiveWorld();
    const card = getActiveCard();
    const ann = (world.photoAnnotations && world.photoAnnotations[pid]) || {};
    const body = document.getElementById("gallery-detail-body");

    body.innerHTML = `
      <div class="photo-preview-box" style="background:${photo.gradient};">
        <span>${escapeHtml(photo.code)} · ${escapeHtml(photo.title)}</span>
      </div>
      <div class="detail-panel" style="margin-bottom:12px;">
        <div class="detail-row"><span class="detail-key">时间</span><span class="detail-val">${escapeHtml(photo.date)}</span></div>
        <div class="detail-row"><span class="detail-key">设备媒体库</span><span class="detail-val">${escapeHtml(photo.device)}</span></div>
        <div class="detail-row"><span class="detail-key">基础描述</span><span class="detail-val">${escapeHtml(photo.baseDesc)}</span></div>
      </div>
      <div class="note-gen-bar">
        <div class="note-gen-top">
          <span class="widget-card-title">${isShellMode(card) ? "空壳批注（不带人格）" : `${card.name} 的相册批注（存当前卡 world）`}</span>
        </div>
        <div class="note-gen-row">
          <input type="text" id="photo-ann-input" value="${escapeAttr(ann.note || "")}" placeholder="为此照片写一句当前世界的批注…" />
          <button class="send-btn" id="photo-ann-save" type="button">保存</button>
        </div>
      </div>
      ${photo.encrypted && ann.secretNote ? `<div class="note-article">${escapeHtml(ann.secretNote)}</div>` : ""}
    `;

    document.getElementById("photo-ann-save").addEventListener("click", () => {
      if (!world.photoAnnotations) world.photoAnnotations = {};
      world.photoAnnotations[pid] = {
        ...(world.photoAnnotations[pid] || {}),
        note: document.getElementById("photo-ann-input").value.trim()
      };
      saveActiveWorld();
      renderGallery();
      renderDesktopWidgets();
      showInPhoneToast("已保存该照片在当前世界中的批注痕迹");
    });

    showPage("page-gallery-detail", true);
  });

  /* -------------------- 22. 日历与文件 App -------------------- */
  function renderCalendar() {
    const headerActions = document.getElementById("calendar-header-actions");
    if (headerActions) {
      headerActions.innerHTML = `
        <label class="pill-btn" style="cursor:pointer;">导入.ics
          <input type="file" id="cal-import-ics" accept=".ics,text/calendar" style="display:none;" />
        </label>
        <button class="pill-btn" id="cal-export-ics" type="button">导出</button>
      `;
      document.getElementById("cal-import-ics").addEventListener("change", (e) => {
        const f = e.target.files && e.target.files[0];
        if (!f) return;
        const r = new FileReader();
        r.onload = (ev) => {
          const n = parseIcsAndImport(ev.target.result);
          showInPhoneToast(`已导入 ${n} 条 .ics 日程到当前卡 world`);
        };
        r.readAsText(f, "UTF-8");
      });
      document.getElementById("cal-export-ics").addEventListener("click", exportWorldToIcs);
    }

    const now = realityBridge.now();
    const monthBar = document.getElementById("calendar-month-bar");
    if (monthBar) {
      monthBar.textContent = `${now.year}年 ${now.month}月${now.day}日 · ${now.weekday}（REALITY）`;
    }

    const world = getActiveWorld();
    const scheduleList = world.schedule || [];
    const listEl = document.getElementById("calendar-list");
    listEl.innerHTML = `
      <button class="pill-btn primary-mono" id="cal-open-editor-btn" type="button" style="width:100%;padding:9px;margin-bottom:8px;">+ 增改当前世界日程</button>
      ${scheduleList
        .map(
          (s) => `
        <div class="cal-day-card">
          <span class="cal-day-num">${escapeHtml((s.date || now.isoDate).slice(-2))}</span>
          <span class="card-main">
            <div class="card-title">${escapeHtml(s.time)} · ${escapeHtml(s.title)}</div>
            <div class="card-sub">${escapeHtml(s.date || now.isoDate)} ${s.note ? `· ${escapeHtml(s.note)}` : ""}</div>
          </span>
        </div>`
        )
        .join("")}
    `;
    document.getElementById("cal-open-editor-btn").addEventListener("click", openScheduleModal);
  }

  function renderFilesApp() {
    const box = document.getElementById("files-list");
    if (!box) return;
    box.innerHTML = mediaLibrary.docs
      .map(
        (d) => `
      <div class="detail-panel">
        <div class="moment-head">
          <span class="moment-author">${escapeHtml(d.name)}</span>
          <span class="moment-time">${escapeHtml(d.size)} · ${escapeHtml(d.uploadedAt)}</span>
        </div>
        <div style="font-size:12px;color:var(--text-secondary);line-height:1.5;">${escapeHtml(truncateField(d.content, 110))}</div>
      </div>`
      )
      .join("");
  }

  /* -------------------- 23. CHAR / 设置页（唯一世界切换入口） -------------------- */
  let settingsFeedback = "";
  let draftCardOverride = null;

  function renderPngReportHtml() {
    const rep = state.lastPngParseReport;
    if (!rep) return "";
    if (!rep.ok) {
      return `<div class="png-parse-report is-error"><strong>解析失败</strong><span>${escapeHtml(rep.error)}</span></div>`;
    }
    const c = rep.card;
    return `
      <div class="png-parse-report">
        <strong>解析成功（${escapeHtml(rep.sourceChunk)}）· 角色名：${escapeHtml(c.name || "（空）")}</strong>
        <span>字数：traits ${c.traits.length} · scenario ${c.scenario.length} · speech ${c.speech_examples.length} · location ${c.location.length}</span>
      </div>`;
  }

  function renderSavedCardsListHtml() {
    const ids = Object.keys(globalState.cards);
    const activeId = globalState.activeCardId;
    return `
      <div class="char-card-list">
        <div class="char-archive-item ${!activeId ? "is-current" : ""}">
          <span class="char-swatch" style="background:#71717a;"></span>
          <span class="char-archive-meta">
            <strong>空壳模式（默认中性存档）</strong>
            <span>不绑定人格 · 界面正常可用</span>
          </span>
          <button class="pill-btn ${!activeId ? "primary-mono" : ""}" data-switch-card-id="" type="button">${!activeId ? "当前" : "切入"}</button>
        </div>
        ${ids
          .map((cid) => {
            const entry = globalState.cards[cid];
            const isCurr = cid === activeId;
            const cColor = (entry.world && entry.world.theme && entry.world.theme.color) || "#e4e4e7";
            const notesCount = (entry.world && entry.world.notes && entry.world.notes.length) || 0;
            const schCount = (entry.world && entry.world.schedule && entry.world.schedule.length) || 0;
            return `
              <div class="char-archive-item ${isCurr ? "is-current" : ""}">
                <span class="char-swatch" style="background:${escapeAttr(cColor)};"></span>
                <span class="char-archive-meta">
                  <strong>${escapeHtml(entry.card.name)}</strong>
                  <span>便签 ${notesCount} · 日程 ${schCount} · 小组件 ${(entry.world.layout || []).length}</span>
                </span>
                <div class="gen-btn-group">
                  <button class="pill-btn ${isCurr ? "primary-mono" : ""}" data-switch-card-id="${escapeAttr(cid)}" type="button">${isCurr ? "当前" : "切换"}</button>
                  <button class="pill-btn" data-delete-card-id="${escapeAttr(cid)}" type="button">删</button>
                </div>
              </div>`;
          })
          .join("")}
      </div>`;
  }

  function renderSettings() {
    const body = document.getElementById("settings-body");
    if (!body) return;
    const p = draftCardOverride || getActiveCard();
    const world = getActiveWorld();
    const shell = !globalState.activeCardId;
    const statusLabel = shell ? "空壳模式（中性世界）" : `当前世界：${getActiveCard().name}`;

    body.innerHTML = `
      <div class="section-title">CHAR · 唯一世界切换入口</div>
      <div class="persona-panel" id="char-switcher-panel">
        <div class="persona-status-bar">
          <span class="gen-status-pill ${shell ? "is-shell" : ""}">${escapeHtml(statusLabel)}</span>
          <span class="note-gen-hint">已存 ${Object.keys(globalState.cards).length} 张卡 · 媒体库共享</span>
        </div>
        ${renderSavedCardsListHtml()}
      </div>

      <div class="section-title">导入 PNG / 新建或切换角色卡</div>
      <div class="persona-panel" id="persona-mount-panel">
        <div class="persona-status-bar">
          <span class="note-gen-hint">切换后恢复或新建该卡 world 存档</span>
          <button class="pill-btn" id="persona-preview-prompt-btn" type="button">打印 Prompt</button>
        </div>
        <div class="upload-strip" style="padding-top:0;border-top:none;">
          <label class="upload-label-btn" for="persona-png-input">上传角色卡 PNG
            <input class="upload-file-input" id="persona-png-input" type="file" accept=".png,image/png" />
          </label>
          <span class="note-gen-hint">支持 SillyTavern chara / ccv3</span>
        </div>
        ${renderPngReportHtml()}
        <div class="persona-field">
          <label for="persona-name">角色名 name <span class="req-mark">*必填</span></label>
          <input class="persona-input" id="persona-name" type="text" placeholder="留空即进入空壳模式，例如：周屿" value="${escapeAttr(p.name)}" />
        </div>
        <div class="persona-field">
          <label for="persona-traits">性格关键词 traits</label>
          <textarea class="persona-textarea" id="persona-traits" placeholder="例如：克制、记仇、口硬心软">${escapeHtml(p.traits)}</textarea>
        </div>
        <div class="persona-field">
          <label for="persona-scenario">当前场景 scenario</label>
          <input class="persona-input" id="persona-scenario" type="text" placeholder="例如：深夜失眠、备考冲刺、雨夜独居" value="${escapeAttr(p.scenario)}" />
        </div>
        <div class="persona-field">
          <label for="persona-speech">说话风格示例 speech_examples</label>
          <textarea class="persona-textarea" id="persona-speech" placeholder="例如：别吵，先把热水喝了。">${escapeHtml(p.speech_examples)}</textarea>
        </div>
        <div class="persona-field">
          <label for="persona-location">世界/地点 location</label>
          <input class="persona-input" id="persona-location" type="text" placeholder="例如：城北静安巷 302 室" value="${escapeAttr(p.location)}" />
        </div>
        <div class="persona-actions">
          <button class="pill-btn" id="persona-clear-btn" type="button">切回空壳</button>
          <button class="pill-btn primary-mono" id="persona-save-btn" type="button" ${state.generating.worldInit ? "disabled" : ""}>
            ${state.generating.worldInit ? "初始化世界中…" : "切换并进入该世界"}
          </button>
        </div>
        <div class="persona-feedback" id="persona-feedback">${escapeHtml(settingsFeedback)}</div>
      </div>

      <div class="section-title">当前世界主题 & 设备桥接</div>
      <div class="detail-panel" style="margin-bottom:12px;">
        <div class="detail-row"><span class="detail-key">主题色 / 圆角</span><span class="detail-val">${escapeHtml((world.theme && world.theme.color) || "")} · ${(world.theme && world.theme.radius) || 16}px</span></div>
        <div class="detail-row"><span class="detail-key">字体倾向</span><span class="detail-val">${escapeHtml((world.theme && world.theme.font) || "sans")}</span></div>
        <div class="detail-row"><span class="detail-key">设备媒体库</span><span class="detail-val">照片 ${mediaLibrary.photos.length} · 曲目 ${mediaLibrary.tracks.length} · 文档 ${mediaLibrary.docs.length}</span></div>
        <div class="detail-row"><span class="detail-key">现实网络 / 电量</span><span class="detail-val">${realityBridge.online().label} · ${state.realityBattery ? `${state.realityBattery.level}% (reality)` : "不支持 Battery API (已隐藏)"}</span></div>
      </div>

      <div class="section-title">模型接口（可选，留空走本地规则）</div>
      <div class="persona-panel" id="llm-config-panel">
        <div class="persona-field">
          <label for="llm-endpoint">Chat Completions Endpoint</label>
          <input class="persona-input" id="llm-endpoint" type="text" placeholder="https://api.openai.com/v1/chat/completions" value="${escapeAttr(state.llmConfig.endpoint)}" />
        </div>
        <div class="persona-field">
          <label for="llm-model">Model</label>
          <input class="persona-input" id="llm-model" type="text" placeholder="gpt-4o-mini" value="${escapeAttr(state.llmConfig.model)}" />
        </div>
        <div class="persona-field">
          <label for="llm-apikey">API Key</label>
          <input class="persona-input" id="llm-apikey" type="password" placeholder="sk-..." value="${escapeAttr(state.llmConfig.apiKey)}" />
        </div>
        <div class="persona-actions">
          <span class="note-gen-hint">仅保存在浏览器 localStorage</span>
          <button class="pill-btn" id="llm-save-btn" type="button">保存接口</button>
        </div>
      </div>
    `;

    document.getElementById("char-switcher-panel").addEventListener("click", async (e) => {
      const switchBtn = e.target.closest("[data-switch-card-id]");
      if (switchBtn) {
        const targetId = switchBtn.getAttribute("data-switch-card-id");
        draftCardOverride = null;
        await selectExistingCardById(targetId || null);
        settingsFeedback = targetId ? `已恢复「${getActiveCard().name}」独立存档。` : "已切回空壳模式。";
        renderSettings();
        return;
      }
      const delBtn = e.target.closest("[data-delete-card-id]");
      if (delBtn) {
        const delId = delBtn.getAttribute("data-delete-card-id");
        const wasActive = delId === globalState.activeCardId;
        removeCardArchive(delId);
        if (wasActive) window.dispatchEvent(new CustomEvent("cardChanged", { detail: null }));
        settingsFeedback = `已删除存档 ${delId}（mediaLibrary 文件保留）。`;
        renderSettings();
      }
    });

    document.getElementById("persona-png-input").addEventListener("change", async (e) => {
      const file = e.target.files && e.target.files[0];
      if (!file) return;
      const result = await parseCharacterCard(file);
      state.lastPngParseReport = result;
      if (result.ok) {
        draftCardOverride = result.card;
        state.generating.worldInit = true;
        renderSettings();
        const switchRes = await switchToCharacterCard(result.card);
        state.generating.worldInit = false;
        draftCardOverride = null;
        settingsFeedback = switchRes.reusedArchive
          ? `已载入 PNG 并恢复「${getActiveCard().name}」既有存档。`
          : `已载入 PNG 并初始化「${getActiveCard().name}」世界与小组件布局。`;
      } else {
        settingsFeedback = result.error;
      }
      renderSettings();
    });

    document.getElementById("persona-save-btn").addEventListener("click", async () => {
      const nextCard = {
        name: document.getElementById("persona-name").value,
        traits: document.getElementById("persona-traits").value,
        scenario: document.getElementById("persona-scenario").value,
        speech_examples: document.getElementById("persona-speech").value,
        location: document.getElementById("persona-location").value
      };
      draftCardOverride = nextCard;
      state.generating.worldInit = true;
      renderSettings();
      const switchRes = await switchToCharacterCard(nextCard);
      state.generating.worldInit = false;
      draftCardOverride = null;
      settingsFeedback = !switchRes.cardId
        ? "角色名为空，已切回空壳模式。"
        : switchRes.reusedArchive
          ? `已切换至「${getActiveCard().name}」既有存档。`
          : `已新建「${getActiveCard().name}」世界与小组件布局。`;
      renderSettings();
    });

    document.getElementById("persona-clear-btn").addEventListener("click", async () => {
      draftCardOverride = null;
      state.lastPngParseReport = null;
      await switchToCharacterCard(getDefaultPersona());
      settingsFeedback = "已切回空壳模式。";
      renderSettings();
    });

    document.getElementById("persona-preview-prompt-btn").addEventListener("click", () => {
      const draftCard = {
        name: document.getElementById("persona-name").value,
        traits: document.getElementById("persona-traits").value,
        scenario: document.getElementById("persona-scenario").value,
        speech_examples: document.getElementById("persona-speech").value,
        location: document.getElementById("persona-location").value
      };
      const finalPrompt = buildSystemPrompt(draftCard);
      console.log(finalPrompt);
      document.getElementById("persona-feedback").textContent = finalPrompt.includes("{{")
        ? "警告：检测到未替换占位符！"
        : "已打印 buildSystemPrompt 至控制台（无 {{ }} 残留）。";
    });

    document.getElementById("llm-save-btn").addEventListener("click", () => {
      state.llmConfig = saveLlmConfig({
        endpoint: document.getElementById("llm-endpoint").value,
        model: document.getElementById("llm-model").value,
        apiKey: document.getElementById("llm-apikey").value
      });
      document.getElementById("persona-feedback").textContent = "已保存模型接口配置。";
    });
  }

  /* -------------------- 24. 其余静态应用保留 -------------------- */
  const momentsData = [
    {
      id: "m1", author: "Elowen", time: "25分钟前",
      text: "十月底的风开始变沉。把阳台上枯掉的薄荷剪掉一半，留下的根须或许还能熬过今年冬天。",
      photoLabel: "MONO_ARCHIVE // 阳台陶盆与灰白晨雾", likes: 12, liked: false,
      comments: [{ user: "林墨", text: "剪完之后记得少浇点水，这两天湿度够高。" }]
    }
  ];
  const shopOrders = [
    { id: "ORD-20261024-01", item: "无漂白棉麻床单 · 炭灰四件套", store: "素白织造局", amount: "¥ 468.00", status: "已签收", time: "2026-10-24 16:20", address: "北城区静安巷 14 号 302 室", note: "附赠雪松木防潮块。" },
    { id: "ORD-20261022-08", item: "Ilford HP5 Plus 400 黑白胶卷 × 3", store: "银盐胶片仓", amount: "¥ 195.00", status: "运输中", time: "2026-10-22 21:05", address: "北城区静安巷 14 号 302 室", note: "避光包装。" }
  ];
  const bankRecords = [
    { id: "TX-9041", title: "收到转账 · 林墨", category: "好友往来", amount: "+ ¥ 200.00", time: "2026-10-24 23:05", balanceAfter: "¥ 14,820.50", channel: "Elowen 零钱通", remark: "热饮和面包" },
    { id: "TX-9038", title: "素白织造局 · 订单消费", category: "居家织物", amount: "- ¥ 468.00", time: "2026-10-24 16:20", balanceAfter: "¥ 14,620.50", channel: "黑卡 · 0419", remark: "棉麻床单" }
  ];
  const phoneRecentsData = [{ name: "林墨", number: "138-0419-0712", type: "呼入 · 02分18秒", time: "21:05" }];
  const smsData = [{ sender: "Elowen 系统", time: "今天 08:00", text: "设备媒体库运行正常，现实时间与网络状态已接入。" }];
  const mapPlacesData = [{ name: "旧书店 · 折页阁", dist: "420m · 步行 6 分钟", desc: "木门推开有轻微铃声。" }];
  const alarmsData = [{ id: "a1", time: "07:30", label: "清晨起风 · 轻微震动", enabled: true }];
  const cameraFilters = [
    { name: "高对比黑白胶片", bg: "radial-gradient(circle at 50% 45%, #27272a 0%, #09090b 80%)" },
    { name: "银盐低颗粒浅灰", bg: "linear-gradient(160deg, #3f3f46 0%, #18181b 75%)" }
  ];
  const homeTasksData = [{ id: "t1", title: "给阳台薄荷更换干燥粗砂土", done: false }];

  function renderMoments() {
    document.getElementById("moments-list").innerHTML = momentsData
      .map((m) => `
      <article class="moment-card">
        <div class="moment-head"><span class="moment-author">${m.author}</span><span class="moment-time">${m.time}</span></div>
        <p class="moment-text">${escapeHtml(m.text)}</p>
        <div class="moment-photo-stub">${escapeHtml(m.photoLabel)}</div>
        <div class="moment-actions"><button class="pill-btn ${m.liked ? "primary-mono" : ""}" data-like-id="${m.id}" type="button">${m.liked ? "已赞" : "赞"} · ${m.likes}</button></div>
      </article>`).join("");
  }
  function renderShop() {
    document.getElementById("shop-list").innerHTML = shopOrders
      .map((o) => `<button class="list-card" data-order-id="${o.id}" type="button"><span class="card-main"><div class="card-title">${escapeHtml(o.item)}</div><div class="card-sub">${escapeHtml(o.store)} · ${escapeHtml(o.status)}</div></span><span class="card-meta">${escapeHtml(o.amount)}</span></button>`).join("");
  }
  document.getElementById("shop-list").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-order-id]");
    if (!btn) return;
    const o = shopOrders.find((item) => item.id === btn.getAttribute("data-order-id"));
    if (!o) return;
    document.getElementById("shop-detail-body").innerHTML = `<div class="detail-panel"><div class="detail-row"><span class="detail-key">订单号</span><span class="detail-val">${o.id}</span></div><div class="detail-row"><span class="detail-key">商品</span><span class="detail-val">${escapeHtml(o.item)}</span></div><div class="detail-row"><span class="detail-key">金额</span><span class="detail-val">${o.amount}</span></div></div>`;
    showPage("page-shop-detail", true);
  });
  function renderBank() {
    document.getElementById("bank-list").innerHTML = bankRecords
      .map((tx) => `<button class="list-card" data-tx-id="${tx.id}" type="button"><span class="card-main"><div class="card-title">${escapeHtml(tx.title)}</div><div class="card-sub">${tx.category} · ${tx.time}</div></span><span class="card-meta">${tx.amount}</span></button>`).join("");
  }
  document.getElementById("bank-list").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-tx-id]");
    if (!btn) return;
    const tx = bankRecords.find((item) => item.id === btn.getAttribute("data-tx-id"));
    if (!tx) return;
    document.getElementById("bank-detail-body").innerHTML = `<div class="detail-panel"><div class="detail-row"><span class="detail-key">流水号</span><span class="detail-val">${tx.id}</span></div><div class="detail-row"><span class="detail-key">金额</span><span class="detail-val">${tx.amount}</span></div><div class="detail-row"><span class="detail-key">备注</span><span class="detail-val">${escapeHtml(tx.remark)}</span></div></div>`;
    showPage("page-bank-detail", true);
  });
  document.getElementById("phone-recents").innerHTML = phoneRecentsData
    .map((r) => `<button class="list-card" type="button"><span class="card-main"><div class="card-title">${r.name}</div><div class="card-sub">${r.number} · ${r.type}</div></span><span class="card-meta">${r.time}</span></button>`).join("");
  document.getElementById("sms-list").innerHTML = smsData
    .map((s) => `<div class="detail-panel"><div class="moment-head"><span class="moment-author">${s.sender}</span><span class="moment-time">${s.time}</span></div><div style="font-size:13px;color:var(--text-secondary);">${escapeHtml(s.text)}</div></div>`).join("");
  document.getElementById("map-places").innerHTML = mapPlacesData
    .map((p) => `<div class="detail-panel"><div class="moment-head"><span class="moment-author">${p.name}</span><span class="moment-time">${p.dist}</span></div><div style="font-size:12px;color:var(--text-secondary);">${p.desc}</div></div>`).join("");
  function renderAlarms() {
    document.getElementById("clock-alarms").innerHTML = alarmsData
      .map((a) => `<button class="list-card" data-alarm-id="${a.id}" type="button"><span class="card-main"><div class="card-title">${a.time}</div><div class="card-sub">${a.label}</div></span><span class="toggle-switch ${a.enabled ? "on" : ""}"></span></button>`).join("");
  }
  document.getElementById("camera-filter-btn").addEventListener("click", () => {
    state.cameraFilterIndex = (state.cameraFilterIndex + 1) % cameraFilters.length;
    const f = cameraFilters[state.cameraFilterIndex];
    document.getElementById("camera-filter-label").textContent = `滤镜：${f.name}`;
    document.getElementById("camera-viewfinder").style.background = f.bg;
  });
  document.getElementById("camera-shutter-btn").addEventListener("click", () => {
    const f = cameraFilters[state.cameraFilterIndex];
    const code = `IMG_${String(mediaLibrary.photos.length + 420)}`;
    mediaLibrary.photos.unshift({
      id: `media_cam_${Date.now()}`, code, title: `相机拍摄 · ${f.name}`,
      encrypted: false, gradient: f.bg, date: realityBridge.now().hm,
      device: "Elowen Mono 35mm", baseDesc: "已存入设备级 mediaLibrary，切卡不丢失。"
    });
    saveMediaLibrary();
    renderGallery();
    renderDesktopWidgets();
    document.getElementById("camera-filter-label").textContent = `已保存 ${code} 至设备媒体库`;
  });
  function renderHealth() {
    document.getElementById("health-body").innerHTML = `<div class="detail-panel"><div class="detail-row"><span class="detail-key">静息心率</span><span class="detail-val">62 bpm · 平缓</span></div><div class="detail-row"><span class="detail-key">昨晚睡眠</span><span class="detail-val">6小时 48分</span></div></div>`;
  }
  function renderHomeTasks() {
    document.getElementById("homeapp-tasks").innerHTML = homeTasksData
      .map((t) => `<button class="list-card" type="button"><span class="card-main"><div class="card-title">${t.title}</div></span><span class="card-meta">${t.done ? "已完成" : "待完成"}</span></button>`).join("");
  }
  function renderGames() {
    document.getElementById("games-list").innerHTML = `<button class="list-card" data-placeholder="if-branch" type="button"><span class="card-main"><div class="card-title">五子棋 · 对弈棋盘</div><div class="card-sub">预留黑白棋局扩展入口</div></span><span class="card-meta">扩展</span></button>`;
  }

  /* -------------------- 25. 工具函数与启动 -------------------- */
  function escapeHtml(str) {
    return String(str).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  }
  function escapeAttr(str) {
    return escapeHtml(str).replace(/'/g, "&#39;");
  }

  window.ElowenEngine = {
    globalState,
    mediaLibrary,
    widgetRegistry,
    realityBridge,
    getActiveCard,
    getActiveWorld,
    switchToCharacterCard,
    selectExistingCardById,
    parseCharacterCard,
    buildSystemPrompt,
    buildUserPromptForApp,
    splitDocIntoParagraphs
  };

  setupDesktopInteractions();
  syncRealityClockAndNetwork();
  setInterval(syncRealityClockAndNetwork, 1000);
  initRealityHardwareAndWeather();

  renderMoments();
  renderShop();
  renderBank();
  renderAlarms();
  renderHomeTasks();
  renderGames();
  renderAllWorldDrivenApps();
  updateFloatingNav();
})();
