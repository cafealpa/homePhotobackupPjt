"use strict";

// ── 상태 ──────────────────────────────────────────────
const state = {
  view: "timeline",       // timeline | favorites | people | person
  clusterId: null,        // person 뷰에서 사용
  personName: null,
  items: [],              // 현재 뷰의 AssetDto 목록
  cursor: null,           // 더 오래된 쪽 커서 (아래로 스크롤)
  reachedEnd: false,
  loading: false,
  prevCursor: null,       // 더 최신 쪽 커서 (위로 스크롤) — 연도 점프 뒤에만 생긴다
  reachedStart: true,     // 최신 끝까지 다 있음 (기본: 최신부터 로드하므로 true)
  loadingNewer: false,
  loadGen: 0,             // resetAndLoad마다 증가 — 늦게 도착한 이전 요청 결과를 버리기 위한 세대 번호
  topAnchorYear: null,    // 연도 점프로 그리드 맨 위가 "이 연도의 시작"에 맞춰져 있음 (null = 최신부터)
  activeYear: null,       // 스크럽바에서 강조 중인 연도
  lastGroup: null,        // 그리드 헤더 그룹 키 (월 'YYYY-MM' 또는 일자 'YYYY-MM-DD')
  lightboxIndex: null,
  years: [],              // 스크럽바용 (내림차순)
  devices: {},            // deviceId → 기기 이름 (사진 소유자 표시용)
  mergeSource: null,      // 인물 합치기 모드: 원본 클러스터 (null = 모드 아님)
  mapBounds: null,        // 지도 뷰: 열려 있는 클러스터의 bbox (null = 하단 패널 닫힘)
  albumId: null,          // album 상세 뷰에서 사용
  albumName: null,
  deviceId: null,         // device 상세 뷰에서 사용
  deviceName: null,
  selecting: false,       // 다중 선택 모드 (timeline/favorites)
  selectedIds: new Set(), // 선택된 assetId
};

const $ = (id) => document.getElementById(id);

/** 스프라이트(index.html)의 머티리얼 아이콘을 인라인으로 삽입 */
const matIcon = (name) => `<svg class="icon"><use href="#i-${name}"></use></svg>`;

// ── API ───────────────────────────────────────────────
async function api(path, options = {}, showReason = false) {
  const response = await fetch(path, { credentials: "same-origin", ...options });
  if (response.status === 401) {
    showLogin();
    throw new Error("unauthorized");
  }
  if (!response.ok) {
    const reason = showReason && await response.json().catch(() => null);
    throw new Error(reason?.error || `HTTP ${response.status}`);
  }
  return response;
}

// ── 로그인 ────────────────────────────────────────────
function showLogin() {
  $("login").classList.remove("hidden");
  $("key-input").focus();
}

$("login-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const key = $("key-input").value.trim();
  if (!key) return;
  const response = await fetch("/api/v1/auth/login", {
    method: "POST",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ key }),
  });
  if (response.ok) {
    $("login").classList.add("hidden");
    $("login-error").classList.add("hidden");
    boot();
  } else {
    $("login-error").classList.remove("hidden");
  }
});

// ── 썸네일 재시도 ─────────────────────────────────────
// 대량 임포트 중엔 썸네일 생성이 큐에 밀려 /thumb가 한동안 404를 반환한다 (20만 장이면 몇 시간).
// 깨진 아이콘 대신 플레이스홀더를 보여주고, 생성될 때까지 점점 간격을 늘려 재시도한다.
// (kidsnote.js와 같은 로직)
const THUMB_PLACEHOLDER = "data:image/svg+xml," + encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 4 4">' +
  '<rect width="4" height="4" fill="#222"/>' +
  '<text x="2" y="2.6" font-size="1.6" text-anchor="middle" fill="#555">⏳</text></svg>'
);
const MAX_THUMB_RETRIES = 40; // 최대 약 8분간 재시도

/** 그리드 셀 썸네일 <img>를 만든다. 실패하면 플레이스홀더 + 재시도. */
/**
 * 그리드 썸네일 <img>. loading=lazy로 화면 근처만 요청하고, decoding=async로 디코딩이 스크롤을 막지 않게 한다.
 * priority "high"는 첫 화면 셀에만 — 브라우저의 동시 요청 한도(호스트당 6개) 안에서 보이는 것부터 채운다.
 */
function thumbImg(assetId, alt, priority, size = 400) {
  const img = document.createElement("img");
  img.loading = "lazy";
  img.decoding = "async";
  if (priority) img.fetchPriority = priority;
  const url = `/api/v1/assets/${assetId}/thumb?size=${size}`;
  img.src = url;
  img.alt = alt || "";
  let attempts = 0;
  img.addEventListener("error", () => {
    img.src = THUMB_PLACEHOLDER;
    if (attempts >= MAX_THUMB_RETRIES) return;
    attempts++;
    const delay = Math.min(3000 * attempts, 15000);
    setTimeout(() => {
      if (!img.isConnected) return; // 뷰 전환 등으로 화면에서 사라졌으면 중단
      img.src = `${url}&r=${attempts}`; // 캐시 우회용 파라미터
    }, delay);
  });
  return img;
}

// ── 뷰 전환 ───────────────────────────────────────────
const VIEW_TITLES = { timeline: "사진", favorites: "즐겨찾기", people: "인물", albums: "앨범", devices: "기기별", map: "지도", trash: "휴지통", settings: "설정" };

function switchView(view, options = {}) {
  if (state.view === "travel") {
    if (!travel.canLeave()) return;
    travel.leave(view !== "travel");
  }
  closePersonMergePanel(false);
  cancelMerge();
  cancelSelection();
  closeMapPanel();
  closeDayViewer();
  state.view = view;
  state.clusterId = options.clusterId ?? null;
  state.personName = options.personName ?? null;
  state.albumId = options.albumId ?? null;
  state.albumName = options.albumName ?? null;
  state.deviceId = options.deviceId ?? null;
  state.deviceName = options.deviceName ?? null;

  document.querySelectorAll(".nav-item[data-view]").forEach((el) => {
    el.classList.toggle("active", el.dataset.view === view
      || (view === "person" && el.dataset.view === "people")
      || (view === "album" && el.dataset.view === "albums")
      || (view === "device" && el.dataset.view === "devices"));
  });
  $("view-title").textContent = view === "person"
    ? (state.personName || `인물 ${state.clusterId}`)
    : view === "album"
      ? (state.albumName || "앨범")
      : view === "device"
        ? (state.deviceName || "기기")
        : view === "travel" ? "여행" : VIEW_TITLES[view];
  $("person-merge-open").classList.toggle("hidden", view !== "person");
  $("back-btn").classList.toggle("hidden", view !== "person" && view !== "album" && view !== "device");
  $("select-btn").classList.toggle("hidden", view !== "timeline" && view !== "favorites");
  $("scrubber").classList.toggle("hidden", view !== "timeline");
  const noGridView = view === "people" || view === "albums" || view === "devices" || view === "settings" || view === "map" || view === "travel";
  $("grid-size").classList.toggle("hidden", noGridView); // 그리드가 없는 뷰엔 미적용
  $("group-by").classList.toggle("hidden", noGridView);
  $("bulk-release-people-btn").classList.toggle("hidden", view !== "people");
  $("empty-trash-btn").classList.add("hidden"); // 휴지통 뷰에서 항목이 있을 때만 loadTrash가 켠다
  $("empty").classList.add("hidden");
  $("settings-view").classList.toggle("hidden", view !== "settings");
  $("map-view").classList.toggle("hidden", view !== "map");
  $("grid").classList.toggle("hidden", view === "settings" || view === "map" || view === "travel");
  $("travel-view").classList.toggle("hidden", view !== "travel");
  if (view !== "settings") stopImportPolling();

  if (view === "travel") {
    invalidateGalleryRequests();
    state.items = [];
    state.reachedEnd = true;
    $("loading").classList.add("hidden");
    $("status").textContent = "";
    travel.open(options.route || "list");
  } else if (view === "settings") {
    $("status").textContent = "";
    loadSettings();
    // 임포트는 서버에서 도는 작업이라, 다른 화면에 있다 돌아와도 진행 상황이 그대로 이어진다
    startImportPolling();
  } else if (view === "map") {
    invalidateGalleryRequests();
    $("grid").innerHTML = "";
    $("status").textContent = "";
    state.items = [];
    state.cursor = null;
    state.reachedEnd = true; // 패널을 열기 전까지 loadMore가 돌지 않게
    initMapOnce().catch(e => { if (state.view === "map") $("status").textContent = e.message; });
  } else if (view === "people") {
    $("grid").innerHTML = "";
    $("status").textContent = "";
    loadPeople();
  } else if (view === "albums") {
    $("grid").innerHTML = "";
    $("status").textContent = "";
    loadAlbums();
  } else if (view === "devices") {
    $("grid").innerHTML = "";
    $("status").textContent = "";
    loadDevicesGrid();
  } else if (view === "trash") {
    $("grid").innerHTML = "";
    $("status").textContent = "";
    loadTrash();
  } else {
    // 타임라인으로 돌아올 때 스크럽바를 새로 만든다 — 임포트가 도는 동안 과거 연도가 계속 늘어난다
    if (view === "timeline") buildScrubber();
    resetAndLoad(options.startCursor ?? null);
  }
}

document.querySelectorAll(".nav-item[data-view]").forEach((el) => {
  el.addEventListener("click", (e) => {
    e.preventDefault();
    switchView(el.dataset.view);
  });
});
$("back-btn").addEventListener("click", () => switchView(
  state.view === "album" ? "albums" : state.view === "device" ? "devices" : "people",
));

// ── 그리드 크기 (5단계, localStorage에 저장) ──────────
const GRID_SIZES = { xs: 100, s: 140, m: 180, l: 240, xl: 320 };

function applyGridSize(key) {
  const px = GRID_SIZES[key] || GRID_SIZES.m;
  document.documentElement.style.setProperty("--cell-min", `${px}px`);
}

{
  const saved = localStorage.getItem("gridSize") || "m";
  $("grid-size").value = GRID_SIZES[saved] ? saved : "m";
  applyGridSize($("grid-size").value);
}
$("grid-size").addEventListener("change", () => {
  const key = $("grid-size").value;
  localStorage.setItem("gridSize", key);
  applyGridSize(key);
});

// ── 기간 그룹핑 (일/주/월, localStorage에 저장) ───────
// 그리드 크기와 독립 — 헤더를 일자/주차/월 단위로 묶는다
const GROUP_MODES = new Set(["day", "week", "month"]);
let groupBy = "month";

{
  const saved = localStorage.getItem("groupBy");
  groupBy = GROUP_MODES.has(saved) ? saved : "month";
  $("group-by").value = groupBy;
}
$("group-by").addEventListener("change", () => {
  groupBy = $("group-by").value;
  localStorage.setItem("groupBy", groupBy);
  if (["timeline", "favorites", "person", "album", "trash"].includes(state.view)) {
    rerenderGrid();
  }
});

// ── 사진 그리드 (timeline / favorites / person 공용) ──
function formatMonth(yearMonth) {
  const [y, m] = (yearMonth || "").split("-");
  return y && m ? `${y}년 ${Number(m)}월` : yearMonth || "기타";
}

function formatDay(dayKey) {
  const [y, m, d] = dayKey.split("-").map(Number);
  const weekday = "일월화수목금토"[new Date(y, m - 1, d).getDay()];
  return `${y}년 ${m}월 ${d}일 (${weekday})`;
}

function formatWeek(weekKey) {
  // 'YYYY-MM-Wn' → 'YYYY년 M월 n주차'
  const [y, m, w] = weekKey.split("-");
  return `${y}년 ${Number(m)}월 ${w.slice(1)}주차`;
}

/** 현재 그룹핑 기준의 키 — 일 'YYYY-MM-DD' | 주 'YYYY-MM-Wn' | 월 'YYYY-MM' */
function groupKeyFor(asset) {
  const day = (asset.takenAt || "").slice(0, 10);
  if (groupBy === "day") return day || asset.yearMonth || "기타";
  if (groupBy === "week" && day) {
    // 월 내 주차 (1~7일 = 1주차, 8~14일 = 2주차 …)
    return `${day.slice(0, 7)}-W${Math.ceil(Number(day.slice(8, 10)) / 7)}`;
  }
  return asset.yearMonth || "기타";
}

/** 그룹(월/주/일) 헤더 — 연도 스크럽바(data-year)와 위로 로드 시 중복 제거(data-group)에 쓴다 */
function createGroupHeader(group) {
  const header = document.createElement("div");
  header.className = "month-header";
  header.dataset.year = group.split("-")[0];
  header.dataset.group = group;
  const isDay = /^\d{4}-\d{2}-\d{2}$/.test(group);
  const isWeek = /^\d{4}-\d{2}-W\d$/.test(group);
  header.textContent = isDay ? formatDay(group) : isWeek ? formatWeek(group) : formatMonth(group);
  if (isDay || isWeek || /^\d{4}-\d{2}$/.test(group)) {
    // 여정 뷰어(타임라인 + 촬영 위치 지도) 열기 — 일/주/월 헤더 공용
    const journey = document.createElement("button");
    journey.className = "day-journey-btn";
    journey.title = isDay ? "이 날의 타임라인·촬영 위치 보기"
      : isWeek ? "이 주의 타임라인·촬영 위치 보기"
        : "이 달의 타임라인·촬영 위치 보기";
    journey.innerHTML = matIcon("timeline");
    journey.addEventListener("click", () => openDayViewer(group));
    header.appendChild(journey);
  }
  monthObserver.observe(header);
  return header;
}

/** 아래로 이어 붙이기 (무한 스크롤 기본 방향) */
function renderItems(newItems, startIndex) {
  const grid = $("grid");
  const fragment = document.createDocumentFragment();

  newItems.forEach((asset, i) => {
    const group = groupKeyFor(asset);
    if (group !== state.lastGroup) {
      state.lastGroup = group;
      fragment.appendChild(createGroupHeader(group));
    }
    fragment.appendChild(createCell(asset, startIndex + i));
  });
  grid.appendChild(fragment);
  updateStatusCount();
}

/**
 * 위로 이어 붙이기 (연도 점프 뒤 최신 방향 로드). newItems는 최신순이며 그리드 맨 앞에 들어간다.
 * 셀 인덱스는 state.items 위치이므로 전부 다시 매기고, 스크롤은 늘어난 높이만큼 보정해 화면이 안 튀게 한다.
 */
function prependItems(newItems) {
  if (newItems.length === 0) return;
  const grid = $("grid");
  const content = $("content");
  const fragment = document.createDocumentFragment();
  let lastGroup = null;
  newItems.forEach((asset) => {
    const group = groupKeyFor(asset);
    if (group !== lastGroup) {
      lastGroup = group;
      fragment.appendChild(createGroupHeader(group));
    }
    fragment.appendChild(createCell(asset, FIRST_SCREEN_CELLS)); // 인덱스는 아래에서 일괄 재부여 (우선 로드 대상 아님)
  });
  // 붙이는 쪽 마지막 그룹이 기존 첫 그룹과 같으면 기존 헤더는 중복 — 제거
  const firstHeader = grid.querySelector(".month-header");
  if (firstHeader && firstHeader.dataset.group === lastGroup) {
    monthObserver.unobserve(firstHeader);
    firstHeader.remove();
  }
  const heightBefore = content.scrollHeight;
  const topBefore = content.scrollTop;
  grid.prepend(fragment);
  content.scrollTop = topBefore + (content.scrollHeight - heightBefore);

  state.items.unshift(...newItems);
  if (state.lightboxIndex !== null) state.lightboxIndex += newItems.length;
  grid.querySelectorAll(".cell").forEach((cell, i) => { cell.dataset.index = i; });
  updateStatusCount();
}

function updateStatusCount() {
  $("status").textContent = state.items.length
    ? `${state.reachedStart ? "" : "…"}${state.items.length}장${state.reachedEnd ? "" : "+"}`
    : "";
}

const FIRST_SCREEN_CELLS = 40;

/** 그리드 셀 하나. index는 state.items 위치 (라이트박스 열기·닫을 때 스크롤 복귀용) */
function createCell(asset, index) {
  const cell = document.createElement("div");
  cell.className = "cell";
  cell.dataset.index = index; // 라이트박스 닫을 때 마지막 본 사진으로 스크롤용
  // 선택 모드 중 무한 스크롤로 새로 렌더되는 셀도 선택 상태를 물려받는다
  if (state.selecting && state.selectedIds.has(asset.id)) cell.classList.add("selected");

  // 첫 화면에 들어올 만한 앞쪽 셀은 우선 요청 (나머지는 lazy 기본 동작)
  const img = thumbImg(asset.id, asset.originalFilename, index < FIRST_SCREEN_CELLS ? "high" : undefined);
  cell.appendChild(img);

  if (asset.mediaType === "VIDEO") {
    const badge = document.createElement("span");
    badge.className = "badge";
    badge.innerHTML = matIcon("play");
    cell.appendChild(badge);
  }
  if (asset.favorite) {
    const fav = document.createElement("span");
    fav.className = "fav-badge";
    fav.innerHTML = matIcon("star");
    cell.appendChild(fav);
  }

  // 인물 상세/앨범 상세 뷰에서만: 사진별 hover 액션
  const cellButtons = state.view === "person"
    ? [
        ["person", "다른 인물로 이동", () => openPersonPicker(asset)],
        ["close", "이 인물에서 제외", () => excludeFromPerson(asset)],
      ]
    : state.view === "album"
      ? [["close", "앨범에서 제거", () => removeFromAlbum(asset)]]
      : null;
  if (cellButtons) {
    const actions = document.createElement("div");
    actions.className = "cell-actions";
    for (const [icon, title, handler] of cellButtons) {
      const button = document.createElement("button");
      button.innerHTML = matIcon(icon);
      button.title = title;
      button.addEventListener("click", (e) => {
        e.stopPropagation();
        handler();
      });
      actions.appendChild(button);
    }
    cell.appendChild(actions);
  }

  // 길게 누르면(0.5초) 선택 모드 진입 + 해당 사진 선택 (timeline/favorites)
  if (state.view === "timeline" || state.view === "favorites") {
    attachLongPress(cell, asset);
  }

  cell.addEventListener("click", () => {
    if (consumeLongPressClick()) return; // 길게 누른 뒤 떼는 순간의 click 무시
    if (state.selecting) {
      toggleSelect(asset, cell);
      return;
    }
    // 위로 로드되면 인덱스가 밀리므로 클릭 시점의 dataset 값을 쓴다
    openLightbox(Number(cell.dataset.index));
  });
  return cell;
}

