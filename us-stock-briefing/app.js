const STORAGE_KEYS = {
  apiKey: "usStockBrief_finnhub_apiKey_v1",
  watchlist: "usStockBrief_finnhub_watchlist_v1",
  threshold: "usStockBrief_finnhub_threshold_v1",
  profileCache: "usStockBrief_finnhub_profileCache_v1",
  metricCache: "usStockBrief_finnhub_metricCache_v1",
  observedPeakCache: "usStockBrief_finnhub_observedPeakCache_v1",
  snapshots: "usStockBrief_finnhub_snapshots_v1",
};

const DEFAULT_WATCHLIST = ["AAPL", "MSFT", "NVDA", "AMZN", "TSLA", "META"];
const API_BASE = "https://finnhub.io/api/v1";
const PROXY_API_PATH = "/api/finnhub";
const QUOTE_CONCURRENCY = 5;
const PROFILE_CONCURRENCY = 3;
const METRIC_CONCURRENCY = 2;
const METRIC_TTL_MS = 24 * 60 * 60 * 1000;
const NY_TIMEZONE = "America/New_York";
const MARKET_CLOSE_MINUTES = 16 * 60 + 10;
const MAX_SNAPSHOTS = 180;

const state = {
  apiKey: localStorage.getItem(STORAGE_KEYS.apiKey) || "",
  watchlist: sanitizeWatchlist(loadJSON(STORAGE_KEYS.watchlist, DEFAULT_WATCHLIST)),
  threshold: Number(localStorage.getItem(STORAGE_KEYS.threshold) || "3"),
  profileCache: sanitizeProfileCache(loadJSON(STORAGE_KEYS.profileCache, {})),
  metricCache: sanitizeMetricCache(loadJSON(STORAGE_KEYS.metricCache, {})),
  observedPeakCache: sanitizeObservedPeakCache(
    loadJSON(STORAGE_KEYS.observedPeakCache, {})
  ),
  snapshots: sanitizeSnapshots(loadJSON(STORAGE_KEYS.snapshots, [])),
  rows: [],
};

const el = (id) => document.getElementById(id);
const usd = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  maximumFractionDigits: 2,
});

init();

function init() {
  el("apiKeyInput").value = state.apiKey;
  el("moveThreshold").value = state.threshold;

  el("saveApiKeyBtn").addEventListener("click", onSaveApiKey);
  el("refreshBtn").addEventListener("click", refreshAll);
  el("moveThreshold").addEventListener("change", onThresholdChange);
  el("addTickerForm").addEventListener("submit", onAddTicker);
  el("watchlistBody").addEventListener("click", onWatchlistClick);
  el("snapshotNowBtn").addEventListener("click", onSnapshotNow);

  renderAll();
  setSnapshotStatusHint();

  if (state.apiKey) {
    refreshAll();
  } else {
    setSnapshotStatus("장 마감 후 자동 저장됩니다. 배포 환경에서는 키 없이도 동작할 수 있습니다.");
    refreshAll();
  }
}

function onSaveApiKey() {
  state.apiKey = el("apiKeyInput").value.trim();
  localStorage.setItem(STORAGE_KEYS.apiKey, state.apiKey);
  hideError();
  refreshAll();
}

function onThresholdChange(event) {
  const value = Number(event.target.value);
  if (!Number.isFinite(value) || value < 1) return;
  state.threshold = value;
  localStorage.setItem(STORAGE_KEYS.threshold, String(value));
  renderBriefing(state.rows);
}

function onAddTicker(event) {
  event.preventDefault();
  const raw = el("tickerInput").value;
  const symbol = normalizeSymbol(raw);
  if (!symbol) {
    showError("티커 형식이 올바르지 않습니다. 예: AAPL");
    return;
  }
  if (state.watchlist.includes(symbol)) {
    showError("이미 watchlist에 있는 티커입니다.");
    return;
  }

  hideError();
  state.watchlist.push(symbol);
  persistWatchlist();
  el("tickerInput").value = "";
  renderWatchlist(state.rows);
  refreshAll();
}

function onWatchlistClick(event) {
  const button = event.target.closest("button[data-remove]");
  if (!button) return;

  const symbol = button.dataset.remove;
  state.watchlist = state.watchlist.filter((item) => item !== symbol);
  persistWatchlist();
  state.rows = state.rows.filter((row) => row.symbol !== symbol);
  renderAll();
}

