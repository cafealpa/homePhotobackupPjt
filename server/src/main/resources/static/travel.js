"use strict";
const travel = (() => {
  const root = document.getElementById("travel-view");
  const esc = (value) => String(value ?? "").replace(/[&<>"']/g, c =>
    ({ "&":"&amp;", "<":"&lt;", ">":"&gt;", '"':"&quot;", "'":"&#39;" })[c]);
  const dayMs = 86400000;
  const numDay = day => Date.parse(`${day}T00:00:00Z`) / dayMs;
  const fromDay = n => new Date(n * dayMs).toISOString().slice(0, 10);
  const days = info => numDay(info.end) - numDay(info.start) + 1;
  let route = "list", data, selectedDay, epoch = 0, dayEpoch = 0, map, dirty = false, busy = false;

  async function request(path, method = "GET", body) {
    const response = await api(`/api/v1/trips${path}`, { method,
      ...(body ? { headers: { "Content-Type":"application/json" }, body: JSON.stringify(body) } : {}) }, true);
    if (response.headers.get("content-type")?.includes("json")) return response.json();
  }
  const button = (label, fn, primary = false) => {
    const el = document.createElement("button");
    el.type = "button";
    el.textContent = label;
    if (primary) el.className = "tr-primary";
    el.onclick = fn;
    return el;
  };
  function image(parent, id, alt) {
    if (id) parent.append(thumbImg(id, alt));
    else parent.textContent = "대표 사진 없음";
  }
  function canLeave() {
    return !busy && (!dirty || confirm("저장하지 않은 여행 편집을 취소할까요?"));
  }
  function clearMap() { if (map) { map.remove(); map = null; } }
  function setUrl(value) {
    const url = new URL(location.href);
    if (value) url.searchParams.set("trip", value);
    else url.searchParams.delete("trip");
    history.replaceState(history.state, "", url);
  }
  function leave(clearUrl) {
    epoch++;
    dayEpoch++;
    clearMap();
    dirty = false;
    if (clearUrl) setUrl(null);
  }
  function go(next) { if (canLeave()) open(next); }
  async function open(next, keepDay = false) {
    leave(false);
    const token = epoch;
    route = /^(list|new|\d+(\/(photos|info|map|album))?)$/.test(next) ? next : "list";
    setUrl(route);
    if (!keepDay) selectedDay = null;
    root.innerHTML = '<p role="status">여행 기록을 불러오는 중…</p>';
    try {
      if (route === "list") {
        const rows = await request("");
        if (token === epoch) list(rows);
      } else if (route === "new") {
        data = null;
        travelEditor.create();
      } else {
        const [id, mode] = route.split("/");
        const result = await request(`/${id}`);
        if (token !== epoch) return;
        data = result;
        if (mode === "photos") travelEditor.photos(data);
        else if (mode === "info") travelEditor.info(data);
        else {
          if (mode === "map") await travelViews.map(data);
          else if (mode === "album") travelViews.album(data);
          else dashboard();
          if (token === epoch) addViewNav(id, mode);
        }
      }
    } catch (e) {
      if (token !== epoch) return;
      root.innerHTML = `<p role="alert">${esc(e.message)}</p>`;
      root.append(button("다시 시도", () => open(route)), button("여행 목록", () => go("list")));
    }
  }
  function addViewNav(id, mode) {
    const nav = document.createElement("nav");
    nav.className = "tr-tools tr-view-nav";
    nav.setAttribute("aria-label","여행 보기 방식");
    for (const [suffix,label] of [["","대시보드"],["map","여행 지도"],["album","감성 앨범"]]) {
      const current = suffix === (mode || "");
      const tab = button(label, () => { if (!current) go(suffix ? `${id}/${suffix}` : id); });
      tab.setAttribute("aria-pressed", String(current));
      nav.append(tab);
    }
    root.prepend(nav);
  }
  function back() {
    if (route === "list") return false;
    go(route.includes("/") ? route.split("/")[0] : "list");
    return true;
  }
  async function save(action, next, dialog) {
    if (busy) return;
    busy = true;
    root.inert = true;
    if (dialog) dialog.querySelector("fieldset").disabled = true;
    try {
      const result = await action();
      dirty = false;
      if (dialog) dialog.close();
      await open(typeof next === "function" ? next(result) : next, true);
    } catch (e) {
      if (dialog) dialog.querySelector("[role=alert]").textContent = e.message;
      else {
        const error = root.querySelector(".tr-error");
        error.textContent = e.message;
        error.scrollIntoView({block:"center"});
      }
    } finally {
      busy = false;
      root.inert = false;
      if (dialog) dialog.querySelector("fieldset").disabled = false;
    }
  }
  function list(rows) {
    root.innerHTML = `<header class="tr-heading"><div><h2>우리 가족의 여행</h2><p>사진으로 다시 보는 여행 기록</p></div></header>
      <div class="tr-cards"></div>`;
    root.querySelector("header").append(button("＋ 새 여행", () => go("new"), true));
    const cards = root.querySelector(".tr-cards");
    if (!rows.length) cards.textContent = "아직 등록된 여행이 없어요. 첫 여행에서 함께한 사진을 골라 보세요.";
    for (const t of rows) {
      const card = document.createElement("a");
      card.className = "tr-card tr-trip";
      card.href = `?trip=${t.id}`;
      card.innerHTML = `<div class="tr-cover"></div><div class="tr-body"><small>${esc(t.info.destination)}</small>
        <h3>${esc(t.info.title)}</h3><p>${t.info.start} ~ ${t.info.end}</p>
        <span>${days(t.info)}일 · ${t.info.travelers ? `${t.info.travelers}명 · ` : ""}사진 ${t.count}장</span></div>`;
      image(card.firstChild, t.cover, `${t.info.title} 대표 사진`);
      cards.append(card);
    }
  }
  function dashboard() {
    const {summary:t, photos, events, notes} = data;
    const i = t.info;
    const id = String(t.id);
    const groups = new Map();
    for (const p of photos) {
      const day = p.takenAt.slice(0,10);
      groups.set(day, (groups.get(day) || 0) + 1);
    }
    if (!selectedDay || selectedDay < i.start || selectedDay > i.end) selectedDay = photos[0]?.takenAt.slice(0,10) || i.start;
    root.innerHTML = `<div class="tr-tools"></div><header class="tr-card tr-hero">
      <div><small>${esc(i.destination)}</small><h2>${esc(i.title)}</h2><p>${i.start} ~ ${i.end}</p>
      ${i.memo ? `<p class="tr-memo">${esc(i.memo)}</p>` : ""}</div><div class="tr-cover"></div></header>
      <div class="tr-stats">${[[days(i)+"일","여행 기간"],[i.travelers ? i.travelers+"명" : "미입력","여행 인원"],
        [t.count+"장","선택 사진"],[t.gpsCount+"장","GPS 사진"]].map(([v,k])=>`<div class="tr-card"><strong>${v}</strong><span>${k}</span></div>`).join("")}</div>
      <div class="tr-columns" id="tr-events"></div><h3>날짜별 여행 기록</h3><div id="tr-days"></div>
      <div class="tr-columns"><section class="tr-card" id="tr-photos"></section><section class="tr-card" id="tr-position"></section></div>
      <section class="tr-card" id="tr-note"></section><p class="tr-error" role="alert"></p>`;
    const cover = root.querySelector(".tr-hero .tr-cover");
    image(cover, t.cover, `${i.title} 대표 사진`);
    if (photos.length) cover.append(button("대표 사진 변경", () => travelEditor.changeCover(data)));
    root.querySelector(".tr-tools").append(button("← 여행 목록", () => go("list")),
      button("사진 추가 · 제외", () => go(`${id}/photos`)), button("여행 정보 편집", () => go(`${id}/info`)));
    for (const [kind,title] of [["FLIGHT","항공편"],["STAY","숙박"]]) {
      const block = document.createElement("section");
      block.className = "tr-card";
      block.innerHTML = `<header><h3>${title}</h3></header>`;
      block.querySelector("header").append(button("＋ 등록", () => travelEditor.event(data, kind)));
      const records = events.filter(e => e.info.kind === kind);
      if (!records.length) block.insertAdjacentHTML("beforeend", `<p>등록된 ${title} 기록이 없어요.</p>`);
      for (const entry of records) {
        const event = entry.info;
        const el = document.createElement("article");
        el.innerHTML = `<strong>${esc(event.name)} ${esc(event.flightNumber)}</strong><p>${esc(event.location)}
          ${kind === "FLIGHT" ? ` → ${esc(event.arrival)}` : ""}</p><p>${esc(event.start.replace("T"," "))} ~ ${esc(event.end.replace("T"," "))}</p>
          <p class="tr-memo">${esc(event.memo)}</p>`;
        if (event.photoId) image(el,event.photoId,"숙소 사진");
        el.append(button("수정", () => travelEditor.event(data, kind, entry)),
          button("삭제", () => { if (confirm(`이 ${title} 기록을 삭제할까요?`)) save(() =>
            request(`/${id}/events/${entry.id}?revision=${t.revision}`, "DELETE"), id); }));
        block.append(el);
      }
      root.querySelector("#tr-events").append(block);
    }
    function showDay(day) {
      selectedDay = day;
      const nav = root.querySelector("#tr-days");
      // 긴 여행도 한 번에 일주일치 버튼만 만들고 날짜 입력으로 바로 이동한다.
      const dayIndex = numDay(day) - numDay(i.start);
      const first = numDay(i.start) + Math.floor(dayIndex / 7) * 7;
      nav.innerHTML = `<label>날짜 이동 <input type="date" min="${i.start}" max="${i.end}" value="${day}"></label><div class="tr-tools"></div>`;
      nav.querySelector("input").onchange = e => { if (e.target.value && e.target.validity.valid) showDay(e.target.value); };
      const strip = nav.lastChild;
      if (first > numDay(i.start)) strip.append(button("이전 7일", () => showDay(fromDay(first-1))));
      for (let n=first; n<=Math.min(first+6,numDay(i.end)); n++) {
        const d = fromDay(n);
        const el = button(`Day ${n-numDay(i.start)+1} · ${d.slice(5)} · ${groups.get(d)||0}장`, () => showDay(d));
        el.setAttribute("aria-pressed", String(d === day));
        strip.append(el);
      }
      if (first+7 <= numDay(i.end)) strip.append(button("다음 7일", () => showDay(fromDay(first+7))));
      const note = root.querySelector("#tr-note");
      note.innerHTML = `<h3>날짜별 메모</h3><p class="tr-memo">${esc(notes[day] || "작성된 메모가 없어요.")}</p>`;
      note.append(button("메모 편집", () => travelEditor.note(data,day)));
      dayContent(id, day, groups.get(day) || 0);
    }
    showDay(selectedDay);
  }
  async function dayContent(id, day, total) {
    const token = ++dayEpoch;
    clearMap();
    const photoBox = root.querySelector("#tr-photos");
    const position = root.querySelector("#tr-position");
    photoBox.innerHTML = `<h3>${day} · 사진 ${total}장</h3><div class="tr-grid"></div>`;
    position.innerHTML = "<h3>촬영 위치</h3><p>위치를 불러오는 중…</p>";
    const grid = photoBox.querySelector(".tr-grid");
    if (!total) grid.textContent = "이 날짜에는 연결된 사진이 없어요.";
    let items = [], offset = 0;
    const more = button("더 보기", load);
    photoBox.append(more);
    async function load() {
      more.disabled = true;
      try {
        const rows = await request(`/${id}/photos?day=${day}&offset=${offset}`);
        if (token !== dayEpoch) return;
        for (const asset of rows) {
          const index = items.length;
          items.push(asset);
          const tile = button("", () => { state.items = items; openLightbox(index); });
          image(tile, asset.id, asset.originalFilename);
          tile.append(document.createTextNode(asset.takenAt.slice(11,16)));
          grid.append(tile);
        }
        offset += rows.length;
        more.hidden = rows.length < 60 || offset >= total;
      } catch (e) { if (token === dayEpoch) more.textContent = `${e.message} · 다시 시도`; }
      finally { more.disabled = false; }
    }
    if (total) load(); else more.hidden = true;
    try {
      const pins = await request(`/${id}/pins?day=${day}`);
      if (token !== dayEpoch) return;
      position.lastChild.textContent = pins.length ? `GPS 사진 ${pins.length}장 · 촬영 지점을 선택해 사진을 볼 수 있어요.` : "위치 정보가 있는 여행 사진이 없어요.";
      if (!pins.length) return;
      async function viewPin(pin) {
        try {
          const asset = await (await api(`/api/v1/assets/${pin.id}`)).json();
          if (token === dayEpoch) { state.items = [asset]; openLightbox(0); }
        } catch (e) { if (token === dayEpoch) position.querySelector("p").textContent = e.message; }
      }
      if (typeof L === "undefined") {
        pins.forEach(p => position.append(button(`${p.lat}, ${p.lon}`, () => viewPin(p))));
        return;
      }
      const canvas = document.createElement("div");
      canvas.className = "tr-map";
      position.append(canvas);
      drawMap(canvas, pins, pin => `여행 사진 ${pin.id}`, viewPin);
      const fallback = document.createElement("details");
      fallback.innerHTML = "<summary>좌표 목록으로 보기</summary>";
      fallback.ontoggle = () => {
        if (fallback.open && fallback.childElementCount === 1)
          pins.forEach(p => fallback.append(button(`${p.lat}, ${p.lon}`, () => viewPin(p))));
      };
      position.append(fallback);
    } catch (e) { if (token === dayEpoch) position.querySelector("p").textContent = e.message; }
  }
  function drawMap(canvas, pins, title, select) {
    clearMap();
    map = L.map(canvas, {scrollWheelZoom:false});
    L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
      attribution:'&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>', maxZoom:19
    }).addTo(map);
    map.fitBounds(pins.map(pin => [pin.lat,pin.lon]), {padding:[22,22],maxZoom:16});
    for (const pin of pins) {
      const label = title(pin);
      const marker = L.marker([pin.lat,pin.lon], {title:label, alt:label}).addTo(map).on("click", () => select(pin));
      // 스크롤 패널 안에서 포커스 이동으로 핀 클릭이 빗나가는 것을 방지한다.
      marker.getElement().addEventListener("mousedown", e => {
        e.stopPropagation();
        e.preventDefault();
        marker.getElement().focus({preventScroll:true});
      });
    }
    return map;
  }
  return {root,esc,image,button,save,request,go,open,leave,canLeave,back,drawMap,clearMap,numDay,
    markDirty:() => { dirty = true; }, token:() => epoch, refresh:() => open(route,true)};
})();