let galleryRequests = new AbortController();
function invalidateGalleryRequests() {
  galleryRequests.abort();
  galleryRequests = new AbortController();
  state.loadGen++;
  state.loading = false;
  state.loadingNewer = false;
  $("loading").classList.add("hidden");
}

async function loadMore() {
  if (state.loading || state.reachedEnd || state.view === "people" || state.view === "albums" || state.view === "devices" || state.view === "trash" || state.view === "settings") return;
  if (state.view === "map" && !state.mapBounds) return; // 지도 뷰는 클러스터 패널이 열려 있을 때만
  state.loading = true;
  const gen = state.loadGen;
  $("loading").classList.remove("hidden");
  try {
    const params = new URLSearchParams({ limit: "200" });
    if (state.cursor) params.set("cursor", state.cursor);
    if (state.view === "favorites") params.set("favorite", "true");
    if (state.view === "person") params.set("clusterId", String(state.clusterId));
    if (state.view === "album") params.set("albumId", String(state.albumId));
    if (state.view === "device") params.set("deviceId", state.deviceId);
    if (state.view === "map") {
      for (const [k, v] of Object.entries(state.mapBounds)) params.set(k, String(v));
    }
    const page = await (await api(`/api/v1/assets?${params}`, { signal: galleryRequests.signal })).json();
    if (gen !== state.loadGen || dayViewerOpen) return; // 그 사이 뷰가 바뀌었거나 다시 로드됨 — 늦은 응답은 버린다
    const startIndex = state.items.length;
    state.items.push(...page.items);
    state.cursor = page.nextCursor;
    if (!page.nextCursor) state.reachedEnd = true;
    (state.view === "map" ? renderMapPanelItems : renderItems)(page.items, startIndex);

    // 스크럽바는 페이지를 열 때 한 번 만든다. 임포트가 몇 시간씩 돌며 과거 연도를 채우는 동안
    // 타임라인엔 그 사진들이 보이는데 스크럽바엔 연도가 없다 → 모르는 연도가 나오면 다시 만든다.
    if (state.view === "timeline" && page.items.some((a) => !state.years.includes(a.yearMonth.slice(0, 4)))) {
      buildScrubber();
    }

    if (state.items.length === 0 && state.reachedEnd) {
      $("empty").textContent = state.view === "favorites"
        ? "즐겨찾기한 사진이 없습니다.\n사진을 크게 열고 별 버튼으로 추가할 수 있어요."
        : state.view === "album"
          ? "앨범이 비어 있습니다.\n사진 뷰에서 '선택'으로 사진을 추가해 보세요."
          : "사진이 없습니다.";
      $("empty").classList.remove("hidden");
    }
    checkTopSentinel(); // 연도 점프 직후: 위쪽도 미리 한 페이지 채워 둔다
  } catch (e) {
    if (e.name !== "AbortError") console.error("loadMore failed", e);
  } finally {
    if (gen === state.loadGen) {
      state.loading = false;
      $("loading").classList.add("hidden");
    }
  }
}

/** 최신 방향(위로) 한 페이지 — 연도 점프로 그리드 맨 위가 최신 끝이 아닐 때만 동작 */
async function loadNewer() {
  if (dayViewerOpen || state.loadingNewer || state.reachedStart || !state.prevCursor || state.items.length === 0) return;
  if (state.view !== "timeline") return;
  state.loadingNewer = true;
  const gen = state.loadGen;
  try {
    const params = new URLSearchParams({ limit: "200", after: state.prevCursor });
    const page = await (await api(`/api/v1/assets?${params}`, { signal: galleryRequests.signal })).json();
    if (gen !== state.loadGen || dayViewerOpen) return;
    state.prevCursor = page.prevCursor;
    if (!page.prevCursor) state.reachedStart = true;
    prependItems(page.items);
    checkTopSentinel(); // 한 페이지가 짧아 여전히 상단 근처면 이어서
  } catch (e) {
    if (e.name !== "AbortError") console.error("loadNewer failed", e);
  } finally {
    if (gen === state.loadGen) state.loadingNewer = false;
  }
}

/** 상단 센티널이 뷰포트 위 1200px 안에 들어와 있으면 위로 로드 (IntersectionObserver는 상태 변화 때만 불려서 보완) */
function checkTopSentinel() {
  if (state.reachedStart) return;
  const contentTop = $("content").getBoundingClientRect().top;
  if ($("top-sentinel").getBoundingClientRect().bottom > contentTop - 1200) loadNewer();
}

function resetAndLoad(startCursor) {
  invalidateGalleryRequests();
  state.items = [];
  state.cursor = startCursor;
  state.reachedEnd = false;
  // startCursor가 있으면 그 시점부터 과거로 로드하는 것 — 그보다 최신 사진은 위로 스크롤하면 이어 받는다
  state.prevCursor = startCursor;
  state.reachedStart = startCursor === null;
  if (startCursor === null) state.topAnchorYear = null;
  state.lastGroup = null;
  $("grid").innerHTML = "";
  $("grid").style.gridTemplateColumns = ""; // 사진 그리드 기본값
  loadMore();
}

// 무한 스크롤 (#content가 스크롤 컨테이너) — 아래로는 더 오래된 사진, 위로는 (연도 점프 뒤) 더 최신 사진
new IntersectionObserver(
  (entries) => { if (entries.some((entry) => entry.isIntersecting)) loadMore(); },
  { root: $("content"), rootMargin: "1200px" },
).observe($("sentinel"));
new IntersectionObserver(
  (entries) => { if (entries.some((entry) => entry.isIntersecting)) loadNewer(); },
  { root: $("content"), rootMargin: "1200px" },
).observe($("top-sentinel"));

// ── 지도 뷰 ───────────────────────────────────────────
let map = null;
const clusterMarkers = [];
let clustersAbort = null; // 팬/줌 연타 시 이전 클러스터 요청 취소용
let mapRefreshTimer = null;

async function initMapOnce() {
  await photoMaps.load();
  if (state.view !== "map") return;
  if (map) { refreshClusters(); return; }
  const saved = JSON.parse(localStorage.getItem("mapView") || "null");
  map = photoMaps.create($("map"), saved ? {center:{lat:saved.lat,lng:saved.lon}, zoom:saved.zoom} : {});
  if (!saved) fitMapToData();
  map.addListener("idle", () => {
    if (state.view !== "map") return;
    const c = map.getCenter();
    localStorage.setItem("mapView", JSON.stringify({ lat: c.lat(), lon: c.lng(), zoom: map.getZoom() }));
    clearTimeout(mapRefreshTimer);
    mapRefreshTimer = setTimeout(refreshClusters, 300);
  });
}

/** 저장된 지도 위치가 없을 때: 전체 클러스터를 한 번 받아 데이터 위치로 fitBounds */
async function fitMapToData() {
  try {
    const clusters = await (await api(
      "/api/v1/map/clusters?zoom=0&minLat=-90&maxLat=90&minLon=-180&maxLon=180",
    )).json();
    if (clusters.length === 0) return;
    if (state.view === "map") photoMaps.fit(map, clusters.flatMap(c => [
      {lat:c.minLat, lng:c.minLon}, {lat:c.maxLat, lng:c.maxLon},
    ]), 12, 48);
  } catch (e) {
    console.error("fitMapToData failed", e);
  }
}

async function refreshClusters() {
  if (!map || state.view !== "map") return;
  clustersAbort?.abort();
  clustersAbort = new AbortController();
  const bounds = map.getBounds();
  if (!bounds) return;
  const {south,north,west,east} = bounds.toJSON();
  const lonRanges = west <= east ? [[west, east]] : [[west, 180], [-180, east]];
  const signal = clustersAbort.signal;
  let clusters;
  try {
    const parts = await Promise.all(lonRanges.map(async ([minLon, maxLon]) => {
      const params = new URLSearchParams({zoom:Math.round(map.getZoom()), minLat:south, maxLat:north, minLon, maxLon});
      return (await api(`/api/v1/map/clusters?${params}`, {signal})).json();
    }));
    if (signal.aborted || state.view !== "map") return;
    clusters = parts.flat();
  } catch (e) {
    if (e.name !== "AbortError") console.error("refreshClusters failed", e);
    return;
  }

  photoMaps.clear(clusterMarkers);
  for (const c of clusters) {
    const countBadge = c.count > 1
      ? `<span class="map-pin-count">${c.count > 999 ? "999+" : c.count}</span>`
      : "";
    const content = document.createElement("div");
    content.className = "map-pin";
    content.innerHTML = `<img src="/api/v1/assets/${c.coverAssetId}/thumb?size=400" alt="">${countBadge}`;
    clusterMarkers.push(photoMaps.pin(map, {lat:c.lat,lng:c.lon}, `사진 ${c.count}장`, () => openMapPanel(c), content));
  }
}

/** 핀 클릭 → 하단 패널. 클러스터 멤버 실좌표의 min/max를 그대로 bbox 필터로 사용 */
function openMapPanel(cluster) {
  invalidateGalleryRequests();
  $("empty").classList.add("hidden");
  state.mapBounds = {
    minLat: cluster.minLat, maxLat: cluster.maxLat,
    minLon: cluster.minLon, maxLon: cluster.maxLon,
  };
  state.items = [];
  state.cursor = null;
  state.reachedEnd = false;
  $("map-panel-items").innerHTML = "";
  $("map-panel-title").textContent = `${cluster.count}장`;
  $("map-panel").classList.add("open");
  loadMore();
}

function closeMapPanel() {
  $("map-panel").classList.remove("open");
  if (state.mapBounds === null) return;
  invalidateGalleryRequests();
  state.mapBounds = null;
  state.items = [];
  state.cursor = null;
  state.reachedEnd = true;
  $("map-panel-items").innerHTML = "";
}

/** renderItems의 축소판 — 월 헤더 없이 패널 그리드에 셀 추가 (라이트박스 연동 규약은 동일) */
function renderMapPanelItems(newItems, startIndex) {
  const fragment = document.createDocumentFragment();
  newItems.forEach((asset, i) => {
    const index = startIndex + i;
    const cell = document.createElement("div");
    cell.className = "cell";
    cell.dataset.index = index; // 라이트박스 닫을 때 focusGridCell이 찾는다
    const img = thumbImg(asset.id, asset.originalFilename);
    cell.appendChild(img);
    if (asset.mediaType === "VIDEO") {
      const badge = document.createElement("span");
      badge.className = "badge";
      badge.innerHTML = matIcon("play");
      cell.appendChild(badge);
    }
    if (asset.favorite) {
      const fav = document.createElement("span");
      fav.className = "fav-badge";
      fav.innerHTML = matIcon("star");
      cell.appendChild(fav);
    }
    cell.addEventListener("click", () => openLightbox(index));
    fragment.appendChild(cell);
  });
  $("map-panel-items").appendChild(fragment);
  $("map-panel-title").textContent = `${state.items.length}장${state.reachedEnd ? "" : "+"}`;
}

$("map-panel-close").addEventListener("click", closeMapPanel);

// 패널 무한 스크롤 (기존 옵저버는 root가 #content라 패널에는 별도로 하나 더)
// mapBounds 가드: 패널이 닫혀 있을 때(등록 직후 초기 발화 포함)는 무시
new IntersectionObserver(
  (entries) => { if (state.mapBounds && entries.some((entry) => entry.isIntersecting)) loadMore(); },
  { root: $("map-panel-grid"), rootMargin: "600px" },
).observe($("map-panel-sentinel"));

// ── 하루 여정 뷰어 (일자 헤더의 타임라인 버튼) ─────────
// 라이트박스처럼 전체 화면 오버레이. 그날 사진을 시간 오름차순으로 불러와
// state.items를 잠시 바꿔치기해 기존 라이트박스를 그대로 재사용한다 (닫을 때 복원).
let dayMap = null;
const dayMarkers = [];
let dayViewerOpen = false;
let dayViewerMultiDay = false; // true = 주/월 여정 (스트립 라벨에 일자 포함)
let dayViewerTruncated = false; // 상한 초과로 잘렸는지 (상태 표시용)
let dayRequest = null;
let daySnapshot = null;   // { items, cursor, reachedEnd } — 열기 전 상태
let dayLatLngs = [];
const DAY_VIEWER_MAX = 2000; // 주/월 모드 안전 상한 (초과분은 최신순으로 잘림)

async function openDayViewer(key) {
  if (dayRequest?.key === key) return;
  dayRequest?.controller.abort();
  const request = new AbortController();
  dayRequest = { key, controller: request };
  const monthMode = /^\d{4}-\d{2}$/.test(key);
  const weekMatch = key.match(/^(\d{4}-\d{2})-W(\d)$/);
  let items = [];
  let truncated = false;
  try {
    // 월 모드는 500장을 넘을 수 있어 커서로 전부(상한까지) 수집
    const params = new URLSearchParams({ limit: "500" });
    if (weekMatch) {
      const [year, month] = weekMatch[1].split("-").map(Number);
      const week = Number(weekMatch[2]);
      const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
      const date = day => weekMatch[1] + "-" + String(day).padStart(2, "0");
      params.set("startDate", date((week - 1) * 7 + 1));
      params.set("endDate", date(Math.min(week * 7, lastDay)));
    } else params.set(monthMode ? "yearMonth" : "day", key);
    let cursor = null;
    do {
      if (cursor) params.set("cursor", cursor);
      const page = await (await api(`/api/v1/assets?${params}`, { signal: request.signal })).json();
      if (request.signal.aborted) return;
      items.push(...page.items);
      cursor = page.nextCursor;
      if (cursor && items.length >= DAY_VIEWER_MAX) {
        truncated = true;
        break;
      }
    } while (cursor);

    items.reverse(); // 서버는 최신순 → 여정은 시간 오름차순
  } catch (e) {
    if (request.signal.aborted) return;
    dayRequest = null;
    alert(`사진을 불러오지 못했습니다: ${e.message}`);
    return;
  }
  if (items.length === 0) { dayRequest = null; return; }
  cancelSelection();
  daySnapshot ??= { items: state.items, cursor: state.cursor, reachedEnd: state.reachedEnd };
  state.items = items;
  state.cursor = null;
  state.reachedEnd = true; // 라이트박스 끝 근처 loadMore가 조용히 no-op 되도록
  dayViewerOpen = true;
  dayViewerMultiDay = monthMode || weekMatch !== null;
  dayViewerTruncated = truncated;
  $("day-viewer-title").textContent =
    monthMode ? formatMonth(key) : weekMatch ? formatWeek(key) : formatDay(key);
  $("day-viewer").classList.remove("hidden");
  renderDayViewer();
  if (dayLatLngs.length) {
    try {
      await photoMaps.load();
      if (request.signal.aborted) return;
      if (!dayMap) { dayMap = photoMaps.create($("day-map")); renderDayViewer(); }
      fitDayMap();
    } catch (e) {
      if (!request.signal.aborted) $("day-viewer-status").textContent += ` · ${e.message}`;
    }
  }
}

function closeDayViewer() {
  dayRequest?.controller.abort();
  dayRequest = null;
  if (!dayViewerOpen) return;
  dayViewerOpen = false;
  $("day-viewer").classList.add("hidden");
  if (daySnapshot) {
    state.items = daySnapshot.items;
    state.cursor = daySnapshot.cursor;
    state.reachedEnd = daySnapshot.reachedEnd;
    daySnapshot = null;
  }
}

// 촬영자(백업 기기)별 경로 색 — 등장 순서대로 배정
const DAY_ROUTE_COLORS = ["#4a7dff", "#ff6b5e", "#3ecf8e", "#c58cff", "#ffb84a", "#4ad0e0"];

/** 지도(촬영자별 경로선 + 번호 마커)와 하단 타임라인 스트립을 state.items로부터 렌더 */
function renderDayViewer() {
  const items = state.items;
  const hasGps = (a) => a.gpsLat != null && a.gpsLon != null && !(a.gpsLat === 0 && a.gpsLon === 0);

  photoMaps.clear(dayMarkers);
  const gpsItems = items.filter(hasGps);
  dayLatLngs = gpsItems.map(a => ({lat:a.gpsLat,lng:a.gpsLon}));

  // 촬영자(기기)별 색 구분 — 지점 사이 직선은 실제 이동 경로가 아니라 오해를 줘서 긋지 않고,
  // 색과 시간순 번호만으로 각자의 동선을 따라가게 한다
  const groups = new Map(); // deviceId → { color, items }
  for (const asset of gpsItems) {
    const key = asset.deviceId || "unknown";
    if (!groups.has(key)) {
      groups.set(key, { color: DAY_ROUTE_COLORS[groups.size % DAY_ROUTE_COLORS.length], items: [] });
    }
    groups.get(key).items.push(asset);
  }

  const seqById = new Map(); // assetId → { n(기기 내 순번), color }
  for (const group of groups.values()) {
    group.items.forEach((asset, n) => {
      seqById.set(asset.id, { n: n + 1, color: group.color });
      if (!dayMap) return;
      const content = document.createElement("div");
      content.className = "day-marker";
      content.style.background = group.color;
      content.textContent = n + 1;
      dayMarkers.push(photoMaps.pin(dayMap, {lat:asset.gpsLat,lng:asset.gpsLon}, `촬영 위치 ${n+1}`, () => {
        const cell = $("day-strip").querySelector(`.cell[data-index="${items.indexOf(asset)}"]`);
        if (!cell) return;
        cell.scrollIntoView({ inline: "center", block: "nearest", behavior: "smooth" });
        cell.classList.add("just-viewed");
        setTimeout(() => cell.classList.remove("just-viewed"), 1600);
      }, content));
    });
  }

  // 범례: 색 → 기기 이름 (경로가 있을 때만)
  const legend = $("day-legend");
  legend.innerHTML = "";
  for (const [key, group] of groups) {
    const chip = document.createElement("span");
    chip.className = "day-legend-item";
    const name = state.devices[key] || "기타 기기";
    chip.innerHTML = `<span class="day-legend-dot" style="background:${group.color}"></span>${name} · ${group.items.length}곳`;
    legend.appendChild(chip);
  }
  legend.classList.toggle("hidden", groups.size === 0);

  $("day-map-empty").classList.toggle("hidden", dayLatLngs.length > 0);
  $("day-viewer-status").textContent =
    `${items.length}장${dayLatLngs.length ? ` · 위치 ${dayLatLngs.length}곳` : ""}`
    + (dayViewerTruncated ? ` · 최근 ${DAY_VIEWER_MAX}장만 표시` : "");

  // 타임라인 스트립 (시간 오름차순)
  const strip = $("day-strip");
  strip.innerHTML = "";
  const fragment = document.createDocumentFragment();
  items.forEach((asset, i) => {
    const cell = document.createElement("div");
    cell.className = "cell";
    cell.dataset.index = i;

    const img = thumbImg(asset.id, asset.originalFilename);
    cell.appendChild(img);

    const time = document.createElement("span");
    time.className = "day-time";
    const t = asset.takenAt || "";
    time.textContent = t.length < 16 ? ""
      : dayViewerMultiDay ? `${Number(t.slice(8, 10))}일 ${t.slice(11, 16)}` // 주/월 모드는 일자 포함
        : t.slice(11, 16);
    cell.appendChild(time);

    const seqInfo = seqById.get(asset.id);
    if (seqInfo) {
      const seq = document.createElement("span");
      seq.className = "day-seq";
      seq.textContent = seqInfo.n;
      seq.style.background = seqInfo.color;
      seq.title = `지도의 같은 색·번호 위치에서 촬영 (${state.devices[asset.deviceId] || "기타 기기"})`;
      cell.appendChild(seq);
    }
    if (asset.mediaType === "VIDEO") {
      const badge = document.createElement("span");
      badge.className = "badge";
      badge.innerHTML = matIcon("play");
      cell.appendChild(badge);
    }
    cell.addEventListener("click", () => openLightbox(i));
    fragment.appendChild(cell);
  });
  strip.appendChild(fragment);
}