function onSnapshotNow() {
  const snapshot = buildSnapshot(state.rows, {
    source: "manual",
    timing: getMarketTiming(),
  });
  if (!snapshot) {
    showError("스냅샷 저장을 위한 데이터가 없습니다. 먼저 새로고침해 주세요.");
    return;
  }

  const result = upsertSnapshot(snapshot, true);
  renderSnapshotHistory(state.snapshots);
  if (result === "updated") {
    setSnapshotStatus(`${snapshot.marketDate} 스냅샷을 수동으로 갱신했습니다.`);
  } else {
    setSnapshotStatus(`${snapshot.marketDate} 스냅샷을 수동 저장했습니다.`);
  }
}

function persistWatchlist() {
  localStorage.setItem(STORAGE_KEYS.watchlist, JSON.stringify(state.watchlist));
}

function persistSnapshots() {
  localStorage.setItem(STORAGE_KEYS.snapshots, JSON.stringify(state.snapshots));
}

function persistMetricCache() {
  localStorage.setItem(STORAGE_KEYS.metricCache, JSON.stringify(state.metricCache));
}

function persistObservedPeakCache() {
  localStorage.setItem(
    STORAGE_KEYS.observedPeakCache,
    JSON.stringify(state.observedPeakCache)
  );
}

async function refreshAll() {
  if (!state.watchlist.length) {
    state.rows = [];
    renderAll();
    setSnapshotStatusHint();
    return;
  }
  if (!state.apiKey && !isUsingProxyMode()) {
    renderAll();
    showError("로컬 파일로 실행 중입니다. Finnhub API 키를 입력해 주세요.");
    setSnapshotStatusHint();
    return;
  }

  const refreshBtn = el("refreshBtn");
  refreshBtn.disabled = true;
  refreshBtn.textContent = "불러오는 중...";
  hideError();

  try {
    const symbols = [...new Set(state.watchlist)];
    await hydrateProfiles(symbols);
    await hydrateMetrics(symbols);
    const { quoteMap, failedSymbols } = await fetchQuotes(symbols);
    state.rows = symbols.map((symbol) => toRow(symbol, quoteMap.get(symbol)));
    updateObservedPeakCache(state.rows);
    renderAll();
    maybeAutoSnapshot(state.rows);
    el("lastUpdated").textContent = `마지막 업데이트: ${new Date().toLocaleString(
      "ko-KR"
    )}`;

    if (failedSymbols.length) {
      showError(
        `일부 종목 시세를 불러오지 못했습니다: ${failedSymbols.join(", ")}`
      );
    }
  } catch (error) {
    console.error(error);
    showError(error.message || "데이터를 불러오지 못했습니다.");
    setSnapshotStatusHint();
  } finally {
    refreshBtn.disabled = false;
    refreshBtn.textContent = "새로고침";
  }
}

async function hydrateProfiles(symbols) {
  const targets = symbols.filter((symbol) => !state.profileCache[symbol]?.sector);
  if (!targets.length) return;

  await mapWithConcurrency(targets, PROFILE_CONCURRENCY, async (symbol) => {
    try {
      const profile = await fetchJSON(
        `/stock/profile2?symbol=${encodeURIComponent(symbol)}`
      );
      state.profileCache[symbol] = {
        companyName: String(profile?.name || symbol),
        sector: String(profile?.finnhubIndustry || "Unknown"),
      };
    } catch (_) {
      state.profileCache[symbol] = {
        companyName: symbol,
        sector: "Unknown",
      };
    }
  });

  localStorage.setItem(
    STORAGE_KEYS.profileCache,
    JSON.stringify(state.profileCache)
  );
}

async function hydrateMetrics(symbols) {
  const now = Date.now();
  const targets = symbols.filter((symbol) => {
    const cached = state.metricCache[symbol];
    if (!cached) return true;
    const updatedAt = Date.parse(cached.updatedAt || "");
    if (!Number.isFinite(updatedAt)) return true;
    return now - updatedAt > METRIC_TTL_MS;
  });
  if (!targets.length) return;

  let hasMutation = false;
  await mapWithConcurrency(targets, METRIC_CONCURRENCY, async (symbol) => {
    try {
      const result = await fetchJSON(
        `/stock/metric?symbol=${encodeURIComponent(symbol)}&metric=all`
      );
      const metric = result?.metric || {};
      const week52High = toNumber(
        metric["52WeekHigh"] ?? metric["52WeekHighPrice"] ?? metric.week52High
      );
      const week52HighDate = String(
        metric["52WeekHighDate"] ?? metric.week52HighDate ?? ""
      );
      state.metricCache[symbol] = {
        week52High,
        week52HighDate,
        updatedAt: new Date().toISOString(),
      };
      hasMutation = true;
    } catch (_) {
      const existing = state.metricCache[symbol] || {};
      state.metricCache[symbol] = {
        week52High: Number.isFinite(existing.week52High)
          ? existing.week52High
          : NaN,
        week52HighDate: String(existing.week52HighDate || ""),
        updatedAt: existing.updatedAt || new Date().toISOString(),
      };
      hasMutation = true;
    }
  });

  if (hasMutation) {
    persistMetricCache();
  }
}

