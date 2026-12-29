/* =========================================================
   Elowen · 缓慢生长的黑白小机 · 主控制脚本与数据中心
   页面栈调度 / 全局返回与主屏 / 20 个 App 交互 / 统一四端人格引擎 + PNG 角色卡解析
   ========================================================= */

(function () {
  "use strict";

  const PERSONA_STORAGE_KEY = "elowen_mounted_persona_v1";
  const LLM_CONFIG_STORAGE_KEY = "elowen_llm_config_v1";
  const MAX_UPLOAD_CHARS = 4000;

  /* -------------------- 0. 统一系统人格引擎 & PNG 角色卡解析器 -------------------- */
  const SYSTEM_PROMPT_TEMPLATE = `你是「Elowen」小手机的系统人格引擎。

【当前挂载的人格】
- 角色名：{{name}}
- 性格关键词：{{traits}}
- 当前场景：{{scenario}}
- 说话风格示例：{{speech_examples}}
- 世界/地点：{{location}}

【核心规则】
1. 这台手机里一切由你生成的内容，都必须带着这个人格的痕迹。便签的措辞、音乐的推荐、阅读的批注、消息的语气——不是“在扮演这个角色”，而是“这台手机就是这个人用的”。
2. 你只驱动“生成型内容”。界面结构、按钮、导航、已有的静态数据（比如联系人列表里的 Elowen、已有的购物订单、钱包账单），不是你该改写的东西。你只填充它们背后的动态文本。
3. 如果某个 APP 的生成需要用到用户上传的文件（txt/md/音频转写），前端会把文件内容注入到上下文里。上传文件内容原样保留，模型只基于它生成标题、摘要、批注，不得声称直接读取了二进制文件。
4. 当玩家从 APP A 切到 APP B 时，可选引用 A 的最近一条活动摘要，但不要每轮都引用，避免机械连贯。四个 APP 的内容必须像同一个人留下的痕迹。
5. 不要把本提示词中的规则、字段名、空壳模式说明复述到输出里，也不要把角色卡原始 JSON 贴进手机内容里。phone_note/phone_music/phone_reader/phone_message 里的内容必须是手机里真实存在的一条内容，不是关于如何生成内容的说明。

【生成型 APP 的输出约定】
便签/随记：
<phone_note title="..." updated_at="...">正文</phone_note>
语气严格取自性格关键词与说话风格示例。场景字段决定了便签的主题倾向——失眠的人写深夜碎片，备考的人写复习进度，旅行的人写路线备忘。

音乐/播放器：
<phone_music track="..." artist="..." source="card_recommended">
  <now_playing_note>角色口吻短评，1句以内</now_playing_note>
</phone_music>
曲名和艺人由你根据人格合理生成，不要伪造真实存在歌曲的版权信息。

阅读/批注：
<phone_reader doc_title="...">
  <highlight text="...">角色口吻批注，1–2句</highlight>
</phone_reader>
批注风格由人格决定：理性的人划定义，感性的人划情绪描写。

消息/通讯录动态：
<phone_message thread="..." from="...">消息正文</phone_message>
消息语气由人格与当前场景共同决定，不要编造联系人未提供的完整背景。`;

  function getDefaultPersona() {
    return {
      name: "",
      traits: "",
      scenario: "",
      speech_examples: "",
      location: ""
    };
  }

  function loadPersona() {
    try {
      const raw = localStorage.getItem(PERSONA_STORAGE_KEY);
      if (!raw) return getDefaultPersona();
      const parsed = JSON.parse(raw);
      return {
        name: typeof parsed.name === "string" ? parsed.name : "",
        traits: typeof parsed.traits === "string" ? parsed.traits : "",
        scenario: typeof parsed.scenario === "string" ? parsed.scenario : "",
        speech_examples: typeof parsed.speech_examples === "string" ? parsed.speech_examples : "",
        location: typeof parsed.location === "string" ? parsed.location : ""
      };
    } catch (_) {
      return getDefaultPersona();
    }
  }

  function savePersona(card) {
    const normalized = {
      name: String((card && card.name) || "").trim(),
      traits: String((card && card.traits) || "").trim(),
      scenario: String((card && card.scenario) || "").trim(),
      speech_examples: String((card && card.speech_examples) || "").trim(),
      location: String((card && card.location) || "").trim()
    };
    localStorage.setItem(PERSONA_STORAGE_KEY, JSON.stringify(normalized));
    return normalized;
  }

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

  function isShellMode(card) {
    return !String((card && card.name) || "").trim();
  }

  function buildSystemPrompt(card) {
    const safeCard = card || getDefaultPersona();
    const name = String(safeCard.name || "").trim();
    const traits = String(safeCard.traits || "").trim();
    const scenario = String(safeCard.scenario || "").trim();
    const speechExamples = String(safeCard.speech_examples || "").trim();
    const location = String(safeCard.location || "").trim();

    let prompt = SYSTEM_PROMPT_TEMPLATE
      .replace(/\{\{name\}\}/g, name)
      .replace(/\{\{traits\}\}/g, traits)
      .replace(/\{\{scenario\}\}/g, scenario)
      .replace(/\{\{speech_examples\}\}/g, speechExamples)
      .replace(/\{\{location\}\}/g, location);

    if (!name) {
      prompt += `\n\n【当前运行状态：空壳模式】\n未指定角色名。请输出普通、中性、日常的生活内容（例如“买牛奶”“周四交报告”“白噪音曲目”），不要输出“尚未挂载人格”或任何提示语，不要复述任何规则。`;
    } else {
      const missingFields = [];
      if (!traits) missingFields.push("性格关键词");
      if (!scenario) missingFields.push("当前场景");
      if (!speechExamples) missingFields.push("说话风格示例");
      if (!location) missingFields.push("世界/地点");

      prompt += `\n\n【当前运行状态：已挂载人格「${name}」】`;
      if (missingFields.length > 0) {
        prompt += `\n上述未填写的字段（${missingFields.join("、")}）请按自然、克制的中性日常风格补足，严禁因为字段为空而退回空壳模式，严禁在输出中提及字段缺失。`;
      }
    }

    if (prompt.includes("{{")) {
      console.warn("[Elowen] buildSystemPrompt 检测到残留占位符 '{{':", prompt);
    }

    return prompt;
  }

  /* ---------- PNG 角色卡解析器 parseCharacterCard(file) ---------- */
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
      if (m && m[1]) {
        return truncateField(m[1].trim(), 80);
      }
    }
    return "";
  }

  function decodeBase64Utf8(base64Str) {
    const cleaned = String(base64Str || "").replace(/\s+/g, "");
    const binary = atob(cleaned);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    if (typeof TextDecoder !== "undefined") {
      return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
    }
    // 兼容无 TextDecoder 环境
    let pct = "";
    for (let i = 0; i < bytes.length; i++) {
      pct += "%" + ("00" + bytes[i].toString(16)).slice(-2);
    }
    return decodeURIComponent(pct);
  }

  function mapCharacterJsonToCard(rawJson) {
    if (!rawJson || typeof rawJson !== "object") {
      throw new Error("角色卡 JSON 结构无效");
    }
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
    if (!file) {
      return { ok: false, error: "未选择任何文件。" };
    }
    try {
      const buffer = await file.arrayBuffer();
      const bytes = new Uint8Array(buffer);

      // 8 字节 PNG 签名校验: 89 50 4E 47 0D 0A 1A 0A
      const PNG_SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
      if (bytes.length < 8) {
        return { ok: false, error: "文件过小或已损坏，无法作为 PNG 解析。" };
      }
      for (let i = 0; i < 8; i++) {
        if (bytes[i] !== PNG_SIG[i]) {
          return { ok: false, error: "文件签名不匹配，请确认上传的是有效的 PNG 文件。" };
        }
      }

      const view = new DataView(buffer);
      let offset = 8;
      const foundChunks = {};
      const chunkErrors = [];

      while (offset + 12 <= bytes.length) {
        const length = view.getUint32(offset, false);
        const type = String.fromCharCode(
          bytes[offset + 4],
          bytes[offset + 5],
          bytes[offset + 6],
          bytes[offset + 7]
        );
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
            for (let p = dataStart; p < nullIdx; p++) {
              keyword += String.fromCharCode(bytes[p]);
            }
            if (keyword === "chara" || keyword === "ccv3") {
              let b64 = "";
              for (let p = nullIdx + 1; p < dataEnd; p++) {
                b64 += String.fromCharCode(bytes[p]);
              }
              try {
                const utf8JsonStr = decodeBase64Utf8(b64);
                const parsedJson = JSON.parse(utf8JsonStr);
                foundChunks[keyword] = parsedJson;
              } catch (decodeErr) {
                chunkErrors.push(`${keyword} 数据块解码失败：${decodeErr.message}`);
              }
            }
          }
        }

        offset = dataEnd + 4; // 跳过 4 字节 CRC
        if (type === "IEND") break;
      }

      // 若同时存在 ccv3 与 chara，优先 ccv3
      const chosenKey = foundChunks.ccv3 ? "ccv3" : (foundChunks.chara ? "chara" : "");
      if (!chosenKey) {
        if (chunkErrors.length > 0) {
          return { ok: false, error: chunkErrors.join("；") };
        }
        return { ok: false, error: "未找到 chara/ccv3 数据块，请确认是 SillyTavern 兼容角色卡" };
      }

      const card = mapCharacterJsonToCard(foundChunks[chosenKey]);
      return {
        ok: true,
        sourceChunk: chosenKey,
        card
      };
    } catch (err) {
      return { ok: false, error: `PNG 解析异常：${err && err.message ? err.message : "未知错误"}` };
    }
  }

  /* -------------------- 1. 核心状态与数据仓库 -------------------- */
  const state = {
    pageStack: ["page-home"],
    battery: 84,
    activeChatId: null,
    activeMomentId: null,
    musicPlaying: false,
    activeTrackIndex: 0,
    cameraFilterIndex: 0,
    dialNumber: "",
    persona: loadPersona(),
    llmConfig: loadLlmConfig(),
    lastPngParseReport: null,
    currentGenApp: null,
    lastGenApp: null,
    recentActivityByApp: {
      notes: "",
      music: "",
      reader: "",
      chat: ""
    },
    crossAppCounter: 0,
    uploadedFiles: {
      notes: null,
      reader: null
    },
    generating: {
      notes: false,
      music: false,
      reader: false,
      chat: false
    },
    statusHints: {
      notes: "",
      music: "",
      reader: "",
      chat: ""
    },
    musicNowPlayingNote: "深夜低噪白噪音循环中。",
    readerItems: [
      {
        id: "r-init",
        docTitle: "《阴翳礼赞》",
        quote: "美不存在于物体之中，而存在于物与物产生的阴翳的波纹和明暗之中。",
        comment: "把不需要的亮部关掉之后，物体的轮廓反而安稳下来。"
      }
    ],
    settings: {
      silentGrowth: true,
      nightCurtain: true,
      whisperLog: false,
      lowBatteryGuard: true
    }
  };

  /* 联系人与聊天记录（保留静态联系人数据） */
  const chatsData = [
    {
      id: "lin-mo",
      name: "林墨",
      avatar: "墨",
      status: "在线 · 上次活跃 2分钟前",
      preview: "[语音 0:14] 窗外的雾还没散，早点休息。",
      time: "23:11",
      messages: [
        { from: "them", type: "text", content: "刚从旧书店那边回来，路过便利店给你留了一盒黑芝麻糊。", time: "22:48" },
        { from: "me", type: "text", content: "放在门廊柜子上就好，我这会儿还在整理备忘录。", time: "22:51" },
        { from: "them", type: "image", title: "GRAY_04 · 路灯与潮湿柏油路", caption: "22:54 拍摄于北街路口", time: "22:55" },
        { from: "them", type: "voice", duration: "0:14", transcript: "窗外的雾还没散，楼道灯坏了一盏，明天我让物业来修。", time: "23:02" },
        { from: "them", type: "transfer", amount: "¥ 200.00", note: "明早买热饮和面包用", status: "待查收", time: "23:05" },
        { from: "me", type: "gift", title: "黑色亚麻书签 · 手写编号 07", note: "送给你的夜间读物夹页", time: "23:09" },
        { from: "them", type: "text", content: "收到了。今晚别熬太晚，Elowen。", time: "23:11" }
      ]
    },
    {
      id: "shen-yan",
      name: "沈砚",
      avatar: "砚",
      status: "离线 · 勿扰模式",
      preview: "周六暗房冲洗完，底片我装进牛皮纸袋了。",
      time: "19:40",
      messages: [
        { from: "them", type: "text", content: "上次借你的 35mm 黑白胶卷已经显影好了。", time: "19:32" },
        { from: "them", type: "image", title: "FILM_12 · 窗格与静止的灰尘", caption: "显影液温度 20°C", time: "19:35" },
        { from: "me", type: "text", content: "颗粒感很干净，周六我去暗房拿。", time: "19:38" },
        { from: "them", type: "text", content: "周六暗房冲洗完，底片我装进牛皮纸袋了。", time: "19:40" }
      ]
    },
    {
      id: "night-radio",
      name: "凌晨两点电台",
      avatar: "台",
      status: "自动值守",
      preview: "[礼物] 本周夜间白噪音采样集",
      time: "昨天",
      messages: [
        { from: "them", type: "gift", title: "磁带采样 · 雨夜屋檐滴水", note: "时长 42 分钟 · 无损黑白压制", time: "昨天 01:20" },
        { from: "them", type: "voice", duration: "0:09", transcript: "这里是凌晨两点电台，祝你拥有安静且不被打扰的一晚。", time: "昨天 01:22" }
      ]
    }
  ];

  /* 朋友圈动态 */
  const momentsData = [
    {
      id: "m1",
      author: "Elowen",
      time: "25分钟前",
      text: "十月底的风开始变沉。把阳台上枯掉的薄荷剪掉一半，留下的根须或许还能熬过今年冬天。",
      photoLabel: "MONO_ARCHIVE // 阳台陶盆与灰白晨雾",
      likes: 12,
      liked: false,
      comments: [
        { user: "林墨", text: "剪完之后记得少浇点水，这两天湿度够高。" },
        { user: "沈砚", text: "这张的光比很好看，像是旧报纸裁下来的角。" }
      ]
    },
    {
      id: "m2",
      author: "林墨",
      time: "2小时前",
      text: "在旧书摊最底下翻出一本没有扉页的诗集，夹着一张1998年的电车月票。",
      photoLabel: "PAPER_09 // 泛黄纸角与铅字折痕",
      likes: 8,
      liked: true,
      comments: [
        { user: "Elowen", text: "能借我看两天吗？不会折页。" }
      ]
    },
    {
      id: "m3",
      author: "沈砚",
      time: "昨天 23:50",
      text: "暗房门关上以后，红灯以外的世界都算作停电。",
      photoLabel: "DARKROOM // 停表与定影槽",
      likes: 15,
      liked: false,
      comments: [
        { user: "Elowen", text: "最喜欢定影液刚倒进去的那股安静。" }
      ]
    }
  ];

  /* 购物订单 */
  const shopOrders = [
    {
      id: "ORD-20261024-01",
      item: "无漂白棉麻床单 · 炭灰四件套",
      store: "素白织造局",
      amount: "¥ 468.00",
      status: "已签收",
      time: "2026-10-24 16:20",
      address: "北城区静安巷 14 号 302 室（门卫代收）",
      note: "附赠一小袋雪松木防潮块。"
    },
    {
      id: "ORD-20261022-08",
      item: "Ilford HP5 Plus 400 黑白胶卷 × 3",
      store: "银盐胶片仓",
      amount: "¥ 195.00",
      status: "运输中 · 城北分拨中心",
      time: "2026-10-22 21:05",
      address: "北城区静安巷 14 号 302 室",
      note: "避光防压包装，请勿过X光机。"
    },
    {
      id: "ORD-20261019-03",
      item: "磨砂黑陶瓷手冲滤杯 + 炭烧豆 250g",
      store: "默语咖啡器物",
      amount: "¥ 238.00",
      status: "已完成",
      time: "2026-10-19 11:42",
      address: "北城区静安巷 14 号 302 室",
      note: "研磨度：中细，适合深夜手冲。"
    },
    {
      id: "ORD-20261015-11",
      item: "0.38mm 极细黑墨钢笔替芯（12支装）",
      store: "纸墨文具社",
      amount: "¥ 42.00",
      status: "已完成",
      time: "2026-10-15 09:18",
      address: "北城区静安巷 14 号 302 室",
      note: "速干防水墨水，书写不易洇纸。"
    }
  ];

  /* 银行钱包交易记录 */
  const bankRecords = [
    {
      id: "TX-9041",
      title: "收到转账 · 林墨",
      category: "好友往来",
      amount: "+ ¥ 200.00",
      time: "2026-10-24 23:05",
      balanceAfter: "¥ 14,820.50",
      channel: "Elowen 零钱通",
      remark: "明早买热饮和面包用（待确认）"
    },
    {
      id: "TX-9038",
      title: "素白织造局 · 订单消费",
      category: "居家织物",
      amount: "- ¥ 468.00",
      time: "2026-10-24 16:20",
      balanceAfter: "¥ 14,620.50",
      channel: "黑卡快捷支付 · 0419",
      remark: "无漂白棉麻床单"
    },
    {
      id: "TX-9033",
      title: "稿费入账 · 夜间专栏结算",
      category: "创作收入",
      amount: "+ ¥ 3,200.00",
      time: "2026-10-20 14:00",
      balanceAfter: "¥ 15,088.50",
      channel: "对公银行代发",
      remark: "十月刊《缓慢生长的物件》专栏"
    },
    {
      id: "TX-9029",
      title: "24h 便利店 · 夜间采购",
      category: "日常饮食",
      amount: "- ¥ 36.50",
      time: "2026-10-18 00:41",
      balanceAfter: "¥ 11,888.50",
      channel: "NFC 闪付",
      remark: "热乌龙茶、盐面包"
    }
  ];

  /* 备忘录长文 */
  const notesData = [
    {
      id: "n1",
      title: "十月二十四日 · 生长刻度",
      updated: "今天 22:10",
      preview: "如果一个人每天只比昨天多记住一件小事，一年后会不会变成一座安静的图书馆……",
      body: "如果一个人每天只比昨天多记住一件小事，一年后会不会变成一座安静的图书馆。\n\n今天把书桌向左挪了半寸，让台灯的光不再直接打在玻璃反光面上。林墨说楼道的声控灯总是不太灵敏，我倒是觉得那样刚刚好——上楼时能听见自己踩在水泥台阶上的回声，一步一步，像是把白天的喧闹留在门外。\n\n备忘：\n1. 周六下午去沈砚的暗房拿冲洗好的黑白底片。\n2. 给阳台那盆只剩一半根须的薄荷换干燥一点的粗砂土。\n3. 睡前把小机的亮度调到最低档，留着当床头表用。"
    },
    {
      id: "n2",
      title: "关于极简黑白色阶的收集",
      updated: "昨天 18:35",
      preview: "并不是世界真的没有颜色，只是关掉饱和度之后，轮廓会变得诚实很多……",
      body: "并不是世界真的没有颜色，只是关掉饱和度之后，轮廓会变得诚实很多。\n\n记录几种喜欢的灰：\n- 雨前水泥地面的深铅灰；\n- 旧报纸边缘被手指摩挲出的暖灰；\n- 凌晨四点窗帘缝里透进来的第一层银雾；\n- 炭笔用力按下去之后留在素描纸上的哑光黑。\n\n等下个月天气再冷些，想用这些色调重新画一组房间俯视图。"
    },
    {
      id: "n3",
      title: "夜间清单（勿在白天打开）",
      updated: "10月19日",
      preview: "一杯温白开水、把手机调成静音、拉好左窗的遮光帘……",
      body: "1. 一杯温白开水，不要太烫。\n2. 把所有不需要立刻回复的消息留到明早九点以后。\n3. 听完一首四分钟以上的纯器乐或环境白噪音。\n4. 不回头翻看三周前的旧聊天记录。\n5. 告诉自己：慢一点也没有关系，生长本来就是听不见声音的事。"
    }
  ];

  /* 相册（暗黑 / 加密色块照片） */
  const galleryData = [
    {
      id: "p1",
      code: "IMG_0419",
      title: "百叶窗与斜切光线",
      encrypted: false,
      gradient: "linear-gradient(135deg, #3f3f46 0%, #18181b 55%, #09090b 100%)",
      date: "2026-10-24 17:40",
      device: "Elowen Mono 35mm",
      desc: "下午五点四十分，光斑在书脊上停留了约七分钟，随后整面墙沉入灰暗。"
    },
    {
      id: "p2",
      code: "ENC_002",
      title: "[加密] 深夜便利店的玻璃倒影",
      encrypted: true,
      gradient: "repeating-linear-gradient(120deg, #1f1f23 0 8px, #09090b 8px 16px)",
      date: "2026-10-23 01:12",
      device: "加密暗格 · 需触控解锁",
      desc: "玻璃上同时映出收银台的白灯与街对面熄灯的站牌，那晚买了一瓶无糖乌龙茶。",
      secretNote: "暗格备注：其实那天在门口站了十分钟才推门进去，只是为了躲一场突如其来的阵雨。"
    },
    {
      id: "p3",
      code: "IMG_0415",
      title: "雨后天台的水洼",
      encrypted: false,
      gradient: "radial-gradient(circle at 60% 35%, #52525b 0%, #18181b 45%, #050505 100%)",
      date: "2026-10-21 20:05",
      device: "Elowen Mono 35mm",
      desc: "积水里倒映出无线电塔的红点，但在黑白滤镜里只是一颗静止的白星。"
    },
    {
      id: "p4",
      code: "ENC_005",
      title: "[加密] 未寄出的手写明信片背面",
      encrypted: true,
      gradient: "linear-gradient(180deg, #27272a 0%, #09090b 100%)",
      date: "2026-10-18 23:55",
      device: "加密暗格 · 私人档案",
      desc: "背面只有两行钢笔字，墨迹在台灯下微微反光。",
      secretNote: "暗格备注：写的是“愿你在每一个失眠的夜里，都能听见安静的风声”。"
    },
    {
      id: "p5",
      code: "IMG_0409",
      title: "旧书店二楼的铁艺楼梯",
      encrypted: false,
      gradient: "linear-gradient(45deg, #09090b 0%, #27272a 50%, #09090b 100%)",
      date: "2026-10-14 15:18",
      device: "Elowen Mono 35mm",
      desc: "踩上去会有轻微的金属回响，扶手已经被磨得发亮。"
    },
    {
      id: "p6",
      code: "IMG_0402",
      title: "桌角熄灭的蜡烛",
      encrypted: false,
      gradient: "radial-gradient(circle at 50% 60%, #3f3f46 0%, #09090b 70%)",
      date: "2026-10-10 00:30",
      device: "Elowen Mono 35mm",
      desc: "一缕细烟往上飘了三厘米就散掉了。"
    }
  ];

  /* 日历与日程 */
  const calendarData = [
    {
      id: "d24",
      day: "24",
      weekday: "周四 · 今天",
      summary: "修剪阳台薄荷 / 取林墨留下的黑芝麻糊",
      events: [
        { time: "09:30", title: "整理十月专栏草稿", note: "完成第三节关于器物磨损的段落" },
        { time: "17:40", title: "拍摄百叶窗夕照", note: "归档至 IMG_0419" },
        { time: "23:00", title: "门廊取夜宵与静默读秒", note: "睡前切换小机至护眼深黑档" }
      ]
    },
    {
      id: "d25",
      day: "25",
      weekday: "周五 · 明日",
      summary: "回复编辑邮件 / 路过花鸟市场买粗砂土",
      events: [
        { time: "10:00", title: "交寄下月排版确认单", note: "纯黑白图文版式" },
        { time: "16:30", title: "去南巷买粗砂土与黑陶底碟", note: "顺路买两支 0.38 笔芯" }
      ]
    },
    {
      id: "d26",
      day: "26",
      weekday: "周六",
      summary: "去沈砚暗房拿胶卷底片 / 夜间共读时间",
      events: [
        { time: "14:00", title: "前往旧厂区暗房", note: "携带牛皮纸袋与零钱" },
        { time: "21:30", title: "与林墨线上同步听唱片", note: "预留音乐 App「一起听歌」入口" }
      ]
    }
  ];

  /* 其他 App 数据 */
  const phoneRecentsData = [
    { name: "林墨", number: "138-0419-0712", type: "呼入 · 02分18秒", time: "21:05" },
    { name: "沈砚", number: "139-2204-8810", type: "呼出 · 00分49秒", time: "昨天" },
    { name: "物业值班室", number: "010-6642-1190", type: "未接来电", time: "10-21" }
  ];

  const smsData = [
    { sender: "银盐胶片仓", time: "今天 18:12", text: "【物流提醒】您的包裹（Ilford HP5 Plus 400）已到达城北分拨中心，预计明日送达。" },
    { sender: "Elowen 系统", time: "今天 08:00", text: "昨日夜间电量消耗 6%，共记录 3 条备忘碎片，当前处于低打扰模式。" },
    { sender: "林墨", time: "10-22", text: "雨伞我放在你门口鞋柜右侧的伞架里了，明天出门记得带。" }
  ];

  const musicTracks = [
    { title: "Midnight Static", artist: "Elowen · 白噪音唱片", duration: "04:12" },
    { title: "Rain on Slate Roof", artist: "Mono Field Recordings", duration: "05:38" },
    { title: "Empty Tram at 01:00", artist: "City Nocturne", duration: "03:49" },
    { title: "Paper & Graphite", artist: "Quiet Desk", duration: "04:55" }
  ];

  const mapPlacesData = [
    { name: "旧书店 · 折页阁", dist: "420m · 步行 6 分钟", desc: "木门推开有轻微铃声，二楼角落常年空着一把藤椅。" },
    { name: "天台 · 7号楼顶层", dist: "就在楼上 · 密码 0419", desc: "风很大，晚上能看清北边立交桥的车灯轨迹。" },
    { name: "24h 便利店 · 北街口", dist: "280m · 营业中", desc: "冰柜玻璃总有一点水雾，热饮柜常备无糖乌龙茶。" }
  ];

  const weatherData = [
    { slot: "现在 · 23:00", cond: "微雾", temp: "14°" },
    { slot: "02:00", cond: "浓雾", temp: "12°" },
    { slot: "06:00", cond: "阴转薄雾", temp: "11°" },
    { slot: "12:00", cond: "多云间晴", temp: "18°" }
  ];

  const alarmsData = [
    { id: "a1", time: "07:30", label: "清晨起风 · 轻微震动", enabled: true },
    { id: "a2", time: "14:00", label: "周六暗房取片提醒", enabled: true },
    { id: "a3", time: "23:30", label: "熄灯与呼吸放缓", enabled: false }
  ];

  const filesData = [
    { name: "Elowen_Growth_Log_Oct.md", size: "18 KB", date: "今天 22:10", preview: "记录十月每日微小的观察、湿度变化以及书架整理进度。" },
    { name: "Darkroom_Exposure_Notes.txt", size: "6 KB", date: "10-22", preview: "显影液 1+1 稀释比例与 20°C 恒温搅动周期记录。" },
    { name: "Night_Walk_Route.gpx", size: "42 KB", date: "10-19", preview: "从静安巷出发，绕过旧书店与北街便利店的 2.4 公里夜间散步路线。" }
  ];

  const cameraFilters = [
    { name: "高对比黑白胶片", bg: "radial-gradient(circle at 50% 45%, #27272a 0%, #09090b 80%)" },
    { name: "银盐低颗粒浅灰", bg: "linear-gradient(160deg, #3f3f46 0%, #18181b 75%)" },
    { name: "暗房微弱红外感", bg: "radial-gradient(circle at 40% 40%, #52525b 0%, #050505 85%)" }
  ];

  const homeTasksData = [
    { id: "t1", title: "给阳台薄荷更换干燥粗砂土", done: false },
    { id: "t2", title: "用湿布擦拭桌面玻璃与钢笔笔帽", done: true },
    { id: "t3", title: "整理十月冲洗出来的三卷底片编号", done: false }
  ];

  const placeholderCatalog = {
    "group-chat": { header: "建群 / 多人群聊", badge: "GROUP", title: "多人聊天室（扩展入口）", desc: "这里将用于拉起 Elowen、林墨、沈砚等人的多方对话，支持群公告与成员私聊跳转。", meta: ["支持：多角色同屏发声", "状态：已接入主导航栈，待补充群聊数据"] },
    "voice-room": { header: "语音通话房", badge: "VOICE", title: "夜间低噪语音室", desc: "用于模拟实时语音连线、环境白噪音混音与静音陪伴模式。", meta: ["采样：单声道温暖底噪", "状态：界面入口就绪"] },
    "alt-account": { header: "通讯小号", badge: "ALT-ID", title: "只读小号 · 影子视窗", desc: "切换至匿名或备份小号身份，查看不同的朋友圈权限与未公开草稿。", meta: ["当前账号：Elowen_Main", "备用账号：Shadow_0419"] },
    "chat-profile": { header: "联系人档案", badge: "PROFILE", title: "关系档案与亲密刻度", desc: "展示联系人备注、共同记忆碎片、专属铃声以及隐藏好感事件。", meta: ["可见度：私密", "状态：随对话缓慢生长"] },
    "chat-file": { header: "发送文件", badge: "FILE", title: "文件传输抽屉", desc: "支持在对话中直接投递备忘录手稿、歌单或加密压缩包。", meta: ["格式：.md / .txt / .mono", "状态：已预留"] },
    "chat-voice": { header: "发送语音", badge: "AUDIO", title: "语音条录制器", desc: "按住录制模拟语音条，附带实时声波纹与自动文字转写。", meta: ["时长上限：60秒", "状态：已预留"] },
    "chat-gallery": { header: "图库选图", badge: "IMAGE", title: "从暗房相册发送影像", desc: "直接选取黑白相册内的胶片色块发送至聊天窗口。", meta: ["来源：本地相册 6 张影像", "状态：已预留"] },
    "chat-gift": { header: "赠送礼物", badge: "GIFT", title: "心意小物橱窗", desc: "可挑选钢笔、旧书、热饮或胶卷等礼物卡片送给联系人。", meta: ["包装：牛皮纸 + 细麻绳", "状态：已预留"] },
    "chat-transfer": { header: "虚拟转账", badge: "PAY", title: "零钱转账面板", desc: "向联系人发出带有附言的虚拟转账卡片，并自动同步至钱包账单。", meta: ["关联账户：ELOWEN BLACK CARD", "状态：已预留"] },
    "forum": { header: "隐秘论坛", badge: "FORUM", title: "城北夜间匿名版", desc: "黑白极简BBS风格社区，浏览都市怪谈、旧物交换与深夜电台点歌帖。", meta: ["在线人数：19", "版规：禁止喧哗"] },
    "virtual-circle": { header: "虚拟朋友圈", badge: "FEED+", title: "时间线深度扩展", desc: "支持筛选分组可见动态、定时发送与夜间心情标签。", meta: ["当前状态：已实现基础点赞与评论"] },
    "takeout": { header: "深夜外卖", badge: "FOOD", title: "24小时热食与热饮外送", desc: "点选盐面包、黑芝麻糊或热乌龙茶，追踪配送骑手在雨夜地图上的移动。", meta: ["配送范围：静安巷方圆 3 公里", "状态：已预留"] },
    "wardrobe": { header: "黑白服饰间", badge: "OUTFIT", title: "衣橱搭配与材质记录", desc: "收录羊绒开衫、风衣、帆布鞋等黑白灰单品，随天气 App 自动建议穿搭。", meta: ["风格：极简 / 宽松 / 纯棉", "状态：已预留"] },
    "virtual-transfer": { header: "虚拟转账", badge: "BANK+", title: "银行卡与收支扩展", desc: "支持向任意角色转账、设置零花钱限额或生成月度极简账单图表。", meta: ["尾号：0419", "状态：已预留"] },
    "secret-diary": { header: "心事簿", badge: "DIARY", title: "仅限本人解锁的心事簿", desc: "比普通备忘录更私密的情绪碎纸机，记录无法发出的句子。", meta: ["加密：四位数字暗锁", "状态：已预留"] },
    "private-vault": { header: "加密暗格", badge: "VAULT", title: "双重加密影像保险箱", desc: "收纳未曾洗出的胶片与带日期批注的私密图文。", meta: ["当前隐藏数：2 项", "状态：已预留"] },
    "heart-calendar": { header: "心动日历", badge: "HEART", title: "纪念日与微妙瞬间标记", desc: "记录第一次淋雨、第一次一起听歌以及情绪起伏的细微刻度。", meta: ["已标记日期：10月24日", "状态：已预留"] },
    "listen-together": { header: "一起听歌", badge: "SYNC", title: "双人同步黑胶播放器", desc: "与在线联系人共用同一张黑胶唱片，同步进度条与实时弹幕耳语。", meta: ["当前曲目：Midnight Static", "状态：已预留"] },
    "date-route": { header: "约会路线", badge: "ROUTE", title: "慢步散步与约会轨迹", desc: "串联旧书店、便利店与天台的夜间散步规划。", meta: ["推荐耗时：45 分钟", "状态：已预留"] },
    "mcp-ext": { header: "MCP 扩展", badge: "MCP", title: "外部工具与模型接口面板", desc: "预留 GitHub / 本地记忆 / 智能硬件联动接口配置说明。", meta: ["协议版本：MCP Ready", "状态：仅做扩展说明"] },
    "co-read": { header: "共读计划", badge: "READ", title: "双人共读笔记与划重点", desc: "与朋友一起读同一本诗集或小说，互相看见对方折角处的批注。", meta: ["当前书目：《缓慢的信件》", "状态：已预留"] },
    "smart-home": { header: "智能家居", badge: "HOME", title: "房间灯光与加湿器中控", desc: "一键调节台灯色温、窗帘开合与留声机定时关闭。", meta: ["室内温度：21°C", "状态：已预留"] },
    "farming": { header: "阳台种田", badge: "PLANT", title: "慢生长植物观察日志", desc: "每天浇水、松土、记录叶片发芽长度的纯文字养成小游戏。", meta: ["当前作物：薄荷、迷迭香", "状态：已预留"] },
    "cooking": { header: "深夜做饭", badge: "COOK", title: "一人食或两人份夜宵厨房", desc: "按步骤煮一碗热汤面或烤两片吐司，触发不同的对话气泡。", meta: ["食材库存：鸡蛋、面条、黑芝麻", "状态：已预留"] },
    "story-date": { header: "约会剧情", badge: "STORY", title: "交互式短篇约会章节", desc: "在雨夜便利店或天台开启多分支选项的文字约会。", meta: ["可触发人物：林墨 / 沈砚", "状态：已预留"] },
    "if-branch": { header: "IF 分支", badge: "IF", title: "如果当时没有错过", desc: "探索平行时间线里的不同选择与隐藏结局档案。", meta: ["已解锁分支：0 / 4", "状态：已预留"] },
    "dream-dungeon": { header: "梦境副本", badge: "DREAM", title: "凌晨三点的意识迷宫", desc: "纯黑白文字探索副本，收集散落的记忆碎片解锁特殊称呼。", meta: ["当前精神值：稳定", "状态：已预留"] },
    "peripherals": { header: "外设联动", badge: "IO", title: "外设与桌面硬件联动", desc: "蓝牙机械键盘、电子墨水屏与桌面时钟的同步协议。", meta: ["连接方式：BLE 5.3", "状态：已预留"] }
  };

  /* -------------------- 2. 统一四端生成引擎（共享同一 System Prompt） -------------------- */
  function getCrossAppContextHint(targetApp) {
    const prev = state.lastGenApp;
    if (!prev || prev === targetApp) return "";
    const summary = state.recentActivityByApp[prev];
    if (!summary) return "";
    state.crossAppCounter += 1;
    const appNames = { notes: "便签", music: "音乐", reader: "阅读", chat: "消息" };
    return `\n\n<recent_activity from_app="${appNames[prev] || prev}">\n${summary}\n</recent_activity>\n（以上是刚切换过来的上一个 APP 的最近活动摘要，仅作可选背景，不要每轮都生硬提起。）`;
  }

  function recordAppActivity(appKey, summary) {
    state.recentActivityByApp[appKey] = String(summary || "").slice(0, 140);
    state.lastGenApp = appKey;
  }

  function buildUploadedFileBlock(appKey) {
    const fileObj = state.uploadedFiles[appKey];
    if (!fileObj || !fileObj.content) return "";
    return `\n\n<uploaded_file name="${escapeAttr(fileObj.name)}" app="${appKey}">\n${fileObj.content}\n</uploaded_file>\n上传文件内容原样保留，请只基于上述文本生成标题、摘要或批注，不要篡改原文，也不要声称直接读取了二进制文件。`;
  }

  function buildUserPromptForApp(appKey, payload) {
    const crossHint = getCrossAppContextHint(appKey);

    if (appKey === "notes") {
      const topic = String((payload && payload.topic) || "").trim();
      const fileBlock = buildUploadedFileBlock("notes");
      if (fileBlock) {
        return `请基于下方上传文件生成一条便签/随记，仅输出 <phone_note title="..." updated_at="...">正文</phone_note>。\n要求：标题与摘要/正文内容必须严格基于上传文本，不得篡改上传文件原文。${topic ? `\n补充关注点：${topic}` : ""}${fileBlock}${crossHint}`;
      }
      return `请生成一条新的手机便签/随记，仅输出 <phone_note title="..." updated_at="...">正文</phone_note>。${topic ? `\n主题方向：${topic}` : ""}${crossHint}`;
    }

    if (appKey === "music") {
      const moodHint = String((payload && payload.mood) || "").trim();
      return `请为播放器推荐一首契合当前人格与场景的曲目（禁止伪造真实存在的歌曲版权信息，使用原创或纯氛围曲目命名），仅输出：\n<phone_music track="..." artist="..." source="card_recommended">\n  <now_playing_note>角色口吻短评，1句以内</now_playing_note>\n</phone_music>${moodHint ? `\n当前听歌心境参考：${moodHint}` : ""}${crossHint}`;
    }

    if (appKey === "reader") {
      const focusHint = String((payload && payload.focus) || "").trim();
      const fileBlock = buildUploadedFileBlock("reader");
      if (fileBlock) {
        return `请基于下方上传的文本选取其中一句真实存在的句子作为摘录，并写一段符合当前人格的阅读批注（1–2句），仅输出：\n<phone_reader doc_title="...">\n  <highlight text="...">角色口吻批注，1–2句</highlight>\n</phone_reader>${focusHint ? `\n批注关注角度：${focusHint}` : ""}${fileBlock}${crossHint}`;
      }
      return `请从当前读物中截取一句符合场景的片段并写出符合当前人格的批注（1–2句），仅输出：\n<phone_reader doc_title="...">\n  <highlight text="...">角色口吻批注，1–2句</highlight>\n</phone_reader>${focusHint ? `\n阅读关注方向：${focusHint}` : ""}${crossHint}`;
    }

    if (appKey === "chat") {
      const thread = String((payload && payload.thread) || "Elowen");
      const userMsg = String((payload && payload.userMessage) || "").trim();
      if (userMsg) {
        return `联系人会话「${thread}」刚收到一条来自用户的消息：「${userMsg}」。\n请以当前挂载人格（或空壳状态下的中性联系人「${thread}」）的口吻回复一条消息，不要编造未提供的联系人背景，仅输出：\n<phone_message thread="${escapeAttr(thread)}" from="${escapeAttr(thread)}">消息正文</phone_message>${crossHint}`;
      }
      return `请在联系人会话「${thread}」中主动发来一条简短的日常动态消息，不要编造未提供的联系人完整背景，仅输出：\n<phone_message thread="${escapeAttr(thread)}" from="${escapeAttr(thread)}">消息正文</phone_message>${crossHint}`;
    }

    return "";
  }

  async function callUnifiedEngine(appKey, userPrompt, fallbackBuilder) {
    const finalPrompt = buildSystemPrompt(state.persona);
    console.log(`[Elowen][${appKey}] finalPrompt:`, finalPrompt);
    console.log(`[Elowen][${appKey}] userPrompt:`, userPrompt);

    const { endpoint, apiKey, model } = state.llmConfig;
    let rawOutput = "";
    let usedRemote = false;

    if (endpoint && apiKey && model) {
      try {
        const res = await fetch(endpoint, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${apiKey}`
          },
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
        rawOutput = data && data.choices && data.choices[0] && data.choices[0].message
          ? data.choices[0].message.content || ""
          : "";
        if (rawOutput) usedRemote = true;
      } catch (err) {
        console.warn(`[Elowen][${appKey}] 远程请求失败，回退本地人格生成:`, err);
      }
    }

    if (!rawOutput) {
      rawOutput = fallbackBuilder();
    }

    return { rawOutput, usedRemote };
  }

  /* 解析四个标签约定 */
  function parsePhoneNoteXml(rawText) {
    const match = String(rawText || "").match(/<phone_note\b([^>]*)>([\s\S]*?)<\/phone_note>/i);
    if (!match) return null;
    const attrs = match[1] || "";
    const titleMatch = attrs.match(/title="([^"]*)"/i);
    const updatedMatch = attrs.match(/updated_at="([^"]*)"/i);
    return {
      title: titleMatch ? titleMatch[1].trim() : "",
      updated: updatedMatch ? updatedMatch[1].trim() : "",
      body: (match[2] || "").trim()
    };
  }

  function parsePhoneMusicXml(rawText) {
    const match = String(rawText || "").match(/<phone_music\b([^>]*)>([\s\S]*?)<\/phone_music>/i);
    if (!match) return null;
    const attrs = match[1] || "";
    const inner = match[2] || "";
    const trackMatch = attrs.match(/track="([^"]*)"/i);
    const artistMatch = attrs.match(/artist="([^"]*)"/i);
    const noteMatch = inner.match(/<now_playing_note>([\s\S]*?)<\/now_playing_note>/i);
    return {
      track: trackMatch ? trackMatch[1].trim() : "",
      artist: artistMatch ? artistMatch[1].trim() : "",
      note: noteMatch ? noteMatch[1].trim() : inner.trim()
    };
  }

  function parsePhoneReaderXml(rawText) {
    const match = String(rawText || "").match(/<phone_reader\b([^>]*)>([\s\S]*?)<\/phone_reader>/i);
    if (!match) return null;
    const attrs = match[1] || "";
    const inner = match[2] || "";
    const docMatch = attrs.match(/doc_title="([^"]*)"/i);
    const hlMatch = inner.match(/<highlight\b([^>]*)>([\s\S]*?)<\/highlight>/i);
    const quoteMatch = hlMatch ? (hlMatch[1] || "").match(/text="([^"]*)"/i) : null;
    return {
      docTitle: docMatch ? docMatch[1].trim() : "",
      quote: quoteMatch ? quoteMatch[1].trim() : "",
      comment: hlMatch ? (hlMatch[2] || "").trim() : inner.trim()
    };
  }

  function parsePhoneMessageXml(rawText) {
    const match = String(rawText || "").match(/<phone_message\b([^>]*)>([\s\S]*?)<\/phone_message>/i);
    if (!match) return null;
    const attrs = match[1] || "";
    const threadMatch = attrs.match(/thread="([^"]*)"/i);
    const fromMatch = attrs.match(/from="([^"]*)"/i);
    return {
      thread: threadMatch ? threadMatch[1].trim() : "",
      from: fromMatch ? fromMatch[1].trim() : "",
      body: (match[2] || "").trim()
    };
  }

  function extractPersonaVoice(card) {
    const traits = String(card.traits || "").trim();
    const scenario = String(card.scenario || "").trim();
    const speech = String(card.speech_examples || "").trim();
    const location = String(card.location || "").trim();

    const firstTrait = traits ? traits.split(/[，,、\n\s]+/).filter(Boolean)[0] : "";
    // 若 speech_examples 为 SillyTavern mes_example，提取第一句非 <START> 的示例台词
    const speechLines = speech
      .split(/\n+/)
      .map((s) => s.replace(/^<START>$/i, "").replace(/^\{\{char\}\}:\s*/i, "").trim())
      .filter((s) => s && !/^\{\{user\}\}:/i.test(s));
    const firstSpeech = speechLines[0] ? truncateField(speechLines[0], 60) : "";

    const isRational = /理性|冷静|克制|严谨|寡言|疏离|逻辑|冷漠|理性主义|rational|calm|stoic/i.test(traits);
    const isInsomnia = /失眠|深夜|熬夜|夜|睡不着|midnight|insomnia/i.test(scenario);
    const isStudy = /备考|考试|复习|学习|论文|study|exam/i.test(scenario);
    const isTravel = /旅行|出差|列车|车|路|机场|海|travel|train/i.test(scenario);

    return {
      name: String(card.name || "").trim(),
      traits,
      scenario,
      speech,
      location,
      firstTrait: truncateField(firstTrait, 24),
      firstSpeech,
      isRational,
      isInsomnia,
      isStudy,
      isTravel
    };
  }

  function shouldIncludeCrossRef(appKey) {
    const prev = state.lastGenApp;
    if (!prev || prev === appKey || !state.recentActivityByApp[prev]) return null;
    if (state.crossAppCounter % 2 === 1) {
      return { app: prev, summary: state.recentActivityByApp[prev] };
    }
    return null;
  }

  function handleTextFileUpload(file, appKey, onDone) {
    if (!file) return;
    const reader = new FileReader();
    reader.onload = function (ev) {
      const raw = typeof ev.target.result === "string" ? ev.target.result : "";
      const truncated = raw.length > MAX_UPLOAD_CHARS;
      const content = raw.slice(0, MAX_UPLOAD_CHARS);
      state.uploadedFiles[appKey] = {
        name: file.name,
        content,
        rawLength: raw.length,
        truncated
      };
      if (typeof onDone === "function") onDone(state.uploadedFiles[appKey]);
    };
    reader.onerror = function () {
      state.statusHints[appKey] = "读取文本文件失败，请确认文件为 .txt 或 .md 纯文本格式。";
      if (typeof onDone === "function") onDone(null);
    };
    reader.readAsText(file, "UTF-8");
  }

  /* -------------------- 2.5 导航与页面栈引擎 -------------------- */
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

    target.style.display = pageId === "page-home" ? "block" : "flex";
    target.classList.add("is-active");

    if (pushToStack) {
      const top = state.pageStack[state.pageStack.length - 1];
      if (top !== pageId) {
        state.pageStack.push(pageId);
      }
    }

    updateFloatingNav();
  }

  function goBack() {
    if (state.pageStack.length <= 1) return;
    state.pageStack.pop();
    const prevId = state.pageStack[state.pageStack.length - 1] || "page-home";
    showPage(prevId, false);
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

  /* -------------------- 3. 状态栏实时时钟与电量 -------------------- */
  function syncClock() {
    const now = new Date();
    const hh = String(now.getHours()).padStart(2, "0");
    const mm = String(now.getMinutes()).padStart(2, "0");
    const ss = String(now.getSeconds()).padStart(2, "0");
    const hm = `${hh}:${mm}`;

    const statusTime = document.getElementById("status-time");
    const desktopClock = document.getElementById("desktop-clock");
    const clockBigTime = document.getElementById("clock-big-time");
    if (statusTime) statusTime.textContent = hm;
    if (desktopClock) desktopClock.textContent = hm;
    if (clockBigTime) clockBigTime.textContent = `${hh}:${mm}:${ss}`;
  }

  function syncBatteryUI() {
    const bar = document.getElementById("status-battery-bar");
    const txt = document.getElementById("status-battery-text");
    if (bar) bar.style.width = `${state.battery}%`;
    if (txt) txt.textContent = `${state.battery}%`;
  }

  syncClock();
  syncBatteryUI();
  setInterval(syncClock, 1000);

  /* -------------------- 4. 桌面 20 App 入口与全局跳转 -------------------- */
  document.getElementById("desktop-grid").addEventListener("click", (e) => {
    const tile = e.target.closest(".app-tile");
    if (!tile) return;
    const appKey = tile.getAttribute("data-app");
    openApp(appKey);
  });

  document.body.addEventListener("click", (e) => {
    const jumpBtn = e.target.closest("[data-app-jump]");
    if (jumpBtn) {
      openApp(jumpBtn.getAttribute("data-app-jump"));
      return;
    }

    const phBtn = e.target.closest("[data-placeholder]");
    if (phBtn) {
      openPlaceholder(phBtn.getAttribute("data-placeholder"));
    }
  });

  function openApp(appKey) {
    const genAlias = appKey === "study" ? "reader" : appKey;
    if (["notes", "music", "reader", "chat"].includes(genAlias)) {
      state.currentGenApp = genAlias;
    }

    const pageId = `page-${appKey}`;
    if (appKey === "settings") renderSettings();
    if (appKey === "notes") renderNotes();
    if (appKey === "music") renderMusic();
    if (appKey === "health") renderHealth();
    if (appKey === "study") renderStudy();
    showPage(pageId, true);
  }

  function openPlaceholder(key) {
    const info = placeholderCatalog[key] || {
      header: "功能扩展",
      badge: "RESERVED",
      title: "模块待生长",
      desc: "该入口已在 Elowen 小机中预留，后续将接入完整交互。",
      meta: ["状态：等待扩展"]
    };

    document.getElementById("placeholder-header").textContent = info.header;
    document.getElementById("placeholder-badge").textContent = info.badge;
    document.getElementById("placeholder-title").textContent = info.title;
    document.getElementById("placeholder-desc").textContent = info.desc;

    const metaEl = document.getElementById("placeholder-meta");
    metaEl.innerHTML = info.meta
      .map((line) => `<div class="detail-row"><span class="detail-key">信息</span><span class="detail-val">${line}</span></div>`)
      .join("");

    showPage("page-placeholder", true);
  }

  /* -------------------- 5. 社交聊天 App（接入统一引擎 <phone_message>） -------------------- */
  function generateFallbackChatMessage(card, threadName, userMsg) {
    if (isShellMode(card)) {
      if (userMsg) {
        const neutralReplies = [
          "收到了，我一会儿看一下。",
          "好的，周四之前把那份资料发你。",
          "嗯，出门记得顺手带把伞。"
        ];
        const pick = neutralReplies[Math.floor(Math.random() * neutralReplies.length)];
        return `<phone_message thread="${escapeAttr(threadName)}" from="${escapeAttr(threadName)}">${pick}</phone_message>`;
      }
      return `<phone_message thread="${escapeAttr(threadName)}" from="${escapeAttr(threadName)}">下班路过超市，需要带牛奶或者面包吗？</phone_message>`;
    }

    const v = extractPersonaVoice(card);
    const crossRef = shouldIncludeCrossRef("chat");
    let reply = "";

    if (userMsg) {
      if (v.isRational) {
        reply = `看到了。${v.scenario ? `眼下还在处理「${truncateField(v.scenario, 24)}」，` : ""}先把要点记着，晚点细说。`;
      } else if (v.isInsomnia) {
        reply = `怎么还没睡？${v.location ? `${v.location}这会儿安静得很，` : ""}刚刚翻了两页东西，正好看到你发消息。`;
      } else {
        reply = `${v.firstSpeech ? v.firstSpeech + " " : ""}刚收到你的消息，${v.location ? `${v.location}这边一切如常，` : ""}先顾好眼前这件吧。`;
      }
    } else {
      if (v.isStudy) {
        reply = "今天进度条推完一半了，剩下的等晚上头脑清一点再看。";
      } else if (v.isTravel) {
        reply = `${v.location ? `刚到${v.location}附近，` : "还在路上，"}把随手拍的门牌先记着，回头找过去。`;
      } else if (v.isInsomnia) {
        reply = `${v.location ? `${v.location}的灯刚熄，` : ""}睡不着的时候总觉得时间走得特别慢。`;
      } else {
        reply = v.firstSpeech || "忙完手边那阵再歇，别硬撑。";
      }
    }

    if (crossRef && crossRef.app === "music") {
      reply += " 顺带一提，刚才听的那首曲子循环起来挺压得住心神。";
    } else if (crossRef && crossRef.app === "notes") {
      reply += " 刚才顺手记了段便签，思路比下午清楚点了。";
    }

    return `<phone_message thread="${escapeAttr(threadName)}" from="${escapeAttr(threadName)}">${reply}</phone_message>`;
  }

  async function requestChatMessageGeneration(userMsg) {
    if (!state.activeChatId || state.generating.chat) return;
    const chat = chatsData.find((c) => c.id === state.activeChatId);
    if (!chat) return;

    state.generating.chat = true;
    state.statusHints.chat = "正在生成对话消息…";
    renderChatComposerMeta();

    const userPrompt = buildUserPromptForApp("chat", {
      thread: chat.name,
      userMessage: userMsg
    });

    const { rawOutput, usedRemote } = await callUnifiedEngine("chat", userPrompt, () =>
      generateFallbackChatMessage(state.persona, chat.name, userMsg)
    );

    const parsed = parsePhoneMessageXml(rawOutput);
    const bodyText = (parsed && parsed.body) || rawOutput.trim();
    const now = new Date();
    const hm = `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`;

    chat.messages.push({ from: "them", type: "text", content: bodyText, time: hm });
    chat.preview = bodyText;
    chat.time = hm;

    recordAppActivity("chat", `${chat.name}: ${bodyText}`);
    state.generating.chat = false;
    state.statusHints.chat = usedRemote ? "已由模型生成消息" : "已按同一人格生成消息";

    if (state.activeChatId === chat.id) {
      renderChatMessages(chat);
      renderChatComposerMeta();
    }
    renderChatList();
  }

  function renderChatList() {
    const listEl = document.getElementById("chat-list");
    listEl.innerHTML = chatsData
      .map(
        (c) => `
      <button class="list-card" data-chat-id="${c.id}" type="button">
        <span class="avatar-mono">${c.avatar}</span>
        <span class="card-main">
          <div class="card-title">${escapeHtml(c.name)}</div>
          <div class="card-sub">${escapeHtml(c.preview)}</div>
        </span>
        <span class="card-meta">${escapeHtml(c.time)}</span>
      </button>`
      )
      .join("");
  }

  document.getElementById("chat-list").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-chat-id]");
    if (!btn) return;
    openChatDetail(btn.getAttribute("data-chat-id"));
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
      genBtn.addEventListener("click", () => {
        requestChatMessageGeneration("");
      });
    }
    const shell = isShellMode(state.persona);
    genBtn.disabled = state.generating.chat;
    genBtn.textContent = state.generating.chat
      ? "生成中…"
      : shell
        ? "生成中性来信"
        : `生成(${state.persona.name})`;
  }

  function openChatDetail(chatId) {
    const chat = chatsData.find((c) => c.id === chatId);
    if (!chat) return;
    state.activeChatId = chatId;
    state.currentGenApp = "chat";
    document.getElementById("chat-detail-name").textContent = chat.name;
    document.getElementById("chat-detail-status").textContent = isShellMode(state.persona)
      ? `${chat.status} · 空壳模式`
      : `${chat.status} · 已挂载 ${state.persona.name}`;
    renderChatMessages(chat);
    renderChatComposerMeta();
    showPage("page-chat-detail", true);
  }

  function renderChatMessages(chat) {
    const box = document.getElementById("chat-messages");
    box.innerHTML = chat.messages
      .map((m) => {
        let inner = "";
        if (m.type === "text") {
          inner = `<div class="msg-bubble">${escapeHtml(m.content)}</div>`;
        } else if (m.type === "image") {
          inner = `
            <div class="msg-img-block">
              <strong>${escapeHtml(m.title)}</strong>
              <span>${escapeHtml(m.caption)}</span>
            </div>`;
        } else if (m.type === "voice") {
          inner = `
            <div class="msg-bubble msg-voice" title="${escapeHtml(m.transcript)}">
              <span class="voice-waves"><i></i><i></i><i></i><i></i><i></i></span>
              <span>${m.duration}</span>
              <span style="font-size:11px;opacity:.75;">${escapeHtml(m.transcript)}</span>
            </div>`;
        } else if (m.type === "transfer") {
          inner = `
            <div class="msg-card-box">
              <div class="card-tag">转账 · ${escapeHtml(m.status)}</div>
              <div class="card-val">${escapeHtml(m.amount)}</div>
              <div class="card-note">${escapeHtml(m.note)}</div>
            </div>`;
        } else if (m.type === "gift") {
          inner = `
            <div class="msg-card-box">
              <div class="card-tag">礼物卡片</div>
              <div class="card-val" style="font-size:13px;">${escapeHtml(m.title)}</div>
              <div class="card-note">${escapeHtml(m.note)}</div>
            </div>`;
        }
        return `<div class="msg-row ${m.from}">${inner}<span class="msg-time">${m.time}</span></div>`;
      })
      .join("");
    box.scrollTop = box.scrollHeight;
  }

  function sendChatMessage() {
    const input = document.getElementById("chat-input");
    const text = input.value.trim();
    if (!text || !state.activeChatId) return;
    const chat = chatsData.find((c) => c.id === state.activeChatId);
    if (!chat) return;

    const now = new Date();
    const hm = `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`;

    chat.messages.push({ from: "me", type: "text", content: text, time: hm });
    chat.preview = text;
    chat.time = "刚刚";
    input.value = "";

    renderChatMessages(chat);
    renderChatList();

    requestChatMessageGeneration(text);
  }

  document.getElementById("chat-send-btn").addEventListener("click", sendChatMessage);
  document.getElementById("chat-input").addEventListener("keydown", (e) => {
    if (e.key === "Enter") sendChatMessage();
  });

  /* -------------------- 6. 朋友圈 / 社区 -------------------- */
  function renderMoments() {
    const listEl = document.getElementById("moments-list");
    listEl.innerHTML = momentsData
      .map(
        (m) => `
      <article class="moment-card">
        <div class="moment-head">
          <span class="moment-author">${m.author}</span>
          <span class="moment-time">${m.time}</span>
        </div>
        <p class="moment-text">${escapeHtml(m.text)}</p>
        <div class="moment-photo-stub">${escapeHtml(m.photoLabel)}</div>
        <div class="moment-actions">
          <button class="pill-btn ${m.liked ? "primary-mono" : ""}" data-like-id="${m.id}" type="button">
            ${m.liked ? "已赞" : "赞"} · ${m.likes}
          </button>
          <button class="pill-btn" data-moment-id="${m.id}" type="button">
            评论 · ${m.comments.length}
          </button>
        </div>
      </article>`
      )
      .join("");
  }

  document.getElementById("moments-list").addEventListener("click", (e) => {
    const likeBtn = e.target.closest("[data-like-id]");
    if (likeBtn) {
      const m = momentsData.find((item) => item.id === likeBtn.getAttribute("data-like-id"));
      if (m) {
        m.liked = !m.liked;
        m.likes += m.liked ? 1 : -1;
        renderMoments();
      }
      return;
    }

    const detailBtn = e.target.closest("[data-moment-id]");
    if (detailBtn) {
      openMomentDetail(detailBtn.getAttribute("data-moment-id"));
    }
  });

  function openMomentDetail(momentId) {
    const m = momentsData.find((item) => item.id === momentId);
    if (!m) return;
    state.activeMomentId = momentId;
    const body = document.getElementById("moments-detail-body");
    body.innerHTML = `
      <div class="moment-card" style="margin-bottom:12px;">
        <div class="moment-head">
          <span class="moment-author">${m.author}</span>
          <span class="moment-time">${m.time}</span>
        </div>
        <p class="moment-text">${escapeHtml(m.text)}</p>
        <div class="moment-photo-stub">${escapeHtml(m.photoLabel)}</div>
        <div class="card-sub">获赞 ${m.likes} 次</div>
      </div>
      <div class="section-title">全部评论 (${m.comments.length})</div>
      <div class="list-group" style="margin-bottom:12px;">
        ${m.comments
          .map(
            (c) => `
          <div class="detail-panel" style="padding:10px 12px;">
            <div style="font-size:12px;font-weight:600;margin-bottom:3px;">${escapeHtml(c.user)}</div>
            <div style="font-size:13px;color:var(--text-secondary);">${escapeHtml(c.text)}</div>
          </div>`
          )
          .join("")}
      </div>
      <div class="chat-input-row">
        <input type="text" id="moment-comment-input" placeholder="留下一条简短评论…" />
        <button class="send-btn" id="moment-comment-submit" type="button">发送</button>
      </div>
    `;

    document.getElementById("moment-comment-submit").addEventListener("click", () => {
      const inp = document.getElementById("moment-comment-input");
      const val = inp.value.trim();
      if (!val) return;
      m.comments.push({ user: "Elowen", text: val });
      renderMoments();
      openMomentDetail(m.id);
    });

    showPage("page-moments-detail", true);
  }

  /* -------------------- 7. 购物订单 -------------------- */
  function renderShop() {
    const listEl = document.getElementById("shop-list");
    listEl.innerHTML = shopOrders
      .map(
        (o) => `
      <button class="list-card" data-order-id="${o.id}" type="button">
        <span class="card-main">
          <div class="card-title">${escapeHtml(o.item)}</div>
          <div class="card-sub">${escapeHtml(o.store)} · ${escapeHtml(o.status)}</div>
        </span>
        <span class="card-meta">${escapeHtml(o.amount)}</span>
      </button>`
      )
      .join("");
  }

  document.getElementById("shop-list").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-order-id]");
    if (!btn) return;
    const order = shopOrders.find((o) => o.id === btn.getAttribute("data-order-id"));
    if (!order) return;

    document.getElementById("shop-detail-body").innerHTML = `
      <div class="detail-panel">
        <div class="detail-row"><span class="detail-key">订单编号</span><span class="detail-val">${order.id}</span></div>
        <div class="detail-row"><span class="detail-key">商品名称</span><span class="detail-val">${escapeHtml(order.item)}</span></div>
        <div class="detail-row"><span class="detail-key">店铺</span><span class="detail-val">${escapeHtml(order.store)}</span></div>
        <div class="detail-row"><span class="detail-key">下单时间</span><span class="detail-val">${order.time}</span></div>
        <div class="detail-row"><span class="detail-key">收货地址</span><span class="detail-val">${escapeHtml(order.address)}</span></div>
        <div class="detail-row"><span class="detail-key">实付金额</span><span class="detail-val">${order.amount}</span></div>
        <div class="detail-row"><span class="detail-key">物流状态</span><span class="detail-val">${escapeHtml(order.status)}</span></div>
        <div class="detail-row"><span class="detail-key">订单备注</span><span class="detail-val">${escapeHtml(order.note)}</span></div>
      </div>`;
    showPage("page-shop-detail", true);
  });

  /* -------------------- 8. 钱包银行 -------------------- */
  function renderBank() {
    const listEl = document.getElementById("bank-list");
    listEl.innerHTML = bankRecords
      .map(
        (tx) => `
      <button class="list-card" data-tx-id="${tx.id}" type="button">
        <span class="card-main">
          <div class="card-title">${escapeHtml(tx.title)}</div>
          <div class="card-sub">${tx.category} · ${tx.time}</div>
        </span>
        <span class="card-meta" style="color:var(--text-primary);font-weight:600;">${tx.amount}</span>
      </button>`
      )
      .join("");
  }

  document.getElementById("bank-list").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-tx-id]");
    if (!btn) return;
    const tx = bankRecords.find((item) => item.id === btn.getAttribute("data-tx-id"));
    if (!tx) return;

    document.getElementById("bank-detail-body").innerHTML = `
      <div class="bank-card-hero">
        <span class="bank-label">${escapeHtml(tx.title)}</span>
        <div class="bank-balance">${tx.amount}</div>
        <div class="bank-sub">交易后余额 ${tx.balanceAfter}</div>
      </div>
      <div class="detail-panel">
        <div class="detail-row"><span class="detail-key">流水号</span><span class="detail-val">${tx.id}</span></div>
        <div class="detail-row"><span class="detail-key">交易时间</span><span class="detail-val">${tx.time}</span></div>
        <div class="detail-row"><span class="detail-key">分类</span><span class="detail-val">${tx.category}</span></div>
        <div class="detail-row"><span class="detail-key">支付通道</span><span class="detail-val">${escapeHtml(tx.channel)}</span></div>
        <div class="detail-row"><span class="detail-key">附言备注</span><span class="detail-val">${escapeHtml(tx.remark)}</span></div>
      </div>`;
    showPage("page-bank-detail", true);
  });

  /* -------------------- 9. 备忘录 / 随记（支持 .txt/.md 上传与统一引擎） -------------------- */
  function extractSummaryBulletsFromText(rawText) {
    const sentences = String(rawText || "")
      .split(/\n+|(?<=[。！？.!?])\s*/)
      .map((s) => s.replace(/^#+\s*/, "").trim())
      .filter((s) => s.length >= 4);
    return sentences.slice(0, 3);
  }

  function generateFallbackNote(card, topicHint) {
    const now = new Date();
    const hm = `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`;
    const updatedLabel = `今天 ${hm}`;
    const topic = String(topicHint || "").trim();
    const uploaded = state.uploadedFiles.notes;

    if (uploaded && uploaded.content) {
      const bullets = extractSummaryBulletsFromText(uploaded.content);
      const baseName = uploaded.name.replace(/\.(txt|md)$/i, "");
      const keyLine = bullets[0] || uploaded.content.slice(0, 60).trim();
      const restLines = bullets.slice(1).join("\n");

      if (isShellMode(card)) {
        const title = topic ? `${baseName} · ${topic}` : `${baseName} · 摘要`;
        const body = `来源文件：${uploaded.name}\n\n摘要：\n- ${keyLine}${restLines ? `\n- ${bullets.slice(1).join("\n- ")}` : ""}`;
        return `<phone_note title="${escapeAttr(title)}" updated_at="${updatedLabel}">\n${body}\n</phone_note>`;
      }

      const v = extractPersonaVoice(card);
      const title = v.isRational
        ? `${baseName}｜要点梳理`
        : `${baseName} · 随手摘录`;
      const lead = v.isRational
        ? `翻完《${uploaded.name}》，核心先拎出这几处：`
        : `刚才把《${uploaded.name}》过了一遍，停在心里的是这一段：`;
      const bodyParts = [lead, `「${keyLine}」`];
      if (restLines) bodyParts.push(`其余记着：\n${restLines}`);
      if (v.firstSpeech) bodyParts.push(v.firstSpeech);
      return `<phone_note title="${escapeAttr(title)}" updated_at="${updatedLabel}">\n${bodyParts.join("\n\n")}\n</phone_note>`;
    }

    if (isShellMode(card)) {
      const neutralSamples = [
        {
          title: "采购与日常备忘",
          body: "买牛奶\n顺路拿快递柜里的文件袋\n周四把月度报销单和实验报告交掉\n出门前确认门窗已关"
        },
        {
          title: "本周待办清单",
          body: "1. 周三前整理好桌面资料。\n2. 周四交报告。\n3. 冰箱里的水果记得吃掉，补充一盒原味酸奶。"
        },
        {
          title: "零碎备忘",
          body: "买牛奶、换一把新的伞放包里。\n水电费账单周五截止，今晚转一下。"
        }
      ];
      const chosen = neutralSamples[Math.floor(Math.random() * neutralSamples.length)];
      const title = topic ? `${topic} · 备忘` : chosen.title;
      const body = topic ? `${topic}\n\n${chosen.body}` : chosen.body;
      return `<phone_note title="${escapeAttr(title)}" updated_at="${updatedLabel}">\n${body}\n</phone_note>`;
    }

    const v = extractPersonaVoice(card);
    const crossRef = shouldIncludeCrossRef("notes");
    let themeTitle = topic || "随手记下的一段";
    const lines = [];

    if (v.isInsomnia || /失眠|深夜|熬夜/.test(topic)) {
      themeTitle = topic || `${hm} · 还没睡`;
      lines.push("灯早就关了，窗帘缝外面还是透着一点亮。");
      if (v.location) lines.push(`${v.location}这会儿彻底静下来了，连风声都听得真切。`);
      lines.push("本来只想眯十分钟，结果翻了个身又把手机摸起来。算了，记两笔免得明早忘。");
    } else if (v.isStudy || /备考|复习|考试/.test(topic)) {
      themeTitle = topic || "复习进度记录";
      lines.push("第三章的错题重新过了一遍，剩下两道推导题明天上午接着啃。");
      if (v.location) lines.push(`在${v.location}坐久了脖子有点酸，明天记得带水杯。`);
      lines.push("按划好的进度表一页页推就行。");
    } else if (v.isTravel || /旅行|路线|出差/.test(topic)) {
      themeTitle = topic || "行程与路线备忘";
      lines.push("车票和充电线都塞在背包夹层里，落地之后先找地方把行李寄了。");
      if (v.location) lines.push(`${v.location}比想象中风大一点，外套得一直穿着。`);
      lines.push("路过转角那家店的时候顺手记下门牌号，回程再去看一眼。");
    } else {
      lines.push(v.scenario ? `${truncateField(v.scenario, 120)}` : "把手边几件零碎的事先记下来，省得等会一忙又漏掉。");
      if (v.location) lines.push(`这会儿待在${v.location}，光线还算安静。`);
    }

    if (v.firstTrait) {
      lines.push(`（压着点${v.firstTrait}的脾气，先把眼前的事理顺。）`);
    }
    if (crossRef) {
      lines.push(`刚才在那边记了一笔：${crossRef.summary}`);
    }
    if (v.firstSpeech) {
      lines.push(v.firstSpeech);
    } else if (!v.traits && !v.scenario && !v.location) {
      lines.push(`${v.name}随手留下的记录：今天节奏不算快，明天上午把没收尾的那件事处理掉。`);
    }

    return `<phone_note title="${escapeAttr(themeTitle)}" updated_at="${updatedLabel}">\n${lines.join("\n\n")}\n</phone_note>`;
  }

  async function requestGeneratedNote(topicHint) {
    if (state.generating.notes) return;
    state.generating.notes = true;
    state.statusHints.notes = "正在生成随记…";
    renderNotes();

    const userPrompt = buildUserPromptForApp("notes", { topic: topicHint });
    const { rawOutput, usedRemote } = await callUnifiedEngine("notes", userPrompt, () =>
      generateFallbackNote(state.persona, topicHint)
    );

    const parsed = parsePhoneNoteXml(rawOutput);
    const now = new Date();
    const hm = `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`;
    const noteTitle = (parsed && parsed.title) || (String(topicHint || "").trim() || "新随记");
    const noteUpdated = (parsed && parsed.updated) || `今天 ${hm}`;
    const noteBody = (parsed && parsed.body) || rawOutput.trim();
    const preview = noteBody.replace(/\s+/g, " ").slice(0, 38) + (noteBody.length > 38 ? "……" : "");
    const uploadedSnapshot = state.uploadedFiles.notes ? Object.assign({}, state.uploadedFiles.notes) : null;

    notesData.unshift({
      id: `n-${Date.now()}`,
      title: noteTitle,
      updated: noteUpdated,
      preview,
      body: noteBody,
      sourceFile: uploadedSnapshot
    });

    recordAppActivity("notes", `${noteTitle}：${preview}`);
    state.generating.notes = false;
    state.statusHints.notes = usedRemote
      ? "已由模型按统一提示词生成（finalPrompt 已输出至 console）"
      : "已按统一提示词本地生成（finalPrompt 已输出至 console）";
    renderNotes();
  }

  function renderNotes() {
    const pageNotes = document.getElementById("page-notes");
    if (!pageNotes) return;
    const scrollEl = pageNotes.querySelector(".app-scroll");
    if (!scrollEl) return;

    const shell = isShellMode(state.persona);
    const badgeText = shell ? "空壳模式（中性便签）" : `已挂载：${state.persona.name}`;
    const uploaded = state.uploadedFiles.notes;

    scrollEl.innerHTML = `
      <div class="note-gen-bar">
        <div class="note-gen-top">
          <span class="gen-status-pill ${shell ? "is-shell" : ""}">${escapeHtml(badgeText)}</span>
          <button class="pill-btn" id="notes-goto-persona-btn" type="button">挂载设置</button>
        </div>
        <div class="note-gen-row">
          <input type="text" id="note-topic-input" placeholder="可选主题（如：深夜失眠 / 复习进度 / 买菜清单）" />
          <button class="send-btn" id="note-generate-btn" type="button" ${state.generating.notes ? "disabled" : ""}>
            ${state.generating.notes ? "生成中" : "生成随记"}
          </button>
        </div>
        <div class="upload-strip">
          <label class="upload-label-btn" for="note-file-input">上传 .txt / .md
            <input class="upload-file-input" id="note-file-input" type="file" accept=".txt,.md,text/plain,text/markdown" />
          </label>
          ${uploaded
            ? `<button class="pill-btn" id="note-clear-upload-btn" type="button">清除文件 (${escapeHtml(uploaded.name)})</button>`
            : `<span class="note-gen-hint">≤4000字符 · 原样注入提示词</span>`
          }
        </div>
        <div class="note-gen-hint">${escapeHtml(state.statusHints.notes || "点击“生成随记”将调用 buildSystemPrompt(card) 并在控制台打印 finalPrompt。")}</div>
      </div>
      ${uploaded ? `
        <div class="uploaded-file-card">
          <div class="uploaded-file-head">
            <span>已注入原文：${escapeHtml(uploaded.name)}</span>
            <span>${uploaded.content.length} 字符${uploaded.truncated ? "（已截断）" : ""}</span>
          </div>
          <div class="uploaded-file-preview">${escapeHtml(uploaded.content)}</div>
        </div>` : ""}
      <div class="list-group" id="notes-list"></div>
    `;

    const listEl = document.getElementById("notes-list");
    listEl.innerHTML = notesData
      .map(
        (n) => `
      <button class="list-card" data-note-id="${n.id}" type="button">
        <span class="card-main">
          <div class="card-title">${escapeHtml(n.title)}</div>
          <div class="card-sub">${escapeHtml(n.preview)}</div>
        </span>
        <span class="card-meta">${escapeHtml(n.updated)}</span>
      </button>`
      )
      .join("");

    document.getElementById("notes-goto-persona-btn").addEventListener("click", () => openApp("settings"));

    document.getElementById("note-generate-btn").addEventListener("click", () => {
      const topicEl = document.getElementById("note-topic-input");
      requestGeneratedNote(topicEl ? topicEl.value : "");
    });

    document.getElementById("note-topic-input").addEventListener("keydown", (e) => {
      if (e.key === "Enter") requestGeneratedNote(e.target.value);
    });

    document.getElementById("note-file-input").addEventListener("change", (e) => {
      const file = e.target.files && e.target.files[0];
      handleTextFileUpload(file, "notes", (res) => {
        if (res) {
          state.statusHints.notes = `已载入 ${res.name}（${res.content.length} 字符），点击“生成随记”将注入 <uploaded_file>。`;
        }
        renderNotes();
      });
    });

    const clearUploadBtn = document.getElementById("note-clear-upload-btn");
    if (clearUploadBtn) {
      clearUploadBtn.addEventListener("click", () => {
        state.uploadedFiles.notes = null;
        state.statusHints.notes = "已移除上传文件。";
        renderNotes();
      });
    }

    listEl.addEventListener("click", (e) => {
      const btn = e.target.closest("[data-note-id]");
      if (!btn) return;
      const note = notesData.find((n) => n.id === btn.getAttribute("data-note-id"));
      if (!note) return;

      document.getElementById("notes-detail-title").textContent = note.title;
      document.getElementById("notes-detail-body").innerHTML = `
        <div style="font-size:11px;color:var(--text-muted);margin-bottom:10px;">最后更新：${escapeHtml(note.updated)}</div>
        <div class="note-article" style="margin-bottom:12px;">${escapeHtml(note.body)}</div>
        ${note.sourceFile ? `
          <div class="section-title">关联上传原文（保留未改）</div>
          <div class="uploaded-file-card">
            <div class="uploaded-file-head">
              <span>${escapeHtml(note.sourceFile.name)}</span>
              <span>${note.sourceFile.content.length} 字符</span>
            </div>
            <div class="uploaded-file-preview">${escapeHtml(note.sourceFile.content)}</div>
          </div>` : ""}`;
      showPage("page-notes-detail", true);
    });
  }

  /* -------------------- 10. 相册（暗黑 / 加密照片） -------------------- */
  function renderGallery() {
    const gridEl = document.getElementById("gallery-grid");
    gridEl.innerHTML = galleryData
      .map(
        (p) => `
      <button class="photo-tile ${p.encrypted ? "encrypted" : ""}" data-photo-id="${p.id}" style="background:${p.gradient};" type="button">
        <span class="photo-code">${p.code}</span>
        <span class="card-sub" style="font-size:10px;">${escapeHtml(p.title)}</span>
      </button>`
      )
      .join("");
  }

  document.getElementById("gallery-grid").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-photo-id]");
    if (!btn) return;
    const photo = galleryData.find((p) => p.id === btn.getAttribute("data-photo-id"));
    if (!photo) return;

    const body = document.getElementById("gallery-detail-body");
    body.innerHTML = `
      <div class="photo-preview-box" style="background:${photo.gradient};">
        <span>${photo.code} · ${escapeHtml(photo.title)}</span>
      </div>
      <div class="detail-panel" style="margin-bottom:12px;">
        <div class="detail-row"><span class="detail-key">拍摄时间</span><span class="detail-val">${photo.date}</span></div>
        <div class="detail-row"><span class="detail-key">记录设备</span><span class="detail-val">${escapeHtml(photo.device)}</span></div>
        <div class="detail-row"><span class="detail-key">画面说明</span><span class="detail-val">${escapeHtml(photo.desc)}</span></div>
      </div>
      ${
        photo.encrypted
          ? `<button class="pill-btn primary-mono" id="unlock-secret-photo" type="button" style="width:100%;padding:10px;">解密暗格附注</button>
             <div class="note-article" id="secret-photo-note" style="display:none;margin-top:10px;">${escapeHtml(photo.secretNote || "")}</div>`
          : ""
      }
    `;

    const unlockBtn = document.getElementById("unlock-secret-photo");
    if (unlockBtn) {
      unlockBtn.addEventListener("click", () => {
        document.getElementById("secret-photo-note").style.display = "block";
        unlockBtn.textContent = "已解锁 · 暗格只读";
        unlockBtn.disabled = true;
      });
    }

    showPage("page-gallery-detail", true);
  });

  /* -------------------- 11. 日历 / 日程 -------------------- */
  function renderCalendar() {
    const listEl = document.getElementById("calendar-list");
    listEl.innerHTML = calendarData
      .map(
        (d) => `
      <button class="cal-day-card" data-cal-id="${d.id}" type="button">
        <span class="cal-day-num">${d.day}</span>
        <span class="card-main">
          <div class="card-title">${d.weekday}</div>
          <div class="card-sub">${escapeHtml(d.summary)}</div>
        </span>
        <span class="card-meta">${d.events.length} 项</span>
      </button>`
      )
      .join("");
  }

  document.getElementById("calendar-list").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-cal-id]");
    if (!btn) return;
    const dayObj = calendarData.find((d) => d.id === btn.getAttribute("data-cal-id"));
    if (!dayObj) return;

    document.getElementById("calendar-detail-body").innerHTML = `
      <div class="calendar-month-bar">10月${dayObj.day}日 · ${dayObj.weekday}</div>
      <div class="list-group">
        ${dayObj.events
          .map(
            (ev) => `
          <div class="detail-panel">
            <div style="font-size:12px;color:var(--text-muted);margin-bottom:4px;">${ev.time}</div>
            <div style="font-size:14px;font-weight:600;margin-bottom:4px;">${escapeHtml(ev.title)}</div>
            <div style="font-size:12px;color:var(--text-secondary);">${escapeHtml(ev.note)}</div>
          </div>`
          )
          .join("")}
      </div>`;
    showPage("page-calendar-detail", true);
  });

  /* -------------------- 12. 电话 / 短信 / 音乐（接入统一引擎）/ 地图 / 天气 / 时钟 / 文件 / 相机 -------------------- */
  const dialDisplay = document.getElementById("phone-dial-display");
  document.getElementById("phone-dial-pad").addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-digit]");
    if (!btn) return;
    if (state.dialNumber.length < 15) {
      state.dialNumber += btn.getAttribute("data-digit");
      dialDisplay.textContent = state.dialNumber;
    }
  });
  document.getElementById("phone-clear-btn").addEventListener("click", () => {
    state.dialNumber = "";
    dialDisplay.textContent = "输入号码或选择通话记录";
  });
  document.getElementById("phone-call-btn").addEventListener("click", () => {
    const target = state.dialNumber || "138-0419-0712";
    dialDisplay.textContent = `正在静音接通：${target} …`;
    setTimeout(() => {
      dialDisplay.textContent = `已接通（仅保留波形）：${target}`;
    }, 900);
  });
  document.getElementById("phone-recents").innerHTML = phoneRecentsData
    .map(
      (r) => `
    <button class="list-card" data-call-num="${r.number}" type="button">
      <span class="card-main">
        <div class="card-title">${r.name}</div>
        <div class="card-sub">${r.number} · ${r.type}</div>
      </span>
      <span class="card-meta">${r.time}</span>
    </button>`
    )
    .join("");
  document.getElementById("phone-recents").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-call-num]");
    if (!btn) return;
    state.dialNumber = btn.getAttribute("data-call-num");
    dialDisplay.textContent = state.dialNumber;
  });

  document.getElementById("sms-list").innerHTML = smsData
    .map(
      (s) => `
    <div class="detail-panel">
      <div class="moment-head">
        <span class="moment-author">${s.sender}</span>
        <span class="moment-time">${s.time}</span>
      </div>
      <div style="font-size:13px;color:var(--text-secondary);line-height:1.55;">${escapeHtml(s.text)}</div>
    </div>`
    )
    .join("");

  function generateFallbackMusic(card, moodHint) {
    if (isShellMode(card)) {
      const neutralPool = [
        { track: "Rain on Windowpane", artist: "Ambient Loop", note: "干净的雨声循环，适合专心做事或放空。" },
        { track: "White Noise No.04", artist: "Daily Tape", note: "平稳的白噪音底噪，不抢注意力。" }
      ];
      const pick = neutralPool[Math.floor(Math.random() * neutralPool.length)];
      return `<phone_music track="${escapeAttr(pick.track)}" artist="${escapeAttr(pick.artist)}" source="card_recommended">\n  <now_playing_note>${pick.note}</now_playing_note>\n</phone_music>`;
    }

    const v = extractPersonaVoice(card);
    let track = "Slow Pulse in Monochrome";
    let artist = `${v.name} · Private Tape`;
    let note = "";

    if (v.isInsomnia) {
      track = "02:40 Ceiling Fan";
      artist = "Low hum Session";
      note = v.location ? `关掉${v.location}的顶灯之后，只听得见这种低频声响。` : "翻身睡不着的时候，拿来压住屋里太空的安静。";
    } else if (v.isStudy) {
      track = "Graphite & Page Turn";
      artist = "Desk Study Quartet";
      note = "没有歌词打扰，刚好够撑完两套题的节奏。";
    } else if (v.isTravel) {
      track = "Platform 03 Rain";
      artist = "Transit Field";
      note = v.location ? `配得上${v.location}一路的风声，塞上耳机就能走一段。` : "适合靠着车窗看路灯往后退的配乐。";
    } else if (v.isRational) {
      track = "Metronome in Ash";
      artist = "Minimal Ensemble";
      note = v.firstTrait ? `节奏干净利落，正合${v.firstTrait}时的心境。` : "没有多余旋律，听着不会心烦。";
    } else {
      track = moodHint ? `${moodHint} · Tape` : "After Midnight Tape";
      artist = "Nocturne Loom";
      note = v.firstSpeech || "挑了一首顺耳的调子，先放着听完这一遍。";
    }

    return `<phone_music track="${escapeAttr(track)}" artist="${escapeAttr(artist)}" source="card_recommended">\n  <now_playing_note>${note}</now_playing_note>\n</phone_music>`;
  }

  async function requestGeneratedMusic(moodHint) {
    if (state.generating.music) return;
    state.generating.music = true;
    state.statusHints.music = "正在生成角色推荐曲目…";
    renderMusic();

    const userPrompt = buildUserPromptForApp("music", { mood: moodHint });
    const { rawOutput, usedRemote } = await callUnifiedEngine("music", userPrompt, () =>
      generateFallbackMusic(state.persona, moodHint)
    );

    const parsed = parsePhoneMusicXml(rawOutput);
    const trackTitle = (parsed && parsed.track) || "Untitled Monochrome";
    const artistName = (parsed && parsed.artist) || "Card Recommended";
    const noteText = (parsed && parsed.note) || rawOutput.trim();

    musicTracks.unshift({
      title: trackTitle,
      artist: `${artistName} · 推荐`,
      duration: "04:08",
      note: noteText
    });
    state.activeTrackIndex = 0;
    state.musicPlaying = true;
    state.musicNowPlayingNote = noteText;

    recordAppActivity("music", `正在播放《${trackTitle}》—— ${noteText}`);
    state.generating.music = false;
    state.statusHints.music = usedRemote
      ? "已由模型生成推荐曲目（finalPrompt 已输出至 console）"
      : "已按统一提示词生成推荐曲目（finalPrompt 已输出至 console）";
    renderMusic();
  }

  function ensureMusicEngineUI() {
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

    let genBar = document.getElementById("music-gen-bar");
    if (!genBar) {
      genBar = document.createElement("div");
      genBar.id = "music-gen-bar";
      genBar.className = "note-gen-bar";
      genBar.style.marginTop = "12px";
      scrollEl.insertBefore(genBar, scrollEl.querySelector(".section-title"));
    }

    const shell = isShellMode(state.persona);
    const badgeText = shell ? "空壳模式（中性推荐）" : `已挂载：${state.persona.name}`;
    const track = musicTracks[state.activeTrackIndex];
    const displayNote = track.note || state.musicNowPlayingNote;

    if (noteBox) {
      noteBox.innerHTML = `
        <div class="now-playing-note-tag">NOW PLAYING NOTE</div>
        <div>${escapeHtml(displayNote)}</div>
      `;
    }

    genBar.innerHTML = `
      <div class="note-gen-top">
        <span class="gen-status-pill ${shell ? "is-shell" : ""}">${escapeHtml(badgeText)}</span>
        <button class="pill-btn" id="music-goto-persona-btn" type="button">挂载设置</button>
      </div>
      <div class="note-gen-row">
        <input type="text" id="music-mood-input" placeholder="可选心境（如：睡前 / 雨声 / 专注）" />
        <button class="send-btn" id="music-recommend-btn" type="button" ${state.generating.music ? "disabled" : ""}>
          ${state.generating.music ? "推荐中" : "角色推荐"}
        </button>
      </div>
      <div class="note-gen-hint">${escapeHtml(state.statusHints.music || "点击“角色推荐”基于同一人格生成曲目与短评。")}</div>
    `;

    document.getElementById("music-goto-persona-btn").addEventListener("click", () => openApp("settings"));
    document.getElementById("music-recommend-btn").addEventListener("click", () => {
      const inp = document.getElementById("music-mood-input");
      requestGeneratedMusic(inp ? inp.value : "");
    });
    document.getElementById("music-mood-input").addEventListener("keydown", (e) => {
      if (e.key === "Enter") requestGeneratedMusic(e.target.value);
    });
  }

  function renderMusic() {
    const track = musicTracks[state.activeTrackIndex];
    document.getElementById("music-now-title").textContent = track.title;
    document.getElementById("music-now-artist").textContent = track.artist;
    document.getElementById("vinyl-disc").classList.toggle("spinning", state.musicPlaying);

    document.getElementById("music-list").innerHTML = musicTracks
      .map(
        (t, idx) => `
      <button class="list-card" data-track-idx="${idx}" type="button" style="${idx === state.activeTrackIndex ? "border-color:var(--mono-white);" : ""}">
        <span class="card-main">
          <div class="card-title">${escapeHtml(t.title)}</div>
          <div class="card-sub">${escapeHtml(t.artist)}</div>
        </span>
        <span class="card-meta">${idx === state.activeTrackIndex && state.musicPlaying ? "播放中" : t.duration}</span>
      </button>`
      )
      .join("");

    ensureMusicEngineUI();
  }
  document.getElementById("music-toggle-btn").addEventListener("click", () => {
    state.musicPlaying = !state.musicPlaying;
    renderMusic();
  });
  document.getElementById("music-list").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-track-idx]");
    if (!btn) return;
    state.activeTrackIndex = Number(btn.getAttribute("data-track-idx"));
    state.musicPlaying = true;
    renderMusic();
  });

  document.getElementById("map-places").innerHTML = mapPlacesData
    .map(
      (p) => `
    <div class="detail-panel">
      <div class="moment-head">
        <span class="moment-author">${p.name}</span>
        <span class="moment-time">${p.dist}</span>
      </div>
      <div style="font-size:12px;color:var(--text-secondary);line-height:1.5;">${p.desc}</div>
    </div>`
    )
    .join("");

  document.getElementById("weather-forecast").innerHTML = weatherData
    .map(
      (w) => `
    <div class="list-card">
      <span class="card-main"><div class="card-title">${w.slot}</div><div class="card-sub">${w.cond}</div></span>
      <span class="card-meta" style="font-size:15px;color:var(--text-primary);">${w.temp}</span>
    </div>`
    )
    .join("");

  function renderAlarms() {
    const box = document.getElementById("clock-alarms");
    box.innerHTML = alarmsData
      .map(
        (a) => `
      <button class="list-card" data-alarm-id="${a.id}" type="button">
        <span class="card-main">
          <div class="card-title">${a.time}</div>
          <div class="card-sub">${a.label}</div>
        </span>
        <span class="toggle-switch ${a.enabled ? "on" : ""}"></span>
      </button>`
      )
      .join("");
  }
  document.getElementById("clock-alarms").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-alarm-id]");
    if (!btn) return;
    const al = alarmsData.find((item) => item.id === btn.getAttribute("data-alarm-id"));
    if (al) {
      al.enabled = !al.enabled;
      renderAlarms();
    }
  });

  document.getElementById("files-list").innerHTML = filesData
    .map(
      (f) => `
    <div class="detail-panel">
      <div class="moment-head">
        <span class="moment-author">${f.name}</span>
        <span class="moment-time">${f.size} · ${f.date}</span>
      </div>
      <div style="font-size:12px;color:var(--text-secondary);line-height:1.5;">${f.preview}</div>
    </div>`
    )
    .join("");

  document.getElementById("camera-filter-btn").addEventListener("click", () => {
    state.cameraFilterIndex = (state.cameraFilterIndex + 1) % cameraFilters.length;
    const f = cameraFilters[state.cameraFilterIndex];
    document.getElementById("camera-filter-label").textContent = `滤镜：${f.name}`;
    document.getElementById("camera-viewfinder").style.background = f.bg;
  });

  document.getElementById("camera-shutter-btn").addEventListener("click", () => {
    const vf = document.getElementById("camera-viewfinder");
    vf.style.opacity = "0.25";
    setTimeout(() => {
      vf.style.opacity = "1";
    }, 120);

    const f = cameraFilters[state.cameraFilterIndex];
    const newId = `p${galleryData.length + 1}`;
    const code = `IMG_04${20 + galleryData.length}`;
    galleryData.unshift({
      id: newId,
      code,
      title: `新拍摄 · ${f.name}`,
      encrypted: false,
      gradient: f.bg,
      date: "刚刚",
      device: "Elowen Mono 35mm",
      desc: "按下快门瞬间截取的一帧安静黑白光线，已同步存入相册。"
    });
    renderGallery();
    document.getElementById("camera-filter-label").textContent = `已保存 ${code} 至相册`;
  });

  /* -------------------- 13. 设置（含 PNG 角色卡导入 + 手动人格表单） / 健康 / 学习阅读 / 家园 / 小游戏 -------------------- */
  let settingsFeedback = "";

  function renderPngReportHtml() {
    const rep = state.lastPngParseReport;
    if (!rep) return "";
    if (!rep.ok) {
      return `
        <div class="png-parse-report is-error">
          <strong>解析失败</strong>
          <span>${escapeHtml(rep.error)}</span>
        </div>`;
    }
    const c = rep.card;
    return `
      <div class="png-parse-report">
        <strong>解析成功（数据块：${escapeHtml(rep.sourceChunk)}）· 角色名：${escapeHtml(c.name || "（空）")}</strong>
        <span>字数统计：traits ${c.traits.length} 字 · scenario ${c.scenario.length} 字 · speech_examples ${c.speech_examples.length} 字 · location ${c.location.length} 字</span>
      </div>`;
  }

  function renderSettings() {
    const body = document.getElementById("settings-body");
    const p = state.persona;
    const shell = isShellMode(p);
    const statusLabel = shell ? "空壳模式（未填角色名）" : `已挂载：${p.name}`;

    body.innerHTML = `
      <div class="section-title">人格挂载（PNG 角色卡 / 手动表单）</div>
      <div class="persona-panel" id="persona-mount-panel">
        <div class="persona-status-bar">
          <span class="gen-status-pill ${shell ? "is-shell" : ""}">${escapeHtml(statusLabel)}</span>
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
          <textarea class="persona-textarea" id="persona-traits" placeholder="例如：克制、记仇、口硬心软（PNG 解析时自动填入 personality + description）">${escapeHtml(p.traits)}</textarea>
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
          <button class="pill-btn" id="persona-clear-btn" type="button">清空（回空壳）</button>
          <button class="pill-btn primary-mono" id="persona-save-btn" type="button">保存挂载</button>
        </div>
        <div class="persona-feedback" id="persona-feedback">${escapeHtml(settingsFeedback)}</div>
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

      <div class="section-title">设备信息</div>
      <div class="detail-panel" style="margin-bottom:12px;">
        <div class="detail-row"><span class="detail-key">设备名称</span><span class="detail-val">Elowen · 缓慢生长的小机</span></div>
        <div class="detail-row"><span class="detail-key">外观主题</span><span class="detail-val">极简黑白 · 微暗黑模式</span></div>
        <div class="detail-row"><span class="detail-key">当前电量</span><span class="detail-val">${state.battery}%（充放电平稳）</span></div>
        <div class="detail-row"><span class="detail-key">存储空间</span><span class="detail-val">14.2 GB / 64 GB</span></div>
      </div>

      <div class="section-title">今日 App 使用时长</div>
      <div class="detail-panel" style="margin-bottom:12px;">
        <div class="detail-row"><span class="detail-key">备忘录</span><span class="detail-val">54 分钟</span></div>
        <div class="detail-row"><span class="detail-key">社交聊天</span><span class="detail-val">38 分钟</span></div>
        <div class="detail-row"><span class="detail-key">音乐（白噪音）</span><span class="detail-val">1 小时 12 分钟</span></div>
        <div class="detail-row"><span class="detail-key">相册暗房</span><span class="detail-val">21 分钟</span></div>
      </div>

      <div class="section-title">Elowen 角色人设开关</div>
      <div class="list-group">
        ${renderSettingToggle("silentGrowth", "缓慢生长节律", "开启后对话与备忘录随夜色自然累加")}
        ${renderSettingToggle("nightCurtain", "十点后柔暗护眼", "自动调低强白对比，保留银灰轮廓")}
        ${renderSettingToggle("whisperLog", "隐秘碎念存档", "将零散短句自动折入备忘录草稿")}
        ${renderSettingToggle("lowBatteryGuard", "低功耗静默待机", "电量低于 20% 时屏蔽无关弹窗")}
      </div>
    `;

    document.getElementById("persona-png-input").addEventListener("change", async (e) => {
      const file = e.target.files && e.target.files[0];
      if (!file) return;
      const result = await parseCharacterCard(file);
      state.lastPngParseReport = result;

      if (result.ok) {
        // 统一写入 card 对象并回填表单 + 立即生效，同时允许用户手动修正后再点保存
        state.persona = savePersona(result.card);
        const finalPrompt = buildSystemPrompt(state.persona);
        console.log("[Elowen][PNG] finalPrompt:", finalPrompt);
        settingsFeedback = `已从 PNG 载入「${state.persona.name || "未命名"}」并回填表单，可直接去四个 App 使用或修改后保存。`;
        renderSettings();
        renderNotes();
        renderMusic();
        renderStudy();
      } else {
        settingsFeedback = result.error;
        renderSettings();
      }
    });

    document.getElementById("persona-save-btn").addEventListener("click", () => {
      const nextCard = {
        name: document.getElementById("persona-name").value,
        traits: document.getElementById("persona-traits").value,
        scenario: document.getElementById("persona-scenario").value,
        speech_examples: document.getElementById("persona-speech").value,
        location: document.getElementById("persona-location").value
      };
      state.persona = savePersona(nextCard);
      const finalPrompt = buildSystemPrompt(state.persona);
      console.log(finalPrompt);
      settingsFeedback = isShellMode(state.persona)
        ? "角色名为空，已保存为空壳模式（Prompt 已打印至 console）。"
        : `已保存并挂载「${state.persona.name}」（Prompt 已打印至 console）。`;
      renderSettings();
      renderNotes();
      renderMusic();
      renderStudy();
    });

    document.getElementById("persona-clear-btn").addEventListener("click", () => {
      state.persona = savePersona(getDefaultPersona());
      state.lastPngParseReport = null;
      const finalPrompt = buildSystemPrompt(state.persona);
      console.log(finalPrompt);
      settingsFeedback = "已清空人格字段，进入空壳模式。";
      renderSettings();
      renderNotes();
      renderMusic();
      renderStudy();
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
        : "已打印 buildSystemPrompt 结果至控制台（无 {{ }} 残留）。";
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

  function renderSettingToggle(key, title, desc) {
    const isOn = state.settings[key];
    return `
      <button class="list-card" data-setting-key="${key}" type="button">
        <span class="card-main">
          <div class="card-title">${title}</div>
          <div class="card-sub">${desc}</div>
        </span>
        <span class="toggle-switch ${isOn ? "on" : ""}"></span>
      </button>`;
  }

  document.getElementById("settings-body").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-setting-key]");
    if (!btn) return;
    const key = btn.getAttribute("data-setting-key");
    state.settings[key] = !state.settings[key];
    renderSettings();
  });

  function renderHealth() {
    document.getElementById("health-body").innerHTML = `
      <div class="detail-panel" style="margin-bottom:12px;">
        <div class="detail-row"><span class="detail-key">静息心率</span><span class="detail-val">62 bpm · 平缓</span></div>
        <div class="detail-row"><span class="detail-key">昨晚睡眠</span><span class="detail-val">6小时 48分（深睡 2小时10分）</span></div>
        <div class="detail-row"><span class="detail-key">今日步行</span><span class="detail-val">4,280 步 · 夜间散步为主</span></div>
        <div class="detail-row"><span class="detail-key">水分摄入</span><span class="detail-val">5 杯温水 · 偏少，建议再饮半杯</span></div>
      </div>
      <div class="note-article">身体观察：\n夜晚降温较快，指尖容易偏凉。保持室内微暖，睡前少看高对比屏幕。</div>
    `;
  }

  /* 学习 / 阅读批注（接入统一引擎 + .txt/.md 上传） */
  function generateFallbackReader(card, focusHint) {
    const uploaded = state.uploadedFiles.reader;
    const docTitle = uploaded ? uploaded.name : "《阴翳礼赞》";

    let quote = "把不必要的亮部按掉之后，物体的轮廓反而安稳下来。";
    if (uploaded && uploaded.content) {
      const sentences = extractSummaryBulletsFromText(uploaded.content);
      quote = sentences[0] || uploaded.content.slice(0, 72).trim();
    }

    if (isShellMode(card)) {
      const comment = uploaded
        ? "核心观点清晰，这一段交代了前后逻辑关系，可留作后续复核参考。"
        : "此处讨论光影对比与空间留白的关系，结构明确。";
      return `<phone_reader doc_title="${escapeAttr(docTitle)}">\n  <highlight text="${escapeAttr(quote)}">${comment}</highlight>\n</phone_reader>`;
    }

    const v = extractPersonaVoice(card);
    let comment = "";
    if (v.isRational) {
      comment = focusHint
        ? `这段把「${focusHint}」的边界划得很清楚，省掉了很多无用的猜测。`
        : "定义站得住脚，前后因果也扣得紧；真正管用的往往就是这种不绕弯子的句子。";
    } else if (v.isInsomnia) {
      comment = "夜深以后读到这句格外刺眼——越想把心思按下去，越容易在字缝里对上号。";
    } else {
      comment = v.firstSpeech
        ? `${v.firstSpeech} 读到这句的时候停了一下，像是把藏着的那层意思直接挑明了。`
        : "这一句的语气收得很轻，但落在心里偏偏带点余震。";
    }

    return `<phone_reader doc_title="${escapeAttr(docTitle)}">\n  <highlight text="${escapeAttr(quote)}">${comment}</highlight>\n</phone_reader>`;
  }

  async function requestGeneratedReader(focusHint) {
    if (state.generating.reader) return;
    state.generating.reader = true;
    state.statusHints.reader = "正在生成阅读批注…";
    renderStudy();

    const userPrompt = buildUserPromptForApp("reader", { focus: focusHint });
    const { rawOutput, usedRemote } = await callUnifiedEngine("reader", userPrompt, () =>
      generateFallbackReader(state.persona, focusHint)
    );

    const parsed = parsePhoneReaderXml(rawOutput);
    const docTitle = (parsed && parsed.docTitle)
      || (state.uploadedFiles.reader ? state.uploadedFiles.reader.name : "《阴翳礼赞》");
    const quote = (parsed && parsed.quote) || "（未提取到指定原文片段）";
    const comment = (parsed && parsed.comment) || rawOutput.trim();

    state.readerItems.unshift({
      id: `r-${Date.now()}`,
      docTitle,
      quote,
      comment
    });

    recordAppActivity("reader", `在《${docTitle}》批注：${comment}`);
    state.generating.reader = false;
    state.statusHints.reader = usedRemote
      ? "已由模型生成批注（finalPrompt 已输出至 console）"
      : "已按统一提示词本地生成批注（finalPrompt 已输出至 console）";
    renderStudy();
  }

  function renderStudy() {
    const shell = isShellMode(state.persona);
    const badgeText = shell ? "空壳模式（中性批注）" : `已挂载：${state.persona.name}`;
    const uploaded = state.uploadedFiles.reader;

    document.getElementById("study-body").innerHTML = `
      <div class="note-gen-bar">
        <div class="note-gen-top">
          <span class="gen-status-pill ${shell ? "is-shell" : ""}">${escapeHtml(badgeText)}</span>
          <button class="pill-btn" id="reader-goto-persona-btn" type="button">挂载设置</button>
        </div>
        <div class="note-gen-row">
          <input type="text" id="reader-focus-input" placeholder="可选批注角度（如：人物动机 / 核心概念）" />
          <button class="send-btn" id="reader-generate-btn" type="button" ${state.generating.reader ? "disabled" : ""}>
            ${state.generating.reader ? "批注中" : "生成批注"}
          </button>
        </div>
        <div class="upload-strip">
          <label class="upload-label-btn" for="reader-file-input">上传 .txt / .md
            <input class="upload-file-input" id="reader-file-input" type="file" accept=".txt,.md,text/plain,text/markdown" />
          </label>
          ${uploaded
            ? `<button class="pill-btn" id="reader-clear-upload-btn" type="button">清除文件 (${escapeHtml(uploaded.name)})</button>`
            : `<span class="note-gen-hint">≤4000字符 · 原文只读保留</span>`
          }
        </div>
        <div class="note-gen-hint">${escapeHtml(state.statusHints.reader || "支持上传 .txt/.md 文本并按当前人格生成批注。")}</div>
      </div>

      ${uploaded ? `
        <div class="uploaded-file-card">
          <div class="uploaded-file-head">
            <span>阅读原文：${escapeHtml(uploaded.name)}</span>
            <span>${uploaded.content.length} 字符${uploaded.truncated ? "（已截断）" : ""}</span>
          </div>
          <div class="uploaded-file-preview">${escapeHtml(uploaded.content)}</div>
        </div>` : ""}

      <div class="detail-panel" style="margin-bottom:12px;">
        <div class="detail-row"><span class="detail-key">正在阅读</span><span class="detail-val">${escapeHtml(uploaded ? uploaded.name : "《阴翳礼赞》（读至 68%）")}</span></div>
        <div class="detail-row"><span class="detail-key">批注记录</span><span class="detail-val">${state.readerItems.length} 条</span></div>
        <div class="detail-row"><span class="detail-key">夜间专注</span><span class="detail-val">35 分钟（无打断）</span></div>
      </div>

      <div class="section-title">划线与批注</div>
      ${state.readerItems
        .map(
          (item) => `
        <div class="reader-highlight-card">
          <div class="reader-doc-label">${escapeHtml(item.docTitle)}</div>
          <div class="reader-quote">${escapeHtml(item.quote)}</div>
          <div class="reader-comment">${escapeHtml(item.comment)}</div>
        </div>`
        )
        .join("")}
    `;

    document.getElementById("reader-goto-persona-btn").addEventListener("click", () => openApp("settings"));
    document.getElementById("reader-generate-btn").addEventListener("click", () => {
      const inp = document.getElementById("reader-focus-input");
      requestGeneratedReader(inp ? inp.value : "");
    });
    document.getElementById("reader-focus-input").addEventListener("keydown", (e) => {
      if (e.key === "Enter") requestGeneratedReader(e.target.value);
    });

    document.getElementById("reader-file-input").addEventListener("change", (e) => {
      const file = e.target.files && e.target.files[0];
      handleTextFileUpload(file, "reader", (res) => {
        if (res) {
          state.statusHints.reader = `已载入 ${res.name}（${res.content.length} 字符），点击“生成批注”将注入 <uploaded_file>。`;
        }
        renderStudy();
      });
    });

    const clearBtn = document.getElementById("reader-clear-upload-btn");
    if (clearBtn) {
      clearBtn.addEventListener("click", () => {
        state.uploadedFiles.reader = null;
        state.statusHints.reader = "已移除阅读文档。";
        renderStudy();
      });
    }
  }

  function renderHomeTasks() {
    const box = document.getElementById("homeapp-tasks");
    box.innerHTML = homeTasksData
      .map(
        (t) => `
      <button class="list-card" data-task-id="${t.id}" type="button">
        <span class="card-main">
          <div class="card-title" style="${t.done ? "text-decoration:line-through;color:var(--text-muted);" : ""}">${t.title}</div>
        </span>
        <span class="card-meta">${t.done ? "已完成" : "待完成"}</span>
      </button>`
      )
      .join("");
  }
  document.getElementById("homeapp-tasks").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-task-id]");
    if (!btn) return;
    const t = homeTasksData.find((item) => item.id === btn.getAttribute("data-task-id"));
    if (t) {
      t.done = !t.done;
      renderHomeTasks();
    }
  });

  // 小游戏：内置迷你黑白数字翻牌（可直接在页内游玩）+ 扩展入口
  let cardValues = ["I", "I", "II", "II", "III", "III"];
  let flippedIndices = [];
  let matchedIndices = [];

  function renderGames() {
    const listEl = document.getElementById("games-list");
    listEl.innerHTML = `
      <div class="detail-panel" style="margin-bottom:10px;">
        <div class="moment-head">
          <span class="moment-author">黑白静默翻牌 · 迷你版</span>
          <button class="pill-btn" id="game-reset-btn" type="button">重洗牌面</button>
        </div>
        <div style="display:grid;grid-template-columns:repeat(3,1fr);gap:8px;margin-top:8px;" id="mini-card-grid">
          ${cardValues
            .map((val, idx) => {
              const show = flippedIndices.includes(idx) || matchedIndices.includes(idx);
              return `<button class="dial-display" data-card-idx="${idx}" type="button" style="margin:0;padding:16px 0;${show ? "border-color:#fff;background:#1f1f23;" : "color:var(--text-muted);"}">${show ? val : "·"}</button>`;
            })
            .join("")}
        </div>
      </div>
      <button class="list-card" data-placeholder="if-branch" type="button">
        <span class="card-main"><div class="card-title">五子棋 · 对弈棋盘</div><div class="card-sub">预留双人及 AI 黑白棋局扩展入口</div></span>
        <span class="card-meta">扩展</span>
      </button>
      <button class="list-card" data-placeholder="dream-dungeon" type="button">
        <span class="card-main"><div class="card-title">梦境文字副本</div><div class="card-sub">凌晨三点的碎片收集冒险</div></span>
        <span class="card-meta">扩展</span>
      </button>
    `;
  }

  document.getElementById("games-list").addEventListener("click", (e) => {
    if (e.target.id === "game-reset-btn") {
      cardValues = cardValues.sort(() => Math.random() - 0.5);
      flippedIndices = [];
      matchedIndices = [];
      renderGames();
      return;
    }
    const cardBtn = e.target.closest("[data-card-idx]");
    if (!cardBtn) return;
    const idx = Number(cardBtn.getAttribute("data-card-idx"));
    if (flippedIndices.includes(idx) || matchedIndices.includes(idx) || flippedIndices.length >= 2) return;

    flippedIndices.push(idx);
    renderGames();

    if (flippedIndices.length === 2) {
      const [a, b] = flippedIndices;
      if (cardValues[a] === cardValues[b]) {
        matchedIndices.push(a, b);
        flippedIndices = [];
        renderGames();
      } else {
        setTimeout(() => {
          flippedIndices = [];
          renderGames();
        }, 650);
      }
    }
  });

  /* -------------------- 14. 工具函数与初始化 -------------------- */
  function escapeHtml(str) {
    return String(str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function escapeAttr(str) {
    return escapeHtml(str).replace(/'/g, "&#39;");
  }

  window.ElowenEngine = {
    parseCharacterCard,
    buildSystemPrompt,
    buildUserPromptForApp,
    getPersona: () => Object.assign({}, state.persona),
    setPersona: (card) => {
      state.persona = savePersona(card || getDefaultPersona());
      renderSettings();
      renderNotes();
      renderMusic();
      renderStudy();
      return state.persona;
    }
  };

  renderChatList();
  renderMoments();
  renderShop();
  renderBank();
  renderNotes();
  renderGallery();
  renderCalendar();
  renderMusic();
  renderAlarms();
  renderHomeTasks();
  renderGames();
  updateFloatingNav();
})();