function fitDayMap() {
  if (dayLatLngs.length === 0) return;
  if (dayMap) photoMaps.fit(dayMap, dayLatLngs, 15);
}

$("day-viewer-close").addEventListener("click", closeDayViewer);

// ── 휴지통 뷰 ─────────────────────────────────────────
async function loadTrash() {
  try {
    const items = await (await api("/api/v1/trash")).json();
    const grid = $("grid");
    grid.innerHTML = "";
    grid.style.gridTemplateColumns = "";
    $("status").textContent = items.length
      ? `${items.length}개 · 30일 보관 후 자동 삭제`
      : "";
    $("empty-trash-btn").classList.toggle("hidden", items.length === 0);

    if (items.length === 0) {
      $("empty").textContent = "휴지통이 비어 있습니다.";
      $("empty").classList.remove("hidden");
      return;
    }
    $("empty").classList.add("hidden");

    const fragment = document.createDocumentFragment();
    for (const item of items) {
      const cell = document.createElement("div");
      cell.className = "cell";

      const img = thumbImg(item.asset.id, item.asset.originalFilename);
      cell.appendChild(img);

      const days = document.createElement("span");
      days.className = "trash-days";
      const remaining = Math.max(0, Math.ceil((new Date(item.purgeAt) - Date.now()) / 86400000));
      days.textContent = `D-${remaining}`;
      days.title = `${item.purgeAt.replace("T", " ")}에 자동 영구 삭제`;
      cell.appendChild(days);

      const actions = document.createElement("div");
      actions.className = "cell-actions";
      const buttons = [
        ["restore", "복원", () => restoreFromTrash(item.asset)],
        ["delete", "영구 삭제", () => purgeFromTrash(item.asset)],
      ];
      for (const [icon, title, handler] of buttons) {
        const button = document.createElement("button");
        button.innerHTML = matIcon(icon);
        button.title = title;
        button.addEventListener("click", (e) => {
          e.stopPropagation();
          handler();
        });
        actions.appendChild(button);
      }
      cell.appendChild(actions);
      fragment.appendChild(cell);
    }
    grid.appendChild(fragment);
  } catch (e) {
    console.error("loadTrash failed", e);
  }
}

async function restoreFromTrash(asset) {
  try {
    await api(`/api/v1/trash/${asset.id}/restore`, { method: "POST" });
    loadTrash();
  } catch (e) {
    console.error("restore failed", e);
  }
}

async function purgeFromTrash(asset) {
  const ok = confirm(
    `영구 삭제할까요?\n${asset.originalFilename || ""}\n\n` +
    "서버에서 완전히 삭제되어 복구할 수 없습니다. (폰의 원본은 유지됩니다)",
  );
  if (!ok) return;
  try {
    await api(`/api/v1/trash/${asset.id}`, { method: "DELETE" });
    loadTrash();
  } catch (e) {
    console.error("purge failed", e);
  }
}

async function emptyTrash() {
  const ok = confirm("휴지통을 비울까요?\n모든 항목이 영구 삭제되며 복구할 수 없습니다.");
  if (!ok) return;
  try {
    await api("/api/v1/trash/empty", { method: "POST" });
    loadTrash();
  } catch (e) {
    console.error("empty trash failed", e);
  }
}

$("empty-trash-btn").addEventListener("click", emptyTrash);

// ── 인물 뷰 ───────────────────────────────────────────
function personLabel(cluster) {
  return cluster.name || `인물 ${cluster.clusterId}`;
}

async function renamePerson(cluster) {
  const input = prompt("인물 이름", cluster.name || "");
  if (input === null) return;
  const name = input.trim();
  if (!name) return;
  try {
    await api(`/api/v1/faces/clusters/${cluster.clusterId}/name`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name }),
    });
    loadPeople();
  } catch (e) {
    alert(`이름 변경 실패: ${e.message}`);
  }
}

async function deletePerson(cluster) {
  const ok = confirm(
    `'${personLabel(cluster)}'을(를) 인물 목록에서 삭제할까요?\n사진 자체는 삭제되지 않습니다.`,
  );
  if (!ok) return;
  try {
    await api(`/api/v1/faces/clusters/${cluster.clusterId}`, { method: "DELETE" });
    loadPeople();
  } catch (e) {
    alert(`삭제 실패: ${e.message}`);
  }
}

async function bulkReleasePeople() {
  if ($("bulk-release-dialog")?.open) return;
  const dialog = $("bulk-release-template").content.firstElementChild.cloneNode(true);
  document.body.append(dialog);
  const limit = dialog.querySelector("#bulk-release-limit");
  const message = dialog.querySelector("#bulk-release-message");
  const close = dialog.querySelector("#bulk-release-close");
  const apply = dialog.querySelector("#bulk-release-apply");
  let clusters;
  function preview() {
    const max = Number(limit.value);
    const valid = /^\d+$/.test(limit.value) && max >= 1 && max <= 2147483647;
    const count = valid && clusters ? clusters.filter(c => c.faceCount <= max).length : 0;
    apply.disabled = count === 0;
    if (!valid) message.textContent = "사진 장수는 1 이상의 정수로 입력해 주세요.";
    else if (!clusters) message.textContent = "해제 대상을 확인하는 중…";
    else if (count) message.textContent = `현재 대상은 ${count.toLocaleString()}명입니다. 실행 시점에 ${max}장 이하인 인물을 해제합니다.`;
    else message.textContent = `${max}장 이하의 인물이 없습니다.`;
  }
  limit.oninput = preview;
  close.onclick = () => dialog.close();
  dialog.onclose = () => dialog.remove();
  dialog.oncancel = e => { if (close.disabled) e.preventDefault(); };
  apply.onclick = async () => {
    if (apply.disabled) return;
    const maxPhotoCount = Number(limit.value);
    apply.disabled = limit.disabled = close.disabled = true;
    message.textContent = "인물을 해제하는 중…";
    try {
      const result = await (await api("/api/v1/faces/clusters/bulk-release", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ maxPhotoCount }),
      }, true)).json();
      cancelMerge();
      if (state.view === "people") await loadPeople();
      message.textContent = `인물 ${result.releasedClusters.toLocaleString()}명을 해제했습니다.`;
      apply.hidden = true;
      close.textContent = "닫기";
    } catch (e) {
      message.textContent = `일괄 해제 실패: ${e.message}`;
      apply.disabled = limit.disabled = false;
    } finally {
      close.disabled = false;
    }
  };
  dialog.showModal();
  preview();
  try {
    clusters = await (await api("/api/v1/faces/clusters", {}, true)).json();
    if (dialog.open) preview();
  } catch (e) {
    limit.disabled = true;
    close.textContent = "닫기";
    message.textContent = `해제 대상 조회 실패: ${e.message}`;
  }
}

$("bulk-release-people-btn").addEventListener("click", bulkReleasePeople);

// 인물 상세 오른쪽 합치기 패널
let personMergeSession = null;
let personMergeSaving = false;
function closePersonMergePanel(restoreFocus = true) {
  personMergeSession?.abort.abort();
  personMergeSession = null;
  $("person-merge-panel").classList.add("hidden");
  $("content").classList.remove("person-merge-visible");
  $("person-merge-open").setAttribute("aria-expanded", "false");
  if (restoreFocus && state.view === "person") $("person-merge-open").focus();
}

async function openPersonMergePanel() {
  if (state.view !== "person" || personMergeSaving) return;
  closePersonMergePanel(false);
  const session = { source: { clusterId: state.clusterId, name: state.personName }, clusters: [], selected: null, abort: new AbortController(), ready: false };
  personMergeSession = session;
  $("person-merge-panel").classList.remove("hidden");
  $("content").classList.add("person-merge-visible");
  $("person-merge-open").setAttribute("aria-expanded", "true");
  $("person-merge-source").textContent = `${personLabel(session.source)}의 사진을 선택한 인물로 합칩니다.`;
  $("person-merge-search").value = "";
  $("person-merge-search").disabled = false;
  $("person-merge-search").focus();
  $("person-merge-results").replaceChildren();
  $("person-merge-selection").textContent = "대상을 선택해 주세요.";
  $("person-merge-submit").disabled = true;
  $("person-merge-submit").textContent = "선택한 인물로 합치기";
  $("person-merge-status").textContent = "인물 목록을 불러오는 중…";
  $("person-merge-retry").classList.add("hidden");
  try {
    const clusters = await (await api("/api/v1/faces/clusters", { signal: session.abort.signal })).json();
    if (personMergeSession !== session) return;
    const source = clusters.find(c => c.clusterId === session.source.clusterId);
    if (!source) throw new Error("현재 인물이 없거나 이미 해제되었습니다. 인물 목록을 다시 확인해 주세요.");
    session.source = source;
    session.clusters = clusters.filter(c => c.clusterId !== source.clusterId);
    session.ready = true;
    $("person-merge-source").textContent = `${personLabel(source)} · ${source.faceCount.toLocaleString()}장`;
    renderPersonMergeResults();
  } catch (e) {
    if (personMergeSession !== session || e.name === "AbortError") return;
    $("person-merge-status").textContent = `인물 목록을 불러오지 못했습니다: ${e.message}`;
    $("person-merge-retry").classList.remove("hidden");
  }
}

function renderPersonMergeResults() {
  const session = personMergeSession;
  if (!session?.ready) return;
  const query = $("person-merge-search").value.trim().toLocaleLowerCase();
  const matches = session.clusters.filter(c => personLabel(c).toLocaleLowerCase().includes(query) || String(c.clusterId).includes(query));
  const list = $("person-merge-results");
  list.replaceChildren();
  $("person-merge-status").textContent = matches.length
    ? `${matches.length.toLocaleString()}명${matches.length > 50 ? " · 상위 50명 표시, 이름으로 검색해 주세요." : ""}`
    : "검색 결과가 없습니다.";
  // 2만 명의 썸네일/DOM을 한 번에 만들지 않는다. 검색은 전체 목록에 적용한다.
  for (const cluster of matches.slice(0, 50)) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "person-merge-result";
    button.disabled = personMergeSaving;
    button.setAttribute("aria-pressed", String(session.selected?.clusterId === cluster.clusterId));
    const img = document.createElement("img");
    img.loading = "lazy";
    img.alt = "";
    img.src = `/api/v1/faces/${cluster.coverFaceId}/thumb`;
    const label = document.createElement("span");
    label.textContent = `${personLabel(cluster)} · ${cluster.faceCount.toLocaleString()}장 · #${cluster.clusterId}`;
    button.append(img, label);
    button.addEventListener("click", () => {
      if (personMergeSaving || personMergeSession !== session) return;
      session.selected = cluster;
      $("person-merge-selection").textContent = `${personLabel(session.source)} → ${personLabel(cluster)}. 합친 뒤 이름: ${cluster.name || session.source.name || personLabel(cluster)}`;
      $("person-merge-submit").disabled = false;
      // 포커스가 있는 검색 결과 버튼을 다시 만들지 않는다.
      list.querySelectorAll("button").forEach(b => b.setAttribute("aria-pressed", String(b === button)));
    });
    list.appendChild(button);
  }
}

async function submitPersonMerge() {
  const session = personMergeSession;
  if (!session?.selected || personMergeSaving) return;
  const target = session.selected;
  const name = target.name || session.source.name || null;
  if (!confirm(`'${personLabel(session.source)}'의 사진을 '${personLabel(target)}'로 합칠까요?\n합친 뒤 이름: ${name || personLabel(target)}\n사진 원본은 유지됩니다.`)) return;
  personMergeSaving = true;
  $("person-merge-submit").disabled = true;
  $("person-merge-submit").textContent = "합치는 중…";
  $("person-merge-search").disabled = true;
  $("person-merge-open").disabled = true;
  $("person-merge-results").querySelectorAll("button").forEach(b => { b.disabled = true; });
  try {
    await api(`/api/v1/faces/clusters/${session.source.clusterId}/merge`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ into: target.clusterId }),
    });
    // 요청 중 다른 화면으로 이동했다면 현재 화면을 덮어쓰지 않는다.
    if (personMergeSession === session) {
      switchView("person", { clusterId: target.clusterId, personName: name });
      $("person-merge-open").focus();
    }
  } catch (e) {
    if (personMergeSession === session) $("person-merge-status").textContent = `합치지 못했습니다: ${e.message}. 대상을 확인한 후 다시 시도해 주세요.`;
    else alert(`인물 합치기 실패: ${e.message}`);
  } finally {
    personMergeSaving = false;
    $("person-merge-open").disabled = false;
    if (personMergeSession === session) {
      $("person-merge-submit").disabled = false;
      $("person-merge-submit").textContent = "선택한 인물로 합치기";
      $("person-merge-search").disabled = false;
      $("person-merge-results").querySelectorAll("button").forEach(b => { b.disabled = false; });
    }
  }
}
$("person-merge-open").addEventListener("click", openPersonMergePanel);
$("person-merge-close").addEventListener("click", () => closePersonMergePanel());
$("person-merge-search").addEventListener("input", () => {
  if (!personMergeSession || personMergeSaving) return;
  personMergeSession.selected = null;
  $("person-merge-selection").textContent = "대상을 선택해 주세요.";
  $("person-merge-submit").disabled = true;
  renderPersonMergeResults();
});
$("person-merge-retry").addEventListener("click", openPersonMergePanel);
$("person-merge-submit").addEventListener("click", submitPersonMerge);
// 인물 상세 합치기 패널 끝

function startMerge(cluster) {
  state.mergeSource = cluster;
  const banner = $("merge-banner");
  banner.textContent =
    `'${personLabel(cluster)}'과(와) 같은 인물을 클릭하면 하나로 합칩니다 (ESC 취소)`;
  banner.classList.remove("hidden");
  document.querySelectorAll(".person-cell").forEach((el) => {
    el.classList.toggle("merge-source", Number(el.dataset.clusterId) === cluster.clusterId);
  });
}

function cancelMerge() {
  state.mergeSource = null;
  $("merge-banner").classList.add("hidden");
  document.querySelectorAll(".person-cell.merge-source").forEach((el) => {
    el.classList.remove("merge-source");
  });
}

async function mergeInto(target) {
  const source = state.mergeSource;
  cancelMerge();
  try {
    await api(`/api/v1/faces/clusters/${source.clusterId}/merge`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ into: target.clusterId }),
    });
  } catch (e) {
    alert(`합치기 실패: ${e.message}`);
  }
  loadPeople();
}

// ── 사진별 인물 정정 (인물 상세 뷰) ────────────────────
async function reassignFace(asset, toCluster) {
  try {
    await api("/api/v1/faces/reassign", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ assetId: asset.id, fromCluster: state.clusterId, toCluster }),
    });
    resetAndLoad(null); // 현재 인물 뷰 새로고침
  } catch (e) {
    alert(`인물 변경 실패: ${e.message}`);
  }
}

async function excludeFromPerson(asset) {
  const label = state.personName || `인물 ${state.clusterId}`;
  if (!confirm(`이 사진을 '${label}'에서 제외할까요?\n사진 자체는 삭제되지 않습니다.`)) return;
  reassignFace(asset, null);
}

async function openPersonPicker(asset) {
  try {
    const clusters = (await (await api("/api/v1/faces/clusters")).json())
      .filter((c) => c.clusterId !== state.clusterId);
    if (clusters.length === 0) {
      alert("이동할 다른 인물이 없습니다.");
      return;
    }
    const list = $("person-picker-list");
    list.innerHTML = "";
    for (const cluster of clusters) {
      const cell = document.createElement("div");
      cell.className = "picker-cell";

      const img = document.createElement("img");
      img.loading = "lazy";
      img.src = `/api/v1/faces/${cluster.coverFaceId}/thumb`;
      cell.appendChild(img);

      const name = document.createElement("div");
      name.className = "picker-name";
      name.textContent = personLabel(cluster);
      cell.appendChild(name);

      cell.addEventListener("click", () => {
        closePersonPicker();
        reassignFace(asset, cluster.clusterId);
      });
      list.appendChild(cell);
    }
    $("person-picker").classList.remove("hidden");
  } catch (e) {
    alert(`인물 목록을 불러오지 못했습니다: ${e.message}`);
  }
}

function closePersonPicker() {
  $("person-picker").classList.add("hidden");
}