async function fetchQuotes(symbols) {
  const quoteMap = new Map();
  const failedSymbols = [];

  await mapWithConcurrency(symbols, QUOTE_CONCURRENCY, async (symbol) => {
    try {
      const quote = await fetchJSON(`/quote?symbol=${encodeURIComponent(symbol)}`);
      if (!isValidQuote(quote)) {
        failedSymbols.push(symbol);
        return;
      }
      quoteMap.set(symbol, quote);
    } catch (error) {
      if (isRateLimitError(error.message)) {
        throw new Error(
          "Finnhub 요청 한도를 초과했습니다. 1분 정도 후 다시 시도해 주세요."
        );
      }
      failedSymbols.push(symbol);
    }
  });

  if (!quoteMap.size) {
    throw new Error("시세를 불러오지 못했습니다. API 키와 플랜 상태를 확인해 주세요.");
  }

  return { quoteMap, failedSymbols };
}

async function fetchJSON(path) {
  const useProxy = isUsingProxyMode();
  const url = useProxy
    ? `${PROXY_API_PATH}?p=${encodeURIComponent(path)}`
    : `${API_BASE}${path}${path.includes("?") ? "&" : "?"}token=${encodeURIComponent(
        state.apiKey
      )}`;
  const res = await fetch(url);
  const raw = await res.text();

  let data;
  try {
    data = raw ? JSON.parse(raw) : null;
  } catch (_) {
    data = raw;
  }

  if (!res.ok) {
    throw new Error(extractErrorMessage(data, raw, res.status, useProxy));
  }

  if (data && typeof data === "object" && data.error) {
    throw new Error(String(data.error));
  }

  return data;
}

function updateObservedPeakCache(rows) {
  let hasMutation = false;
  rows.forEach((row) => {
    if (!row.hasData || !Number.isFinite(row.price)) return;
    const symbol = row.symbol;
    const prev = state.observedPeakCache[symbol];
    const prevPeak = Number.isFinite(prev?.peak) ? prev.peak : NaN;
    if (!Number.isFinite(prevPeak) || row.price > prevPeak) {
      state.observedPeakCache[symbol] = {
        peak: row.price,
        updatedAt: new Date().toISOString(),
      };
      hasMutation = true;
    }
  });

  if (hasMutation) {
    persistObservedPeakCache();
  }
}

function toRow(symbol, quote) {
  const cached = state.profileCache[symbol] || {};
  const metric = state.metricCache[symbol] || {};
  const observed = state.observedPeakCache[symbol] || {};
  if (!quote) {
    return {
      symbol,
      name: cached.companyName || symbol,
      sector: cached.sector || "Unknown",
      highStatus: "unknown",
      highLabel: "확인불가",
      highDetail: "",
      isNewHigh: false,
      hasData: false,
    };
  }

  const price = toNumber(quote.c);
  const dayHigh = toNumber(quote.h);
  const dayLow = toNumber(quote.l);
  const prevClose = toNumber(quote.pc);
  const rawChange = toNumber(quote.d);
  const rawChangePercent = toNumber(quote.dp);
  const changePercent = Number.isFinite(rawChangePercent)
    ? rawChangePercent
    : Number.isFinite(rawChange) && prevClose > 0
      ? (rawChange / prevClose) * 100
      : NaN;
  const rangePercent =
    prevClose > 0 && Number.isFinite(dayHigh) && Number.isFinite(dayLow)
      ? ((dayHigh - dayLow) / prevClose) * 100
      : NaN;
  const highEval = evaluateHighStatus({
    price,
    dayHigh,
    week52High: metric.week52High,
    week52HighDate: metric.week52HighDate,
    observedPeak: observed.peak,
  });

  const significant =
    Math.abs(changePercent) >= state.threshold ||
    (Number.isFinite(rangePercent) && rangePercent >= state.threshold);

  return {
    symbol,
    name: cached.companyName || symbol,
    sector: cached.sector || "Unknown",
    price,
    changePercent,
    rangePercent,
    highStatus: highEval.status,
    highLabel: highEval.label,
    highDetail: highEval.detail,
    isNewHigh: highEval.isNewHigh,
    significant,
    hasData: true,
  };
}

