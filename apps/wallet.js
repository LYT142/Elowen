/* =========================================================
   Elowen · 钱包银行 APP（按角色卡 world 隔离 · 发薪与订单流水一致）
   ========================================================= */

(function () {
  "use strict";

  const walletState = {
    filter: "all" // all | income | expense | salary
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

  function ensureWalletStructures(cardId) {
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
    if (typeof w.cursorDate !== "string" || !w.cursorDate) w.cursorDate = E.realityBridge.now().isoDate;
    if (!Array.isArray(w.transactions)) w.transactions = [];
    return world;
  }

  function parseIsoDate(iso) {
    const m = String(iso || "").match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (!m) return null;
    return { y: Number(m[1]), m: Number(m[2]), d: Number(m[3]) };
  }

  function daysInMonth(year, month) {
    return new Date(year, month, 0).getDate();
  }

  function toIso(y, m, d) {
    return `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
  }

  function diffDaysIso(fromIso, toIsoStr) {
    const a = Date.parse(fromIso);
    const b = Date.parse(toIsoStr);
    if (Number.isNaN(a) || Number.isNaN(b)) return 0;
    return Math.floor((b - a) / 86400000);
  }

  /* -------------------- 按日期推进：发工资 + 订单物流状态 -------------------- */
  function syncDateProgression(cardId, overrideDateIso) {
    const E = getEngine();
    const world = ensureWalletStructures(cardId);
    if (!world) return { salaryCount: 0, orderUpdates: 0 };

    const wallet = world.wallet;
    const realToday = E.realityBridge.now().isoDate;
    const targetIso = overrideDateIso && overrideDateIso > realToday
      ? overrideDateIso
      : (world.virtualToday && world.virtualToday > realToday ? world.virtualToday : realToday);

    if (overrideDateIso) {
      world.virtualToday = targetIso;
    }

    let salaryCount = 0;
    let orderUpdates = 0;

    // 1. 跨过 payday 发工资（salary.amount > 0 才发薪）
    const prevCursor = wallet.cursorDate || targetIso;
    if (targetIso > prevCursor && wallet.salary && wallet.salary.amount > 0) {
      const startP = parseIsoDate(prevCursor);
      const endP = parseIsoDate(targetIso);
      if (startP && endP) {
        let y = startP.y;
        let m = startP.m;
        const maxLoops = 24;
        for (let step = 0; step < maxLoops; step++) {
          const actualDay = Math.min(wallet.salary.payday || 15, daysInMonth(y, m));
          const payIso = toIso(y, m, actualDay);
          if (payIso > prevCursor && payIso <= targetIso) {
            const payAmt = roundMoney(wallet.salary.amount);
            wallet.balance = roundMoney(wallet.balance + payAmt);
            const ts = Date.parse(`${payIso}T09:30:00`) || Date.now();
            wallet.transactions.unshift({
              id: `tx_sal_${payIso}_${Math.random().toString(36).slice(2, 6)}`,
              type: "income",
              amount: payAmt,
              time: ts,
              date: payIso,
              title: `工资入账 (${payIso})`,
              orderId: null,
              source: "salary",
              balanceAfter: wallet.balance
            });
            salaryCount += 1;
            if (E.appendWorldEvent) {
              E.appendWorldEvent(cardId, `收到工资入账 ¥${formatMoney(payAmt)}`, []);
            }
          }
          if (y === endP.y && m === endP.m) break;
          m += 1;
          if (m > 12) {
            m = 1;
            y += 1;
          }
        }
      }
    }

    if (targetIso > prevCursor) {
      wallet.cursorDate = targetIso;
    }

    // 2. 订单状态按虚拟时间推进：paid -> shipped (≥1天) -> completed (≥3天)
    (world.orders || []).forEach((o) => {
      if (!o || !o.paidDate) return;
      const elapsed = diffDaysIso(o.paidDate, targetIso);
      if (o.status === "paid" && elapsed >= 1) {
        o.status = elapsed >= 3 ? "completed" : "shipped";
        o.shippedDate = o.shippedDate || targetIso;
        if (o.status === "completed") o.completedDate = targetIso;
        orderUpdates += 1;
      } else if (o.status === "shipped" && elapsed >= 3) {
        o.status = "completed";
        o.completedDate = targetIso;
        orderUpdates += 1;
      }
    });

    if (salaryCount > 0 || orderUpdates > 0 || overrideDateIso) {
      E.persistCardArchive(cardId);
    }

    return { salaryCount, orderUpdates };
  }

  function formatTxTime(ts, dateStr) {
    const d = new Date(ts);
    if (Number.isNaN(d.getTime())) return dateStr || "";
    const mm = String(d.getMonth() + 1).padStart(2, "0");
    const dd = String(d.getDate()).padStart(2, "0");
    const hh = String(d.getHours()).padStart(2, "0");
    const min = String(d.getMinutes()).padStart(2, "0");
    return `${mm}-${dd} ${hh}:${min}`;
  }

  /* -------------------- 渲染钱包银行页面 -------------------- */
  function renderWallet() {
    const E = getEngine();
    const pageEl = document.getElementById("page-bank");
    const headerActions = document.getElementById("bank-header-actions");
    const bodyEl = document.getElementById("bank-scroll-body");
    if (!E || !pageEl || !bodyEl) return;

    const cardId = getCurrentCardId();
    const titleEl = pageEl.querySelector(".app-header h2");
    if (titleEl) {
      titleEl.textContent = cardId ? `钱包银行 · ${E.getActiveCard().name}` : "钱包银行";
    }

    if (headerActions) {
      headerActions.innerHTML = `
        <button class="pill-btn" id="bank-goto-shop-btn" type="button" ${!cardId ? "disabled" : ""}>订单</button>
        <button class="pill-btn primary-mono" id="bank-settings-btn" type="button" ${!cardId ? "disabled" : ""}>薪资设置</button>
      `;
      document.getElementById("bank-goto-shop-btn").addEventListener("click", () => E.openApp("shop"));
      document.getElementById("bank-settings-btn").addEventListener("click", openWalletConfigSheet);
    }

    if (!cardId) {
      bodyEl.innerHTML = `
        <div class="chat-empty-state">
          <div class="chat-empty-title">尚未挂载角色卡</div>
          <div class="chat-empty-desc">尚未挂载角色卡，无法加载该世界的账户余额、薪资设定与收支流水。</div>
          <button class="pill-btn primary-mono" id="bank-goto-char-btn" type="button">前往 CHAR 挂载角色卡</button>
        </div>
      `;
      document.getElementById("bank-goto-char-btn").addEventListener("click", () => E.openApp("settings"));
      return;
    }

    const world = ensureWalletStructures(cardId);
    const w = world.wallet;
    const ownerName = E.getActiveCard().name || "账户持有人";
    const cardTail = E.fnv1aHash(cardId).slice(0, 4).toUpperCase();
    const salaryText = w.salary.amount > 0
      ? `月薪 ¥${formatMoney(w.salary.amount)} · 每月 ${w.salary.payday} 日发放`
      : "未设置月薪（不自动发薪）";

    const filteredTx = (w.transactions || []).filter((tx) => {
      if (walletState.filter === "all") return true;
      if (walletState.filter === "salary") return tx.source === "salary";
      return tx.type === walletState.filter;
    });

    const filterTabs = [
      { key: "all", label: "全部" },
      { key: "expense", label: "支出" },
      { key: "income", label: "收入" },
      { key: "salary", label: "工资" }
    ];

    bodyEl.innerHTML = `
      <div class="bank-card-hero">
        <div class="kelivo-row-between">
          <span class="bank-label">可用余额 (${E.escapeHtml(w.currency)})</span>
          <span class="note-gen-hint">${w.allowOverdraft ? "透支开启" : "禁止透支"}</span>
        </div>
        <div class="bank-balance" id="bank-balance">¥ ${formatMoney(w.balance)}</div>
        <div class="bank-sub">CARD · ${E.escapeHtml(ownerName)} · 尾号 ${cardTail}</div>
        <div class="bank-salary-bar">
          <span>${E.escapeHtml(salaryText)}</span>
          <span class="note-gen-hint">游标：${E.escapeHtml(w.cursorDate)}</span>
        </div>
      </div>

      <div class="shop-filter-tabs" id="bank-filter-tabs">
        ${filterTabs
          .map(
            (t) => `<button class="shop-tab-btn ${walletState.filter === t.key ? "is-active" : ""}" data-bank-filter="${t.key}" type="button">${t.label}</button>`
          )
          .join("")}
      </div>

      <div class="tx-list" id="bank-tx-list">
        ${
          filteredTx.length === 0
            ? `<div class="chat-empty-state">
                 <div class="chat-empty-title">暂无资金流水</div>
                 <div class="chat-empty-desc">在购物 APP 付款、取消已付款订单或跨过发薪日后，流水将记录于此。</div>
               </div>`
            : filteredTx.map((tx) => renderTransactionRowHtml(tx)).join("")
        }
      </div>
    `;

    document.getElementById("bank-filter-tabs").addEventListener("click", (e) => {
      const btn = e.target.closest("[data-bank-filter]");
      if (!btn) return;
      walletState.filter = btn.getAttribute("data-bank-filter");
      renderWallet();
    });

    document.getElementById("bank-tx-list").addEventListener("click", (e) => {
      const row = e.target.closest("[data-tx-order-id]");
      if (!row) return;
      const orderId = row.getAttribute("data-tx-order-id");
      if (orderId && window.ElowenShop) {
        window.ElowenShop.open(orderId);
        E.showPage("page-shop", true);
      }
    });
  }

  function renderTransactionRowHtml(tx) {
    const E = getEngine();
    const isInc = tx.type === "income";
    const sign = isInc ? "+" : "-";
    const hasOrder = !!tx.orderId;
    return `
      <div class="tx-row ${hasOrder ? "is-clickable" : ""}" ${hasOrder ? `data-tx-order-id="${E.escapeAttr(tx.orderId)}"` : ""}>
        <div class="tx-left">
          <div class="tx-title">${E.escapeHtml(tx.title)} ${tx.source === "salary" ? `<span class="tx-badge">工资</span>` : ""}</div>
          <div class="tx-meta">${E.escapeHtml(formatTxTime(tx.time, tx.date))} · 结余 ¥${formatMoney(tx.balanceAfter)}${hasOrder ? " · 查看订单 ›" : ""}</div>
        </div>
        <div class="tx-amount ${isInc ? "is-income" : "is-expense"}">${sign}¥${formatMoney(tx.amount)}</div>
      </div>
    `;
  }

  /* -------------------- 薪资设置 & 日期推进调试面板 -------------------- */
  function openWalletConfigSheet() {
    const E = getEngine();
    const cardId = getCurrentCardId();
    const root = document.getElementById("chat-overlay-root");
    if (!E || !cardId || !root) return;

    function renderSheet() {
      const world = ensureWalletStructures(cardId);
      const w = world.wallet;

      root.innerHTML = `
        <div class="chat-sheet-mask" id="bank-sheet-mask">
          <div class="chat-sheet-card">
            <div class="chat-sheet-head">
              <strong>钱包与发薪设置</strong>
              <button class="pill-btn" id="bank-sheet-close" type="button">关闭</button>
            </div>
            <div class="chat-sheet-body">
              <div class="kelivo-settings-group">
                <div class="kelivo-form">
                  <label>月薪金额 salary.amount（设为 0 则不自动发薪）</label>
                  <input class="persona-input" id="wal-sal-amt" type="number" min="0" step="100" value="${w.salary.amount}" />
                  <label>每月发薪日 payday (1-31)</label>
                  <input class="persona-input" id="wal-sal-day" type="number" min="1" max="31" value="${w.salary.payday}" />
                </div>
                <div class="kelivo-setting-row">
                  <span>允许透支（负余额付款）</span>
                  <button class="toggle-switch ${w.allowOverdraft ? "on" : ""}" id="wal-overdraft-toggle" type="button"></button>
                </div>
                <button class="pill-btn primary-mono" id="wal-save-cfg" type="button" style="padding:8px;">保存薪资配置</button>
              </div>

              <div class="kelivo-settings-group">
                <div class="kelivo-row-between">
                  <span style="font-size:12px;font-weight:600;">手动调整余额 / 测试推进日期</span>
                  <span class="note-gen-hint">游标：${E.escapeHtml(w.cursorDate)}</span>
                </div>
                <div class="note-gen-row">
                  <input type="number" id="wal-topup-amt" placeholder="入账金额（如 1000）" />
                  <button class="pill-btn" id="wal-topup-btn" type="button">充值入账</button>
                </div>
                <div class="note-gen-row">
                  <input type="date" id="wal-adv-date" value="${E.escapeAttr(w.cursorDate)}" />
                  <button class="pill-btn primary-mono" id="wal-adv-btn" type="button">推进到此日期</button>
                </div>
              </div>
            </div>
          </div>
        </div>
      `;

      const closeFn = () => { root.innerHTML = ""; };
      document.getElementById("bank-sheet-mask").addEventListener("click", (e) => {
        if (e.target.id === "bank-sheet-mask") closeFn();
      });
      document.getElementById("bank-sheet-close").addEventListener("click", closeFn);

      document.getElementById("wal-overdraft-toggle").addEventListener("click", () => {
        w.allowOverdraft = !w.allowOverdraft;
        E.persistCardArchive(cardId);
        renderWallet();
        renderSheet();
      });

      document.getElementById("wal-save-cfg").addEventListener("click", () => {
        const amt = Math.max(0, roundMoney(parseFloat(document.getElementById("wal-sal-amt").value) || 0));
        const day = Math.min(31, Math.max(1, Math.round(Number(document.getElementById("wal-sal-day").value) || 15)));
        w.salary.amount = amt;
        w.salary.payday = day;
        E.persistCardArchive(cardId);
        renderWallet();
        closeFn();
        E.showInPhoneToast("薪资配置已保存");
      });

      document.getElementById("wal-topup-btn").addEventListener("click", () => {
        const amt = roundMoney(parseFloat(document.getElementById("wal-topup-amt").value));
        if (!Number.isFinite(amt) || amt <= 0) return E.showInPhoneToast("请输入大于 0 的金额");
        const todayIso = world.virtualToday || E.realityBridge.now().isoDate;
        w.balance = roundMoney(w.balance + amt);
        w.transactions.unshift({
          id: `tx_in_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
          type: "income",
          amount: amt,
          time: Date.now(),
          date: todayIso,
          title: "账户转入",
          orderId: null,
          source: "other",
          balanceAfter: w.balance
        });
        E.persistCardArchive(cardId);
        renderWallet();
        renderSheet();
        E.showInPhoneToast(`已入账 +¥${formatMoney(amt)}`);
      });

      document.getElementById("wal-adv-btn").addEventListener("click", () => {
        const nextDate = document.getElementById("wal-adv-date").value;
        if (!nextDate) return;
        const res = syncDateProgression(cardId, nextDate);
        renderWallet();
        if (window.ElowenShop) window.ElowenShop.render();
        renderSheet();
        E.showInPhoneToast(`已推进至 ${nextDate}（发薪 ${res.salaryCount} 次，订单更新 ${res.orderUpdates} 笔）`);
      });
    }

    renderSheet();
  }

  function openWalletApp() {
    const cardId = getCurrentCardId();
    if (cardId) {
      syncDateProgression(cardId);
    }
    renderWallet();
  }

  window.addEventListener("cardChanged", () => {
    walletState.filter = "all";
    renderWallet();
  });

  window.ElowenWallet = {
    render: renderWallet,
    open: openWalletApp,
    syncDateProgression
  };

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", renderWallet);
  } else {
    renderWallet();
  }
})();