$("person-picker-close").addEventListener("click", closePersonPicker);
$("person-picker").addEventListener("click", (e) => {
  if (e.target === $("person-picker")) closePersonPicker();
});

let peopleTimer = null;
async function loadPeople() {
  clearTimeout(peopleTimer);
  try {
    const [clusters, progress] = await Promise.all([
      api("/api/v1/faces/clusters").then((r) => r.json()),
      api("/api/v1/faces/status").then((r) => r.json()),
    ]);
    if (state.view !== "people") return;
    const grid = $("grid");
    grid.innerHTML = "";
    grid.style.gridTemplateColumns = "repeat(auto-fill, minmax(140px, 1fr))";
    $("status").textContent = `${clusters.length}명 · ${faceProgressText(progress)}`;
    $("empty").classList.add("hidden");

    if (clusters.length === 0) {
      $("empty").textContent = "아직 확인된 인물이 없습니다.\n얼굴이 발견된 사진부터 여기에 표시됩니다.";
      $("empty").classList.remove("hidden");
      return;
    }

    const fragment = document.createDocumentFragment();
    for (const cluster of clusters) {
      const cell = document.createElement("div");
      cell.className = "person-cell";
      cell.dataset.clusterId = cluster.clusterId;

      const img = document.createElement("img");
      img.loading = "lazy";
      img.src = `/api/v1/faces/${cluster.coverFaceId}/thumb`;
      cell.appendChild(img);

      const name = document.createElement("div");
      name.className = "person-name";
      name.textContent = personLabel(cluster);
      cell.appendChild(name);

      const count = document.createElement("div");
      count.className = "person-count";
      count.textContent = `${cluster.faceCount}장`;
      cell.appendChild(count);

      const actions = document.createElement("div");
      actions.className = "person-actions";
      const buttons = [
        ["edit", "이름 바꾸기", () => renamePerson(cluster)],
        ["merge", "다른 인물과 합치기", () => startMerge(cluster)],
        ["delete", "인물 목록에서 삭제", () => deletePerson(cluster)],
      ];
      for (const [icon, title, handler] of buttons) {
        const button = document.createElement("button");
        button.innerHTML = matIcon(icon);
        button.title = title;
        button.addEventListener("click", (e) => {
          e.stopPropagation();
          handler();
        });
        actions.appendChild(button);
      }
      cell.appendChild(actions);

      cell.addEventListener("click", () => {
        if (state.mergeSource !== null) {
          if (cluster.clusterId !== state.mergeSource.clusterId) mergeInto(cluster);
          return;
        }
        switchView("person", { clusterId: cluster.clusterId, personName: cluster.name });
      });
      fragment.appendChild(cell);
    }
    grid.appendChild(fragment);
  } catch (e) {
    console.error("loadPeople failed", e);
  } finally {
    schedulePeopleRefresh();
  }
}

function schedulePeopleRefresh() {
  clearTimeout(peopleTimer);
  if (state.view === "people") peopleTimer = setTimeout(() => {
    if (state.view !== "people") return;
    if (state.mergeSource === null && !document.hidden) loadPeople();
    else schedulePeopleRefresh();
  }, 5000);
}

function faceProgressText(s) {
  return `${s.enabled ? (s.running ? "분석 중" : "분석 대기") : "분석 꺼짐"} · 완료 ${s.completed}장 / 대기 ${s.pending}장 / 실패 ${s.failed}장${s.waitingThumbnail ? ` · 썸네일 생성 대기 ${s.waitingThumbnail}장` : ""}${s.thumbnailFailed ? ` · 썸네일 생성 실패로 대기 ${s.thumbnailFailed}장` : ""}${s.thumbnailMissing ? ` · 1600px 파일 확인 대기 ${s.thumbnailMissing}장 (60초 간격)` : ""}${s.error ? ` · ${s.error}` : ""}`;
}
let faceStatusTimer = null, faceStatusBusy = false;
async function loadFaceStatus() {
  clearTimeout(faceStatusTimer);
  if (!settingsVisible() || faceStatusBusy) return;
  faceStatusBusy = true;
  try {
    const s = await (await api("/api/v1/faces/status")).json();
    $("face-worker-status").textContent = `${faceProgressText(s)} · 모델: ${s.modelDir}`;
  } catch (e) { $("face-worker-status").textContent = `얼굴 분석 상태 확인 실패: ${e.message}`; }
  faceStatusBusy = false;
  if (settingsVisible()) faceStatusTimer = setTimeout(loadFaceStatus, 5000);
}

// ── 앨범 뷰 ───────────────────────────────────────────
async function createAlbumPrompt() {
  const input = prompt("새 앨범 이름");
  if (input === null) return null;
  const name = input.trim();
  if (!name) return null;
  try {
    return await (await api("/api/v1/albums", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name }),
    })).json();
  } catch (e) {
    alert(`앨범 생성 실패: ${e.message}`);
    return null;
  }
}

async function renameAlbum(album) {
  const input = prompt("앨범 이름", album.name);
  if (input === null) return;
  const name = input.trim();
  if (!name) return;
  try {
    await api(`/api/v1/albums/${album.id}/name`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name }),
    });
    loadAlbums();
  } catch (e) {
    alert(`이름 변경 실패: ${e.message}`);
  }
}

async function deleteAlbum(album) {
  const ok = confirm(`'${album.name}' 앨범을 삭제할까요?\n사진 자체는 삭제되지 않습니다.`);
  if (!ok) return;
  try {
    await api(`/api/v1/albums/${album.id}`, { method: "DELETE" });
    loadAlbums();
  } catch (e) {
    alert(`삭제 실패: ${e.message}`);
  }
}

async function removeFromAlbum(asset) {
  const label = state.albumName || "앨범";
  if (!confirm(`이 사진을 '${label}'에서 제거할까요?\n사진 자체는 삭제되지 않습니다.`)) return;
  try {
    await api(`/api/v1/albums/${state.albumId}/assets/remove`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ assetIds: [asset.id] }),
    });
    resetAndLoad(null);
  } catch (e) {
    alert(`제거 실패: ${e.message}`);
  }
}

async function loadAlbums() {
  try {
    const albums = await (await api("/api/v1/albums")).json();
    const grid = $("grid");
    grid.innerHTML = "";
    grid.style.gridTemplateColumns = "repeat(auto-fill, minmax(180px, 1fr))";
    $("status").textContent = albums.length ? `${albums.length}개 앨범` : "";

    const fragment = document.createDocumentFragment();

    // 맨 앞 "새 앨범" 카드
    const newCell = document.createElement("div");
    newCell.className = "album-cell album-new";
    newCell.innerHTML = `<div class="album-cover album-cover-empty">＋</div><div class="album-name">새 앨범</div>`;
    newCell.addEventListener("click", async () => {
      const created = await createAlbumPrompt();
      if (created) loadAlbums();
    });
    fragment.appendChild(newCell);

    for (const album of albums) {
      const cell = document.createElement("div");
      cell.className = "album-cell";

      if (album.coverAssetId != null) {
        const img = document.createElement("img");
        img.loading = "lazy";
        img.className = "album-cover";
        img.src = `/api/v1/assets/${album.coverAssetId}/thumb?size=400`;
        cell.appendChild(img);
      } else {
        const placeholder = document.createElement("div");
        placeholder.className = "album-cover album-cover-empty";
        placeholder.innerHTML = matIcon("folder");
        cell.appendChild(placeholder);
      }

      const name = document.createElement("div");
      name.className = "album-name";
      name.textContent = album.name;
      cell.appendChild(name);

      const count = document.createElement("div");
      count.className = "album-count";
      count.textContent = `${album.count}장`;
      cell.appendChild(count);

      const actions = document.createElement("div");
      actions.className = "album-actions";
      const buttons = [
        ["edit", "이름 바꾸기", () => renameAlbum(album)],
        ["delete", "앨범 삭제", () => deleteAlbum(album)],
      ];
      for (const [icon, title, handler] of buttons) {
        const button = document.createElement("button");
        button.innerHTML = matIcon(icon);
        button.title = title;
        button.addEventListener("click", (e) => {
          e.stopPropagation();
          handler();
        });
        actions.appendChild(button);
      }
      cell.appendChild(actions);

      cell.addEventListener("click", () => {
        switchView("album", { albumId: album.id, albumName: album.name });
      });
      fragment.appendChild(cell);
    }
    grid.appendChild(fragment);
  } catch (e) {
    console.error("loadAlbums failed", e);
  }
}