function renderAll() {
  renderWatchlist(state.rows);
  renderBriefing(state.rows);
  renderSnapshotHistory(state.snapshots);
}

function renderWatchlist(rows) {
  const tbody = el("watchlistBody");
  if (!state.watchlist.length) {
    tbody.innerHTML =
      '<tr><td colspan="8" class="muted">관심종목이 없습니다. 티커를 추가해 주세요.</td></tr>';
    return;
  }

  const rowMap = new Map(rows.map((row) => [row.symbol, row]));
  const html = state.watchlist
    .map((symbol) => {
      const row = rowMap.get(symbol);
      if (!row || !row.hasData) {
        return `<tr>
          <td class="symbol">${escapeHTML(symbol)}</td>
          <td>${escapeHTML(row?.name || symbol)}</td>
          <td>${escapeHTML(row?.sector || "Unknown")}</td>
          <td class="muted">-</td>
          <td class="muted">-</td>
          <td class="muted">-</td>
          <td><span class="status-pill unknown-high">-</span></td>
          <td><button class="remove-btn" data-remove="${escapeHTML(symbol)}">삭제</button></td>
        </tr>`;
      }

      const changeClass = !Number.isFinite(row.changePercent)
        ? "muted"
        : row.changePercent >= 0
          ? "positive"
          : "negative";

      return `<tr>
        <td class="symbol">${escapeHTML(row.symbol)}</td>
        <td>${escapeHTML(row.name)}</td>
        <td><span class="tag">${escapeHTML(row.sector)}</span></td>
        <td>${formatMaybeCurrency(row.price)}</td>
        <td class="${changeClass}">${formatSignedPercent(row.changePercent)}</td>
        <td>${formatMaybePercent(row.rangePercent)}</td>
        <td><span class="status-pill ${getHighPillClass(row.highStatus)}">${escapeHTML(row.highLabel)}</span></td>
        <td><button class="remove-btn" data-remove="${escapeHTML(row.symbol)}">삭제</button></td>
      </tr>`;
    })
    .join("");

  tbody.innerHTML = html;
}

function renderBriefing(rows) {
  const validRows = rows.filter((row) => row.hasData);
  const significantRows = validRows
    .filter((row) => row.significant)
    .sort(
      (a, b) =>
        sortAbsNumber(b.changePercent) - sortAbsNumber(a.changePercent)
    );
  const gainers = [...validRows]
    .sort((a, b) => sortNumber(b.changePercent) - sortNumber(a.changePercent))
    .slice(0, 5);
  const losers = [...validRows]
    .sort((a, b) => sortNumber(a.changePercent) - sortNumber(b.changePercent))
    .slice(0, 5);
  const sectorRows = buildSectorRows(validRows);

  renderList(
    el("significantList"),
    significantRows,
    `임계치 ${state.threshold}% 이상 움직임이 없습니다.`
  );
  renderList(el("gainersList"), gainers, "데이터 없음");
  renderList(el("losersList"), losers, "데이터 없음");
  renderNewHighList(validRows);
  renderSectorTable(sectorRows);
  renderSectorHeatmap(sectorRows);

  el("summaryText").textContent =
    validRows.length > 0
      ? `총 ${validRows.length}개 종목 중 ${significantRows.length}개가 유의미하게 움직였습니다.`
      : "새로고침하면 브리핑이 표시됩니다.";
}

function renderList(container, rows, emptyText) {
  if (!rows.length) {
    container.innerHTML = `<li class="muted">${escapeHTML(emptyText)}</li>`;
    return;
  }

  container.innerHTML = rows
    .map((row) => {
      const cls = !Number.isFinite(row.changePercent)
        ? "muted"
        : row.changePercent >= 0
          ? "positive"
          : "negative";

      return `<li class="list-item">
        <span class="label">${escapeHTML(row.symbol)} · ${escapeHTML(row.sector)}</span>
        <span class="${cls}">${formatSignedPercent(row.changePercent)}</span>
      </li>`;
    })
    .join("");
}

function renderNewHighList(rows) {
  const container = el("newHighList");
  const candidates = rows
    .filter((row) =>
      ["new", "near", "observed"].includes(String(row.highStatus || ""))
    )
    .sort((a, b) => {
      const priority = getHighPriority(b.highStatus) - getHighPriority(a.highStatus);
      if (priority !== 0) return priority;
      return sortAbsNumber(b.changePercent) - sortAbsNumber(a.changePercent);
    })
    .slice(0, 8);

  if (!candidates.length) {
    container.innerHTML =
      '<li class="muted">신고가/근접 종목이 없습니다. (또는 API 제한으로 확인불가)</li>';
    return;
  }

  container.innerHTML = candidates
    .map((row) => `<li class="list-item">
      <span class="label">${escapeHTML(row.symbol)} · ${escapeHTML(row.highDetail || row.sector)}</span>
      <span class="status-pill ${getHighPillClass(row.highStatus)}">${escapeHTML(row.highLabel)}</span>
    </li>`)
    .join("");
}

