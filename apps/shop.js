/* =========================================================
   Elowen · 购物订单 APP（按角色卡 world 隔离 · 与钱包强一致）
   ========================================================= */

(function () {
  "use strict";

  const shopState = {
    filter: "all", // all | pending | paid | completed | cancelled
    highlightOrderId: null
  };

  function getEngine() {
    return window.ElowenEngine;
  }

  function getCurrentCardId() {
    const E = getEngine();
    return E ? E.globalState.activeCardId : null;
  }

  function roundMoney(val) {
    return Math.round((Number(val) || 0) * 100) / 100;
  }

  function formatMoney(val) {
    return roundMoney(val).toFixed(2);
  }

  function ensureShopWalletStructures(cardId) {
    const E = getEngine();
    if (!E || !cardId || !E.globalState.cards[cardId]) return null;
    const entry = E.globalState.cards[cardId];
    const world = entry.world;
    if (!Array.isArray(world.orders)) world.orders = [];
    if (!world.wallet || typeof world.wallet !== "object") {
      world.wallet = E.createDefaultWallet(entry.card);
    }
    const w = world.wallet;
    if (!w.currency) w.currency = "CNY";
    if (typeof w.balance !== "number" || Number.isNaN(w.balance)) w.balance = 0;
    if (!w.salary || typeof w.salary !== "object") {
      w.salary = E.extractSalaryFromCard(entry.card);
    }
    if (typeof w.salary.amount !== "number" || Number.isNaN(w.salary.amount)) w.salary.amount = 0;
    if (typeof w.salary.payday !== "number" || w.salary.payday < 1 || w.salary.payday > 31) w.salary.payday = 15;
    if (!w.salary.currency) w.salary.currency = w.currency;
    if (typeof w.allowOverdraft !== "boolean") w.allowOverdraft = false;
    if (typeof w.cursorDate !== "string") w.cursorDate = E.realityBridge.now().isoDate;
    if (!Array.isArray(w.transactions)) w.transactions = [];
    return world;
  }

  function getWorldTodayIso(cardId) {
    const E = getEngine();
    const realToday = E.realityBridge.now().isoDate;
    const world = ensureShopWalletStructures(cardId);
    if (world && world.virtualToday && world.virtualToday > realToday) {
      return world.virtualToday;
    }
    return realToday;
  }

  function formatOrderTime(ts, dateStr) {
    const d = new Date(ts);
    if (Number.isNaN(d.getTime())) return dateStr || "";
    const mm = String(d.getMonth() + 1).padStart(2, "0");
    const dd = String(d.getDate()).padStart(2, "0");
    const hh = String(d.getHours()).padStart(2, "0");
    const min = String(d.getMinutes()).padStart(2, "0");
    return `${mm}-${dd} ${hh}:${min}`;
  }

  function statusLabel(status) {
    const map = {
      pending: "待付款",
      paid: "已付款",
      shipped: "已发货",
      completed: "已完成",
      cancelled: "已取消"
    };
    return map[status] || status;
  }

  /* -------------------- 创建订单（聊天触发 / 手动） -------------------- */
  function createOrder(cardId, { item, amount, merchant, note, source, contactId }) {
    const E = getEngine();
    if (!E || !cardId || !E.globalState.cards[cardId]) return null;
    const world = ensureShopWalletStructures(cardId);
    const cleanItem = String(item || "").trim().slice(0, 60);
    const numAmount = roundMoney(amount);
    const cleanMerchant = String(merchant || "线上店铺").trim().slice(0, 40) || "线上店铺";
    if (!cleanItem || !Number.isFinite(numAmount) || numAmount <= 0) return null;

    const todayIso = getWorldTodayIso(cardId);
    const order = {
      id: `ord_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      item: cleanItem,
      amount: numAmount,
      merchant: cleanMerchant,
      note: String(note || "").trim().slice(0, 100),
      source: source === "chat" ? "chat" : "manual",
      contactId: contactId || null,
      status: "pending",
      createdAt: Date.now(),
      createdDate: todayIso,
      paidAt: null,
      paidDate: null,
      shippedDate: null,
      completedDate: null,
      cancelledAt: null
    };

    world.orders.unshift(order);
    E.persistCardArchive(cardId);

    if (getCurrentCardId() === cardId) {
      renderShop();
    }
    return order;
  }

  function createOrderFromChat(targetCardId, targetContactId, purchase) {
    if (!purchase || typeof purchase !== "object") return null;
    return createOrder(targetCardId, {
      item: purchase.item,
      amount: purchase.amount,
      merchant: purchase.merchant,
      note: "聊天确认下单",
      source: "chat",
      contactId: targetContactId
    });
  }

  /* -------------------- 付款 / 取消 / 确认收货 -------------------- */
  function payOrder(cardId, orderId) {
    const E = getEngine();
    const world = ensureShopWalletStructures(cardId);
    if (!world) return { ok: false, error: "尚未挂载角色卡" };

    const order = world.orders.find((o) => o.id === orderId);
    if (!order) return { ok: false, error: "订单不存在" };
    if (order.status !== "pending") return { ok: false, error: "仅待付款订单可付款" };

    const wallet = world.wallet;
    const cost = roundMoney(order.amount);

    if (!wallet.allowOverdraft && roundMoney(wallet.balance) < cost) {
      const msg = `余额不足（当前 ¥${formatMoney(wallet.balance)}，需 ¥${formatMoney(cost)}），付款失败`;
      E.showInPhoneToast(msg);
      return { ok: false, error: msg };
    }

    const todayIso = getWorldTodayIso(cardId);
    const nowTs = Date.now();
    wallet.balance = roundMoney(wallet.balance - cost);
    order.status = "paid";
    order.paidAt = nowTs;
    order.paidDate = todayIso;

    wallet.transactions.unshift({
      id: `tx_${nowTs}_${Math.random().toString(36).slice(2, 6)}`,
      type: "expense",
      amount: cost,
      time: nowTs,
      date: todayIso,
      title: `付款 · ${order.item}`,
      orderId: order.id,
      source: "other",
      balanceAfter: wallet.balance
    });

    if (E.appendWorldEvent) {
      E.appendWorldEvent(cardId, `支付订单「${order.item}」（¥${formatMoney(cost)}）`, order.contactId ? [order.contactId] : []);
    }

    E.persistCardArchive(cardId);
    E.showInPhoneToast(`付款成功：-¥${formatMoney(cost)}`);
    renderShop();
    if (window.ElowenWallet && typeof window.ElowenWallet.render === "function") {
      window.ElowenWallet.render();
    }
    return { ok: true };
  }

  function cancelOrder(cardId, orderId) {
    const E = getEngine();
    const world = ensureShopWalletStructures(cardId);
    if (!world) return;
    const order = world.orders.find((o) => o.id === orderId);
    if (!order) return;

    const nowTs = Date.now();
    const todayIso = getWorldTodayIso(cardId);

    if (order.status === "pending") {
      order.status = "cancelled";
      order.cancelledAt = nowTs;
      E.persistCardArchive(cardId);
      E.showInPhoneToast("已取消待付款订单");
    } else if (order.status === "paid") {
      const refund = roundMoney(order.amount);
      order.status = "cancelled";
      order.cancelledAt = nowTs;
      world.wallet.balance = roundMoney(world.wallet.balance + refund);
      world.wallet.transactions.unshift({
        id: `tx_ref_${nowTs}_${Math.random().toString(36).slice(2, 6)}`,
        type: "income",
        amount: refund,
        time: nowTs,
        date: todayIso,
        title: `订单退款 · ${order.item}`,
        orderId: order.id,
        source: "other",
        balanceAfter: world.wallet.balance
      });
      E.persistCardArchive(cardId);
      E.showInPhoneToast(`订单已取消，退款 +¥${formatMoney(refund)}`);
    }

    renderShop();
    if (window.ElowenWallet && typeof window.ElowenWallet.render === "function") {
      window.ElowenWallet.render();
    }
  }

  function confirmReceiveOrder(cardId, orderId) {
    const E = getEngine();
    const world = ensureShopWalletStructures(cardId);
    if (!world) return;
    const order = world.orders.find((o) => o.id === orderId);
    if (!order || (order.status !== "paid" && order.status !== "shipped")) return;
    order.status = "completed";
    order.completedDate = getWorldTodayIso(cardId);
    E.persistCardArchive(cardId);
    E.showInPhoneToast("已确认收货，订单完成");
    renderShop();
  }

  /* -------------------- 渲染购物订单页 -------------------- */
  function renderShop() {
    const E = getEngine();
    const pageEl = document.getElementById("page-shop");
    const headerActions = document.getElementById("shop-header-actions");
    const bodyEl = document.getElementById("shop-scroll-body");
    if (!E || !pageEl || !bodyEl) return;

    const cardId = getCurrentCardId();
    const titleEl = pageEl.querySelector(".app-header h2");
    if (titleEl) {
      titleEl.textContent = cardId ? `购物订单 · ${E.getActiveCard().name}` : "购物订单";
    }

    if (headerActions) {
      headerActions.innerHTML = `
        <button class="pill-btn" id="shop-goto-wallet-btn" type="button" ${!cardId ? "disabled" : ""}>钱包</button>
        <button class="pill-btn primary-mono" id="shop-new-order-btn" type="button" ${!cardId ? "disabled" : ""}>+ 新建订单</button>
      `;
      document.getElementById("shop-goto-wallet-btn").addEventListener("click", () => E.openApp("bank"));
      document.getElementById("shop-new-order-btn").addEventListener("click", openNewOrderSheet);
    }

    if (!cardId) {
      bodyEl.innerHTML = `
        <div class="chat-empty-state">
          <div class="chat-empty-title">尚未挂载角色卡</div>
          <div class="chat-empty-desc">尚未挂载角色卡，无法加载该世界的购物订单与账单关联数据。</div>
          <button class="pill-btn primary-mono" id="shop-goto-char-btn" type="button">前往 CHAR 挂载角色卡</button>
        </div>
      `;
      document.getElementById("shop-goto-char-btn").addEventListener("click", () => E.openApp("settings"));
      return;
    }

    const world = ensureShopWalletStructures(cardId);
    const wallet = world.wallet;
    const orders = world.orders || [];

    const tabs = [
      { key: "all", label: "全部" },
      { key: "pending", label: "待付款" },
      { key: "paid", label: "已付款" },
      { key: "completed", label: "已完成" },
      { key: "cancelled", label: "已取消" }
    ];

    const filtered = orders.filter((o) => {
      if (shopState.filter === "all") return true;
      if (shopState.filter === "paid") return o.status === "paid" || o.status === "shipped";
      return o.status === shopState.filter;
    });

    bodyEl.innerHTML = `
      <div class="shop-balance-strip">
        <span>可用余额：<strong>¥ ${formatMoney(wallet.balance)}</strong></span>
        <span class="note-gen-hint">日期：${E.escapeHtml(getWorldTodayIso(cardId))}</span>
      </div>

      <div class="shop-filter-tabs" id="shop-filter-tabs">
        ${tabs
          .map(
            (t) => `<button class="shop-tab-btn ${shopState.filter === t.key ? "is-active" : ""}" data-shop-filter="${t.key}" type="button">${t.label}</button>`
          )
          .join("")}
      </div>

      <div class="shop-order-list" id="shop-order-list">
        ${
          filtered.length === 0
            ? `<div class="chat-empty-state">
                 <div class="chat-empty-title">暂无${shopState.filter === "all" ? "" : tabs.find((t) => t.key === shopState.filter).label}订单</div>
                 <div class="chat-empty-desc">可在聊天中向联系人下单，或点击右上角「+ 新建订单」手动创建。</div>
               </div>`
            : filtered.map((o) => renderOrderCardHtml(o)).join("")
        }
      </div>
    `;

    document.getElementById("shop-filter-tabs").addEventListener("click", (e) => {
      const btn = e.target.closest("[data-shop-filter]");
      if (!btn) return;
      shopState.filter = btn.getAttribute("data-shop-filter");
      shopState.highlightOrderId = null;
      renderShop();
    });

    const listEl = document.getElementById("shop-order-list");
    listEl.addEventListener("click", (e) => {
      const payBtn = e.target.closest("[data-pay-order]");
      if (payBtn) {
        payOrder(cardId, payBtn.getAttribute("data-pay-order"));
        return;
      }
      const cancelBtn = e.target.closest("[data-cancel-order]");
      if (cancelBtn) {
        cancelOrder(cardId, cancelBtn.getAttribute("data-cancel-order"));
        return;
      }
      const recvBtn = e.target.closest("[data-recv-order]");
      if (recvBtn) {
        confirmReceiveOrder(cardId, recvBtn.getAttribute("data-recv-order"));
      }
    });

    if (shopState.highlightOrderId) {
      const targetEl = listEl.querySelector(`[data-order-card-id="${CSS.escape(shopState.highlightOrderId)}"]`);
      if (targetEl) {
        targetEl.scrollIntoView({ behavior: "smooth", block: "center" });
      }
    }
  }

  function renderOrderCardHtml(o) {
    const E = getEngine();
    const isHL = shopState.highlightOrderId === o.id;
    let actionsHtml = "";
    if (o.status === "pending") {
      actionsHtml = `
        <button class="pill-btn" data-cancel-order="${E.escapeAttr(o.id)}" type="button">取消</button>
        <button class="pill-btn primary-mono" data-pay-order="${E.escapeAttr(o.id)}" type="button">确认付款</button>
      `;
    } else if (o.status === "paid") {
      actionsHtml = `
        <button class="pill-btn" data-cancel-order="${E.escapeAttr(o.id)}" type="button">取消退款</button>
        <button class="pill-btn primary-mono" data-recv-order="${E.escapeAttr(o.id)}" type="button">确认收货</button>
      `;
    } else if (o.status === "shipped") {
      actionsHtml = `
        <button class="pill-btn primary-mono" data-recv-order="${E.escapeAttr(o.id)}" type="button">确认收货</button>
      `;
    }

    return `
      <article class="ecom-order-card ${isHL ? "is-highlighted" : ""}" data-order-card-id="${E.escapeAttr(o.id)}">
        <div class="ecom-order-head">
          <span class="ecom-merchant">${E.escapeHtml(o.merchant)} <small>${o.source === "chat" ? "· 聊天订单" : "· 手动"}</small></span>
          <span class="ecom-status st-${E.escapeAttr(o.status)}">${statusLabel(o.status)}</span>
        </div>
        <div class="ecom-order-body">
          <div class="ecom-item-name">${E.escapeHtml(o.item)}</div>
          <div class="ecom-item-price">¥ ${formatMoney(o.amount)}</div>
        </div>
        ${o.note ? `<div class="ecom-order-note">备注：${E.escapeHtml(o.note)}</div>` : ""}
        <div class="ecom-order-foot">
          <span class="ecom-order-time">${E.escapeHtml(formatOrderTime(o.createdAt, o.createdDate))}</span>
          <div class="gen-btn-group">${actionsHtml}</div>
        </div>
      </article>
    `;
  }

  /* -------------------- 手动新建订单弹窗 -------------------- */
  function openNewOrderSheet() {
    const E = getEngine();
    const cardId = getCurrentCardId();
    const root = document.getElementById("chat-overlay-root");
    if (!E || !cardId || !root) return;

    root.innerHTML = `
      <div class="chat-sheet-mask" id="shop-sheet-mask">
        <div class="chat-sheet-card">
          <div class="chat-sheet-head">
            <strong>新建订单</strong>
            <button class="pill-btn" id="shop-sheet-close" type="button">关闭</button>
          </div>
          <div class="chat-sheet-body">
            <div class="kelivo-form">
              <label>商品名称 item *</label>
              <input class="persona-input" id="ord-item-inp" type="text" placeholder="例如：黑咖啡豆 / 羊绒围巾" />
              <label>金额 amount (CNY) *</label>
              <input class="persona-input" id="ord-amt-inp" type="number" min="0.01" step="0.01" placeholder="例如：128.00" />
              <label>商家 merchant *</label>
              <input class="persona-input" id="ord-mer-inp" type="text" placeholder="例如：街角烘焙店" />
              <label>备注 note（可选）</label>
              <input class="persona-input" id="ord-note-inp" type="text" placeholder="例如：少冰 / 礼盒包装" />
              <button class="pill-btn primary-mono" id="ord-create-submit" type="button" style="padding:9px;margin-top:6px;">创建待付款订单</button>
            </div>
          </div>
        </div>
      </div>
    `;

    const closeFn = () => { root.innerHTML = ""; };
    document.getElementById("shop-sheet-mask").addEventListener("click", (e) => {
      if (e.target.id === "shop-sheet-mask") closeFn();
    });
    document.getElementById("shop-sheet-close").addEventListener("click", closeFn);

    document.getElementById("ord-create-submit").addEventListener("click", () => {
      const item = document.getElementById("ord-item-inp").value.trim();
      const amount = parseFloat(document.getElementById("ord-amt-inp").value);
      const merchant = document.getElementById("ord-mer-inp").value.trim() || "自选店铺";
      const note = document.getElementById("ord-note-inp").value.trim();

      if (!item) return E.showInPhoneToast("请填写商品名称");
      if (!Number.isFinite(amount) || amount <= 0) return E.showInPhoneToast("请填写大于 0 的金额");

      const order = createOrder(cardId, { item, amount, merchant, note, source: "manual" });
      if (order) {
        closeFn();
        shopState.filter = "pending";
        shopState.highlightOrderId = order.id;
        renderShop();
        E.showInPhoneToast("订单已创建（待付款），请确认付款");
      }
    });
  }

  function openShopApp(focusOrderId) {
    const cardId = getCurrentCardId();
    if (cardId && window.ElowenWallet && typeof window.ElowenWallet.syncDateProgression === "function") {
      window.ElowenWallet.syncDateProgression(cardId);
    }
    if (focusOrderId) {
      shopState.filter = "all";
      shopState.highlightOrderId = focusOrderId;
    } else {
      shopState.highlightOrderId = null;
    }
    renderShop();
  }

  window.addEventListener("cardChanged", () => {
    shopState.filter = "all";
    shopState.highlightOrderId = null;
    renderShop();
  });

  window.ElowenShop = {
    render: renderShop,
    open: openShopApp,
    createOrder,
    createOrderFromChat,
    payOrder,
    cancelOrder
  };

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", renderShop);
  } else {
    renderShop();
  }
})();