// ── 기기별 뷰 ─────────────────────────────────────────
async function renameDevice(device, nameLabel) {
  const input = prompt("기기 이름", device.name || "");
  if (input === null) return;
  const name = input.trim();
  if (!name) return;
  try {
    const updated = await (await api(`/api/v1/devices/${encodeURIComponent(device.id)}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name }),
    })).json();
    state.devices[device.id] = updated.name;
    device.name = updated.name;
    nameLabel.textContent = updated.name;
  } catch (e) {
    alert(`이름 변경 실패: ${e.message}`);
  }
}

async function loadDevicesGrid() {
  try {
    // 키즈노트는 폰 백업 기기가 아니므로 기기별 화면에서 제외
    const devices = (await (await api("/api/v1/devices?includeCovers=true")).json()).filter((d) => d.id !== "kidsnote");
    const grid = $("grid");
    grid.innerHTML = "";
    grid.style.gridTemplateColumns = "repeat(auto-fill, minmax(160px, 1fr))";
    $("status").textContent = `${devices.length}대`;

    if (devices.length === 0) {
      $("empty").textContent = "아직 백업한 기기가 없습니다.\n폰 앱으로 백업하면 기기가 등록됩니다.";
      $("empty").classList.remove("hidden");
      return;
    }

    const fragment = document.createDocumentFragment();
    for (const device of devices) {
      const cell = document.createElement("div");
      cell.className = "device-cell";

      const img = document.createElement("img");
      img.loading = "lazy";
      cell.appendChild(img);
      if (device.coverAssetId != null) img.src = `/api/v1/assets/${device.coverAssetId}/thumb?size=400`;

      const name = document.createElement("div");
      name.className = "person-name";
      name.textContent = device.name;
      cell.appendChild(name);

      const count = document.createElement("div");
      count.className = "person-count";
      count.textContent = `${device.assetCount}장`;
      cell.appendChild(count);

      const actions = document.createElement("div");
      actions.className = "person-actions";
      const rename = document.createElement("button");
      rename.innerHTML = matIcon("edit");
      rename.title = "기기 이름 바꾸기";
      rename.addEventListener("click", (e) => {
        e.stopPropagation();
        renameDevice(device, name);
      });
      actions.appendChild(rename);
      cell.appendChild(actions);

      cell.addEventListener("click", () => switchView("device", {
        deviceId: device.id,
        deviceName: device.name,
      }));
      fragment.appendChild(cell);
    }
    grid.appendChild(fragment);
  } catch (e) {
    console.error("loadDevicesGrid failed", e);
  }
}

// ── 다중 선택 모드 (timeline/favorites) ────────────────
function updateSelectBar() {
  const n = state.selectedIds.size;
  $("select-count").textContent = `${n}장 선택`;
  $("select-add-btn").disabled = n === 0;
  $("select-del-btn").disabled = n === 0;
  $("select-publish-btn").disabled = n === 0;
}

function startSelection() {
  state.selecting = true;
  state.selectedIds.clear();
  $("grid").classList.add("selecting");
  $("select-bar").classList.remove("hidden");
  updateSelectBar();
}

function cancelSelection() {
  if (!state.selecting) return; // switchView가 매번 부르므로 no-op 가드
  state.selecting = false;
  state.selectedIds.clear();
  $("grid").classList.remove("selecting");
  $("select-bar").classList.add("hidden");
  document.querySelectorAll(".cell.selected").forEach((el) => el.classList.remove("selected"));
}

function toggleSelect(asset, cell) {
  if (state.selectedIds.has(asset.id)) state.selectedIds.delete(asset.id);
  else state.selectedIds.add(asset.id);
  cell.classList.toggle("selected", state.selectedIds.has(asset.id));
  updateSelectBar();
}

// ── 길게 눌러 선택 모드 진입 ──────────────────────────
let longPressFired = false; // 발화 직후의 click 이벤트를 무시하기 위한 플래그

function consumeLongPressClick() {
  const fired = longPressFired;
  longPressFired = false;
  return fired;
}

function attachLongPress(cell, asset) {
  let timer = null;
  let startX = 0;
  let startY = 0;
  let touchPointer = false;

  const cancel = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  cell.addEventListener("pointerdown", (e) => {
    if (state.selecting) return;               // 이미 선택 모드면 일반 클릭으로 토글
    if (e.pointerType === "mouse" && e.button !== 0) return;
    touchPointer = e.pointerType !== "mouse";
    startX = e.clientX;
    startY = e.clientY;
    cancel();
    timer = setTimeout(() => {
      timer = null;
      longPressFired = true;
      startSelection();
      toggleSelect(asset, cell);
    }, 500);
  });
  // 살짝 움직이는 건 허용, 10px 이상(스크롤/드래그)이면 취소
  cell.addEventListener("pointermove", (e) => {
    if (timer !== null && Math.hypot(e.clientX - startX, e.clientY - startY) > 10) cancel();
  });
  cell.addEventListener("pointerup", cancel);
  cell.addEventListener("pointercancel", cancel);
  cell.addEventListener("pointerleave", cancel);
  // 터치 길게 누르기의 브라우저 기본 컨텍스트 메뉴는 막는다 (마우스 우클릭은 유지)
  cell.addEventListener("contextmenu", (e) => {
    if (touchPointer || longPressFired) e.preventDefault();
  });
}

$("select-btn").addEventListener("click", () => {
  if (state.selecting) cancelSelection();
  else startSelection();
});
$("select-cancel-btn").addEventListener("click", cancelSelection);
$("select-add-btn").addEventListener("click", () => {
  if (state.selectedIds.size > 0) openAlbumPicker([...state.selectedIds]);
});

async function deleteSelected() {
  const ids = [...state.selectedIds];
  if (ids.length === 0) return;
  const ok = confirm(
    `선택한 ${ids.length}장을 휴지통으로 이동할까요?\n\n` +
    "30일 뒤 자동으로 영구 삭제되며, 그 전에는 휴지통에서 복원할 수 있습니다.\n" +
    "휴지통에 있는 동안에도 폰 재백업은 건너뜁니다.",
  );
  if (!ok) return;
  $("select-del-btn").disabled = true;
  const deleted = new Set();
  for (let offset = 0; offset < ids.length; offset += 500) {
    const batch = ids.slice(offset, offset + 500);
    try {
      const result = await (await api("/api/v1/assets/trash", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ assetIds: batch }),
      })).json();
      const failed = new Set(result.failed);
      batch.forEach(id => { if (!failed.has(id)) deleted.add(id); });
    } catch (error) { console.error("휴지통 이동 실패", error); }
  }
  state.items = state.items.filter((a) => !deleted.has(a.id));
  cancelSelection();
  rerenderGrid();
  if (deleted.size < ids.length) alert(`${ids.length - deleted.size}장은 이동을 확인하지 못했습니다. 서버 로그를 확인해주세요.`);
}

$("select-del-btn").addEventListener("click", deleteSelected);

// ── 앨범 선택 모달 ────────────────────────────────────
async function openAlbumPicker(assetIds) {
  try {
    const albums = await (await api("/api/v1/albums")).json();
    const list = $("album-picker-list");
    list.innerHTML = "";

    // 최상단 고정: 새 앨범 만들기
    const newCell = document.createElement("div");
    newCell.className = "picker-cell";
    newCell.innerHTML = `<div class="picker-folder">＋</div><div class="picker-name">새 앨범 만들기</div>`;
    newCell.addEventListener("click", async () => {
      const created = await createAlbumPrompt();
      if (created) addToAlbum(created.id, created.name, assetIds);
    });
    list.appendChild(newCell);

    for (const album of albums) {
      const cell = document.createElement("div");
      cell.className = "picker-cell";

      if (album.coverAssetId != null) {
        const img = document.createElement("img");
        img.loading = "lazy";
        img.src = `/api/v1/assets/${album.coverAssetId}/thumb?size=400`;
        cell.appendChild(img);
      } else {
        const placeholder = document.createElement("div");
        placeholder.className = "picker-folder";
        placeholder.innerHTML = matIcon("folder");
        cell.appendChild(placeholder);
      }

      const name = document.createElement("div");
      name.className = "picker-name";
      name.textContent = `${album.name} (${album.count}장)`;
      cell.appendChild(name);

      cell.addEventListener("click", () => addToAlbum(album.id, album.name, assetIds));
      list.appendChild(cell);
    }
    $("album-picker").classList.remove("hidden");
  } catch (e) {
    alert(`앨범 목록을 불러오지 못했습니다: ${e.message}`);
  }
}

function closeAlbumPicker() {
  $("album-picker").classList.add("hidden");
}

async function addToAlbum(albumId, albumName, assetIds) {
  try {
    const result = await (await api(`/api/v1/albums/${albumId}/assets`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ assetIds }),
    })).json();
    closeAlbumPicker();
    cancelSelection(); // 선택 모드였다면 종료 — 체크 해제가 성공 피드백
    const skipped = result.requested - result.added;
    $("status").textContent = skipped > 0
      ? `'${albumName}'에 ${result.added}장 추가 (${skipped}장은 이미 있음)`
      : `'${albumName}'에 ${result.added}장 추가`;
  } catch (e) {
    alert(`앨범에 추가 실패: ${e.message}`);
  }
}

$("album-picker-close").addEventListener("click", closeAlbumPicker);
$("album-picker").addEventListener("click", (e) => {
  if (e.target === $("album-picker")) closeAlbumPicker();
});

// ── 연도 스크럽바 ─────────────────────────────────────
const monthObserver = new IntersectionObserver((entries) => {
  const visible = entries.find((entry) => entry.isIntersecting);
  if (visible) setActiveYear(visible.target.dataset.year);
}, { root: $("content"), rootMargin: "0px 0px -80% 0px" });

function setActiveYear(year) {
  state.activeYear = year;
  document.querySelectorAll(".scrub-year").forEach((el) => {
    el.classList.toggle("active", el.dataset.year === year);
  });
}

let scrubberRequest = null;
function buildScrubber() {
  if (!scrubberRequest) scrubberRequest = fetchScrubber().finally(() => { scrubberRequest = null; });
  return scrubberRequest;
}

async function fetchScrubber() {
  try {
    const months = await (await api("/api/v1/months")).json();
    const years = [...new Set(months.map((m) => m.yearMonth.split("-")[0]))];
    state.years = years;
    const scrubber = $("scrubber");
    scrubber.innerHTML = "";
    for (const year of years) {
      const el = document.createElement("div");
      el.className = "scrub-year";
      el.dataset.year = year;
      el.textContent = year;
      el.addEventListener("click", () => jumpToYear(year));
      scrubber.appendChild(el);
    }
    // 뷰 전환으로 다시 만들어질 때 직전 활성 연도 유지 (스크롤이 나기 전까지 표시가 비지 않게)
    if (state.activeYear) setActiveYear(state.activeYear);
  } catch (e) {
    console.error("buildScrubber failed", e);
  }
}

/**
 * 연도 클릭 = 그 연도로 스크롤 이동 (필터가 아니다 — 위/아래로 계속 스크롤하면 이웃 연도가 이어진다).
 * 이미 그 연도의 시작 헤더가 그리드에 있으면 부드럽게 스크롤하고, 없으면 그 연도 끝에서부터 다시 로드한다.
 * 다시 로드한 경우 더 최신 사진은 위로 스크롤할 때 prevCursor로 이어 받는다.
 */
function jumpToYear(year) {
  if (state.view !== "timeline") switchView("timeline");
  const grid = $("grid");
  const headers = [...grid.querySelectorAll(".month-header")];
  const header = headers.find((h) => h.dataset.year === year);
  // 맨 위 헤더가 이 연도면 "연도의 시작"이 로드돼 있는지 확실치 않다 — 최신 끝이거나 이 연도로 점프한 상태일 때만 확실
  const anchored = header && (header !== headers[0] || state.reachedStart || state.topAnchorYear === year);
  if (anchored) {
    const content = $("content");
    const top = content.scrollTop + header.getBoundingClientRect().top
      - content.getBoundingClientRect().top - $("topbar").offsetHeight;
    content.scrollTo({ top, behavior: "smooth" });
    setActiveYear(year);
    return;
  }
  const isLatestYear = state.years[0] === year;
  // 커서를 "해당 연도의 끝"으로 합성해 그 연도부터 과거 방향으로 로드한다
  const startCursor = isLatestYear ? null : `${Number(year) + 1}-01-01T00:00:00~0`;
  state.topAnchorYear = isLatestYear ? null : year;
  resetAndLoad(startCursor);
  $("content").scrollTop = 0;
  setActiveYear(year);
}

// ── 라이트박스 ────────────────────────────────────────
// 앞뒤 2장 프리로드 캐시: assetId → 디코딩된 <img> (탐색 시 깜빡임 방지)
const preloadCache = new Map();

function lightboxImageUrl(asset) {
  return `/api/v1/assets/${asset.id}/thumb?size=1600`;
}

function preloadAround(index) {
  const keep = new Set();
  for (let delta = -2; delta <= 2; delta++) {
    const asset = state.items[index + delta];
    if (!asset || asset.mediaType === "VIDEO") continue;
    keep.add(asset.id);
    if (!preloadCache.has(asset.id)) {
      const img = new Image();
      img.src = lightboxImageUrl(asset);
      img.alt = asset.originalFilename || "";
      if (img.decode) img.decode().catch(() => {});
      preloadCache.set(asset.id, img);
    }
  }
  // 창(±2) 밖으로 벗어난 이미지는 버린다
  for (const id of [...preloadCache.keys()]) {
    if (!keep.has(id)) preloadCache.delete(id);
  }
}

function openLightbox(index) {
  state.lightboxIndex = index;
  $("lightbox").classList.remove("hidden");
  renderLightbox();
}

function closeLightbox() {
  const lastIndex = state.lightboxIndex;
  state.lightboxIndex = null;
  $("lb-content").innerHTML = ""; // 동영상 재생 정지
  $("lightbox").classList.add("hidden");
  focusGridCell(lastIndex);
}

/** 라이트박스에서 마지막으로 본 사진을 그리드에서 가운데로 스크롤 + 잠깐 강조 */
function focusGridCell(index) {
  if (index === null) return;
  // 하루 여정 뷰어가 열려 있으면 그 스트립 안에서 찾는다 (뒤의 #grid에 같은 인덱스가 있음)
  const scope = dayViewerOpen ? $("day-strip") : document;
  const cell = scope.querySelector(`.cell[data-index="${index}"]`);
  if (!cell) return;
  cell.scrollIntoView({ block: "center" });
  cell.classList.add("just-viewed");
  setTimeout(() => cell.classList.remove("just-viewed"), 1600);
}

function moveLightbox(delta) {
  if (state.lightboxIndex === null) return;
  const next = state.lightboxIndex + delta;
  if (next < 0 || next >= state.items.length) return;
  state.lightboxIndex = next;
  renderLightbox();
  if (next >= state.items.length - 10) loadMore();
}

function renderLightbox() {
  const asset = state.items[state.lightboxIndex];
  if (!asset) return;
  const content = $("lb-content");
  content.innerHTML = "";

  if (asset.mediaType === "VIDEO") {
    const video = document.createElement("video");
    video.controls = true;
    video.autoplay = true;
    video.src = `/api/v1/assets/${asset.id}/file`;
    content.appendChild(video);
  } else {
    // 프리로드된 이미지가 있으면 그대로 붙여 깜빡임 없이 표시
    const img = preloadCache.get(asset.id) || (() => {
      const el = new Image();
      el.src = lightboxImageUrl(asset);
      el.alt = asset.originalFilename || "";
      return el;
    })();
    content.appendChild(img);
  }

  renderFavorite(asset);

  const parts = [asset.originalFilename || "", (asset.takenAt || "").replace("T", " ")];
  const deviceName = state.devices[asset.deviceId];
  if (deviceName) parts.push(deviceName);
  $("lb-caption").textContent = parts.filter(Boolean).join("  ·  ");

  if (!$("lb-info-panel").classList.contains("hidden")) renderInfoPanel(asset);
  preloadAround(state.lightboxIndex);
}

// ── 정보(EXIF) 패널 ───────────────────────────────────
const TAKEN_AT_SOURCE_LABELS = {
  FILENAME: "파일명",
  EXIF: "EXIF",
  FILE_MTIME: "파일 수정시각",
  UPLOAD_TIME: "업로드 시각",
};

function formatBytes(bytes) {
  if (bytes == null) return null;
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

function formatDuration(ms) {
  if (ms == null) return null;
  const total = Math.round(ms / 1000);
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
}

function toggleInfoPanel() {
  const hidden = $("lb-info-panel").classList.toggle("hidden");
  if (!hidden && state.lightboxIndex !== null) renderInfoPanel(state.items[state.lightboxIndex]);
}

/** 원본 파일을 새 탭에서 여는 링크. HEIC·DNG처럼 브라우저가 못 그리는 포맷은 다운로드로 떨어진다. */
function originalLink(asset) {
  const link = document.createElement("a");
  link.className = "original-link";
  link.href = `/api/v1/assets/${asset.id}/file`;
  link.target = "_blank";
  link.rel = "noopener";
  link.textContent = "원본 열기";
  link.title = asset.originalFilename || "";
  return link;
}

let infoRender = 0;
function renderInfoPanel(asset) {
  const list = $("lb-info-list");
  list.innerHTML = "";

  const rows = [];
  rows.push(["파일명", asset.originalFilename]);

  if (asset.takenAt) {
    const source = TAKEN_AT_SOURCE_LABELS[asset.takenAtSource] || asset.takenAtSource;
    rows.push(["촬영일시", `${asset.takenAt.replace("T", " ")} (${source})`]);
  }

  const camera = [asset.cameraMake, asset.cameraModel].filter(Boolean).join(" ");
  if (camera) rows.push(["카메라", camera]);

  if (asset.width && asset.height) {
    const mp = (asset.width * asset.height / 1e6).toFixed(1);
    rows.push(["해상도", `${asset.width} × ${asset.height} (${mp}MP)`]);
  }

  // 사진 뷰어는 1600px 리사이즈본을 보여주므로, 전체 화질 확인용 원본 링크를 크기 옆에 붙인다.
  // 동영상은 뷰어가 이미 원본을 스트리밍하고 있어 링크가 중복이라 빼둔다.
  const isVideo = asset.mediaType === "VIDEO";
  rows.push(["크기", formatBytes(asset.fileSize), isVideo ? null : originalLink(asset)]);
  rows.push(["재생시간", formatDuration(asset.durationMs)]);
  rows.push(["백업 기기", state.devices[asset.deviceId]]);

  for (const [label, value, extra] of rows) {
    if (!value) continue;
    const dt = document.createElement("dt");
    dt.textContent = label;
    const dd = document.createElement("dd");
    dd.textContent = value;
    if (extra) dd.appendChild(extra);
    list.appendChild(dt);
    list.appendChild(dd);
  }

  // (0,0)은 GPS 꺼짐 상태로 저장된 값 — 위치 없음으로 취급
  if (asset.gpsLat != null && asset.gpsLon != null && !(asset.gpsLat === 0 && asset.gpsLon === 0)) {
    const dt = document.createElement("dt");
    dt.textContent = "위치";
    const dd = document.createElement("dd");
    const link = document.createElement("a");
    link.href = `https://www.google.com/maps/search/?api=1&query=${asset.gpsLat}%2C${asset.gpsLon}`;
    link.target = "_blank";
    link.rel = "noopener";
    link.textContent = `${asset.gpsLat.toFixed(5)}, ${asset.gpsLon.toFixed(5)}`;
    dd.appendChild(link);
    list.appendChild(dt);
    list.appendChild(dd);
  }

  loadCaption(asset, list, ++infoRender);
}

/** 장면 분석(Phase 4) 결과를 비동기로 붙인다. 아직 분석 전이면 아무것도 표시하지 않는다. */
async function loadCaption(asset, list, render) {
  let data;
  try {
    data = await (await api(`/api/v1/assets/${asset.id}/caption`)).json();
  } catch (e) {
    return;
  }
  // 응답을 기다리는 사이 다른 사진으로 넘어갔으면 버린다
  if (render !== infoRender || state.items[state.lightboxIndex]?.id !== asset.id) return;
  if (!data.caption) return;

  const rows = [["장면", data.caption]];
  if (data.tags && data.tags.length) rows.push(["태그", data.tags.join(", ")]);
  for (const [label, value] of rows) {
    const dt = document.createElement("dt");
    dt.textContent = label;
    const dd = document.createElement("dd");
    dd.textContent = value;
    list.appendChild(dt);
    list.appendChild(dd);
  }
}

function rerenderGrid() {
  if (dayViewerOpen) { // 하루 여정 뷰어에서 삭제 시: 스트립·마커 재구성
    renderDayViewer();
    return;
  }
  if (state.view === "map") {
    $("map-panel-items").innerHTML = "";
    renderMapPanelItems(state.items, 0);
    return;
  }
  const grid = $("grid");
  grid.innerHTML = "";
  state.lastGroup = null;
  renderItems(state.items, 0);
}

async function deleteCurrent() {
  const asset = state.items[state.lightboxIndex];
  if (!asset) return;
  const ok = confirm(
    `이 사진을 휴지통으로 이동할까요?\n${asset.originalFilename || ""}\n\n` +
    "30일 뒤 자동으로 영구 삭제되며, 그 전에는 휴지통에서 복원할 수 있습니다.\n" +
    "휴지통에 있는 동안에도 폰 재백업은 건너뜁니다.",
  );
  if (!ok) return;
  try {
    await api(`/api/v1/assets/${asset.id}`, { method: "DELETE" });
    if (state.view === "travel") {
      closeLightbox();
      await travel.refresh();
      return;
    }
    state.items.splice(state.lightboxIndex, 1);
    rerenderGrid();
    if (state.items.length === 0) {
      closeLightbox();
    } else {
      if (state.lightboxIndex >= state.items.length) {
        state.lightboxIndex = state.items.length - 1;
      }
      renderLightbox();
    }
  } catch (e) {
    console.error("delete failed", e);
    alert("삭제에 실패했습니다. 서버 로그를 확인해주세요.");
  }
}

function renderFavorite(asset) {
  const favButton = $("lb-fav");
  favButton.innerHTML = matIcon(asset.favorite ? "star" : "star-border");
  favButton.classList.toggle("on", asset.favorite);
}

async function toggleFavorite() {
  const asset = state.items[state.lightboxIndex];
  if (!asset) return;
  try {
    const updated = await (await api(`/api/v1/assets/${asset.id}/favorite`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ favorite: !asset.favorite }),
    })).json();
    asset.favorite = updated.favorite;
    if (state.items[state.lightboxIndex]?.id === asset.id) renderFavorite(asset);
  } catch (e) {
    console.error("favorite toggle failed", e);
  }
}

$("lb-close").addEventListener("click", closeLightbox);
$("lb-album").addEventListener("click", () => {
  const asset = state.items[state.lightboxIndex];
  if (asset) openAlbumPicker([asset.id]);
});
$("lb-fav").addEventListener("click", toggleFavorite);
$("lb-info").addEventListener("click", toggleInfoPanel);
$("lb-del").addEventListener("click", deleteCurrent);
$("lb-prev").addEventListener("click", () => moveLightbox(-1));
$("lb-next").addEventListener("click", () => moveLightbox(1));
$("lightbox").addEventListener("click", (e) => {
  if (e.target === $("lightbox")) closeLightbox();
});

// 마우스 휠: 아래로 = 다음, 위로 = 이전. 정보 패널 위에서는 패널 스크롤 우선.
let wheelAccum = 0;
let lastWheelNav = 0;
$("lightbox").addEventListener("wheel", (e) => {
  if (state.lightboxIndex === null) return;
  const panel = $("lb-info-panel");
  if (!panel.classList.contains("hidden") && panel.contains(e.target)) return;
  e.preventDefault();
  const now = Date.now();
  if (now - lastWheelNav < 120) return; // 트랙패드 관성 스크롤 연타 방지
  wheelAccum += e.deltaY;
  if (Math.abs(wheelAccum) >= 50) {
    moveLightbox(wheelAccum > 0 ? 1 : -1);
    wheelAccum = 0;
    lastWheelNav = now;
  }
}, { passive: false });

// 마우스 가운데(휠) 클릭: 정보 패널 토글
$("lightbox").addEventListener("mousedown", (e) => {
  if (e.button === 1 && state.lightboxIndex !== null) e.preventDefault(); // 자동 스크롤 모드 방지
});
$("lightbox").addEventListener("auxclick", (e) => {
  if (e.button === 1 && state.lightboxIndex !== null) {
    e.preventDefault();
    toggleInfoPanel();
  }
});

// 모바일: 라이트박스 좌우 스와이프로 이전/다음 (세로 제스처와 구분)
let touchStartX = null;
let touchStartY = null;
$("lightbox").addEventListener("touchstart", (e) => {
  if (e.touches.length !== 1) { touchStartX = null; return; }
  touchStartX = e.touches[0].clientX;
  touchStartY = e.touches[0].clientY;
}, { passive: true });
$("lightbox").addEventListener("touchend", (e) => {
  if (touchStartX === null || state.lightboxIndex === null) return;
  const dx = e.changedTouches[0].clientX - touchStartX;
  const dy = e.changedTouches[0].clientY - touchStartY;
  touchStartX = null;
  if (Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(dy) * 1.5) {
    moveLightbox(dx < 0 ? 1 : -1);
  }
}, { passive: true });

document.addEventListener("keydown", (e) => {
  if ($("bulk-release-dialog")?.open) return;
  if (e.key === "Escape" && !$("person-merge-panel").classList.contains("hidden") && state.lightboxIndex === null) {
    closePersonMergePanel();
    return;
  }
  if (e.key === "Escape" && !$("path-picker").classList.contains("hidden")) {
    closePathPicker();
    return;
  }
  if (e.key === "Escape" && !$("album-picker").classList.contains("hidden")) {
    closeAlbumPicker();
    return;
  }
  if (e.key === "Escape" && !$("person-picker").classList.contains("hidden")) {
    closePersonPicker();
    return;
  }
  if (e.key === "Escape" && state.selecting) {
    cancelSelection();
    return;
  }
  if (e.key === "Escape" && state.mergeSource !== null) {
    cancelMerge();
    return;
  }
  if (e.key === "Escape" && (dayViewerOpen || dayRequest) && state.lightboxIndex === null) {
    closeDayViewer();
    return;
  }
  if (state.lightboxIndex === null) return;
  if (e.key === "Escape") closeLightbox();
  else if (e.key === "ArrowLeft") moveLightbox(-1);
  else if (e.key === "ArrowRight") moveLightbox(1);
  else if (e.key === "f") toggleFavorite();
  else if (e.key === "i") toggleInfoPanel();
  else if (e.key === "Delete") deleteCurrent();
});

// ── 설정 뷰 ───────────────────────────────────────────
let loadedApiKey = null; // API 키 변경 감지용 (변경 시 재로그인 안내)

/** 서버가 열려 있는 LAN 주소·포트 표시 (설정 페이지 상단) */
async function loadServerInfo() {
  const box = $("set-server-info");
  const version = $("set-server-version");
  version.textContent = "확인 중…";
  try {
    const info = await (await api("/api/v1/admin/server-info")).json();
    version.textContent = info.version ? `v${info.version}` : "버전 정보 없음";
    box.innerHTML = "";
    if (info.addresses.length === 0) {
      box.textContent = `포트 ${info.port} (LAN IP를 찾지 못했습니다)`;
      return;
    }
    for (const address of info.addresses) {
      const line = document.createElement("code");
      line.className = "server-addr";
      line.textContent = `http://${address}:${info.port}`;
      box.appendChild(line);
    }
  } catch (e) {
    version.textContent = "버전을 불러오지 못했습니다";
    box.textContent = "서버 정보를 불러오지 못했습니다";
  }
}