function renderSectorTable(sectorRows) {
  const tbody = el("sectorBody");
  if (!sectorRows.length) {
    tbody.innerHTML =
      '<tr><td colspan="4" class="muted">표시할 데이터가 없습니다.</td></tr>';
    return;
  }

  tbody.innerHTML = sectorRows
    .map((row) => {
      const cls = !Number.isFinite(row.avg)
        ? "muted"
        : row.avg >= 0
          ? "positive"
          : "negative";

      return `<tr>
        <td>${escapeHTML(row.sector)}</td>
        <td class="${cls}">${formatSignedPercent(row.avg)}</td>
        <td>${row.count}</td>
        <td>${row.significant}</td>
      </tr>`;
    })
    .join("");
}

function renderSectorHeatmap(sectorRows) {
  const container = el("sectorHeatmap");
  const meta = el("heatmapMeta");
  if (!sectorRows.length) {
    container.innerHTML = '<div class="muted">표시할 섹터 데이터가 없습니다.</div>';
    meta.textContent = "섹터별 평균 등락률 색 강도";
    return;
  }

  const maxAbs = Math.max(
    ...sectorRows.map((row) => (Number.isFinite(row.avg) ? Math.abs(row.avg) : 0)),
    0
  );

  container.innerHTML = sectorRows
    .map((row) => {
      const tone = getHeatTone(row.avg, maxAbs);
      const cls = !Number.isFinite(row.avg)
        ? "muted"
        : row.avg >= 0
          ? "positive"
          : "negative";
      return `<div class="heat-cell" style="background:${tone.bg};border-color:${tone.border}">
        <div class="sector">${escapeHTML(row.sector)}</div>
        <div class="meta">
          <span class="${cls}">${formatSignedPercent(row.avg)}</span>
          <span class="muted">${row.significant}/${row.count} 유의미</span>
        </div>
      </div>`;
    })
    .join("");

  meta.textContent = `섹터 ${sectorRows.length}개 · 최대 강도 ${maxAbs.toFixed(2)}%`;
}

function renderSnapshotHistory(snapshots) {
  const tbody = el("snapshotBody");
  if (!snapshots.length) {
    tbody.innerHTML =
      '<tr><td colspan="5" class="muted">스냅샷이 아직 없습니다.</td></tr>';
    return;
  }

  tbody.innerHTML = snapshots
    .slice(0, 60)
    .map((snapshot) => {
      const mover = snapshot.topMoverSymbol
        ? `${escapeHTML(snapshot.topMoverSymbol)} ${formatSignedPercent(
            snapshot.topMoverChange
          )}`
        : "-";
      const sector = snapshot.topSectorName
        ? `${escapeHTML(snapshot.topSectorName)} ${formatSignedPercent(
            snapshot.topSectorAvg
          )}`
        : "-";
      const source = snapshot.source === "manual" ? "수동" : "자동";
      return `<tr>
        <td>${escapeHTML(snapshot.marketDate)}</td>
        <td class="snapshot-count">${snapshot.significantCount}/${snapshot.totalCount}</td>
        <td>${mover}</td>
        <td>${sector}</td>
        <td>${formatCapturedAt(snapshot.capturedAt)} <span class="snapshot-source">${source}</span></td>
      </tr>`;
    })
    .join("");
}

function buildSectorRows(rows) {
  const map = new Map();
  rows.forEach((row) => {
    const key = row.sector || "Unknown";
    if (!map.has(key)) {
      map.set(key, {
        sector: key,
        count: 0,
        numericCount: 0,
        sum: 0,
        significant: 0,
      });
    }
    const entry = map.get(key);
    entry.count += 1;
    if (Number.isFinite(row.changePercent)) {
      entry.numericCount += 1;
      entry.sum += row.changePercent;
    }
    if (row.significant) entry.significant += 1;
  });

  return [...map.values()]
    .map((entry) => ({
      sector: entry.sector,
      count: entry.count,
      significant: entry.significant,
      avg: entry.numericCount > 0 ? entry.sum / entry.numericCount : NaN,
    }))
    .sort((a, b) => sortAbsNumber(b.avg) - sortAbsNumber(a.avg));
}

