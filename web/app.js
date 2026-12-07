/* 国家队宽基 ETF 资金监控看板 —— 前端主逻辑 */

(() => {
  "use strict";

  const STRONG_RATIO = 1.8;
  const MID_RATIO = 1.3;
  const PULSE_STRONG = 1.8;
  const PULSE_MID = 1.3;
  const AUTO_MS = 20000;
  const AUTO_5M_MS = 60000;

  const state = {
    snapshot: null,
    backendMode: false, // true: 本地 Python server.py 代理模式；false: 纯静态托管/离线 JSONP 模式
    liveMap: {},
    liveFetchedAt: "",
    liveConnected: false,
    live5mDate: "",
    live5mByCode: {}, // { code: { "09:35": amt_yi, ... } }
    live5mStatus: "idle", // "idle" | "loading" | "ok" | "error"
    live5mFetchedAt: "",
    intradayMode: "cum", // "cum" (累积+脉冲) | "pulse" (单5m脉冲)
    showMeetings: true,
    policyTier: "all", // "all" | "S" | "A"
    selectedMeetingId: null,
    deltaUnit: "flow", // "flow" (亿元) | "shares" (亿份)
    deltaDays: 250,
    indexDays: 250,
    sortBy: "huijin",
    scope: "all",
    styleFilter: "all",
    query: "",
    autoRefresh: true,
    timerId: null,
    timer5mId: null,
    rebuildPollId: null,
  };

  const $ = (id) => document.getElementById(id);

  // ---------- Formatters ----------
  const fmt = (n, d = 2) => (n == null || Number.isNaN(n) ? "--" : Number(n).toFixed(d));
  const fmtSign = (n, d = 2) => {
    if (n == null || Number.isNaN(n)) return "--";
    const v = Number(n);
    return (v > 0 ? "+" : "") + v.toFixed(d);
  };
  const clsSign = (n) => (n > 0 ? "up" : n < 0 ? "down" : "muted");
  const weekdayCN = (dateStr) => {
    if (!dateStr) return "";
    const d = new Date(dateStr + "T12:00:00");
    if (Number.isNaN(d.getTime())) return "";
    return "周" + "日一二三四五六"[d.getDay()];
  };
  const shortDate = (d) => (d && d.length >= 10 ? d.slice(5) : d || "");

  // ---------- Intraday Slot Mapping (48 x 5-min bars) ----------
  function parseMinutes(tsStr) {
    if (!tsStr || tsStr.length < 16) return null;
    const hh = parseInt(tsStr.slice(11, 13), 10);
    const mm = parseInt(tsStr.slice(14, 16), 10);
    if (Number.isNaN(hh) || Number.isNaN(mm)) return null;
    return hh * 60 + mm;
  }

  function isTradingTime(tsStr) {
    const mins = parseMinutes(tsStr);
    if (mins == null) return false;
    return (mins >= 9 * 60 + 30 && mins <= 11 * 60 + 30) || (mins >= 13 * 60 && mins < 15 * 60);
  }

  function shapeRatioAtTime(shape, tsStr) {
    if (!Array.isArray(shape) || shape.length < 48) return 1.0;
    const mins = parseMinutes(tsStr);
    if (mins == null || mins >= 15 * 60) return 1.0;
    if (mins <= 9 * 60 + 30) return Math.max(shape[0] * 0.2, 0.01);

    let elapsedMin;
    if (mins <= 11 * 60 + 30) {
      elapsedMin = mins - (9 * 60 + 30); // 0..120
    } else if (mins < 13 * 60) {
      elapsedMin = 120; // 午间休市
    } else {
      elapsedMin = 120 + (mins - 13 * 60); // 120..240
    }

    const pos = elapsedMin / 5.0; // 0..48
    if (pos <= 1) return Math.max(shape[0] * pos, 0.01);
    if (pos >= 48) return 1.0;
    const lo = Math.floor(pos) - 1;
    const hi = Math.min(lo + 1, 47);
    const frac = pos - Math.floor(pos);
    return Math.max(shape[lo] + (shape[hi] - shape[lo]) * frac, 0.01);
  }

  // ---------- Merge Snapshot + Live Quotes + Live 5m Bars ----------
  function getActiveLiveDate() {
    if (!state.snapshot) return "";
    const rtDates = Object.values(state.liveMap).map((x) => x.date).filter(Boolean);
    return rtDates.length ? rtDates.sort().pop() : state.snapshot.trade_date || "";
  }

  function calendarDaysDiff(dateA, dateB) {
    if (!dateA || !dateB) return 0;
    const a = new Date(dateA + "T12:00:00");
    const b = new Date(dateB + "T12:00:00");
    if (Number.isNaN(a.getTime()) || Number.isNaN(b.getTime())) return 0;
    return Math.round((a.getTime() - b.getTime()) / 86400000);
  }

  function getMergedItems() {
    if (!state.snapshot) return [];
    const snapDate = state.snapshot.trade_date || "";
    const activeDate = getActiveLiveDate();
    const isNewDay = Boolean(activeDate && snapDate && activeDate > snapDate);
    const slots = (state.snapshot.intraday_core && state.snapshot.intraday_core.slots) || [];
    const hasLive5mToday = state.live5mStatus === "ok" && state.live5mDate === activeDate;

    return state.snapshot.items.map((item) => {
      const rt = state.liveMap[item.code];
      const price = rt && rt.price > 0 ? rt.price : item.price;
      const pct = rt ? rt.pct : item.pct;
      const amount_yi = rt ? rt.amount_yi : item.amount_yi;
      const active_net_yi = rt ? rt.active_net_yi : item.active_net_yi;
      const mktcap_yi = rt && rt.mktcap_yi > 0 ? rt.mktcap_yi : item.mktcap_yi;
      const shares_yi = rt && rt.shares_yi > 0 ? rt.shares_yi : item.shares_yi;
      const ts = (rt && rt.ts) || item.ts || "";
      const date = (rt && rt.date) || item.date || snapDate;

      const prog = shapeRatioAtTime(item.shape, ts);
      const expected_yi = item.avg20_yi > 0 ? item.avg20_yi * prog : 0;
      const ratio = expected_yi > 0 ? amount_yi / expected_yi : 0;

      // Live 5-minute bars & rolling tail-end calculation
      let tail_ratio = isNewDay ? null : item.tail_ratio;
      let tail_amt_yi = isNewDay ? null : item.tail_amt_yi;
      let tail_amp = isNewDay ? null : item.tail_amp;
      let peak_pulse_slot = null;
      let peak_pulse_amt_yi = null;
      let peak_pulse_amp = null;

      const liveBars = hasLive5mToday ? state.live5mByCode[item.code] : null;
      if (liveBars && slots.length === 48) {
        const presentSlots = Object.keys(liveBars).filter((k) => slots.includes(k)).sort();
        if (presentSlots.length > 0) {
          const lastSlot = presentSlots[presentSlots.length - 1];
          const lastIdx = slots.indexOf(lastSlot);

          // Single 5-min peak pulse for this ETF today
          let bestAmp = 0;
          let bestSlot = null;
          let bestAmt = 0;
          for (const s of presentSlots) {
            const idx = slots.indexOf(s);
            if (idx < 0) continue;
            const sAmt = liveBars[s] || 0;
            const dShape = item.shape[idx] - (idx > 0 ? item.shape[idx - 1] : 0);
            const sBase = item.avg20_yi * Math.max(dShape, 0.002);
            if (sBase > 0.02 && sAmt > 0) {
              const amp = sAmt / sBase;
              if (amp > bestAmp) {
                bestAmp = amp;
                bestSlot = s;
                bestAmt = sAmt;
              }
            }
          }
          if (bestSlot) {
            peak_pulse_slot = bestSlot;
            peak_pulse_amt_yi = Number(bestAmt.toFixed(3));
            peak_pulse_amp = Number(bestAmp.toFixed(2));
          }

          // Rolling tail-end (14:35..15:00 -> indices 42..47)
          if (lastIdx >= 42) {
            let tAmt = 0;
            for (let i = 42; i <= lastIdx; i++) {
              tAmt += liveBars[slots[i]] || 0;
            }
            const barTotal = presentSlots.reduce((acc, s) => acc + (liveBars[s] || 0), 0);
            const denomTot = Math.max(barTotal, amount_yi, 0.0001);
            tail_amt_yi = Number(tAmt.toFixed(4));
            tail_ratio = Number((tAmt / denomTot).toFixed(4));

            // Time-aligned expected tail share up to lastIdx (equals tail_ratio_base at 15:00)
            const baseTailSoFar = Math.max(item.shape[lastIdx] - item.shape[41], 0.001);
            const baseCumSoFar = Math.max(item.shape[lastIdx], 0.01);
            const expectedTailRatio = lastIdx >= 47 && item.tail_ratio_base > 0
              ? item.tail_ratio_base
              : baseTailSoFar / baseCumSoFar;
            tail_amp = expectedTailRatio > 0 ? Number((tail_ratio / expectedTailRatio).toFixed(2)) : null;
          } else {
            tail_ratio = null;
            tail_amt_yi = null;
            tail_amp = null;
          }
        }
      }

      return {
        ...item,
        price,
        pct,
        amount_yi,
        active_net_yi,
        mktcap_yi,
        shares_yi,
        ts,
        date,
        prog,
        expected_yi,
        ratio,
        tail_ratio,
        tail_amt_yi,
        tail_amp,
        peak_pulse_slot,
        peak_pulse_amt_yi,
        peak_pulse_amp,
      };
    });
  }

  // ---------- Render All ----------
  function renderAll() {
    if (!state.snapshot) return;
    const merged = getMergedItems();
    const core = merged.filter((x) => x.group === "core");

    renderHeaderAndAlert(merged);
    renderVerdict(core);
    renderStyleBreakdown(core);
    renderDeltaChart();
    renderIndexChart();
    renderPolicySection();
    renderIntradayChart(core);
    renderTailRadar(core);
    renderTable(merged, core);
  }

  function renderHeaderAndAlert(merged) {
    const snap = state.snapshot;
    const latestTs = merged.map((x) => x.ts).filter(Boolean).sort().pop() || snap.generated_at;
    const liveDate = merged.map((x) => x.date).filter(Boolean).sort().pop() || snap.trade_date;
    const trading = isTradingTime(latestTs);
    const dayGap = calendarDaysDiff(liveDate, snap.trade_date);
    const has5m = state.live5mStatus === "ok" && state.live5mDate === liveDate;

    const badge = $("badge");
    badge.className = "badge " + (trading ? "live" : "");
    $("badgeText").textContent = trading
      ? "盘中实时监控中"
      : state.liveConnected
      ? "已收盘 · 实时行情已对齐"
      : "离线基线模式";

    $("stamp").textContent =
      (dayGap > 0 && dayGap <= 4
        ? `盘中实时 ${liveDate} ${weekdayCN(liveDate)} · 20日基线来自前交易日 ${snap.trade_date}`
        : `基线交易日 ${snap.trade_date} ${weekdayCN(snap.trade_date)}`) +
      ` · 官方份额至 ${snap.latest_official_share_date || "--"}` +
      (has5m ? ` · 5m实时流已接入` : "");

    $("meta").textContent = state.liveConnected
      ? `实时时间 ${latestTs} · 已连接`
      : `基线时间 ${snap.generated_at} · 未连接实时`;

    $("thRatio").textContent = trading ? "同时点倍数" : "较20日均额";

    // 智能跨日检测：正常次一交易日盘中（含周末间隔 <= 4 天）属正常盘中态，不误报黄色告警；仅滞后 >= 5 天才告警
    const alertBox = $("alignAlert");
    if (state.liveConnected && dayGap >= 5) {
      alertBox.classList.remove("hidden");
      $("alignAlertText").textContent =
        `检测到历史基线停留在 ${snap.trade_date}（已滞后于当前交易日 ${liveDate} 超过 ${dayGap} 天），` +
        `20 日均额与官方份额需要同步更新。`;
    } else {
      alertBox.classList.add("hidden");
    }
  }

  function renderVerdict(core) {
    const snap = state.snapshot;
    const totAmt = core.reduce((s, x) => s + x.amount_yi, 0);
    const totAvg20 = core.reduce((s, x) => s + x.avg20_yi, 0);
    const totExp = core.reduce((s, x) => s + x.expected_yi, 0);
    const totNet = core.reduce((s, x) => s + x.active_net_yi, 0);
    const totMkt = core.reduce((s, x) => s + x.mktcap_yi, 0);
    const wPct = totMkt > 0 ? core.reduce((s, x) => s + x.pct * x.mktcap_yi, 0) / totMkt : 0;
    const aggRatio = totExp > 0 ? totAmt / totExp : 0;

    // Official latest daily net flow (from shares_history last entry)
    const hist = snap.shares_history || [];
    const lastHist = hist.length ? hist[hist.length - 1] : null;
    const offFlow = lastHist ? lastHist.flow_est_yi : null;
    const offDate = lastHist ? lastHist.date : snap.latest_official_share_date;

    const latestTs = core.map((x) => x.ts).filter(Boolean).sort().pop() || "";
    const liveDate = core.map((x) => x.date).filter(Boolean).sort().pop() || snap.trade_date;
    const trading = isTradingTime(latestTs);

    // Tail-end core aggregate
    const tailValid = core.filter((x) => x.tail_ratio != null && x.tail_ratio_base > 0);
    const coreTailAmt = tailValid.reduce((s, x) => s + (x.tail_amt_yi || 0), 0);
    const coreTailBaseWeighted =
      totAmt > 0 ? core.reduce((s, x) => s + x.tail_ratio_base * x.avg20_yi, 0) / Math.max(totAvg20, 0.01) : 0;
    const coreTailRatio = totAmt > 0 && coreTailAmt > 0 ? coreTailAmt / totAmt : null;
    const tailAmp = coreTailRatio != null && coreTailBaseWeighted > 0 ? coreTailRatio / coreTailBaseWeighted : null;

    const card = $("verdict");
    card.classList.remove("hot", "mid");

    let title, reason;
    if (aggRatio >= STRONG_RATIO) {
      card.classList.add("hot");
      title = totNet >= 0 ? "疑似大举上班托底！" : "巨量宽基异动（放量分歧）";
      reason =
        `核心池成交额已达历史同时点均值的 ${fmt(aggRatio)} 倍（${fmt(totAmt, 1)} 亿），` +
        `主动净买入 ${fmtSign(totNet, 1)} 亿元，池内加权涨跌 ${fmtSign(wPct, 2)}%。` +
        (tailAmp && tailAmp >= 1.4 ? ` 尾盘半小时占比放大至均值 ${fmt(tailAmp)} 倍。` : "");
    } else if (aggRatio >= MID_RATIO) {
      card.classList.add("mid");
      title = "温和放量 · 有疑似护盘迹象";
      reason =
        `成交额为历史同时点均值的 ${fmt(aggRatio)} 倍（${fmt(totAmt, 1)} 亿），` +
        `主动净买入 ${fmtSign(totNet, 1)} 亿元，尚未触及 1.8× 强信号阈值，建议重点观察宽基结构与尾盘节奏。`;
    } else {
      title = "暂未看出明显上班迹象";
      reason =
        `成交额为历史同时点均值的 ${fmt(aggRatio)} 倍（${fmt(totAmt, 1)} 亿），` +
        `主动净买入 ${fmtSign(totNet, 1)} 亿元，整体量价平稳。` +
        (offFlow != null ? ` 最近官方披露日（${shortDate(offDate)}）净申赎估算 ${fmtSign(offFlow, 1)} 亿元。` : "");
    }

    $("vlabel").textContent = trading ? "盘中实时研判" : "今日收盘复盘";
    $("vtitle").textContent = title;
    $("vreason").textContent = reason;
    $("vstampNum").textContent = `${fmt(aggRatio)}×`;
    $("vstampLabel").textContent = trading ? "较20日同时点" : "较20日均额";

    // 4 KPI Tiles
    $("kpiAmount").textContent = `${fmt(totAmt, 1)} 亿`;
    $("kpiAmountSub").textContent = `20日均额 ${fmt(totAvg20, 1)} 亿` + (trading ? ` · 当前基线 ${fmt(totExp, 1)} 亿` : "");

    const kpiRatioEl = $("kpiRatio");
    kpiRatioEl.textContent = `${fmt(aggRatio)}×`;
    kpiRatioEl.className = "mval num " + (aggRatio >= STRONG_RATIO ? "up" : "");
    const barPct = Math.min((aggRatio / 2.5) * 100, 100);
    $("kpiRatioBar").style.width = `${barPct.toFixed(1)}%`;

    const kpiNetEl = $("kpiNet");
    kpiNetEl.textContent = `${fmtSign(totNet, 2)} 亿`;
    kpiNetEl.className = "mval num " + clsSign(totNet);
    $("kpiNetSub").textContent =
      offFlow != null
        ? `${shortDate(offDate)} 官方净申赎 ${fmtSign(offFlow, 1)} 亿`
        : "主动买卖口径推算";

    const kpiPctEl = $("kpiPct");
    kpiPctEl.textContent = `${fmtSign(wPct, 2)}%`;
    kpiPctEl.className = "mval num " + clsSign(wPct);
    $("kpiPctSub").textContent = `规模加权 · ${liveDate} ${weekdayCN(liveDate)}`;
  }

  // ---------- Upgrade A: Style Breakdown ----------
  function renderStyleBreakdown(core) {
    const groups = state.snapshot.style_groups || [];
    const grid = $("styleGrid");
    const styleSelect = $("styleFilter");

    // Populate dropdown once
    if (styleSelect.options.length <= 1) {
      for (const g of groups) {
        const opt = document.createElement("option");
        opt.value = g.key;
        opt.textContent = g.label;
        styleSelect.appendChild(opt);
      }
    }

    grid.innerHTML = "";
    for (const g of groups) {
      const list = core.filter((x) => x.style === g.key);
      const amt = list.reduce((s, x) => s + x.amount_yi, 0);
      const exp = list.reduce((s, x) => s + x.expected_yi, 0);
      const net = list.reduce((s, x) => s + x.active_net_yi, 0);
      const mkt = list.reduce((s, x) => s + x.mktcap_yi, 0);
      const wPct = mkt > 0 ? list.reduce((s, x) => s + x.pct * x.mktcap_yi, 0) / mkt : 0;
      const offFlow = list.reduce((s, x) => s + (x.daily_flow_est_yi || 0), 0);
      const ratio = exp > 0 ? amt / exp : 0;
      const level = ratio >= STRONG_RATIO ? "hot" : ratio >= MID_RATIO ? "mid" : "";
      const barW = Math.min((ratio / 2.2) * 100, 100);

      const div = document.createElement("div");
      div.className = `style-card ${state.styleFilter === g.key ? "active" : ""}`;
      div.title = `${g.desc}（含 ${list.length} 只核心 ETF）· 点击筛选下方明细`;
      div.innerHTML = `
        <div class="style-top">
          <span class="style-name">${g.label}</span>
          <span class="pill-ratio num ${level}">${fmt(ratio)}×</span>
        </div>
        <div class="style-amt">
          <strong class="num">${fmt(amt, 1)}<small style="font-size:11px;font-weight:500;color:#8d95a5"> 亿</small></strong>
          <span class="style-pct num ${clsSign(wPct)}">${fmtSign(wPct, 2)}%</span>
        </div>
        <div class="style-bar ${level}"><i style="width:${barW.toFixed(1)}%"></i></div>
        <div class="style-meta num">
          <span>主买 <b class="${clsSign(net)}">${fmtSign(net, 1)}亿</b></span>
          <span>申赎 <b class="${clsSign(offFlow)}">${fmtSign(offFlow, 1)}亿</b></span>
        </div>
      `;
      div.addEventListener("click", () => {
        state.styleFilter = state.styleFilter === g.key ? "all" : g.key;
        $("styleFilter").value = state.styleFilter;
        $("btnClearStyle").classList.toggle("hidden", state.styleFilter === "all");
        renderAll();
      });
      grid.appendChild(div);
    }
    $("btnClearStyle").classList.toggle("hidden", state.styleFilter === "all");
  }

  // ---------- Tooltip Helpers ----------
  function showTooltip(evt, html) {
    const tt = $("tooltip");
    tt.innerHTML = html;
    tt.classList.remove("hidden");
    const pad = 14;
    let x = evt.clientX + pad;
    let y = evt.clientY - 12;
    const rect = tt.getBoundingClientRect();
    if (x + rect.width > window.innerWidth - 10) x = evt.clientX - rect.width - pad;
    if (y + rect.height > window.innerHeight - 10) y = window.innerHeight - rect.height - 10;
    if (y < 8) y = 8;
    tt.style.left = x + "px";
    tt.style.top = y + "px";
  }

  function hideTooltip() {
    $("tooltip").classList.add("hidden");
  }

  // ---------- Policy Meeting Chart Anchors Helper ----------
  function buildMeetingOverlay(data, xAtIdx, mt, ph, ml, W, mr) {
    if (!state.showMeetings) return { svg: "", map: {} };
    const milestones = (state.snapshot && state.snapshot.policy && state.snapshot.policy.milestones) || [];
    if (!milestones.length || data.length < 2) return { svg: "", map: {} };

    const minD = data[0].date;
    const maxD = data[data.length - 1].date;
    const dateToIdx = new Map(data.map((d, i) => [d.date, i]));
    const visible = [];
    const map = {};

    for (const m of milestones) {
      const ad = m.anchor_date || m.date;
      if (ad < minD || ad > maxD) continue;
      let idx = dateToIdx.get(ad);
      if (idx == null) {
        idx = data.findIndex((d) => d.date >= ad);
        if (idx < 0) continue;
      }
      visible.push({ ...m, _idx: idx, _x: xAtIdx(idx) });
      map[m.id] = m;
    }

    visible.sort((a, b) => a._x - b._x);
    let svg = "";
    const rowRight = [-999, -999];
    const rowY = [11, 24];

    for (const m of visible) {
      const isSel = state.selectedMeetingId === m.id;
      const col = m.tier === "S" ? "#dc2626" : "#005eb8";
      const x = m._x;
      const estW = m.short.length * 9.5 + 8;

      // 默认居中；左右边缘自动对齐，避免裁切或撞右侧边界
      let anchor = "middle";
      let leftEdge = x - estW / 2;
      let rightEdge = x + estW / 2;
      if (leftEdge < ml) {
        anchor = "start";
        leftEdge = x;
        rightEdge = x + estW;
      } else if (rightEdge > W - mr) {
        anchor = "end";
        rightEdge = x;
        leftEdge = x - estW;
      }

      // 两行真实宽度碰撞检测；若行0被占，尝试行1；若仍冲突，尝试右对齐移至行0/行1
      let chosenRow = 0;
      if (leftEdge >= rowRight[0] + 6) {
        chosenRow = 0;
      } else if (leftEdge >= rowRight[1] + 6) {
        chosenRow = 1;
      } else {
        // 如果行0空间略挤且不是最左边缘，把前一个或当前微调避让；优先放较空的那一行
        chosenRow = rowRight[0] <= rowRight[1] ? 0 : 1;
        if (leftEdge < rowRight[chosenRow] + 4 && anchor === "middle" && x - estW >= rowRight[chosenRow] + 4) {
          anchor = "end";
          rightEdge = x;
          leftEdge = x - estW;
        }
      }
      // 极端密集处（如距上一同行标签仍撞车），如果当前未被选中则仅保留锚点圆点+竖线（悬停依然有完整复盘卡片）
      const collides = leftEdge < rowRight[chosenRow] + 3;
      const showLabel = !collides || isSel;
      if (showLabel) {
        rowRight[chosenRow] = Math.max(rowRight[chosenRow], rightEdge);
      }

      const lblY = rowY[chosenRow];
      const lineW = isSel ? "2.0" : "1.0";
      const lineOp = isSel ? "0.95" : "0.40";
      const r = isSel ? "4.0" : "2.8";

      svg += `<line x1="${x.toFixed(1)}" y1="${(mt - 4).toFixed(1)}" x2="${x.toFixed(1)}" y2="${(mt + ph).toFixed(1)}" stroke="${col}" stroke-width="${lineW}" stroke-dasharray="${isSel ? "" : "3,3"}" opacity="${lineOp}"/>`;
      svg += `<circle class="meeting-hit" data-mid="${m.id}" cx="${x.toFixed(1)}" cy="${(mt - 4).toFixed(1)}" r="${r}" fill="${col}" stroke="#fff" stroke-width="1.2" style="cursor:pointer"/>`;
      if (showLabel) {
        svg += `<text class="meeting-hit" data-mid="${m.id}" x="${x.toFixed(1)}" y="${lblY.toFixed(1)}" text-anchor="${anchor}" font-size="9.5" font-weight="${isSel ? "800" : "700"}" fill="${col}" style="cursor:pointer">${m.short}</text>`;
      }
      svg += `<rect class="meeting-hit" data-mid="${m.id}" x="${(x - 12).toFixed(1)}" y="0" width="24" height="${mt}" fill="transparent" style="cursor:pointer"/>`;
    }
    return { svg, map };
  }

  function bindMeetingHits(wrap, map) {
    wrap.querySelectorAll(".meeting-hit").forEach((el) => {
      el.addEventListener("mousemove", (evt) => {
        const m = map[el.dataset.mid];
        if (!m) return;
        const imp = m.impact || {};
        const preTxt = imp.pre3_flow_yi != null ? fmtSign(imp.pre3_flow_yi, 1) + "亿" : "--";
        const dayTxt = imp.day_flow_yi != null ? fmtSign(imp.day_flow_yi, 1) + "亿" : (m.pending_official ? "明早披露" : "--");
        const postTxt = imp.post3_flow_yi != null ? fmtSign(imp.post3_flow_yi, 1) + "亿" : (m.pending_official ? "待观察" : "--");
        const styleTxt = imp.top_style ? `主力宽基：<b>${imp.top_style} (${fmtSign(imp.top_style_yi, 1)}亿)</b>` : "";
        showTooltip(
          evt,
          `<div class="tt-date">[${m.tier}级] ${m.date} · ${m.title}</div>` +
            `<div style="color:#cbd5e1;margin-bottom:5px">${m.summary}</div>` +
            `<div style="display:flex;gap:8px;flex-wrap:wrap">` +
            `<span style="white-space:nowrap">会前3日 <b>${preTxt}</b></span>` +
            `<span style="white-space:nowrap">当日 <b>${dayTxt}</b></span>` +
            `<span style="white-space:nowrap">会后3日 <b>${postTxt}</b></span>` +
            `</div>` +
            (styleTxt ? `<div style="margin-top:3px;color:#93c5fd">${styleTxt}</div>` : "")
        );
      });
      el.addEventListener("mouseleave", hideTooltip);
      el.addEventListener("click", () => {
        const id = el.dataset.mid;
        state.selectedMeetingId = state.selectedMeetingId === id ? null : id;
        renderDeltaChart();
        renderIndexChart();
        renderPolicySection();
      });
    });
  }

  // ---------- Chart 1: Daily Flow / Share Delta Bar Chart ----------
  function renderDeltaChart() {
    const histAll = state.snapshot.shares_history || [];
    const data = histAll.slice(-state.deltaDays);
    const wrap = $("chartDelta");
    if (data.length < 2) {
      wrap.innerHTML = '<div class="muted" style="padding:40px;text-align:center;">暂无足够历史份额数据</div>';
      return;
    }

    const isFlow = state.deltaUnit === "flow";
    $("deltaChartTitle").textContent = isFlow ? "汪汪队每日资金净流入估算" : "汪汪队每日份额变化估算";
    $("deltaChartSub").textContent = isFlow
      ? "口径：20 只核心 ETF 交易所官方份额日变 × 当日收盘价（亿元）· 红进绿出"
      : "口径：20 只核心 ETF 交易所官方总份额日度增减（亿份）· 红申购绿赎回";

    const vals = data.map((d) => (isFlow ? d.flow_est_yi : d.delta_shares_yi));
    const cumSum = vals.reduce((s, v) => s + v, 0);
    const posDays = vals.filter((v) => v > 0.01).length;
    const negDays = vals.filter((v) => v < -0.01).length;
    const unitTxt = isFlow ? "亿元" : "亿份";

    $("deltaSummary").innerHTML =
      `<span>区间（${data[0].date} ~ ${data[data.length - 1].date}）：<b>${data.length}</b> 个交易日</span>` +
      `<span>区间累计：<b class="${clsSign(cumSum)}">${fmtSign(cumSum, 1)} ${unitTxt}</b></span>` +
      `<span>净流入 <b class="up">${posDays}</b> 天 / 净流出 <b class="down">${negDays}</b> 天</span>`;

    const W = 580, H = 260, ml = 50, mr = 14, mt = 36, mb = 28;
    const pw = W - ml - mr, ph = H - mt - mb;
    const maxAbs = Math.max(...vals.map((v) => Math.abs(v)), 10);
    const yMax = niceCeil(maxAbs);
    const yMin = -yMax;
    const yToPx = (v) => mt + ((yMax - v) / (yMax - yMin)) * ph;
    const zeroY = yToPx(0);

    const ticks = [yMax, yMax / 2, 0, -yMax / 2, -yMax];
    let gridSvg = "";
    for (const t of ticks) {
      const y = yToPx(t);
      const dash = t === 0 ? "" : 'stroke-dasharray="3,3"';
      const stroke = t === 0 ? "#cbd5e1" : "#eef1f5";
      gridSvg += `<line x1="${ml}" y1="${y.toFixed(1)}" x2="${W - mr}" y2="${y.toFixed(1)}" stroke="${stroke}" ${dash}/>`;
      gridSvg += `<text x="${ml - 6}" y="${(y + 4).toFixed(1)}" text-anchor="end" font-size="10.5" fill="#8d95a5">${Math.round(t)}</text>`;
    }

    const step = pw / data.length;
    const barW = Math.max(1.4, Math.min(10, step * 0.68));
    let barsSvg = "";
    let hitsSvg = "";
    data.forEach((d, i) => {
      const v = vals[i];
      const cx = ml + i * step + step / 2;
      const y = yToPx(v);
      const h = Math.max(Math.abs(y - zeroY), 0.8);
      const top = v >= 0 ? y : zeroY;
      const fill = v >= 0 ? "#ff4713" : "#00875a";
      barsSvg += `<rect x="${(cx - barW / 2).toFixed(1)}" y="${top.toFixed(1)}" width="${barW.toFixed(1)}" height="${h.toFixed(1)}" rx="1" fill="${fill}" opacity="0.88"/>`;
      hitsSvg += `<rect class="bar-hit" data-idx="${i}" x="${(ml + i * step).toFixed(1)}" y="${mt}" width="${Math.max(step, 2).toFixed(1)}" height="${ph}" fill="transparent"/>`;
    });

    const overlay = buildMeetingOverlay(data, (i) => ml + i * step + step / 2, mt, ph, ml, W, mr);

    // X-axis date ticks (5 labels, edge-anchored to prevent clipping)
    let xSvg = "";
    const labelCount = Math.min(5, data.length);
    for (let k = 0; k < labelCount; k++) {
      const idx = Math.round((k * (data.length - 1)) / Math.max(labelCount - 1, 1));
      const x = ml + idx * step + step / 2;
      const anchor = k === 0 ? "start" : k === labelCount - 1 ? "end" : "middle";
      const tx = k === 0 ? ml : k === labelCount - 1 ? W - mr : x;
      xSvg += `<text x="${tx.toFixed(1)}" y="${H - 8}" text-anchor="${anchor}" font-size="10.5" fill="#8d95a5">${data[idx].date.slice(2, 10)}</text>`;
    }

    wrap.innerHTML = `<svg viewBox="0 0 ${W} ${H}">${gridSvg}${barsSvg}${xSvg}${hitsSvg}${overlay.svg}</svg>`;

    const styleMap = Object.fromEntries((state.snapshot.style_groups || []).map((g) => [g.key, g.label]));
    wrap.querySelectorAll(".bar-hit").forEach((el) => {
      el.addEventListener("mousemove", (evt) => {
        const d = data[Number(el.dataset.idx)];
        let topStyleHtml = "";
        if (d.style_flow_yi) {
          const entries = Object.entries(d.style_flow_yi).sort((a, b) => Math.abs(b[1]) - Math.abs(a[1]));
          if (entries.length && Math.abs(entries[0][1]) > 0.1) {
            topStyleHtml = `<div style="color:#cbd5e1;margin-top:3px">主力方向：${styleMap[entries[0][0]] || entries[0][0]} (${fmtSign(entries[0][1], 1)} 亿)</div>`;
          }
        }
        showTooltip(
          evt,
          `<div class="tt-date">${d.date} ${weekdayCN(d.date)}</div>` +
            `<div>估算资金净流入：<b style="color:${d.flow_est_yi >= 0 ? "#ff8566" : "#4ade80"}">${fmtSign(d.flow_est_yi, 2)} 亿元</b></div>` +
            `<div>官方份额变化：<b>${fmtSign(d.delta_shares_yi, 2)} 亿份</b></div>` +
            topStyleHtml
        );
      });
      el.addEventListener("mouseleave", hideTooltip);
    });
    bindMeetingHits(wrap, overlay.map);
  }

  // ---------- Chart 2: Accumulation Index Line Chart ----------
  function renderIndexChart() {
    const histAll = state.snapshot.shares_history || [];
    const data = histAll.slice(-state.indexDays);
    const wrap = $("chartIndex");
    if (data.length < 2) {
      wrap.innerHTML = '<div class="muted" style="padding:40px;text-align:center;">暂无足够历史份额数据</div>';
      return;
    }

    const baseShares = data[0].total_shares_yi || 1;
    const series = data.map((d, idx) => {
      const val = (d.total_shares_yi / baseShares) * 100;
      const prev = idx > 0 ? (data[idx - 1].total_shares_yi / baseShares) * 100 : val;
      return { ...d, idxVal: val, idxChg: val - prev };
    });

    const latest = series[series.length - 1];
    const diffBase = latest.idxVal - 100;
    const shareDiff = latest.total_shares_yi - baseShares;
    $("indexSummary").innerHTML =
      `<span>最新指数：<b style="color:#005eb8">${fmt(latest.idxVal, 2)}</b>（较基期 <b class="${clsSign(diffBase)}">${fmtSign(diffBase, 2)}</b>）</span>` +
      `<span>核心总份额：<b>${fmt(latest.total_shares_yi, 1)} 亿份</b>（区间 ${fmtSign(shareDiff, 1)} 亿份）</span>`;

    const W = 580, H = 260, ml = 46, mr = 14, mt = 36, mb = 28;
    const pw = W - ml - mr, ph = H - mt - mb;
    const vals = series.map((s) => s.idxVal);
    const minV = Math.min(...vals, 100);
    const maxV = Math.max(...vals, 100);
    const padV = Math.max((maxV - minV) * 0.14, 2);
    const yMin = minV - padV;
    const yMax = maxV + padV;
    const xToPx = (i) => ml + (i / (series.length - 1)) * pw;
    const yToPx = (v) => mt + ((yMax - v) / (yMax - yMin)) * ph;

    let gridSvg = "";
    for (let k = 0; k < 5; k++) {
      const v = yMax - (k * (yMax - yMin)) / 4;
      const y = yToPx(v);
      gridSvg += `<line x1="${ml}" y1="${y.toFixed(1)}" x2="${W - mr}" y2="${y.toFixed(1)}" stroke="#eef1f5" stroke-dasharray="3,3"/>`;
      gridSvg += `<text x="${ml - 6}" y="${(y + 4).toFixed(1)}" text-anchor="end" font-size="10.5" fill="#8d95a5">${v.toFixed(1)}</text>`;
    }

    const base100Y = yToPx(100);
    gridSvg += `<line x1="${ml}" y1="${base100Y.toFixed(1)}" x2="${W - mr}" y2="${base100Y.toFixed(1)}" stroke="#94a3b8" stroke-dasharray="4,4"/>`;
    gridSvg += `<text x="${ml + 6}" y="${(base100Y + 12).toFixed(1)}" text-anchor="start" font-size="9.5" fill="#64748b">基期 100</text>`;

    const pts = series.map((s, i) => `${xToPx(i).toFixed(1)},${yToPx(s.idxVal).toFixed(1)}`).join(" ");
    const areaPts = `${ml},${(mt + ph).toFixed(1)} ${pts} ${(W - mr).toFixed(1)},${(mt + ph).toFixed(1)}`;
    const overlay = buildMeetingOverlay(series, xToPx, mt, ph, ml, W, mr);

    let xSvg = "";
    const labelCount = Math.min(5, series.length);
    for (let k = 0; k < labelCount; k++) {
      const idx = Math.round((k * (series.length - 1)) / Math.max(labelCount - 1, 1));
      const anchor = k === 0 ? "start" : k === labelCount - 1 ? "end" : "middle";
      xSvg += `<text x="${xToPx(idx).toFixed(1)}" y="${H - 8}" text-anchor="${anchor}" font-size="10.5" fill="#8d95a5">${series[idx].date.slice(2, 10)}</text>`;
    }

    const step = pw / series.length;
    let hitsSvg = "";
    series.forEach((_, i) => {
      hitsSvg += `<rect class="idx-hit" data-idx="${i}" x="${(xToPx(i) - step / 2).toFixed(1)}" y="${mt}" width="${Math.max(step, 3).toFixed(1)}" height="${ph}" fill="transparent"/>`;
    });

    wrap.innerHTML = `
      <svg viewBox="0 0 ${W} ${H}">
        <defs>
          <linearGradient id="idxGrad" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stop-color="#005eb8" stop-opacity="0.22"/>
            <stop offset="100%" stop-color="#005eb8" stop-opacity="0.01"/>
          </linearGradient>
        </defs>
        ${gridSvg}
        <polygon points="${areaPts}" fill="url(#idxGrad)"/>
        <polyline points="${pts}" fill="none" stroke="#005eb8" stroke-width="2.2" stroke-linejoin="round"/>
        <circle id="idxDot" cx="-10" cy="-10" r="4" fill="#005eb8" stroke="#fff" stroke-width="2"/>
        ${xSvg}
        ${hitsSvg}
        ${overlay.svg}
      </svg>`;

    const dot = wrap.querySelector("#idxDot");
    wrap.querySelectorAll(".idx-hit").forEach((el) => {
      el.addEventListener("mousemove", (evt) => {
        const i = Number(el.dataset.idx);
        const s = series[i];
        dot.setAttribute("cx", xToPx(i).toFixed(1));
        dot.setAttribute("cy", yToPx(s.idxVal).toFixed(1));
        showTooltip(
          evt,
          `<div class="tt-date">${s.date} ${weekdayCN(s.date)}</div>` +
            `<div>加仓指数：<b>${fmt(s.idxVal, 2)}</b>（较前日 ${fmtSign(s.idxChg, 2)}）</div>` +
            `<div>核心总份额：<b>${fmt(s.total_shares_yi, 2)} 亿份</b></div>`
        );
      });
      el.addEventListener("mouseleave", () => {
        dot.setAttribute("cx", "-10");
        dot.setAttribute("cy", "-10");
        hideTooltip();
      });
    });
    bindMeetingHits(wrap, overlay.map);
  }

  // ---------- Upgrade C: Policy Meetings Timeline & Live Notices ----------
  function renderPolicySection() {
    const pol = state.snapshot && state.snapshot.policy;
    const sec = $("policySection");
    if (!pol) {
      if (sec) sec.classList.add("hidden");
      return;
    }
    if (sec) sec.classList.remove("hidden");

    const listEl = $("policyTimeline");
    const milestones = [...(pol.milestones || [])]
      .filter((m) => state.policyTier === "all" || m.tier === state.policyTier)
      .sort((a, b) => (b.date > a.date ? 1 : -1));

    listEl.innerHTML = milestones
      .map((m) => {
        const imp = m.impact || {};
        const isSel = state.selectedMeetingId === m.id;
        const preCls = clsSign(imp.pre3_flow_yi || 0);
        const dayCls = imp.day_flow_yi != null ? clsSign(imp.day_flow_yi) : "muted";
        const postCls = imp.post3_flow_yi != null ? clsSign(imp.post3_flow_yi) : "muted";

        const preVal = imp.pre3_flow_yi != null ? `${fmtSign(imp.pre3_flow_yi, 1)}亿` : "--";
        const dayVal = imp.day_flow_yi != null ? `${fmtSign(imp.day_flow_yi, 1)}亿` : (m.pending_official ? "明早披露" : "--");
        const postVal = imp.post3_flow_yi != null ? `${fmtSign(imp.post3_flow_yi, 1)}亿` : (m.pending_official ? "待观察" : "--");
        const tagsHtml = (m.tags || []).map((t) => `<span class="ptag">${t}</span>`).join("");
        const styleHtml = imp.top_style
          ? `<div class="pm-style num">窗口主力：<b class="${clsSign(imp.top_style_yi)}">${imp.top_style} ${fmtSign(imp.top_style_yi, 1)}亿</b></div>`
          : "";

        return `
          <div class="policy-item ${isSel ? "selected" : ""}" data-mid="${m.id}">
            <div>
              <div class="policy-head">
                <span class="tier-badge tier-${m.tier}">${m.tier}级</span>
                <span class="policy-date num">${m.date}${m.end_date ? " ~ " + m.end_date.slice(5) : ""}</span>
                <span class="policy-title">${m.title}</span>
              </div>
              <p class="policy-desc">${m.summary}</p>
              ${tagsHtml ? `<div class="policy-tags">${tagsHtml}</div>` : ""}
            </div>
            <div class="policy-metrics num">
              <div class="pm-cell">
                <div class="pm-lbl">会前3日</div>
                <div class="pm-val ${preCls}">${preVal}</div>
              </div>
              <div class="pm-cell">
                <div class="pm-lbl">会议当日</div>
                <div class="pm-val ${dayCls}">${dayVal}</div>
              </div>
              <div class="pm-cell">
                <div class="pm-lbl">会后3日</div>
                <div class="pm-val ${postCls}">${postVal}</div>
              </div>
              ${styleHtml}
            </div>
          </div>
        `;
      })
      .join("");

    listEl.querySelectorAll(".policy-item").forEach((el) => {
      el.addEventListener("click", () => {
        const id = el.dataset.mid;
        state.selectedMeetingId = state.selectedMeetingId === id ? null : id;
        if (state.selectedMeetingId && !state.showMeetings) {
          state.showMeetings = true;
          $("toggleMeetings").checked = true;
        }
        renderDeltaChart();
        renderIndexChart();
        renderPolicySection();
      });
    });

    // Upcoming policy windows (with daily auto-check timestamp & confirmed countdowns)
    const upEl = $("upcomingWindows");
    const upcoming = (pol.upcoming_windows || []).slice(0, 3);
    const checkBar = `<div class="schedule-check-bar num">🔄 日程自动巡检：${pol.updated_at || "--"} · 每日早/午/晚自动追踪官宣精准时间</div>`;
    upEl.innerHTML =
      checkBar +
      upcoming
        .map((u) => {
          const isConf = Boolean(u.confirmed);
          let badgeTxt = u.window_label;
          if (isConf && u.countdown_days != null) {
            badgeTxt = u.countdown_days === 0
              ? `今日召开 · ${u.exact_date}`
              : u.countdown_days > 0
              ? `已官宣 · 距召开 ${u.countdown_days} 天`
              : `进行中 · ${u.exact_date}`;
          }
          const titleHtml = u.source_url
            ? `<a href="${u.source_url}" target="_blank" rel="noopener noreferrer" style="color:inherit;text-decoration:none">📅 ${u.title} ↗</a>`
            : `📅 ${u.title}`;
          return `
            <div class="upcoming-card">
              <div class="up-top">
                <span class="up-title">${titleHtml}</span>
                <span class="up-when ${isConf ? "confirmed" : ""}">${badgeTxt}</span>
              </div>
              <p class="up-note">${u.watch_note}</p>
            </div>
          `;
        })
        .join("");

    // Live monitored official/macro notices
    const noticeEl = $("policyNotices");
    const notices = pol.live_notices || [];
    if (!notices.length) {
      noticeEl.innerHTML =
        '<div class="muted" style="font-size:12px;padding:8px 0;">近期暂无新增 S/A 级中央会议通稿，常规行政文件已自动过滤。</div>';
    } else {
      noticeEl.innerHTML = notices
        .map(
          (n) => `
          <a class="notice-item" href="${n.url || "#"}" target="_blank" rel="noopener noreferrer">
            <div class="notice-meta">
              <span class="tier-badge tier-${n.tier}">${n.tier}级 · ${n.category}</span>
              <span class="num">${n.time || n.date}</span>
              <span>· ${n.source}</span>
            </div>
            <div class="notice-title">${n.title}</div>
          </a>
        `
        )
        .join("");
    }
  }

  // ---------- Upgrade B1: Intraday 48-Slot Live Curve + 5m Pulse Bars ----------
  function computeCoreIntradaySeries(core) {
    const ic = state.snapshot.intraday_core;
    if (!ic || !ic.slots || !ic.avg20_cum_yi) return null;

    const slots = ic.slots;
    const baseCum = ic.avg20_cum_yi;
    // 20日每5分钟基准成交额（亿元）
    const baseSlot = baseCum.map((v, i) => Math.max(i === 0 ? v : v - baseCum[i - 1], 0.05));

    const snapDate = state.snapshot.trade_date || "";
    const activeDate = getActiveLiveDate();
    const isNewDay = Boolean(activeDate && snapDate && activeDate > snapDate);
    const hasLive5mToday = state.live5mStatus === "ok" && state.live5mDate === activeDate;

    let todaySlot = new Array(slots.length).fill(null);
    let todayCum = new Array(slots.length).fill(null);
    let sourceLabel = "静态快照分时";

    if (hasLive5mToday) {
      let maxIdx = -1;
      for (const x of core) {
        const bmap = state.live5mByCode[x.code];
        if (!bmap) continue;
        for (let i = 0; i < slots.length; i++) {
          if (bmap[slots[i]] != null) {
            todaySlot[i] = (todaySlot[i] || 0) + bmap[slots[i]];
            if (i > maxIdx) maxIdx = i;
          }
        }
      }
      if (maxIdx >= 0) {
        let acc = 0;
        for (let i = 0; i <= maxIdx; i++) {
          const sv = todaySlot[i] || 0;
          todaySlot[i] = Number(sv.toFixed(2));
          acc += sv;
          todayCum[i] = Number(acc.toFixed(2));
        }
        // 若腾讯实时总额高于已完成5m K线合计，说明当前正在进行的5分钟K线尚未闭合，实时补齐到最新一刻
        const liveTot = core.reduce((s, x) => s + x.amount_yi, 0);
        if (liveTot > acc + 0.5 && maxIdx < slots.length - 1) {
          const latestTs = core.map((x) => x.ts).filter(Boolean).sort().pop() || "";
          const mins = parseMinutes(latestTs);
          if (mins != null && mins < 15 * 60 + 2) {
            const nextIdx = Math.min(maxIdx + 1, slots.length - 1);
            todaySlot[nextIdx] = Number((liveTot - acc).toFixed(2));
            todayCum[nextIdx] = Number(liveTot.toFixed(2));
          }
        } else if (liveTot > acc * 0.98 && maxIdx === slots.length - 1) {
          todayCum[maxIdx] = Number(liveTot.toFixed(2));
        }
        sourceLabel = `实时5分钟K线（${activeDate} · 更新 ${state.live5mFetchedAt || "--"}）`;
      }
    } else if (!isNewDay && Array.isArray(ic.today_cum_yi)) {
      // 同日收盘后或等待 5m JSONP 首次返回时，先用当日快照平滑渲染
      todayCum = [...ic.today_cum_yi];
      let prev = 0;
      for (let i = 0; i < slots.length; i++) {
        if (todayCum[i] != null) {
          todaySlot[i] = Number(Math.max(todayCum[i] - prev, 0).toFixed(2));
          prev = todayCum[i];
        }
      }
      const liveTot = core.reduce((s, x) => s + x.amount_yi, 0);
      const lastNonNull = todayCum.map((v, i) => (v != null ? i : -1)).filter((i) => i >= 0).pop();
      if (lastNonNull != null && liveTot > (todayCum[lastNonNull] || 0) * 0.98) {
        todayCum[lastNonNull] = Number(liveTot.toFixed(2));
      }
      sourceLabel = state.live5mStatus === "loading" ? "正在拉取实时5分钟K线..." : `当日基线分时（${snapDate}）`;
    } else {
      // 新交易日尚未返回 5m 柱时，绝不误画昨日曲线
      sourceLabel = state.live5mStatus === "loading"
        ? `正在拉取 ${activeDate} 实时5分钟K线...`
        : `${activeDate} 分时数据等待首个5分钟K线生成`;
    }

    const slotAmp = todaySlot.map((v, i) => (v != null && baseSlot[i] > 0 ? Number((v / baseSlot[i]).toFixed(2)) : null));
    return { slots, baseCum, baseSlot, todayCum, todaySlot, slotAmp, sourceLabel, activeDate, hasLive5mToday };
  }

  function renderIntradayChart(core) {
    const wrap = $("chartIntraday");
    const ribbon = $("pulseRibbon");
    const s = computeCoreIntradaySeries(core);
    if (!s) {
      wrap.innerHTML = '<div class="muted" style="padding:40px;text-align:center;">暂无分时曲线数据</div>';
      return;
    }

    const { slots, baseCum, baseSlot, todayCum, todaySlot, slotAmp, sourceLabel, hasLive5mToday } = s;
    const isPulseMode = state.intradayMode === "pulse";

    $("intradayTitle").textContent = isPulseMode
      ? "盘中单 5 分钟脉冲放量（48 段实时监控）"
      : "盘中分时放量节奏（48 段 5 分钟实时监控）";
    $("intradaySub").textContent = isPulseMode
      ? "每根柱子代表该 5 分钟内 20 只核心 ETF 合计成交额，虚线为近 20 日同时段均值，红柱 ≥1.8× 强脉冲"
      : "橙红曲线为当日核心池累积成交额，虚线为近 20 日均线，底部红/橙柱高亮单 5 分钟放量扫货时点";

    // Top pulse summary ribbon
    const surgeList = [];
    for (let i = 0; i < slots.length; i++) {
      if (todaySlot[i] != null && slotAmp[i] != null) {
        surgeList.push({ slot: slots[i], amt: todaySlot[i], base: baseSlot[i], amp: slotAmp[i] });
      }
    }
    const strongSurges = surgeList.filter((x) => x.amp >= PULSE_STRONG && x.amt >= 5).sort((a, b) => b.amp - a.amp);
    const peak = [...surgeList].sort((a, b) => b.amp - a.amp)[0];
    const latestPoint = surgeList[surgeList.length - 1];

    let pulseBadge = "";
    if (strongSurges.length > 0) {
      const top2 = strongSurges.slice(0, 2).map((x) => `${x.slot} (${fmt(x.amt, 1)}亿·${fmt(x.amp, 2)}×)`).join(" / ");
      pulseBadge = `<span class="pulse-chip">⚡ 强脉冲 ${strongSurges.length} 次：${top2}</span>`;
    } else if (peak) {
      pulseBadge = `<span class="pulse-chip calm">最高单5m脉冲：${peak.slot} · ${fmt(peak.amt, 1)}亿 (${fmt(peak.amp, 2)}×)</span>`;
    } else {
      pulseBadge = `<span class="pulse-chip calm">等待盘中首个5分钟柱</span>`;
    }

    ribbon.innerHTML =
      `<span>${hasLive5mToday ? '<i class="live-5m-dot"></i>' : ""}${sourceLabel}${latestPoint ? ` · 最新柱 <b>${latestPoint.slot}</b>` : ""}</span>` +
      pulseBadge;

    $("intradayMeta").textContent = `${hasLive5mToday ? "Sina Live 5m" : "Snapshot 5m"} · Richard Lu · 汪汪队ETF跟踪器`;

    const W = 680, H = 234, ml = 50, mr = 16, mt = 14, mb = 28;
    const pw = W - ml - mr, ph = H - mt - mb;
    const xToPx = (i) => ml + (i / (slots.length - 1)) * pw;
    const step = pw / slots.length;

    // Tail-end highlight zone: 14:30 (slot 41) to 15:00 (slot 47)
    const tailX1 = xToPx(41);
    const tailX2 = xToPx(47);
    let svg = `<rect x="${tailX1.toFixed(1)}" y="${mt}" width="${(tailX2 - tailX1).toFixed(1)}" height="${ph}" fill="rgba(255,71,19,0.06)"/>`;
    svg += `<text x="${((tailX1 + tailX2) / 2).toFixed(1)}" y="${mt + 12}" text-anchor="middle" font-size="9.5" fill="#ff4713" font-weight="600">尾盘30m</text>`;

    let yToPx;
    const validTodayCum = todayCum.filter((v) => v != null);
    const validTodaySlot = todaySlot.filter((v) => v != null);
    const lastNonNull = todayCum.map((v, i) => (v != null ? i : -1)).filter((i) => i >= 0).pop();

    if (!isPulseMode) {
      const yMax = niceCeil(Math.max(...baseCum, ...(validTodayCum.length ? validTodayCum : [10])) * 1.06);
      yToPx = (v) => mt + ((yMax - v) / yMax) * ph;

      for (let k = 0; k <= 4; k++) {
        const v = (yMax * (4 - k)) / 4;
        const y = yToPx(v);
        svg += `<line x1="${ml}" y1="${y.toFixed(1)}" x2="${W - mr}" y2="${y.toFixed(1)}" stroke="#eef1f5" stroke-dasharray="3,3"/>`;
        svg += `<text x="${ml - 6}" y="${(y + 4).toFixed(1)}" text-anchor="end" font-size="10.5" fill="#8d95a5">${Math.round(v)}亿</text>`;
      }

      // Subtle 5m pulse bars along the bottom 30% of the chart
      const maxSlotVal = Math.max(...baseSlot, ...(validTodaySlot.length ? validTodaySlot : [5]), 1);
      const barMaxH = ph * 0.30;
      const bw = Math.max(4, step * 0.56);
      for (let i = 0; i < slots.length; i++) {
        const sv = todaySlot[i];
        if (sv == null) continue;
        const bh = Math.max((sv / maxSlotVal) * barMaxH, 1.5);
        const amp = slotAmp[i] || 0;
        const fill = amp >= PULSE_STRONG ? "#ff4713" : amp >= PULSE_MID ? "#f59e0b" : "#cbd5e1";
        const op = amp >= PULSE_STRONG ? "0.72" : amp >= PULSE_MID ? "0.55" : "0.42";
        svg += `<rect x="${(xToPx(i) - bw / 2).toFixed(1)}" y="${(mt + ph - bh).toFixed(1)}" width="${bw.toFixed(1)}" height="${bh.toFixed(1)}" rx="1.2" fill="${fill}" opacity="${op}"/>`;
      }

      // 20-day baseline dashed curve
      const basePts = baseCum.map((v, i) => `${xToPx(i).toFixed(1)},${yToPx(v).toFixed(1)}`).join(" ");
      svg += `<polyline points="${basePts}" fill="none" stroke="#64748b" stroke-width="1.8" stroke-dasharray="5,4"/>`;

      // Today solid curve
      const todayPtsArr = [];
      todayCum.forEach((v, i) => {
        if (v != null) todayPtsArr.push(`${xToPx(i).toFixed(1)},${yToPx(v).toFixed(1)}`);
      });
      if (todayPtsArr.length > 1) {
        const area = `${ml},${(mt + ph).toFixed(1)} ${todayPtsArr.join(" ")} ${xToPx(lastNonNull).toFixed(1)},${(mt + ph).toFixed(1)}`;
        svg += `<polygon points="${area}" fill="rgba(255,71,19,0.08)"/>`;
        svg += `<polyline points="${todayPtsArr.join(" ")}" fill="none" stroke="#ff4713" stroke-width="2.4" stroke-linejoin="round"/>`;
      } else if (todayPtsArr.length === 1) {
        svg += `<circle cx="${xToPx(lastNonNull).toFixed(1)}" cy="${yToPx(todayCum[lastNonNull]).toFixed(1)}" r="4" fill="#ff4713"/>`;
      }
    } else {
      // Pure 5-minute pulse bar chart
      const yMax = niceCeil(Math.max(...baseSlot, ...(validTodaySlot.length ? validTodaySlot : [5])) * 1.12);
      yToPx = (v) => mt + ((yMax - v) / yMax) * ph;

      for (let k = 0; k <= 4; k++) {
        const v = (yMax * (4 - k)) / 4;
        const y = yToPx(v);
        svg += `<line x1="${ml}" y1="${y.toFixed(1)}" x2="${W - mr}" y2="${y.toFixed(1)}" stroke="#eef1f5" stroke-dasharray="3,3"/>`;
        svg += `<text x="${ml - 6}" y="${(y + 4).toFixed(1)}" text-anchor="end" font-size="10.5" fill="#8d95a5">${v >= 10 ? Math.round(v) : v.toFixed(1)}亿</text>`;
      }

      const bw = Math.max(5, step * 0.62);
      for (let i = 0; i < slots.length; i++) {
        const sv = todaySlot[i];
        if (sv == null) continue;
        const y = yToPx(sv);
        const bh = Math.max(mt + ph - y, 1.5);
        const amp = slotAmp[i] || 0;
        const fill = amp >= PULSE_STRONG ? "#ff4713" : amp >= PULSE_MID ? "#f59e0b" : "#94a3b8";
        svg += `<rect x="${(xToPx(i) - bw / 2).toFixed(1)}" y="${y.toFixed(1)}" width="${bw.toFixed(1)}" height="${bh.toFixed(1)}" rx="1.5" fill="${fill}" opacity="0.88"/>`;
      }

      const basePts = baseSlot.map((v, i) => `${xToPx(i).toFixed(1)},${yToPx(v).toFixed(1)}`).join(" ");
      svg += `<polyline points="${basePts}" fill="none" stroke="#334155" stroke-width="1.6" stroke-dasharray="4,3"/>`;
    }

    // Key time ticks (edge-anchored to prevent clipping)
    const keySlots = [0, 11, 23, 35, 41, 47]; // 09:35, 10:30, 11:30, 14:00, 14:30, 15:00
    keySlots.forEach((i, k) => {
      const anchor = k === 0 ? "start" : k === keySlots.length - 1 ? "end" : "middle";
      svg += `<text x="${xToPx(i).toFixed(1)}" y="${H - 8}" text-anchor="${anchor}" font-size="10.5" fill="#8d95a5">${slots[i]}</text>`;
    });

    let hits = "";
    slots.forEach((_, i) => {
      hits += `<rect class="intra-hit" data-idx="${i}" x="${(xToPx(i) - step / 2).toFixed(1)}" y="${mt}" width="${Math.max(step, 4).toFixed(1)}" height="${ph}" fill="transparent"/>`;
    });

    wrap.innerHTML = `<svg viewBox="0 0 ${W} ${H}">${svg}<circle id="intraDot" cx="-10" cy="-10" r="4" fill="#ff4713" stroke="#fff" stroke-width="2"/>${hits}</svg>`;

    const dot = wrap.querySelector("#intraDot");
    wrap.querySelectorAll(".intra-hit").forEach((el) => {
      el.addEventListener("mousemove", (evt) => {
        const i = Number(el.dataset.idx);
        const bc = baseCum[i];
        const tc = todayCum[i];
        const bs = baseSlot[i];
        const tsVal = todaySlot[i];
        const amp = slotAmp[i];
        const activeVal = isPulseMode ? tsVal : tc;
        if (activeVal != null) {
          dot.setAttribute("cx", xToPx(i).toFixed(1));
          dot.setAttribute("cy", yToPx(activeVal).toFixed(1));
        } else {
          dot.setAttribute("cx", "-10");
        }
        const cumRatio = tc != null && bc > 0 ? tc / bc : null;
        showTooltip(
          evt,
          `<div class="tt-date">交易时点 ${slots[i]}</div>` +
            `<div>单5分钟成交额：<b>${tsVal != null ? fmt(tsVal, 2) + " 亿" : "未到此交易时点"}</b>` +
            (amp != null ? `（均值 ${fmt(bs, 2)} 亿 · <b style="color:${amp >= PULSE_STRONG ? "#ff8566" : "#fff"}">${fmt(amp, 2)}×</b>）` : "") +
            `</div>` +
            `<div>当日累积成交额：<b>${tc != null ? fmt(tc, 1) + " 亿" : "--"}</b>（均值 ${fmt(bc, 1)} 亿` +
            (cumRatio != null ? ` · <b style="color:${cumRatio >= STRONG_RATIO ? "#ff8566" : "#fff"}">${fmt(cumRatio, 2)}×</b>` : "") +
            `）</div>`
        );
      });
      el.addEventListener("mouseleave", () => {
        dot.setAttribute("cx", "-10");
        hideTooltip();
      });
    });
  }

  // ---------- Upgrade B2: Context-Aware Tail-End / Live 5m Pulse Radar ----------
  function renderTailRadar(core) {
    const validTail = core.filter((x) => x.tail_ratio != null && x.tail_ratio_base > 0);
    const totAmt = core.reduce((s, x) => s + x.amount_yi, 0);
    const totAvg = core.reduce((s, x) => s + x.avg20_yi, 0);

    // Case 1: Tail-end window active (>= 14:35) or post-close with tail stats
    if (validTail.length > 0) {
      const latestTs = core.map((x) => x.ts).filter(Boolean).sort().pop() || "";
      const inLiveTail = isTradingTime(latestTs) && (parseMinutes(latestTs) || 0) >= 14 * 60 + 30;
      $("radarTitle").textContent = inLiveTail
        ? "尾盘异动雷达（14:30–15:00 实时滚动）"
        : "尾盘异动雷达（14:30–15:00）";
      $("radarSub").textContent = inLiveTail
        ? "已进入尾盘窗口，按实时已过分钟对齐近 20 日同时段均值滚动监测"
        : "监测最后半小时成交额占比相对近 20 日均值是否异常抬升";

      const totTailAmt = validTail.reduce((s, x) => s + (x.tail_amt_yi || 0), 0);
      const coreTailPct = totAmt > 0 ? (totTailAmt / totAmt) * 100 : null;
      // Time-aligned core tail baseline
      const weightedAmp =
        totTailAmt > 0
          ? validTail.reduce((s, x) => s + (x.tail_amp || 0) * (x.tail_amt_yi || 0), 0) / totTailAmt
          : null;
      const baseTailPct =
        totAvg > 0 ? (core.reduce((s, x) => s + x.tail_ratio_base * x.avg20_yi, 0) / totAvg) * 100 : 14.5;

      $("tailOverview").innerHTML = `
        <div class="tail-box">
          <div class="tl">核心池尾盘占比（14:30-15:00）</div>
          <div class="tv num ${weightedAmp && weightedAmp >= 1.5 ? "up" : ""}">${coreTailPct != null ? fmt(coreTailPct, 1) + "%" : "--"}</div>
          <div class="ts">近20日全尾盘均值 ${fmt(baseTailPct, 1)}% · 尾盘额 ${fmt(totTailAmt, 1)}亿</div>
        </div>
        <div class="tail-box">
          <div class="tl">尾盘集中度放大倍数</div>
          <div class="tv num ${weightedAmp && weightedAmp >= 1.5 ? "up" : ""}">${weightedAmp != null ? fmt(weightedAmp, 2) + "×" : "--"}</div>
          <div class="ts">${weightedAmp != null ? (weightedAmp >= 1.5 ? "尾盘显著放量扫货特征" : "尾盘节奏正常") : "--"}</div>
        </div>
      `;

      const ranked = [...validTail].sort((a, b) => (b.tail_amp || 0) - (a.tail_amp || 0)).slice(0, 5);
      $("tailList").innerHTML = ranked
        .map((x) => {
          const amp = x.tail_amp || 0;
          const lv = amp >= 1.5 ? "hot" : amp >= 1.2 ? "mid" : "";
          return `
            <div class="tail-item">
              <div>
                <span class="tail-name">${x.name}</span>
                <span class="tail-code num">${x.code}</span>
              </div>
              <div class="num muted">${fmt(x.tail_ratio * 100, 1)}% <span style="font-size:10px">(均${fmt(x.tail_ratio_base * 100, 1)}%)</span></div>
              <span class="pill-ratio num ${lv}">${fmt(amp, 2)}×</span>
            </div>
          `;
        })
        .join("");
      return;
    }

    // Case 2: Live intraday BEFORE 14:30 — switch smoothly to Live 5m Pulse Radar!
    $("radarTitle").textContent = "盘中脉冲异动雷达（14:30 后切尾盘）";
    $("radarSub").textContent = "尚未进入 14:30 尾盘窗口，自动切换监测各宽基 ETF 今日最强单 5 分钟脉冲";

    const pulseItems = core.filter((x) => x.peak_pulse_amp != null && x.peak_pulse_amt_yi > 0);
    const rankedPulse = [...pulseItems].sort((a, b) => (b.peak_pulse_amp || 0) - (a.peak_pulse_amp || 0)).slice(0, 5);
    const strongCnt = pulseItems.filter((x) => (x.peak_pulse_amp || 0) >= PULSE_STRONG).length;
    const topOne = rankedPulse[0];

    $("tailOverview").innerHTML = `
      <div class="tail-box">
        <div class="tl">今日触发 ≥1.8× 单5m脉冲标的</div>
        <div class="tv num ${strongCnt > 0 ? "up" : ""}">${strongCnt} <small style="font-size:12px;font-weight:500">/ 20 只</small></div>
        <div class="ts">基于新浪实时 5 分钟 K 线滚动监测</div>
      </div>
      <div class="tail-box">
        <div class="tl">最强单 5 分钟放量标的</div>
        <div class="tv num ${topOne && topOne.peak_pulse_amp >= PULSE_STRONG ? "up" : ""}">${topOne ? fmt(topOne.peak_pulse_amp, 2) + "×" : "--"}</div>
        <div class="ts">${topOne ? `${topOne.name} @ ${topOne.peak_pulse_slot} (${fmt(topOne.peak_pulse_amt_yi, 2)}亿)` : "等待首个 5 分钟 K 线"}</div>
      </div>
    `;

    if (!rankedPulse.length) {
      $("tailList").innerHTML =
        '<div class="muted" style="font-size:12px;padding:12px 0;">正在拉取盘中实时 5 分钟 K 线，14:30 后将自动切换为尾盘集中度实时监控。</div>';
      return;
    }

    $("tailList").innerHTML = rankedPulse
      .map((x) => {
        const amp = x.peak_pulse_amp || 0;
        const lv = amp >= PULSE_STRONG ? "hot" : amp >= PULSE_MID ? "mid" : "";
        return `
          <div class="tail-item">
            <div>
              <span class="tail-name">${x.name}</span>
              <span class="tail-code num">${x.code}</span>
            </div>
            <div class="num muted">${x.peak_pulse_slot} · ${fmt(x.peak_pulse_amt_yi, 2)}亿</div>
            <span class="pill-ratio num ${lv}">${fmt(amp, 2)}×</span>
          </div>
        `;
      })
      .join("");
  }

  // ---------- Detail Table ----------
  function sparklineSvg(hist30) {
    if (!hist30 || !hist30.length) return '<span class="muted">--</span>';
    const W = 96, H = 26;
    const maxA = Math.max(...hist30.map((h) => h.amount_yi || 0), 0.1);
    const step = W / hist30.length;
    const bw = Math.max(1.5, step - 0.8);
    let bars = "";
    hist30.forEach((h, i) => {
      const bh = Math.max(((h.amount_yi || 0) / maxA) * (H - 2), 1.2);
      const isLast = i === hist30.length - 1;
      const fill = isLast ? "#ff4713" : "#cbd5e1";
      bars += `<rect x="${(i * step).toFixed(1)}" y="${(H - bh).toFixed(1)}" width="${bw.toFixed(1)}" height="${bh.toFixed(1)}" rx="0.6" fill="${fill}"><title>${h.date}: ${fmt(h.amount_yi, 2)}亿</title></rect>`;
    });
    return `<svg width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">${bars}</svg>`;
  }

  function renderTable(merged, core) {
    const q = state.query.trim().toLowerCase();
    let rows = merged.filter((x) => {
      if (state.scope !== "all" && x.group !== state.scope) return false;
      if (state.styleFilter !== "all" && x.style !== state.styleFilter) return false;
      if (q && !(x.code.includes(q) || x.name.toLowerCase().includes(q) || x.index.toLowerCase().includes(q))) {
        return false;
      }
      return true;
    });

    const sorters = {
      huijin: (a, b) => (b.group === "core") - (a.group === "core") || b.huijin_yi - a.huijin_yi || b.mktcap_yi - a.mktcap_yi,
      amount: (a, b) => b.amount_yi - a.amount_yi,
      ratio: (a, b) => b.ratio - a.ratio,
      tail: (a, b) => (b.tail_amp || -1) - (a.tail_amp || -1),
      net: (a, b) => b.active_net_yi - a.active_net_yi,
      flow: (a, b) => (b.daily_flow_est_yi ?? -1e9) - (a.daily_flow_est_yi ?? -1e9),
      mktcap: (a, b) => b.mktcap_yi - a.mktcap_yi,
    };
    rows.sort(sorters[state.sortBy] || sorters.huijin);

    const tbody = $("tbody");
    tbody.innerHTML = rows
      .map((x) => {
        const lv = x.ratio >= STRONG_RATIO ? "hot" : x.ratio >= MID_RATIO ? "mid" : "";
        const barW = Math.min((x.ratio / 2.5) * 100, 100);
        const tag = x.group === "core" ? '<span class="tag tag-core">汪汪队</span>' : '<span class="tag tag-watch">观察</span>';

        const tailHtml =
          x.tail_ratio != null
            ? `<div class="num ${x.tail_amp >= 1.5 ? "up" : ""}" style="font-weight:${x.tail_amp >= 1.5 ? 700 : 500}">${fmt(x.tail_ratio * 100, 1)}%</div>
               <div class="sub-val num">${fmt(x.tail_amp, 2)}× 均${fmt(x.tail_ratio_base * 100, 1)}%</div>`
            : `<div class="num muted">--</div><div class="sub-val num">均 ${fmt(x.tail_ratio_base * 100, 1)}%</div>`;

        const flowHtml =
          x.daily_flow_est_yi != null
            ? `<div class="sub-val num ${clsSign(x.daily_flow_est_yi)}">${shortDate(x.official_share_date)} ${fmtSign(x.daily_flow_est_yi, 2)}亿</div>`
            : `<div class="sub-val muted">官方份额待更新</div>`;

        return `
          <tr>
            <td>
              <div class="etf-title">${x.name} ${tag}</div>
              <div class="etf-code num">${x.code} · 现价 ${fmt(x.price, 3)}</div>
            </td>
            <td class="muted">${x.index}</td>
            <td class="num">${fmt(x.mktcap_yi, 1)}</td>
            <td class="num" style="font-weight:700">${fmt(x.amount_yi, 2)}<div class="sub-val">均 ${fmt(x.avg20_yi, 1)}</div></td>
            <td class="num">
              <div class="ratio-cell">
                <span class="${lv === "hot" ? "up" : ""}" style="font-weight:700">${fmt(x.ratio, 2)}×</span>
                <span class="mini-bar ${lv}"><i style="width:${barW.toFixed(1)}%"></i></span>
              </div>
            </td>
            <td class="num">${tailHtml}</td>
            <td class="num ${clsSign(x.active_net_yi)}" style="font-weight:600">${fmtSign(x.active_net_yi, 2)}</td>
            <td class="num ${clsSign(x.pct)}" style="font-weight:700">${fmtSign(x.pct, 2)}%</td>
            <td class="num">
              <div>${fmt(x.shares_yi, 2)} 亿份</div>
              ${flowHtml}
            </td>
            <td>${sparklineSvg(x.hist30)}</td>
            <td class="num">${x.huijin_yi > 0 ? fmt(x.huijin_yi, 2) + " 亿份" : '<span class="muted">--</span>'}</td>
          </tr>
        `;
      })
      .join("");

    // Summary footer strictly for 20 core ETFs
    const cMkt = core.reduce((s, x) => s + x.mktcap_yi, 0);
    const cAmt = core.reduce((s, x) => s + x.amount_yi, 0);
    const cExp = core.reduce((s, x) => s + x.expected_yi, 0);
    const cNet = core.reduce((s, x) => s + x.active_net_yi, 0);
    const cPct = cMkt > 0 ? core.reduce((s, x) => s + x.pct * x.mktcap_yi, 0) / cMkt : 0;
    const cSh = core.reduce((s, x) => s + x.shares_yi, 0);
    const cFlow = core.reduce((s, x) => s + (x.daily_flow_est_yi || 0), 0);
    const cHuijin = core.reduce((s, x) => s + x.huijin_yi, 0);
    const cRatio = cExp > 0 ? cAmt / cExp : 0;

    $("tfoot").innerHTML = `
      <tr>
        <td>汪汪队核心池合计（${core.length} 只）</td>
        <td class="muted">不含观察池</td>
        <td class="num">${fmt(cMkt, 1)}</td>
        <td class="num">${fmt(cAmt, 2)}</td>
        <td class="num ${cRatio >= STRONG_RATIO ? "up" : ""}">${fmt(cRatio, 2)}×</td>
        <td class="num muted">--</td>
        <td class="num ${clsSign(cNet)}">${fmtSign(cNet, 2)}</td>
        <td class="num ${clsSign(cPct)}">${fmtSign(cPct, 2)}%</td>
        <td class="num">${fmt(cSh, 1)} 亿份<div class="sub-val ${clsSign(cFlow)}">官方净申赎 ${fmtSign(cFlow, 1)}亿</div></td>
        <td></td>
        <td class="num">${fmt(cHuijin, 1)} 亿份</td>
      </tr>
    `;
  }

  function niceCeil(v) {
    if (v <= 0) return 10;
    const exp = Math.pow(10, Math.floor(Math.log10(v)));
    const f = v / exp;
    const nf = f <= 1 ? 1 : f <= 1.5 ? 1.5 : f <= 2 ? 2 : f <= 3 ? 3 : f <= 5 ? 5 : 10;
    return nf * exp;
  }

  // ---------- Toast ----------
  let toastTimer = null;
  function showToast(msg) {
    const el = $("toast");
    el.textContent = msg;
    el.classList.remove("hidden");
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add("hidden"), 2600);
  }

  async function shareDashboard() {
    const url = window.location.href;
    const shareTitle = "Richard Lu · 汪汪队ETF跟踪器";
    if (navigator.share && /Mobi|Android|iPhone|iPad/i.test(navigator.userAgent)) {
      try {
        await navigator.share({ title: shareTitle, text: "今日国家队上班了吗？实时查看宽基 ETF 资金流向与放量信号", url });
        return;
      } catch {
        // user cancelled or unavailable, fallback to clipboard
      }
    }
    try {
      await navigator.clipboard.writeText(url);
      showToast("已复制看板链接，可直接粘贴到微信或飞书分享");
    } catch {
      const inp = document.createElement("input");
      inp.value = url;
      document.body.appendChild(inp);
      inp.select();
      document.execCommand("copy");
      inp.remove();
      showToast("已复制看板链接，可直接分享");
    }
  }

  // ---------- Browser JSONP Live Quotes (Zero-Backend Static Mode) ----------
  function fetchTencentJsonp(items) {
    return new Promise((resolve, reject) => {
      const tcodes = items.map((x) => x.tcode || `${x.exchange}${x.code}`);
      if (!tcodes.length) return resolve({});
      const script = document.createElement("script");
      script.charset = "gbk";
      script.async = true;
      script.src = `https://qt.gtimg.cn/q=${tcodes.join(",")}&_=${Date.now()}`;

      const timer = setTimeout(() => {
        script.remove();
        reject(new Error("tencent jsonp timeout"));
      }, 9000);

      script.onload = () => {
        clearTimeout(timer);
        const quotes = {};
        for (const item of items) {
          const tcode = item.tcode || `${item.exchange}${item.code}`;
          const raw = window["v_" + tcode];
          if (!raw || typeof raw !== "string") continue;
          const parts = raw.split("~");
          if (parts.length < 46) continue;
          const code = parts[2] || item.code;
          const price = parseFloat(parts[3]) || 0;
          const prev_close = parseFloat(parts[4]) || 0;
          const outer_lots = parseFloat(parts[7]) || 0;
          const inner_lots = parseFloat(parts[8]) || 0;
          const ts_raw = parts[30] || "";
          const pct = parseFloat(parts[32]) || 0;
          const amount_wan = parseFloat(parts[37]) || 0;
          const mktcap_yi = parseFloat(parts[44] || parts[45]) || 0;
          let shares = parseFloat(parts[72] || parts[73]) || 0;
          if (shares <= 0 && mktcap_yi > 0 && price > 0) {
            shares = (mktcap_yi * 1e8) / price;
          }
          const amount_yi = amount_wan / 10000.0;
          const tot_lots = outer_lots + inner_lots;
          const active_net_yi = tot_lots > 0 ? ((outer_lots - inner_lots) / tot_lots) * amount_yi : 0;

          let date_fmt = "";
          let ts_fmt = "";
          if (ts_raw.length >= 14) {
            date_fmt = `${ts_raw.slice(0, 4)}-${ts_raw.slice(4, 6)}-${ts_raw.slice(6, 8)}`;
            ts_fmt = `${date_fmt} ${ts_raw.slice(8, 10)}:${ts_raw.slice(10, 12)}:${ts_raw.slice(12, 14)}`;
          }

          quotes[code] = {
            code,
            tcode,
            price,
            prev_close,
            pct,
            amount_wan,
            amount_yi,
            active_net_yi,
            outer_lots,
            inner_lots,
            mktcap_yi,
            shares,
            shares_yi: Number((shares / 1e8).toFixed(2)),
            ts: ts_fmt,
            date: date_fmt,
          };
        }
        script.remove();
        resolve(quotes);
      };

      script.onerror = () => {
        clearTimeout(timer);
        script.remove();
        reject(new Error("tencent jsonp load error"));
      };

      document.head.appendChild(script);
    });
  }

  // ---------- Network Actions (Dual-Mode: Local Server or Zero-Backend Static) ----------
  async function loadSnapshot() {
    let loaded = null;

    // 1. 优先探测本地 Python 服务模式
    if (window.location.protocol === "http:" || window.location.protocol === "https:") {
      try {
        const res = await fetch("/api/snapshot?t=" + Date.now());
        const ctype = res.headers.get("content-type") || "";
        if (res.ok && ctype.includes("application/json")) {
          const data = await res.json();
          if (data && Array.isArray(data.items)) {
            loaded = data;
            state.backendMode = true;
          }
        }
      } catch {
        // 非本地服务环境，平滑降级至静态托管模式
      }
    }

    // 2. 纯静态托管模式：优先拉取 ./data/snapshot.json，最后回退到 window.SNAPSHOT (snapshot.js)
    if (!loaded && (window.location.protocol === "http:" || window.location.protocol === "https:")) {
      try {
        const res = await fetch("./data/snapshot.json?t=" + Date.now());
        if (res.ok) {
          const data = await res.json();
          if (data && Array.isArray(data.items)) {
            loaded = data;
            state.backendMode = false;
          }
        }
      } catch {
        // fall through to window.SNAPSHOT
      }
    }

    if (!loaded && window.SNAPSHOT && Array.isArray(window.SNAPSHOT.items)) {
      loaded = window.SNAPSHOT;
      state.backendMode = false;
    }

    if (!loaded) throw new Error("无法加载基线快照");
    state.snapshot = loaded;

    // 仅本地服务端模式展示「同步基线与份额」管理员按钮；公网静态模式自动隐藏
    $("btnRebuild").classList.toggle("hidden", !state.backendMode);
    $("btnAlertRebuild").classList.toggle("hidden", !state.backendMode);

    renderAll();
  }

  async function refreshLive(force = false) {
    if (!state.snapshot) return;
    try {
      if (state.backendMode) {
        const res = await fetch("/api/live" + (force ? "?force=1" : ""));
        if (!res.ok) throw new Error("live fetch failed");
        const data = await res.json();
        if (data.ok && data.quotes) {
          state.liveMap = data.quotes;
          state.liveFetchedAt = data.fetched_at;
          state.liveConnected = true;
          renderAll();
          return;
        }
      }
      // 纯静态托管 / 离线双击模式：浏览器直连腾讯公开行情 JSONP
      const quotes = await fetchTencentJsonp(state.snapshot.items || []);
      if (quotes && Object.keys(quotes).length > 0) {
        state.liveMap = quotes;
        state.liveFetchedAt = new Date().toLocaleTimeString("zh-CN", { hour12: false });
        state.liveConnected = true;
        renderAll();
      }
    } catch {
      state.liveConnected = false;
      renderAll();
    }
  }

  async function triggerRebuild() {
    if (!state.backendMode) return;
    const btn = $("btnRebuild");
    const msg = $("rebuildMsg");
    btn.disabled = true;
    msg.classList.remove("hidden");
    msg.textContent = "正在提交同步任务...";
    try {
      await fetch("/api/rebuild", { method: "POST" });
      pollRebuildStatus();
    } catch (e) {
      msg.textContent = "触发失败：" + e.message;
      btn.disabled = false;
    }
  }

  function pollRebuildStatus() {
    if (state.rebuildPollId) clearInterval(state.rebuildPollId);
    const check = async () => {
      try {
        const r = await fetch("/api/rebuild/status?t=" + Date.now());
        const st = await r.json();
        const msg = $("rebuildMsg");
        msg.classList.remove("hidden");
        msg.textContent = st.message || "同步中...";
        if (!st.running) {
          clearInterval(state.rebuildPollId);
          state.rebuildPollId = null;
          $("btnRebuild").disabled = false;
          if (!st.error) {
            await loadSnapshot();
            await refreshLive(true);
            setTimeout(() => msg.classList.add("hidden"), 6000);
          }
        }
      } catch {
        clearInterval(state.rebuildPollId);
        $("btnRebuild").disabled = false;
      }
    };
    check();
    state.rebuildPollId = setInterval(check, 1500);
  }

  function exportCsv() {
    const merged = getMergedItems();
    const header = [
      "代码", "名称", "分组", "跟踪指数", "最新价", "涨跌幅(%)", "规模(亿)",
      "成交额(亿)", "20日均额(亿)", "同时点放量倍数", "尾盘占比(%)", "尾盘异动倍数",
      "主动净买入(亿)", "最新份额(亿份)", "官方份额日期", "官方单日净申赎估算(亿)", "汇金持仓25年报(亿份)",
    ];
    const lines = [header.join(",")];
    for (const x of merged) {
      lines.push([
        x.code,
        `"${x.name}"`,
        x.group === "core" ? "核心" : "观察",
        `"${x.index}"`,
        fmt(x.price, 3),
        fmt(x.pct, 2),
        fmt(x.mktcap_yi, 2),
        fmt(x.amount_yi, 2),
        fmt(x.avg20_yi, 2),
        fmt(x.ratio, 2),
        x.tail_ratio != null ? fmt(x.tail_ratio * 100, 1) : "",
        x.tail_amp != null ? fmt(x.tail_amp, 2) : "",
        fmt(x.active_net_yi, 2),
        fmt(x.shares_yi, 2),
        x.official_share_date || "",
        x.daily_flow_est_yi != null ? fmt(x.daily_flow_est_yi, 2) : "",
        x.huijin_yi > 0 ? fmt(x.huijin_yi, 2) : "",
      ].join(","));
    }
    const blob = new Blob(["\uFEFF" + lines.join("\n")], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `RichardLu_汪汪队ETF跟踪器_${state.snapshot?.trade_date || "latest"}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  }

  // ---------- Browser JSONP Live 5-Minute Bars (Sina, Zero-Backend Intraday) ----------
  let live5mRunning = false;

  function fetchSina5mSingle(tcode, targetDate) {
    return new Promise((resolve) => {
      const varName = `__etf5m_${tcode}_${Date.now()}_${Math.floor(Math.random() * 1000)}`;
      const script = document.createElement("script");
      script.async = true;
      script.referrerPolicy = "no-referrer";
      script.src =
        `https://quotes.sina.cn/cn/api/jsonp_v2.php/var%20${varName}=/` +
        `CN_MarketDataService.getKLineData?symbol=${tcode}&scale=5&ma=no&datalen=52&_=${Date.now()}`;

      const cleanup = () => {
        script.remove();
        try {
          delete window[varName];
        } catch {
          window[varName] = undefined;
        }
      };

      const timer = setTimeout(() => {
        cleanup();
        resolve(null);
      }, 8000);

      script.onload = () => {
        clearTimeout(timer);
        const raw = window[varName];
        cleanup();
        if (!Array.isArray(raw)) return resolve(null);
        const bySlot = {};
        for (const b of raw) {
          const dayTs = String(b.day || "");
          if (dayTs.length < 16 || dayTs.slice(0, 10) !== targetDate) continue;
          const slot = dayTs.slice(11, 16);
          let amtRaw = parseFloat(b.amount) || 0;
          if (amtRaw <= 0) {
            amtRaw = (parseFloat(b.volume) || 0) * (parseFloat(b.close) || 0);
          }
          bySlot[slot] = amtRaw / 1e8;
        }
        resolve(bySlot);
      };

      script.onerror = () => {
        clearTimeout(timer);
        cleanup();
        resolve(null);
      };

      document.head.appendChild(script);
    });
  }

  async function refreshLive5m(force = false) {
    if (!state.snapshot || live5mRunning) return;
    const targetDate = getActiveLiveDate();
    if (!targetDate) return;

    // 非盘中且已经拿过当日完整5分钟数据时，除非用户点强制刷新，不重复打扰新浪
    const merged = getMergedItems();
    const latestTs = merged.map((x) => x.ts).filter(Boolean).sort().pop() || "";
    const trading = isTradingTime(latestTs);
    if (!force && !trading && state.live5mStatus === "ok" && state.live5mDate === targetDate) {
      return;
    }

    live5mRunning = true;
    if (state.live5mStatus !== "ok" || state.live5mDate !== targetDate) {
      state.live5mStatus = "loading";
      renderAll();
    }

    try {
      const items = state.snapshot.items || [];
      const nextMap = {};
      let hitCount = 0;
      const batchSize = 6;
      for (let i = 0; i < items.length; i += batchSize) {
        const chunk = items.slice(i, i + batchSize);
        const resList = await Promise.all(
          chunk.map((it) => fetchSina5mSingle(it.tcode || `${it.exchange}${it.code}`, targetDate))
        );
        chunk.forEach((it, idx) => {
          const m = resList[idx];
          if (m && Object.keys(m).length > 0) {
            nextMap[it.code] = m;
            hitCount++;
          }
        });
      }

      if (hitCount > 0) {
        state.live5mDate = targetDate;
        state.live5mByCode = nextMap;
        state.live5mStatus = "ok";
        state.live5mFetchedAt = new Date().toLocaleTimeString("zh-CN", { hour12: false });
      } else if (state.live5mDate !== targetDate) {
        state.live5mStatus = "idle";
      }
      renderAll();
    } catch {
      if (state.live5mDate !== targetDate) state.live5mStatus = "error";
      renderAll();
    } finally {
      live5mRunning = false;
    }
  }

  function resetAutoTimer() {
    if (state.timerId) clearInterval(state.timerId);
    if (state.timer5mId) clearInterval(state.timer5mId);
    if (state.autoRefresh) {
      state.timerId = setInterval(() => refreshLive(false), AUTO_MS);
      state.timer5mId = setInterval(() => refreshLive5m(false), AUTO_5M_MS);
    }
  }

  // ---------- Bind Events ----------
  function bindEvents() {
    $("unitToggle").addEventListener("click", (e) => {
      if (e.target.tagName !== "BUTTON") return;
      state.deltaUnit = e.target.dataset.unit;
      $("unitToggle").querySelectorAll("button").forEach((b) => b.classList.toggle("active", b === e.target));
      renderDeltaChart();
    });

    $("deltaRange").addEventListener("click", (e) => {
      if (e.target.tagName !== "BUTTON") return;
      state.deltaDays = Number(e.target.dataset.days);
      $("deltaRange").querySelectorAll("button").forEach((b) => b.classList.toggle("active", b === e.target));
      renderDeltaChart();
    });

    $("indexRange").addEventListener("click", (e) => {
      if (e.target.tagName !== "BUTTON") return;
      state.indexDays = Number(e.target.dataset.days);
      $("indexRange").querySelectorAll("button").forEach((b) => b.classList.toggle("active", b === e.target));
      renderIndexChart();
    });

    $("toggleMeetings").addEventListener("change", (e) => {
      state.showMeetings = e.target.checked;
      renderDeltaChart();
      renderIndexChart();
    });

    $("policyTierFilter").addEventListener("click", (e) => {
      if (e.target.tagName !== "BUTTON") return;
      state.policyTier = e.target.dataset.tier;
      $("policyTierFilter").querySelectorAll("button").forEach((b) => b.classList.toggle("active", b === e.target));
      renderPolicySection();
    });

    $("intradayModeToggle").addEventListener("click", (e) => {
      if (e.target.tagName !== "BUTTON") return;
      state.intradayMode = e.target.dataset.mode;
      $("intradayModeToggle").querySelectorAll("button").forEach((b) => b.classList.toggle("active", b === e.target));
      renderIntradayChart(getMergedItems().filter((x) => x.group === "core"));
    });

    $("sort").addEventListener("change", (e) => { state.sortBy = e.target.value; renderAll(); });
    $("scope").addEventListener("change", (e) => { state.scope = e.target.value; renderAll(); });
    $("styleFilter").addEventListener("change", (e) => { state.styleFilter = e.target.value; renderAll(); });
    $("q").addEventListener("input", (e) => { state.query = e.target.value; renderAll(); });

    $("btnClearStyle").addEventListener("click", () => {
      state.styleFilter = "all";
      $("styleFilter").value = "all";
      renderAll();
    });

    $("refresh").addEventListener("click", () => {
      refreshLive(true);
      refreshLive5m(true);
    });
    $("auto").addEventListener("change", (e) => {
      state.autoRefresh = e.target.checked;
      resetAutoTimer();
    });
    $("btnShare").addEventListener("click", shareDashboard);
    $("btnExportCsv").addEventListener("click", exportCsv);
    $("btnRebuild").addEventListener("click", triggerRebuild);
    $("btnAlertRebuild").addEventListener("click", triggerRebuild);
  }

  // ---------- Boot ----------
  async function boot() {
    bindEvents();
    try {
      await loadSnapshot();
      await refreshLive(true);
      refreshLive5m(true);
      resetAutoTimer();
    } catch (e) {
      $("vtitle").textContent = "首次启动：尚无基线数据";
      $("vreason").textContent = "请先运行 update_data.py 生成最新历史快照后再刷新页面。";
    }
  }

  boot();
})();