// ── Google Photos 게시 관리 ──
const GOOGLE_STATUSES = {
  PENDING: "대기", PREPARING_METADATA: "게시 파일 준비", UPLOADING: "파일 전송 중",
  READY_TO_CREATE: "항목 생성 준비", CREATING_MEDIA_ITEM: "항목 생성 중", COMPLETED: "완료",
  FAILED: "실패", AUTH_REQUIRED: "인증 필요", UNKNOWN: "결과 확인 필요", CANCELLED: "취소",
};
let googleTimer = null;
let googleBusy = false;
let googleItemsSnapshot = null;
let googleForceRender = false;

async function googleAction(path, body = {}) {
  const response = await fetch(`/api/v1/admin/google-photos${path}`, {
    method: "POST", credentials: "same-origin",
    headers: { "Content-Type": "application/json", "X-HomePhoto-Action": "google-photos" },
    body: JSON.stringify(body),
  });
  if (response.status === 401) showLogin();
  const bodyText = await response.text();
  if (!response.ok) {
    let message = bodyText;
    try { message = JSON.parse(bodyText).error || bodyText; } catch { /* JSON이 아닌 원본 오류도 그대로 표시한다. */ }
    throw new Error(message || `HTTP ${response.status}`);
  }
  return JSON.parse(bodyText);
}

async function runGoogleAction(button, action) {
  button.disabled = true;
  const msg = $("google-msg");
  msg.textContent = "처리 중…";
  msg.className = "";
  try {
    msg.textContent = await action();
    msg.className = "ok";
    button.blur();
    await loadGooglePhotos(true);
  } catch (e) {
    msg.textContent = e.message;
    msg.className = "error";
  } finally { button.disabled = false; }
}

function googlePreparedMessage(result) {
  return `${result.enqueued}개 준비 · 기존 등록 ${result.existing}개 · 기존 파일명 제외 ${result.excluded}개 · 대상 아님 ${result.ineligible}개. 게시 사용이 꺼져 있으면 대기합니다.`;
}

async function loadGooglePhotos(forceRender = false) {
  if (forceRender) googleForceRender = true;
  if (googleBusy) return;
  clearTimeout(googleTimer);
  if (!settingsVisible()) return;
  googleBusy = true;
  try {
    const s = await (await api("/api/v1/admin/google-photos")).json();
    $("google-status").textContent = s.enabled ? "게시 사용 중" : "게시 꺼짐 · 준비된 작업은 대기합니다";
    $("google-status").textContent += s.credentialsConfigured ? " · 인증 파일 설정됨" : " · 인증 파일 미설정";
    $("google-counts").textContent = Object.entries(s.counts).map(([status, n]) => `${GOOGLE_STATUSES[status]} ${n}개`).join(" · ") || "등록된 게시 작업이 없습니다";
    $("google-filename-status").textContent = `기존 Google 포토 파일명 ${s.filenameExclusions.count}개 등록 · 같은 파일명은 게시에서 제외합니다.`;
    const album = s.album;
    $("google-album-status").textContent = album ? `${album.title} · ${({ READY: "준비됨", UNKNOWN: "생성 결과 확인 필요", FAILED: "준비 실패" })[album.status]}${album.lastError ? ` · ${album.lastError}` : ""}` : "첫 게시 또는 앨범 모으기 실행 시 전용 앨범을 준비합니다.";
    $("google-album-link").hidden = !album?.productUrl;
    if (album?.productUrl) $("google-album-link").href = album.productUrl;
    $("google-album-resolution").hidden = album?.status !== "UNKNOWN";
    const snapshot = JSON.stringify(s.items);
    if (snapshot !== googleItemsSnapshot && (googleForceRender || !$("google-publications").querySelector(".google-resolution[open]"))) {
      renderGooglePublications(s.items);
      googleItemsSnapshot = snapshot;
      googleForceRender = false;
    }
  } catch (e) {
    $("google-status").textContent = `게시 상태 확인 실패: ${e.message}`;
  } finally {
    googleBusy = false;
    if (settingsVisible()) googleTimer = setTimeout(loadGooglePhotos, 5000);
  }
}

function renderGooglePublications(items) {
  const list = $("google-publications");
  const historyOpen = list.querySelector(".google-history")?.open || false;
  list.replaceChildren();
  if (!items.length) { list.textContent = "사진을 선택하거나 최근 5장을 준비하세요."; return; }
  function text(parent, tag, value, className) {
    const node = document.createElement(tag);
    node.textContent = value;
    if (className) node.className = className;
    parent.append(node);
    return node;
  }
  function link(parent, label, href) {
    const node = text(parent, "a", label);
    node.href = href; node.target = "_blank"; node.rel = "noopener";
  }
  function button(parent, label, action) {
    const node = text(parent, "button", label);
    node.type = "button";
    node.addEventListener("click", () => runGoogleAction(node, action));
    return node;
  }
  const finished = items.filter(item => ["COMPLETED", "CANCELLED"].includes(item.status));
  if (finished.length === items.length) text(list, "p", "진행 중이거나 확인이 필요한 게시 작업이 없습니다.", "hint");
  const history = finished.length ? document.createElement("details") : null;
  if (history) {
    history.className = "google-history";
    history.open = historyOpen;
    text(history, "summary", `완료·취소 이력 (${finished.length}개)`);
    text(history, "p", "같은 사진·동영상의 중복 게시를 막기 위해 완료 기록을 보관합니다. Google Photos에서 게시한 항목을 지워도 다시 자동 게시하지 않습니다.", "hint");
  }
  for (const item of items) {
    const row = text(["COMPLETED", "CANCELLED"].includes(item.status) ? history : list, "article", "", "google-publication");
    text(row, "strong", `${item.originalFilename} · #${item.assetId}`);
    text(row, "p", `${GOOGLE_STATUSES[item.status]} · 시도 ${item.attempts}회`);
    if (item.metadata) {
      const m = item.metadata;
      text(row, "p", `촬영일 ${m.captureTime || "없음"} ${m.offset || ""} · GPS ${m.latitude === null ? "없음" : `${m.latitude}, ${m.longitude}`}`, "hint");
      if (m.warnings.length) text(row, "p", m.warnings.join(" · "), "hint");
    }
    if (item.lastError) text(row, "pre", item.lastError, "google-error");
    if (item.status === "PENDING" && item.nextAttemptAt > Date.now()) text(row, "p", `다음 시도 ${new Date(item.nextAttemptAt).toLocaleString()}`, "hint");
    if (item.mediaItemId) text(row, "p", `Google 항목 ID: ${item.mediaItemId}`, "hint");
    if (item.uploadedAt) text(row, "p", `게시 완료 ${new Date(item.uploadedAt).toLocaleString()}`, "hint");
    const actions = text(row, "div", "", "settings-actions");
    link(actions, "JPEG 미리보기", `/api/v1/admin/google-photos/${item.assetId}/preview`);
    if (item.productUrl) link(actions, "Google Photos에서 확인", item.productUrl);
    if (["FAILED", "AUTH_REQUIRED"].includes(item.status)) button(actions, "재시도", async () => {
      await googleAction(`/${item.assetId}/retry`); return "다시 대기 상태로 등록했습니다.";
    });
    if (["PENDING", "PREPARING_METADATA", "UPLOADING", "READY_TO_CREATE", "FAILED", "AUTH_REQUIRED"].includes(item.status)) button(actions, "게시 취소", async () => {
      await googleAction(`/${item.assetId}/cancel`); return "게시 작업을 취소했습니다.";
    });
    if (item.status === "UNKNOWN") {
      const detail = text(row, "details", "", "google-resolution");
      text(detail, "summary", "Google Photos 결과 확인 후 처리");
      text(detail, "p", "Google Photos에서 해당 사진·동영상을 확인하세요. 기존 항목 ID를 연결하거나, 항목이 생성되지 않았음을 확인한 뒤 재시도할 수 있습니다.", "hint");
      const idField = text(detail, "div", "", "field");
      const idLabel = text(idField, "label", "기존 Google 항목 ID");
      const idInput = text(idField, "input", "");
      idInput.id = `google-media-id-${item.assetId}`; idLabel.htmlFor = idInput.id;
      const urlField = text(detail, "div", "", "field");
      const urlLabel = text(urlField, "label", "Google Photos 항목 주소 (선택)");
      const urlInput = text(urlField, "input", "");
      urlInput.id = `google-media-url-${item.assetId}`; urlLabel.htmlFor = urlInput.id;
      for (const input of [idInput, urlInput]) input.addEventListener("keydown", (e) => { if (e.key === "Enter") e.preventDefault(); });
      button(detail, "기존 항목 연결", async () => {
        if (!idInput.value.trim()) throw new Error("기존 Google 항목 ID를 입력하세요.");
        await googleAction(`/${item.assetId}/resolve`, { mediaItemId: idInput.value.trim(), productUrl: urlInput.value.trim() || null });
        return "기존 항목을 연결하고 완료 이력을 보관했습니다.";
      });
      const checkField = text(detail, "div", "", "field checkbox-field");
      const checkLabel = text(checkField, "label", "");
      const check = text(checkLabel, "input", ""); check.type = "checkbox";
      checkLabel.append(document.createTextNode("Google Photos에서 항목이 생성되지 않았음을 확인했습니다"));
      const retry = button(detail, "미생성 확인 후 재시도", async () => {
        await googleAction(`/${item.assetId}/resolve`, { confirmedNotCreated: check.checked });
        return "미생성을 확인하고 다시 대기 상태로 등록했습니다.";
      });
      retry.disabled = true;
      check.addEventListener("change", () => { retry.disabled = !check.checked; });
    }
  }
  if (history) list.append(history);
  text(list, "p", "최근 변경된 게시 작업을 최대 100개 표시합니다.", "hint");
}

$("google-refresh").addEventListener("click", () => loadGooglePhotos(true));
$("google-filename-file").addEventListener("change", async (e) => {
  const file = e.currentTarget.files[0];
  if (file) $("google-existing-filenames").value = await file.text();
});
$("google-filenames-add").addEventListener("click", (e) => runGoogleAction(e.currentTarget, async () => {
  const filenames = $("google-existing-filenames").value.split(/\r?\n/).map(name => name.trim()).filter(Boolean);
  const result = await googleAction("/filenames", { filenames });
  $("google-existing-filenames").value = "";
  $("google-filename-file").value = "";
  return `기존 파일명 ${result.added}개 추가 · 총 ${result.total}개 · 같은 이름의 게시 작업 ${result.cancelled}개 취소.`;
}));
$("google-filenames-takeout").addEventListener("click", (e) => runGoogleAction(e.currentTarget, async () => {
  const result = await googleAction("/filenames/takeout", { directory: $("google-takeout-directory").value.trim() });
  return `Takeout 파일명 ${result.added}개 추가 · 총 ${result.total}개 · 같은 이름의 게시 작업 ${result.cancelled}개 취소.`;
}));
$("google-filenames-clear").addEventListener("click", (e) => runGoogleAction(e.currentTarget, async () => {
  const result = await googleAction("/filenames/clear");
  return `기존 파일명 ${result.removed}개를 목록에서 제거했습니다. 취소된 작업은 선택하여 다시 게시 준비할 수 있습니다.`;
}));
$("google-organize").addEventListener("click", (e) => runGoogleAction(e.currentTarget, async () => {
  const result = await googleAction("/album/organize");
  const message = `앨범 연결 ${result.included}장${result.failedAssetIds.length ? ` · 연결 실패 자산 #${result.failedAssetIds.join(", #")}` : ""}${result.stoppedCode ? ` · 중단 ${result.stoppedError || result.stoppedCode}` : ""}. 사진을 새로 업로드하지 않았습니다.`;
  if (result.failedAssetIds.length || result.stoppedCode) throw new Error(message);
  return message;
}));
$("google-album-connect").addEventListener("click", (e) => runGoogleAction(e.currentTarget, async () => {
  const albumId = $("google-existing-album").value.trim();
  if (!albumId) throw new Error("이 앱이 만든 기존 앨범 ID를 입력하세요.");
  await googleAction("/album/resolve", { albumId, productUrl: $("google-existing-album-url").value.trim() || null });
  return "기존 앨범을 연결했습니다. 게시 실패 항목은 확인 후 재시도하세요.";
}));
$("google-album-not-created").addEventListener("change", (e) => { $("google-album-reset").disabled = !e.currentTarget.checked; });
$("google-album-reset").addEventListener("click", (e) => runGoogleAction(e.currentTarget, async () => {
  await googleAction("/album/resolve", { confirmedNotCreated: $("google-album-not-created").checked });
  $("google-album-not-created").checked = false;
  $("google-album-reset").disabled = true;
  return "앨범 모으기 또는 다음 게시 시 전용 앨범을 다시 준비합니다.";
}));
for (const id of ["google-existing-album", "google-existing-album-url"]) $(id).addEventListener("keydown", (e) => { if (e.key === "Enter") e.preventDefault(); });
$("google-prepare-five").addEventListener("click", (e) => runGoogleAction(e.currentTarget, async () =>
  googlePreparedMessage(await googleAction("/recent", { limit: 5 }))));
$("google-prepare-all").addEventListener("click", (e) => runGoogleAction(e.currentTarget, async () => {
  const result = await googleAction("/all");
  const message = result.enqueued
    ? `${result.enqueued}개를 일괄 게시 대기열에 등록했습니다. 게시 사용이 꺼져 있으면 대기합니다.`
    : "일괄 게시할 새 사진·동영상이 없습니다. 기존 게시 이력은 유지합니다.";
  return `${message} 기존 파일명 제외 ${result.excluded}개.`;
}));
$("select-publish-btn").addEventListener("click", async (e) => {
  const button = e.currentTarget;
  button.disabled = true;
  try {
    const result = await googleAction("/enqueue", { assetIds: Array.from(state.selectedIds) });
    switchView("settings");
    document.querySelector('[data-card="google-photos"]').classList.remove("collapsed");
    $("google-msg").textContent = googlePreparedMessage(result);
    $("google-msg").className = "ok";
  } catch (e) { alert(`게시 준비 실패: ${e.message}`); }
  finally { updateSelectBar(); }
});

async function loadSettings() {
  const msg = $("settings-msg");
  msg.textContent = "";
  msg.className = "";
  loadServerInfo();
  loadMaintenance();
  loadSearchService();
  loadSearchModels();
  loadGooglePhotos();
  try {
    const s = await (await api("/api/v1/admin/settings")).json();
    loadedApiKey = s.apiKey;
    $("set-storage-root").value = s.storageRoot;
    $("set-original-storage-root").value = s.originalStorageRoot || "";
    $("set-db-path").value = s.dbPath || "";
    $("set-thumbs-path").value = s.thumbsPath || "";
    $("set-api-key").value = s.apiKey;
    $("set-ffmpeg-path").value = s.ffmpegPath;
    $("set-trash-days").value = s.trashRetentionDays;
    $("set-caption-enabled").checked = s.captionEnabled;
    $("set-search-enabled").checked = s.searchEnabled === true;
    $("set-caption-provider").value = s.captionProvider || "LOCAL";
    $("set-gemini-model").value = s.geminiModel || "gemini-2.5-flash";
    $("set-gemini-key-file").value = s.geminiApiKeyFile || "";
    $("set-face-enabled").checked = s.face.enabled;
    $("set-buffer-free").value = s.uploadBuffer.minFreeGiB;
    $("set-buffer-percent").value = s.uploadBuffer.minFreePercent;
    $("set-buffer-max").value = s.uploadBuffer.maxIncomingGiB;
    $("set-buffer-margin").value = s.uploadBuffer.resumeMarginGiB;
    loadBufferStatus();
    $("set-face-model-dir").value = s.face.modelDir;
    loadFaceStatus();
    $("set-caption-url").value = s.captionBaseUrl;
    $("set-caption-model").value = s.captionModel;
    $("set-caption-timeout").value = s.captionTimeoutSeconds;
    $("set-google-enabled").checked = s.googlePhotos.enabled;
    $("set-google-client-file").value = s.googlePhotos.clientFile;
    $("set-google-token-file").value = s.googlePhotos.tokenFile;
    $("set-google-auto").checked = s.googlePhotos.autoPublishNew;
    $("set-google-videos").checked = s.googlePhotos.includeVideos;
    $("set-google-attempts").value = s.googlePhotos.maxAttempts;
    updateCaptionProviderFields();
  } catch (e) {
    msg.textContent = "설정을 불러오지 못했습니다";
    msg.className = "error";
  }
  pollThumbsMigration();
}

// ── 썸네일 폴더 이전 진행 표시 ──
let searchServiceTimer = null;
let searchServiceBusy = false;
let searchServiceRequest = 0;