function maybeAutoSnapshot(rows) {
  const timing = getMarketTiming();
  if (!timing.isWeekday) {
    setSnapshotStatus(`뉴욕 기준 ${timing.weekdayLabel}에는 자동 스냅샷을 건너뜁니다.`);
    return;
  }
  if (!timing.afterClose) {
    setSnapshotStatus(`장 마감 후 자동 저장됩니다. (뉴욕 현재 ${timing.timeText})`);
    return;
  }

  const snapshot = buildSnapshot(rows, { source: "auto", timing });
  if (!snapshot) {
    setSnapshotStatus("자동 스냅샷 저장을 위한 유효 데이터가 없습니다.");
    return;
  }

  const result = upsertSnapshot(snapshot, false);
  renderSnapshotHistory(state.snapshots);
  if (result === "inserted") {
    setSnapshotStatus(`${snapshot.marketDate} 자동 스냅샷 저장 완료`);
  } else {
    setSnapshotStatus(`${snapshot.marketDate} 스냅샷은 이미 저장되어 있습니다.`);
  }
}

function buildSnapshot(rows, options = {}) {
  const validRows = rows.filter((row) => row.hasData);
  if (!validRows.length) return null;

  const numericRows = validRows.filter((row) => Number.isFinite(row.changePercent));
  const significantCount = validRows.filter((row) => row.significant).length;
  const sectorRows = buildSectorRows(validRows);
  const topMover = [...numericRows].sort(
    (a, b) => sortAbsNumber(b.changePercent) - sortAbsNumber(a.changePercent)
  )[0];
  const topSector = sectorRows[0];
  const avgChange = numericRows.length
    ? numericRows.reduce((acc, row) => acc + row.changePercent, 0) /
      numericRows.length
    : NaN;
  const timing = options.timing || getMarketTiming();

  return {
    marketDate: timing.marketDate,
    capturedAt: new Date().toISOString(),
    source: options.source || "manual",
    threshold: state.threshold,
    totalCount: validRows.length,
    significantCount,
    avgChange,
    topMoverSymbol: topMover?.symbol || "",
    topMoverChange: Number.isFinite(topMover?.changePercent)
      ? topMover.changePercent
      : NaN,
    topSectorName: topSector?.sector || "",
    topSectorAvg: Number.isFinite(topSector?.avg) ? topSector.avg : NaN,
  };
}

function upsertSnapshot(snapshot, replaceExisting) {
  const idx = state.snapshots.findIndex(
    (item) => item.marketDate === snapshot.marketDate
  );
  if (idx !== -1) {
    if (!replaceExisting) return "exists";
    state.snapshots[idx] = { ...state.snapshots[idx], ...snapshot };
  } else {
    state.snapshots.unshift(snapshot);
  }

  state.snapshots.sort((a, b) => {
    if (a.marketDate !== b.marketDate) return b.marketDate.localeCompare(a.marketDate);
    return b.capturedAt.localeCompare(a.capturedAt);
  });
  state.snapshots = state.snapshots.slice(0, MAX_SNAPSHOTS);
  persistSnapshots();

  return idx !== -1 ? "updated" : "inserted";
}

function setSnapshotStatusHint() {
  const timing = getMarketTiming();
  if (!timing.isWeekday) {
    setSnapshotStatus(`뉴욕 기준 ${timing.weekdayLabel}에는 자동 스냅샷이 없습니다.`);
    return;
  }
  if (!timing.afterClose) {
    setSnapshotStatus(`장 마감 후 자동 저장됩니다. (뉴욕 현재 ${timing.timeText})`);
    return;
  }
  setSnapshotStatus("장 마감 상태입니다. 새로고침 시 자동 스냅샷을 저장합니다.");
}

function setSnapshotStatus(text) {
  el("snapshotStatus").textContent = text;
}

function getMarketTiming(now = new Date()) {
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone: NY_TIMEZONE,
    weekday: "short",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
  const parts = formatter.formatToParts(now);
  const map = {};
  parts.forEach((part) => {
    map[part.type] = part.value;
  });

  const year = map.year || "0000";
  const month = map.month || "00";
  const day = map.day || "00";
  const hour = Number(map.hour || "0");
  const minute = Number(map.minute || "0");
  const weekday = map.weekday || "";

  const marketDate = `${year}-${month}-${day}`;
  const totalMinutes = hour * 60 + minute;
  const isWeekday = ["Mon", "Tue", "Wed", "Thu", "Fri"].includes(weekday);
  const afterClose = isWeekday && totalMinutes >= MARKET_CLOSE_MINUTES;
  const timeText = `${pad2(hour)}:${pad2(minute)} ET`;

  return {
    marketDate,
    timeText,
    isWeekday,
    afterClose,
    weekday,
    weekdayLabel: translateWeekday(weekday),
  };
}

function translateWeekday(weekday) {
  const map = {
    Mon: "월요일",
    Tue: "화요일",
    Wed: "수요일",
    Thu: "목요일",
    Fri: "금요일",
    Sat: "토요일",
    Sun: "일요일",
  };
  return map[weekday] || "비거래일";
}

function pad2(value) {
  return String(value).padStart(2, "0");
}

function formatCapturedAt(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "-";
  return date.toLocaleString("ko-KR", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function getHeatTone(avg, maxAbs) {
  if (!Number.isFinite(avg) || maxAbs <= 0) {
    return {
      bg: "rgba(241, 245, 249, 0.9)",
      border: "rgba(203, 213, 225, 1)",
    };
  }

  const strength = Math.max(0.1, Math.min(1, Math.abs(avg) / maxAbs));
  if (avg >= 0) {
    return {
      bg: `rgba(16, 185, 129, ${0.16 + strength * 0.52})`,
      border: `rgba(5, 150, 105, ${0.24 + strength * 0.55})`,
    };
  }
  return {
    bg: `rgba(239, 68, 68, ${0.16 + strength * 0.52})`,
    border: `rgba(220, 38, 38, ${0.24 + strength * 0.55})`,
  };
}

function evaluateHighStatus(input) {
  const price = toNumber(input.price);
  const dayHigh = toNumber(input.dayHigh);
  const week52High = toNumber(input.week52High);
  const week52HighDate = String(input.week52HighDate || "");
  const observedPeak = toNumber(input.observedPeak);

  if (Number.isFinite(week52High) && week52High > 0) {
    const highTarget = week52High;
    const touchPrice = Number.isFinite(dayHigh) ? dayHigh : price;
    if (Number.isFinite(touchPrice) && touchPrice >= highTarget * 0.999) {
      return {
        status: "new",
        label: "52주 신고가",
        detail: `기준 ${usd.format(highTarget)}${week52HighDate ? ` (${week52HighDate})` : ""}`,
        isNewHigh: true,
      };
    }
    if (Number.isFinite(price) && price >= highTarget * 0.99) {
      return {
        status: "near",
        label: "52주 근접",
        detail: `기준 ${usd.format(highTarget)}`,
        isNewHigh: false,
      };
    }
    return {
      status: "normal",
      label: "-",
      detail: `52주 고가 ${usd.format(highTarget)}`,
      isNewHigh: false,
    };
  }

  if (Number.isFinite(observedPeak) && observedPeak > 0 && Number.isFinite(price)) {
    if (price >= observedPeak * 0.999) {
      return {
        status: "observed",
        label: "관측 신고가",
        detail: `관측 기준 ${usd.format(observedPeak)}`,
        isNewHigh: true,
      };
    }
    return {
      status: "normal",
      label: "-",
      detail: `관측 최고 ${usd.format(observedPeak)}`,
      isNewHigh: false,
    };
  }

  return {
    status: "unknown",
    label: "확인불가",
    detail: "52주 고가 데이터 없음",
    isNewHigh: false,
  };
}

function getHighPillClass(status) {
  if (status === "new") return "new-high";
  if (status === "near") return "near-high";
  if (status === "observed") return "observed-high";
  return "unknown-high";
}

function getHighPriority(status) {
  if (status === "new") return 3;
  if (status === "observed") return 2;
  if (status === "near") return 1;
  return 0;
}

function normalizeSymbol(value) {
  const symbol = String(value || "")
    .trim()
    .toUpperCase();
  if (!/^[A-Z][A-Z0-9.-]{0,11}$/.test(symbol)) {
    return "";
  }
  return symbol;
}

function showError(message) {
  const box = el("errorBox");
  box.hidden = false;
  box.textContent = message;
}

function hideError() {
  const box = el("errorBox");
  box.hidden = true;
  box.textContent = "";
}

function formatSignedPercent(value) {
  if (!Number.isFinite(value)) return "-";
  const sign = value >= 0 ? "+" : "";
  return `${sign}${value.toFixed(2)}%`;
}

function formatMaybePercent(value) {
  if (!Number.isFinite(value)) return "-";
  return `${value.toFixed(2)}%`;
}

function formatMaybeCurrency(value) {
  if (!Number.isFinite(value)) return "-";
  return usd.format(value);
}

function toNumber(value) {
  if (typeof value === "number") return value;
  if (typeof value === "string") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : NaN;
  }
  return NaN;
}

function sanitizeWatchlist(value) {
  if (!Array.isArray(value)) return [...DEFAULT_WATCHLIST];
  const normalized = value.map((item) => normalizeSymbol(item)).filter(Boolean);
  return [...new Set(normalized)];
}

function sanitizeProfileCache(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return {};
  }

  const next = {};
  Object.entries(value).forEach(([symbol, profile]) => {
    const normalized = normalizeSymbol(symbol);
    if (!normalized) return;
    if (!profile || typeof profile !== "object") return;
    next[normalized] = {
      companyName: String(profile.companyName || normalized),
      sector: String(profile.sector || "Unknown"),
    };
  });
  return next;
}