async function loadSearchService(action) {
  if (searchServiceBusy) return;
  clearTimeout(searchServiceTimer);
  if (!settingsVisible()) return;
  searchServiceBusy = true;
  const request = ++searchServiceRequest;
  $("search-service-start").disabled = true;
  $("search-service-stop").disabled = true;
  $("search-service-refresh").disabled = true;
  try {
    const response = await fetch(`/api/v1/admin/search-service${action ? '/' + action : ''}`, {
      credentials: "same-origin", method: action ? "POST" : "GET",
      headers: action ? { "X-HomePhoto-Action": "search-service" } : {},
    });
    if (response.status === 401) { showLogin(); throw new Error("다시 로그인해 주세요."); }
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || "검색 서비스 요청에 실패했어요.");
    if (request !== searchServiceRequest) return;
    $("search-service-status").textContent = result.message;
    $("search-service-start").disabled = !result.canStart;
    $("search-service-stop").disabled = !result.canStop;
    const counts = [];
    if (result.indexedPhotos != null) counts.push(`사진 ${result.indexedPhotos.toLocaleString()}장`);
    if (result.indexedFaces != null) counts.push(`얼굴 ${result.indexedFaces.toLocaleString()}개`);
    if (result.processed != null) counts.push(`이번 순회 ${result.processed.toLocaleString()}개 확인`);
    if (result.failed) counts.push(`실패 ${result.failed.toLocaleString()}개`);
    $("search-service-counts").textContent = counts.join(' · ');
    $("search-service-error").textContent = result.lastError || "";
  } catch (e) {
    $("search-service-status").textContent = e.message;
    $("search-service-counts").textContent = "";
    $("search-service-error").textContent = "";
  } finally {
    searchServiceBusy = false;
    $("search-service-refresh").disabled = false;
    if (settingsVisible()) searchServiceTimer = setTimeout(() => loadSearchService(), 5000);
  }
}
let searchModelsBusy = false, searchModelsTimer = null;
async function loadSearchModels(id) {
  clearTimeout(searchModelsTimer);
  if (!settingsVisible() || searchModelsBusy) return;
  searchModelsBusy = true;
  const container = $("search-models");
  if (id) container.querySelectorAll("button").forEach(button => { button.disabled = true; });
  try {
    const response = await fetch(`/api/v1/admin/search-models${id ? '/' + id + '/download' : ''}`, {
      credentials: "same-origin", method: id ? "POST" : "GET",
      headers: id ? { "X-HomePhoto-Action": "search-model" } : {},
    });
    if (response.status === 401) { showLogin(); throw new Error("다시 로그인해 주세요."); }
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || result.message || "모델 준비 요청에 실패했어요.");
    if (result.some(model => model.busy) && settingsVisible()) searchModelsTimer = setTimeout(loadSearchModels, 5000);
    container.replaceChildren();
    for (const model of result) {
      const row = document.createElement("div");
      row.className = "search-model";
      const title = document.createElement("p");
      title.textContent = model.name;
      const path = document.createElement("p");
      path.className = "hint";
      path.style.overflowWrap = "anywhere";
      path.textContent = `서버 폴더: ${model.directory}`;
      const files = document.createElement("p");
      files.className = "hint";
      files.textContent = `필요 파일: ${model.files.join(', ')}${model.missing.length ? ' · 누락: ' + model.missing.join(', ') : ''}`;
      const status = document.createElement("p");
      status.className = "hint";
      status.textContent = model.message + (model.downloadedBytes ? ` · ${(model.downloadedBytes / 1048576).toFixed(1)}MiB` : "");
      const button = document.createElement("button");
      button.type = "button";
      button.className = "settings-button";
      button.textContent = model.state === "ready" ? "모델 다시 확인" : "모델 확인·다운로드";
      button.disabled = model.busy;
      button.addEventListener("click", () => loadSearchModels(model.id));
      row.append(title, path, files, status, button);
      container.append(row);
    }
  } catch (e) {
    if (settingsVisible()) searchModelsTimer = setTimeout(loadSearchModels, 15000);
    let error = container.querySelector("[data-model-error]");
    if (!error) { error = document.createElement("p"); error.dataset.modelError = "true"; container.append(error); }
    error.textContent = e.message;
  } finally { searchModelsBusy = false; }
}
$("search-service-start").addEventListener("click", () => loadSearchService("start"));
$("search-service-stop").addEventListener("click", () => loadSearchService("stop"));
$("search-service-refresh").addEventListener("click", () => { loadSearchService(); loadSearchModels(); });

// 설정 화면이 열려 있고 이전이 진행 중인 동안만 3초마다 묻는다.
let thumbsMigrationTimer = null;

async function pollThumbsMigration() {
  clearTimeout(thumbsMigrationTimer);
  const line = $("thumbs-migration");
  if (!settingsVisible()) { line.classList.add("hidden"); return; }
  let st;
  try {
    st = await (await api("/api/v1/admin/settings/thumbs-migration")).json();
  } catch (_) {
    line.classList.add("hidden");
    return;
  }
  if (st.running) {
    const progress = st.total >= 0 ? `${st.moved.toLocaleString()} / ${st.total.toLocaleString()}개` : "파일 수 세는 중";
    line.textContent = `썸네일 옮기는 중… ${progress}`
      + (st.failed ? ` (${st.failed}개 실패)` : "")
      + ` — 이전 폴더: ${st.sources.join(", ")}`;
    line.className = "hint migration-status";
    thumbsMigrationTimer = setTimeout(pollThumbsMigration, 3000);
  } else if (st.sources.length > 0) {
    // 끝났는데 남은 게 있다 = 일부 실패. 다음 시작 때 다시 시도한다
    line.textContent = `이전 폴더에 옮기지 못한 썸네일이 남아 있습니다 (${st.sources.join(", ")}) — 다음 시작 때 다시 시도합니다`;
    line.className = "hint migration-status";
  } else if (st.moved > 0 || st.failed > 0) {
    line.textContent = `썸네일 이동 완료 — ${st.moved.toLocaleString()}개` + (st.failed ? `, ${st.failed}개 실패` : "");
    line.className = "hint migration-status done";
  } else {
    line.classList.add("hidden");
  }
}

$("settings-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  // 첫 오류만 안내해야 여러 분류의 오류가 서로 화면을 전환하지 않는다.
  const invalid = [...e.currentTarget.elements].find((input) => input.willValidate && !input.validity.valid);
  if (invalid) {
    invalid.reportValidity();
    return;
  }
  const msg = $("settings-msg");
  const body = {
    storageRoot: $("set-storage-root").value.trim(),
    originalStorageRoot: $("set-original-storage-root").value.trim(),
    dbPath: $("set-db-path").value.trim(),
    thumbsPath: $("set-thumbs-path").value.trim(),
    apiKey: $("set-api-key").value.trim(),
    ffmpegPath: $("set-ffmpeg-path").value.trim(),
    trashRetentionDays: Number($("set-trash-days").value),
    captionEnabled: $("set-caption-enabled").checked,
    searchEnabled: $("set-search-enabled").checked,
    captionProvider: $("set-caption-provider").value,
    geminiModel: $("set-gemini-model").value.trim(),
    geminiApiKeyFile: $("set-gemini-key-file").value.trim(),
    face: { enabled: $("set-face-enabled").checked, modelDir: $("set-face-model-dir").value.trim() },
    uploadBuffer: { minFreeGiB: Number($("set-buffer-free").value), minFreePercent: Number($("set-buffer-percent").value),
      maxIncomingGiB: Number($("set-buffer-max").value), resumeMarginGiB: Number($("set-buffer-margin").value) },
    captionBaseUrl: $("set-caption-url").value.trim(),
    captionModel: $("set-caption-model").value.trim(),
    captionTimeoutSeconds: Number($("set-caption-timeout").value),
    googlePhotos: {
      enabled: $("set-google-enabled").checked,
      clientFile: $("set-google-client-file").value.trim(),
      tokenFile: $("set-google-token-file").value.trim(),
      autoPublishNew: $("set-google-auto").checked,
      includeVideos: $("set-google-videos").checked,
      maxAttempts: Number($("set-google-attempts").value),
    },
  };
  msg.textContent = "저장 중…";
  msg.className = "";
  try {
    const response = await fetch("/api/v1/admin/settings", {
      method: "PUT",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!response.ok) {
      // 400이면 서버 검증 메시지를 그대로 보여준다
      let detail = `HTTP ${response.status}`;
      try { detail = (await response.json()).error || detail; } catch (_) {}
      msg.textContent = detail;
      msg.className = "error";
      return;
    }
    const result = await response.json();
    const notes = [];
    if (result.restartRequired.length > 0) {
      const names = { storageRoot: "로컬 데이터 경로", originalStorageRoot: "원본 저장소 경로", dbPath: "DB 파일 위치" };
      notes.push(`${result.restartRequired.map((k) => names[k] || k).join("·")} 변경은 서버 재시작 후 적용됩니다`);
    }
    if (loadedApiKey !== null && body.apiKey !== loadedApiKey) {
      notes.push("API 키가 변경되어 잠시 후 다시 로그인해야 합니다");
      loadedApiKey = body.apiKey;
    }
    msg.textContent = "저장됐습니다" + (notes.length ? ` — ${notes.join(", ")}` : "");
    msg.className = "ok";
    loadSearchService();
    loadGooglePhotos();
    setTimeout(pollThumbsMigration, 500); // 썸네일 폴더를 바꿨으면 이동 진행이 바로 보이게
  } catch (e) {
    // API 키를 바꿨으면 이 시점부터 쿠키가 무효 → 로그인 화면으로
    msg.textContent = "저장 요청 실패 — API 키를 변경했다면 새 키로 다시 로그인하세요";
    msg.className = "error";
  }
});

// ── 대용량 로컬 임포트 ────────────────────────────────
let maintenanceTimer = null;
let maintenanceInstance = null;
let maintenanceAction = null;
let maintenanceDeadline = 0;

async function maintenanceRequest(path, body) {
  const response = await fetch(`/api/v1/admin/maintenance/${path}`, {
    credentials: "same-origin",
    method: "POST", headers: { "Content-Type": "application/json", "X-HomePhoto-Action": "maintenance" },
    body: JSON.stringify(body || {}),
  });
  if (response.status === 401) showLogin();
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || `HTTP ${response.status}`);
  return result;
}

async function loadMaintenance() {
  clearTimeout(maintenanceTimer);
  if (!settingsVisible()) return;
  try {
    const s = await (await api("/api/v1/admin/maintenance/status")).json();
    if (maintenanceAction && s.instanceId !== maintenanceInstance) { location.reload(); return; }
    if (maintenanceAction && Date.now() > maintenanceDeadline) {
      $("maintenance-status").textContent = "서버 종료·재시작이 아직 완료되지 않았습니다. 서버 로그를 확인해 주세요.";
      maintenanceAction = null;
      return;
    }
    maintenanceInstance = s.instanceId;
    const busy = ["DRAINING", "STOPPING"].includes(s.phase);
    $("settings-restart").disabled = busy || !s.canRestart;
    $("settings-shutdown").disabled = busy;
    $("release-apply").disabled = busy || !s.canUpdate || s.update.phase !== "READY";
    $("release-check").disabled = busy || s.update.phase === "DOWNLOADING";
    $("maintenance-status").textContent = busy
      ? `${s.message} · 처리 중 ${s.active}개`
      : (s.phase === "FAILED" ? s.message : [s.update.tag, s.update.message, s.restartReason].filter(Boolean).join(" · ") || "업데이트 확인 버튼으로 새 릴리즈를 확인할 수 있습니다.");
    if (s.phase === "FAILED") maintenanceAction = null;
    if (busy || s.update.phase === "DOWNLOADING" || maintenanceAction) maintenanceTimer = setTimeout(loadMaintenance, 2000);
  } catch (e) {
    if (maintenanceAction) {
      if (Date.now() > maintenanceDeadline) {
        $("maintenance-status").textContent = maintenanceAction === "shutdown"
          ? "서버 응답이 끊겼습니다. 종료 결과는 서버 로그에서 확인할 수 있습니다. 다시 사용하려면 서버 PC에서 실행해 주세요."
          : "서버 재접속 대기 시간이 지났습니다. 서버 로그와 updates 폴더의 helper.log/result.json을 확인해 주세요.";
        maintenanceAction = null;
      } else {
        $("maintenance-status").textContent = maintenanceAction === "shutdown" ? "서버 종료 후 연결이 끊기는 중입니다…" : "새 서버가 시작되기를 기다립니다…";
        maintenanceTimer = setTimeout(loadMaintenance, 2000);
      }
    } else $("maintenance-status").textContent = `서버 관리 상태 확인 실패: ${e.message}`;
  }
}

async function runMaintenance(action) {
  const prompts = {
    shutdown: "진행 중인 작업을 마친 뒤 서버 프로그램을 종료할까요? 다시 시작하려면 서버 PC에서 실행해야 합니다.",
    restart: "진행 중인 작업을 마친 뒤 현재 JAR로 서버를 재시작할까요?",
    update: "검증한 업데이트를 적용할까요? DB와 설정을 백업하고 진행 중인 작업을 마친 뒤 서버를 재시작합니다.",
  };
  if (!confirm(prompts[action])) return;
  try {
    const s = await maintenanceRequest(action);
    maintenanceInstance = s.instanceId;
    maintenanceAction = action;
    maintenanceDeadline = Date.now() + (action === "shutdown" ? 150000 : 300000);
    loadMaintenance();
  } catch (e) { $("maintenance-status").textContent = `요청 실패: ${e.message}`; }
}
$("settings-shutdown").addEventListener("click", () => runMaintenance("shutdown"));
$("settings-restart").addEventListener("click", () => runMaintenance("restart"));
$("release-apply").addEventListener("click", () => runMaintenance("update"));
$("release-check").addEventListener("click", async () => {
  const list = $("release-list");
  list.replaceChildren();
  $("release-check").disabled = true;
  try {
    const releases = await (await api("/api/v1/admin/maintenance/releases?includePrerelease=true")).json();
    if (!releases.length) {
      const empty = document.createElement("p"); empty.className = "hint";
      empty.textContent = "공개된 릴리즈가 없습니다."; list.append(empty); return;
    }
    if (!releases.some((r) => r.newer)) {
      const note = document.createElement("p"); note.textContent = "현재 실행 버전보다 새로운 릴리즈가 없습니다."; list.append(note);
    }
    const table = document.createElement("table"); table.className = "release-table";
    const caption = document.createElement("caption"); caption.textContent = `공개 릴리즈 ${releases.length}개 · RC 포함`;
    const head = document.createElement("thead");
    const headings = document.createElement("tr");
    for (const label of ["버전", "구분", "게시일", "업데이트", "릴리즈 내용"]) {
      const cell = document.createElement("th"); cell.scope = "col"; cell.textContent = label; headings.append(cell);
    }
    head.append(headings);
    const body = document.createElement("tbody");
    table.append(caption, head, body);
    for (const release of releases) {
      const row = document.createElement("tr");
      const version = document.createElement("td");
      const link = document.createElement("a"); link.href = release.url; link.target = "_blank"; link.rel = "noopener noreferrer";
      link.textContent = release.tag; version.append(link);
      const type = document.createElement("td");
      const badge = document.createElement("span"); badge.className = release.prerelease ? "release-kind preview" : "release-kind";
      badge.textContent = /(?:[-.])rc\d*/i.test(release.tag) ? "RC" : release.prerelease ? "사전 릴리즈" : "정식"; type.append(badge);
      const published = document.createElement("td");
      published.textContent = release.publishedAt ? new Date(release.publishedAt).toLocaleDateString("ko-KR") : "—";
      const action = document.createElement("td");
      if (release.newer) {
        const button = document.createElement("button"); button.type = "button";
        button.className = "settings-button";
        button.textContent = release.verifiable ? "다운로드·검증" : "자동 설치용 파일/체크섬 없음";
        button.disabled = !release.verifiable;
        button.addEventListener("click", async () => {
          button.disabled = true;
          try { await maintenanceRequest("prepare", { tag: release.tag }); loadMaintenance(); }
          catch (e) { $("maintenance-status").textContent = e.message; button.disabled = false; }
        });
        action.append(button);
      } else {
        action.textContent = release.tag.replace(/^v/, "") === $("set-server-version").textContent.trim().replace(/^v/, "")
          ? "현재 실행 버전" : "자동 업데이트 대상 아님";
      }
      const noteCell = document.createElement("td");
      if (release.notes) {
        const details = document.createElement("details");
        const summary = document.createElement("summary"); summary.textContent = "내용 보기";
        const notes = document.createElement("p"); notes.className = "release-notes"; notes.textContent = release.notes;
        details.append(summary, notes); noteCell.append(details);
      } else { noteCell.textContent = "—"; }
      row.append(version, type, published, action, noteCell); body.append(row);
    }
    list.append(table);
  } catch (e) { $("maintenance-status").textContent = `릴리즈 조회 실패: ${e.message}`; }
  finally { $("release-check").disabled = false; }
});

// 서버가 자기 디스크의 폴더를 통째로 훑어 들여온다. 몇 시간이 걸릴 수 있으므로
// 상태는 서버가 갖고 있고 화면은 폴링만 한다 — 새로고침하거나 창을 닫아도 계속 돈다.

let importPollTimer = null;
let importWasRunning = false; // 실행 → 종료로 넘어가는 순간에만 목록을 새로고침하기 위한 표시

const IMPORT_PHASE_LABEL = {
  SCANNING: "폴더를 훑는 중",
  IMPORTING: "가져오는 중",
  DONE: "완료",
  CANCELLED: "중지됨",
  ERROR: "오류",
};

// 라이트박스의 formatBytes/formatDuration과 이름이 겹치지 않게 따로 둔다
// (저쪽은 "1.5 GB" · 동영상 길이 "3:07" 포맷이라 용도가 다르다)
function formatImportBytes(bytes) {
  if (!bytes) return "0KB";
  const units = [[1024 ** 4, "TB", 2], [1024 ** 3, "GB", 1], [1024 ** 2, "MB", 0]];
  for (const [size, unit, digits] of units) {
    if (bytes >= size) return `${(bytes / size).toFixed(digits)}${unit}`;
  }
  return `${Math.round(bytes / 1024)}KB`;
}

function formatElapsed(ms) {
  const total = Math.round(ms / 1000);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return `${h}시간 ${m}분`;
  if (m > 0) return `${m}분 ${s}초`;
  return `${s}초`;
}