function sanitizeMetricCache(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return {};
  }

  const next = {};
  Object.entries(value).forEach(([symbol, metric]) => {
    const normalized = normalizeSymbol(symbol);
    if (!normalized || !metric || typeof metric !== "object") return;
    next[normalized] = {
      week52High: Number(metric.week52High),
      week52HighDate: String(metric.week52HighDate || ""),
      updatedAt: String(metric.updatedAt || ""),
    };
  });
  return next;
}

function sanitizeObservedPeakCache(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return {};
  }

  const next = {};
  Object.entries(value).forEach(([symbol, item]) => {
    const normalized = normalizeSymbol(symbol);
    if (!normalized || !item || typeof item !== "object") return;
    next[normalized] = {
      peak: Number(item.peak),
      updatedAt: String(item.updatedAt || ""),
    };
  });
  return next;
}

function sanitizeSnapshots(value) {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item) => item && typeof item === "object")
    .map((item) => ({
      marketDate: String(item.marketDate || ""),
      capturedAt: String(item.capturedAt || ""),
      source: item.source === "manual" ? "manual" : "auto",
      threshold: Number(item.threshold) || 0,
      totalCount: Number(item.totalCount) || 0,
      significantCount: Number(item.significantCount) || 0,
      avgChange: Number(item.avgChange),
      topMoverSymbol: String(item.topMoverSymbol || ""),
      topMoverChange: Number(item.topMoverChange),
      topSectorName: String(item.topSectorName || ""),
      topSectorAvg: Number(item.topSectorAvg),
    }))
    .filter((item) => /^\d{4}-\d{2}-\d{2}$/.test(item.marketDate))
    .sort((a, b) => {
      if (a.marketDate !== b.marketDate) return b.marketDate.localeCompare(a.marketDate);
      return b.capturedAt.localeCompare(a.capturedAt);
    })
    .slice(0, MAX_SNAPSHOTS);
}

function isValidQuote(value) {
  if (!value || typeof value !== "object") return false;
  return (
    Number.isFinite(toNumber(value.c)) ||
    Number.isFinite(toNumber(value.dp)) ||
    Number.isFinite(toNumber(value.d))
  );
}

function isRateLimitError(message) {
  if (typeof message !== "string") return false;
  const text = message.toLowerCase();
  return (
    text.includes("429") ||
    text.includes("rate limit") ||
    text.includes("too many requests")
  );
}

function extractErrorMessage(data, raw, status, useProxy = false) {
  if (data && typeof data === "object") {
    if (data.error) return String(data.error);
    if (data.message) return String(data.message);
  }
  if (typeof data === "string" && data.trim()) return data.trim().slice(0, 220);
  if (raw && raw.trim()) return raw.trim().slice(0, 220);
  if (useProxy) {
    return "프록시 API 요청에 실패했습니다. 배포 환경 변수 FINNHUB_API_KEY를 확인해 주세요.";
  }
  return `API 요청 실패 (${status})`;
}

function isUsingProxyMode() {
  return !state.apiKey && location.protocol !== "file:";
}

function sortNumber(value) {
  return Number.isFinite(value) ? value : Number.NEGATIVE_INFINITY;
}

function sortAbsNumber(value) {
  return Number.isFinite(value) ? Math.abs(value) : Number.NEGATIVE_INFINITY;
}

function loadJSON(key, fallback) {
  try {
    const value = localStorage.getItem(key);
    if (!value) return cloneFallback(fallback);
    return JSON.parse(value);
  } catch (_) {
    return cloneFallback(fallback);
  }
}

function cloneFallback(value) {
  if (Array.isArray(value)) return [...value];
  if (value && typeof value === "object") return { ...value };
  return value;
}

async function mapWithConcurrency(items, limit, worker) {
  let index = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (index < items.length) {
      const current = items[index];
      index += 1;
      await worker(current);
    }
  });
  await Promise.all(runners);
}

function escapeHTML(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}