function renderImportStatus(st) {
  const progress = $("imp-progress");
  const running = st.running;
  const finished = st.phase === "DONE" || st.phase === "CANCELLED" || st.phase === "ERROR";

  $("imp-start").disabled = running;
  $("imp-scan").disabled = running;
  $("imp-stop").classList.toggle("hidden", !running);
  $("imp-path").disabled = running;

  if (!running && !finished) {
    progress.classList.add("hidden");
    return;
  }
  progress.classList.remove("hidden");

  const scanning = st.phase === "SCANNING";
  // 미리 확인은 세기만 하고 끝난다 — 0/1500 (0%) 같은 진행률을 보여 주면 오해를 부른다
  const countOnly = scanning || st.mode === "SCAN";
  const percent = st.total > 0 ? Math.round((st.processed / st.total) * 100) : 0;

  // 스캔 중엔 전체 개수를 모른다 → 퍼센트 대신 훑는 애니메이션
  const fill = $("imp-bar-fill");
  fill.classList.toggle("indeterminate", scanning);
  fill.style.width = scanning ? "" : `${percent}%`;
  $("imp-bar").classList.toggle("hidden", countOnly && !scanning);

  const parts = [];
  parts.push(`<b>${IMPORT_PHASE_LABEL[st.phase] || st.phase}</b>`);
  if (countOnly) {
    parts.push(`${(scanning ? st.scannedFiles : st.total).toLocaleString()}개`);
    if (st.totalBytes > 0) parts.push(formatImportBytes(st.totalBytes));
    if (!scanning && st.freeBytes > 0) parts.push(`저장소 여유 ${formatImportBytes(st.freeBytes)}`);
  } else {
    parts.push(`${st.processed.toLocaleString()} / ${st.total.toLocaleString()}장 (${percent}%)`);
    if (st.totalBytes > 0) parts.push(`${formatImportBytes(st.processedBytes)} / ${formatImportBytes(st.totalBytes)}`);
    if (st.imported > 0) parts.push(`신규 <b>${st.imported.toLocaleString()}</b>`);
    if (st.duplicates > 0) parts.push(`중복 ${st.duplicates.toLocaleString()}`);
    if (st.failed > 0) parts.push(`실패 ${st.failed.toLocaleString()}`);
  }
  if (st.elapsedMs >= 1000) parts.push(`경과 ${formatElapsed(st.elapsedMs)}`);
  // 속도를 같이 보여준다 — 남은 시간이 길게 나올 때 디스크가 느린 건지 판단할 근거가 된다
  if (st.bytesPerSec > 0) parts.push(`${formatImportBytes(st.bytesPerSec)}/s`);
  if (st.etaMs != null) parts.push(`남은 시간 약 ${formatElapsed(st.etaMs)}`);
  // flex 컨테이너라 각 항목을 span으로 감싸야 gap이 항목 사이에만 들어간다
  $("imp-stats").innerHTML = parts.map((p) => `<span>${p}</span>`).join("");

  $("imp-current").textContent = st.currentFile ? `처리 중: ${st.currentFile}` : "";

  const msg = $("imp-msg");
  if (st.message) {
    msg.textContent = st.message;
    msg.className = st.phase === "ERROR" ? "error" : st.phase === "CANCELLED" ? "warn" : "ok";
  } else if (running) {
    msg.textContent = "";
    msg.className = "";
  }
  if (st.lastError) $("imp-current").textContent = `마지막 오류: ${st.lastError}`;
}

let importStatusBusy = false;
async function pollImportStatus() {
  if (importStatusBusy || !settingsVisible()) return;
  importStatusBusy = true;
  let st;
  try {
    st = await (await api("/api/v1/admin/import/status")).json();
  } catch (e) {
    return; // 재시작 중 등 — 다음 폴링에서 회복
  } finally { importStatusBusy = false; }
  if (!settingsVisible()) return;
  renderImportStatus(st);
  if (st.running) {
    importWasRunning = true;
    return;
  }
  // 끝났으면 폴링을 멈춘다. 마지막 상태(완료 메시지)는 화면에 그대로 남는다.
  stopImportPolling();
  if (importWasRunning) {
    importWasRunning = false;
    if (st.imported > 0) refreshAfterImport();
  }
}

function startImportPolling() {
  if (!settingsVisible() || importPollTimer !== null) return;
  pollImportStatus();
  importPollTimer = setInterval(pollImportStatus, 1500);
}

function stopImportPolling() {
  if (importPollTimer === null) return;
  clearInterval(importPollTimer);
  importPollTimer = null;
}

/** 임포트로 사진이 늘었으면 스크럽바 연도 목록과 기기 이름을 다시 읽어 둔다 */
function refreshAfterImport() {
  buildScrubber();   // 연도 스크럽바 (임포트로 과거 연도가 새로 생겼을 수 있다)
  loadDevices();     // '서버 임포트' 기기가 이번에 처음 등록됐을 수 있다
}

async function requestImport(mode) {
  const sourcePath = $("imp-path").value.trim();
  const msg = $("imp-msg");
  if (!sourcePath) {
    msg.textContent = "가져올 폴더 경로를 입력하세요.";
    msg.className = "error";
    return;
  }
  if (mode === "MOVE" && !confirm(
    "이동 방식으로 가져올까요?\n\n" +
    `${sourcePath}\n\n` +
    "이 폴더의 사진·동영상이 저장소로 옮겨집니다. 원본 폴더에서는 사라집니다.\n" +
    "(이미 저장소에 있는 중복 파일은 원본 자리에 그대로 남습니다)"
  )) return;

  msg.textContent = "";
  msg.className = "";
  try {
    const response = await fetch("/api/v1/admin/import", {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sourcePath, mode }),
    });
    if (response.status === 409) {
      msg.textContent = "이미 임포트가 진행 중입니다.";
      msg.className = "warn";
      startImportPolling();
      return;
    }
    if (!response.ok) {
      // 400이면 서버 검증 메시지(경로 오류 등)를 그대로 보여준다
      let detail = `HTTP ${response.status}`;
      try { detail = (await response.json()).error || detail; } catch (_) {}
      msg.textContent = detail;
      msg.className = "error";
      return;
    }
    startImportPolling();
  } catch (e) {
    msg.textContent = "임포트 시작 요청에 실패했습니다.";
    msg.className = "error";
  }
}

$("imp-scan").addEventListener("click", () => requestImport("SCAN"));
$("imp-start").addEventListener("click", () => {
  const mode = document.querySelector('input[name="imp-mode"]:checked').value;
  requestImport(mode);
});
$("imp-stop").addEventListener("click", async () => {
  $("imp-stop").disabled = true;
  try {
    await api("/api/v1/admin/import/stop", { method: "POST" });
  } finally {
    $("imp-stop").disabled = false;
  }
});

// ── 브라우저 뒤로 가기 ────────────────────────────────
// 뒤로 가기가 페이지 이탈이 되지 않도록 가드 히스토리 항목을 하나 유지한다.
// 뒤로 가기 = 열린 레이어를 ESC처럼 한 겹 닫기 → 하위 메뉴면 상위 메뉴로 →
// 타임라인 최상위에서만 실제로 페이지를 떠난다.
function handleBack() {
  const releaseDialog = $("bulk-release-dialog");
  if (releaseDialog?.open) {
    if (!$("bulk-release-close").disabled) releaseDialog.close();
    return true;
  }
  if (!$("album-picker").classList.contains("hidden")) { closeAlbumPicker(); return true; }
  if (!$("person-picker").classList.contains("hidden")) { closePersonPicker(); return true; }
  if (state.lightboxIndex !== null) { closeLightbox(); return true; }
  if (!$("person-merge-panel").classList.contains("hidden")) { closePersonMergePanel(); return true; }
  if (dayViewerOpen || dayRequest) { closeDayViewer(); return true; }
  if (state.selecting) { cancelSelection(); return true; }
  if (state.mergeSource !== null) { cancelMerge(); return true; }
  if (state.view === "map" && state.mapBounds) { closeMapPanel(); return true; }
  if (state.view === "person") { switchView("people"); return true; }
  if (state.view === "album") { switchView("albums"); return true; }
  if (state.view === "travel" && travel.back()) return true;
  if (state.view !== "timeline") { switchView("timeline"); return true; }
  return false;
}

history.replaceState({ app: true }, "");
history.pushState({ guard: true }, "");
window.addEventListener("popstate", () => {
  if (handleBack()) {
    history.pushState({ guard: true }, ""); // 가드 복원 — 다음 뒤로 가기도 우리가 받는다
  } else {
    history.back(); // 더 닫을 게 없으면 진짜 이탈
  }
});

// ── 설정 분류 선택 ───────────────────────────────────
const SETTINGS_CATEGORY_KEY = "settingsCategory";

function selectSettingsCategory(category, remember = true) {
  const buttons = [...document.querySelectorAll("[data-settings-category]")];
  const selected = buttons.find((button) => button.dataset.settingsCategory === category) || buttons[0];
  const key = selected.dataset.settingsCategory;
  buttons.forEach((button) => button.setAttribute("aria-pressed", String(button === selected)));
  document.querySelectorAll("[data-settings-panel]").forEach((panel) => {
    panel.hidden = panel.dataset.settingsPanel !== key;
  });
  if (remember) {
    try { localStorage.setItem(SETTINGS_CATEGORY_KEY, key); } catch (_) { /* 저장이 막혀도 분류 전환은 유지 */ }
  }
}

function updateCaptionProviderFields() {
  const provider = $("set-caption-provider").value;
  document.querySelectorAll("[data-caption-provider]").forEach((group) => {
    group.hidden = group.dataset.captionProvider !== provider;
    // 보이지 않는 제공자 필드는 기존 값을 보존하되 네이티브 폼 검증에서 제외한다.
    group.querySelectorAll("input").forEach((input) => { input.disabled = group.hidden; });
  });
}

document.querySelectorAll("[data-settings-category]").forEach((button) => {
  button.addEventListener("click", () => selectSettingsCategory(button.dataset.settingsCategory));
});
let initialSettingsCategory = "storage";
try { initialSettingsCategory = localStorage.getItem(SETTINGS_CATEGORY_KEY) || initialSettingsCategory; } catch (_) {}
selectSettingsCategory(initialSettingsCategory, false);
$("set-caption-provider").addEventListener("change", updateCaptionProviderFields);
updateCaptionProviderFields();

// 다른 분류의 잘못된 값도 해당 위치를 먼저 열어 브라우저가 안내하고 포커스할 수 있게 한다.
$("settings-form").addEventListener("invalid", (event) => {
  const panel = event.target.closest("[data-settings-panel]");
  if (panel) selectSettingsCategory(panel.dataset.settingsPanel);
  for (let parent = event.target.parentElement; parent && parent !== $("settings-form"); parent = parent.parentElement) {
    if (parent.tagName === "DETAILS") parent.open = true;
    if (parent.classList.contains("set-card")) {
      parent.classList.remove("collapsed");
      parent.querySelector(".set-card-head").setAttribute("aria-expanded", "true");
    }
  }
}, true);

// ── 설정 카드 접기/펴기 ───────────────────────────────
// 접힌 카드 id를 localStorage에 남겨 다음 방문에도 유지한다.
const COLLAPSED_CARDS_KEY = "settingsCollapsedCards";

function collapsedCards() {
  try {
    return new Set(JSON.parse(localStorage.getItem(COLLAPSED_CARDS_KEY) || "[]"));
  } catch (_) {
    return new Set();
  }
}

function initSettingsCards() {
  const collapsed = collapsedCards();
  document.querySelectorAll(".set-card").forEach((card) => {
    card.classList.toggle("collapsed", collapsed.has(card.dataset.card));
    const head = card.querySelector(".set-card-head");
    const body = card.querySelector(".set-card-body");
    body.id = `settings-card-${card.dataset.card}`;
    head.setAttribute("aria-controls", body.id);
    head.setAttribute("aria-expanded", String(!card.classList.contains("collapsed")));
    head.addEventListener("click", () => {
      card.classList.toggle("collapsed");
      head.setAttribute("aria-expanded", String(!card.classList.contains("collapsed")));
      const next = collapsedCards();
      if (card.classList.contains("collapsed")) next.add(card.dataset.card);
      else next.delete(card.dataset.card);
      try { localStorage.setItem(COLLAPSED_CARDS_KEY, JSON.stringify([...next])); } catch (_) {}
    });
  });
}

initSettingsCards();

// ── 서버 경로 찾기 창 ─────────────────────────────────
// 브라우저의 파일 선택창은 절대경로를 주지 않으므로, 서버 파일 시스템을 API로 훑어 고른다.
const pathPicker = {
  targetId: null,   // 값을 채울 입력칸 id
  mode: "dir",      // dir = 폴더 선택 | file = 파일 선택
  path: null,       // 지금 보고 있는 폴더 (null = 드라이브 목록)
};

function openPathPicker(targetId, mode) {
  pathPicker.targetId = targetId;
  pathPicker.mode = mode;
  $("path-picker-title").textContent = mode === "file" ? "파일 선택" : "폴더 선택";
  $("path-picker-ok").classList.toggle("hidden", mode === "file"); // 파일 모드는 파일을 클릭해 바로 고른다
  $("path-picker").classList.remove("hidden");
  // 입력칸에 이미 경로가 있으면 거기서 시작 (파일이면 그 파일이 있는 폴더)
  const current = $(targetId).value.trim();
  const start = mode === "file" ? current.replace(/[\\/][^\\/]*$/, "") : current;
  loadPathPicker(start || null);
}

function closePathPicker() {
  $("path-picker").classList.add("hidden");
  pathPicker.targetId = null;
}

async function loadPathPicker(path) {
  const list = $("path-picker-list");
  const error = $("path-picker-error");
  error.classList.add("hidden");
  list.innerHTML = `<div class="path-empty">불러오는 중…</div>`;
  try {
    const params = new URLSearchParams();
    if (path) params.set("path", path);
    // 폴더 모드에서도 파일을 함께 받는다: 사진만 든 폴더가 "비어 있음"으로 보이면
    // 임포트 폴더를 고를 때 제대로 찾아온 게 맞는지 알 수 없다 (선택은 폴더만 가능)
    params.set("files", "true");
    const data = await (await api(`/api/v1/admin/browse?${params}`)).json();
    pathPicker.path = data.path;
    $("path-picker-current").value = data.path || "";
    $("path-picker-up").disabled = !data.path;      // 드라이브 목록에서는 더 못 올라간다
    $("path-picker-ok").disabled = !data.path;      // 드라이브 목록 상태에서는 선택할 게 없다
    if (data.error) {
      error.textContent = data.error;
      error.classList.remove("hidden");
    }
    renderPathEntries(data);
  } catch (e) {
    list.innerHTML = "";
    error.textContent = `폴더를 열지 못했습니다: ${e.message}`;
    error.classList.remove("hidden");
  }
}

function renderPathEntries(data) {
  const list = $("path-picker-list");
  list.innerHTML = "";
  if (data.entries.length === 0) {
    list.innerHTML = `<div class="path-empty">${data.error ? "" : "이 폴더는 비어 있습니다."}</div>`;
    return;
  }
  const pickFiles = pathPicker.mode === "file";
  const fragment = document.createDocumentFragment();
  for (const entry of data.entries) {
    const isFile = entry.type === "FILE";
    const row = document.createElement("div");
    // 폴더 모드의 파일은 "여기 뭐가 있는지" 보여주기만 하는 참고용 (클릭 불가)
    row.className = `path-entry${isFile ? " file" : ""}${isFile && !pickFiles ? " disabled" : ""}`;
    row.innerHTML = `${matIcon(isFile ? "image" : "folder")}<span>${entry.name}</span>`
      + (entry.size != null ? `<span class="size">${formatBytes(entry.size)}</span>` : "");
    if (!isFile || pickFiles) {
      row.addEventListener("click", () => {
        if (isFile) applyPickedPath(entry.path); // 파일 모드: 파일을 고르면 바로 확정
        else loadPathPicker(entry.path);
      });
    }
    fragment.appendChild(row);
  }
  list.appendChild(fragment);
  if (data.truncated) {
    const note = document.createElement("div");
    note.className = "path-empty";
    note.textContent = `항목이 많아 앞의 ${data.entries.length}개만 표시했습니다. 폴더 선택에는 문제가 없습니다.`;
    list.appendChild(note);
  }
}

function applyPickedPath(path) {
  const input = $(pathPicker.targetId);
  input.value = path;
  input.dispatchEvent(new Event("change", { bubbles: true }));
  closePathPicker();
}

document.querySelectorAll(".browse-btn").forEach((button) => {
  button.addEventListener("click", () => openPathPicker(button.dataset.target, button.dataset.mode));
});
$("path-picker-ok").addEventListener("click", () => {
  if (pathPicker.path) applyPickedPath(pathPicker.path);
});
$("path-picker-cancel").addEventListener("click", closePathPicker);
$("path-picker-up").addEventListener("click", () => {
  // 드라이브 루트("C:\\")의 부모는 없으므로 드라이브 목록으로 돌아간다
  const current = pathPicker.path;
  const parent = current ? current.replace(/[\\/][^\\/]+[\\/]?$/, "") : "";
  loadPathPicker(parent && parent !== current && !/^[A-Za-z]:$/.test(parent) ? parent : null);
});
$("path-picker").addEventListener("click", (e) => {
  if (e.target === $("path-picker")) closePathPicker();
});
$("path-picker-current").addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    e.preventDefault();
    loadPathPicker($("path-picker-current").value.trim() || null);
  }
});

// ── 시작 ──────────────────────────────────────────────
async function loadDevices() {
  try {
    const devices = await (await api("/api/v1/devices")).json();
    state.devices = Object.fromEntries(devices.map((d) => [d.id, d.name]));
  } catch (e) {
    console.error("loadDevices failed", e);
  }
}

function boot() {
  loadDevices();
  const route = new URLSearchParams(location.search).get("trip");
  if (route) switchView("travel", { route });
  else switchView("timeline");
}

(async function init() {
  try {
    await api("/api/v1/auth/check");
    boot();
  } catch (_) {
    // 401 → showLogin()이 이미 호출됨
  }
})();

function settingsVisible() {
  return state.view === "settings" && !document.hidden;
}
document.addEventListener("visibilitychange", () => {
  if (state.view !== "settings") return;
  if (document.hidden) {
    [bufferStatusTimer, faceStatusTimer, searchServiceTimer, searchModelsTimer,
      googleTimer, thumbsMigrationTimer, maintenanceTimer].forEach(clearTimeout);
    stopImportPolling();
    return;
  }
  loadBufferStatus();
  loadFaceStatus();
  loadSearchService();
  loadSearchModels();
  loadGooglePhotos();
  loadMaintenance();
  pollThumbsMigration();
  startImportPolling();
});

let bufferStatusTimer = null, bufferStatusBusy = false;
async function loadBufferStatus() {
  clearTimeout(bufferStatusTimer);
  if (!settingsVisible() || bufferStatusBusy) return;
  bufferStatusBusy = true;
  try {
    const s = await (await api('/api/v1/backup-capacity')).json();
    const gib = (v) => (v / 1073741824).toFixed(1) + ' GiB';
    $('buffer-status').textContent = `${s.accepting ? '신규 백업 수신 가능' : s.reason} · 디스크 여유 ${gib(s.usableBytes)} · 대기 ${gib(s.incomingBytes)} / ${gib(s.maxIncomingBytes)} · 전송 예약 ${gib(s.reservedBytes)}`;
  } catch (e) { $('buffer-status').textContent = `수신 공간 확인 실패: ${e.message}`; }
  bufferStatusBusy = false;
  if (settingsVisible()) bufferStatusTimer = setTimeout(loadBufferStatus, 5000);
}
