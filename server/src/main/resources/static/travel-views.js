"use strict";

const travelViews = (() => {
  const { root, esc, button, request, go, numDay } = travel;
  const dayOf = photo => photo.takenAt.slice(0, 10);
  const timeOf = photo => photo.takenAt.slice(11, 16);

  function photoButton(photo, label, open, large = false) {
    const tile = button("", open);
    tile.className = "tr-view-photo";
    tile.setAttribute("aria-label", `${photo.takenAt.replace("T", " ")} 사진 열기`);
    tile.append(thumbImg(photo.id, photo.originalFilename || label, undefined, large ? 1600 : 400));
    const caption = document.createElement("span");
    caption.textContent = label;
    tile.append(caption);
    return tile;
  }

  function pager(page, pages, jump) {
    const bar = document.createElement("div");
    bar.className = "tr-tools tr-pager";
    const prev = button("이전 사진 묶음", () => jump(page - 1));
    const next = button("다음 사진 묶음", () => jump(page + 1));
    prev.disabled = page === 0;
    next.disabled = page + 1 >= pages;
    bar.append(prev, `${page + 1} / ${pages}`, next);
    return bar;
  }

  async function map(data) {
    const {summary, photos} = data;
    const {id, info} = summary;
    const token = travel.token();
    root.innerHTML = `<header class="tr-heading"><div><h2>${esc(info.title)}</h2>
      <p>${info.start} ~ ${info.end} · 촬영 위치</p></div></header>
      <section class="tr-card tr-atlas"><div class="tr-tools"><label>촬영 날짜 <input type="date" min="${info.start}" max="${info.end}"></label></div>
      <p role="status">촬영 위치를 불러오는 중…</p><div class="tr-map-stage"></div></section>
      <section class="tr-card tr-location-photos"><header><h3>촬영 지점별 사진</h3><label>촬영 지점 <select></select></label></header>
      <div class="tr-location-results"></div></section>`;
    root.querySelector("header").append(button("← 여행 목록", () => go("list")));
    const date = root.querySelector("input");
    const locations = root.querySelector("select");
    const status = root.querySelector("[role=status]");
    const stage = root.querySelector(".tr-map-stage");
    const results = root.querySelector(".tr-location-results");
    const stamps = new Map(photos.map(photo => [photo.id, photo]));
    const all = (await request(`/${id}/pins`)).filter(pin => stamps.has(pin.id));
    if (token !== travel.token()) return;
    let groups, filtered, leaflet;
    const pageSize = 24;
    date.parentElement.after(button("전체 기간", () => { date.value = ""; filter(); }));
    date.onchange = () => { if (date.reportValidity()) filter(); };
    locations.onchange = () => {
      const group = groups.get(locations.value);
      if (leaflet && group) leaflet.setView([group.lat, group.lon], Math.max(leaflet.getZoom(), 14));
      if (leaflet && !group) leaflet.fitBounds([...groups.values()].map(g => [g.lat,g.lon]), {padding:[22,22],maxZoom:16});
      showPhotos(0);
    };

    function filter() {
      travel.clearMap();
      leaflet = null;
      stage.replaceChildren();
      filtered = date.value ? all.filter(pin => dayOf(stamps.get(pin.id)) === date.value) : all;
      groups = new Map();
      for (const pin of filtered) {
        const key = `${pin.lat},${pin.lon}`;
        if (!groups.has(key)) groups.set(key, {key, lat:pin.lat, lon:pin.lon, photos:[]});
        groups.get(key).photos.push(pin);
      }
      locations.replaceChildren(new Option("모든 촬영 지점", ""));
      const title = g => `${g.lat}, ${g.lon} · 사진 ${g.photos.length}장`;
      for (const g of groups.values()) locations.add(new Option(title(g), g.key));
      locations.disabled = !groups.size;
      status.textContent = groups.size ? `GPS 사진 ${filtered.length}장 · 촬영 좌표 ${groups.size}곳` : "위치 정보가 있는 여행 사진이 없어요.";
      if (groups.size && typeof L !== "undefined") {
        const canvas = document.createElement("div");
        canvas.className = "tr-map";
        stage.append(canvas);
        leaflet = travel.drawMap(canvas, [...groups.values()], title, group => {
          locations.value = group.key;
          showPhotos(0);
          results.scrollIntoView({block:"nearest"});
        });
      }
      showPhotos(0);
    }
    function showPhotos(page) {
      const pins = groups.get(locations.value)?.photos || filtered;
      results.replaceChildren();
      if (!pins.length) return;
      const grid = document.createElement("div");
      grid.className = "tr-grid";
      results.append(grid);
      for (const pin of pins.slice(page * pageSize, (page + 1) * pageSize)) {
        const photo = stamps.get(pin.id);
        const tile = photoButton(photo, `${dayOf(photo)} · ${timeOf(photo)}`, async () => {
          try {
            const asset = await (await api(`/api/v1/assets/${photo.id}`)).json();
            if (tile.isConnected) { state.items = [asset]; openLightbox(0); }
          } catch (e) { if (tile.isConnected) status.textContent = e.message; }
        });
        grid.append(tile);
      }
      if (pins.length > pageSize) results.append(pager(page, Math.ceil(pins.length / pageSize), showPhotos));
    }
    filter();
  }

  function album(data) {
    const { summary, photos, notes } = data;
    const { info, id } = summary;
    const counts = new Map();
    for (const photo of photos) counts.set(dayOf(photo), (counts.get(dayOf(photo)) || 0) + 1);
    const dates = [...new Set([...counts.keys(), ...Object.keys(notes)])].sort();
    root.innerHTML = `<header class="tr-album-cover"><div class="tr-album-title"><p>${esc(info.destination)}</p>
      <h2>${esc(info.title)}</h2><p>${info.start} ~ ${info.end} · 사진 ${summary.count}장</p>
      ${info.memo ? `<p class="tr-memo">${esc(info.memo)}</p>` : ""}</div></header>
      <div class="tr-tools tr-chapters"></div><section class="tr-chapter"></section>`;
    if (summary.cover) root.querySelector("header").prepend(thumbImg(summary.cover, `${info.title} 대표 사진`, "high", 1600));
    const controls = root.querySelector(".tr-chapters");
    controls.append(button("← 여행 목록", () => go("list")));
    const chapter = root.querySelector(".tr-chapter");
    if (!dates.length) { chapter.textContent = "여행에 사진이나 날짜별 메모를 추가하면 앨범에 표시돼요."; return; }
    const select = document.createElement("select");
    const label = document.createElement("label");
    label.append("날짜별 기록 ", select);
    for (const day of dates) select.add(new Option(day, day));
    const previous = button("이전 날 기록", () => change(select.selectedIndex - 1));
    const next = button("다음 날 기록", () => change(select.selectedIndex + 1));
    controls.append(previous, label, next);
    select.onchange = () => change(select.selectedIndex);
    function change(index) {
      select.selectedIndex = index;
      previous.disabled = index === 0;
      next.disabled = index === dates.length - 1;
      const day = dates[index];
      chapter.innerHTML = `<header><p>Day ${numDay(day) - numDay(info.start) + 1}</p><h3>${day}</h3>
        ${notes[day] ? `<p class="tr-memo">${esc(notes[day])}</p>` : ""}</header><div class="tr-spread"></div>`;
      const count = counts.get(day) || 0;
      const spread = chapter.lastChild;
      if (!count) { spread.textContent = "이날은 메모만 남겼어요."; return; }
      async function showPage(page) {
        const pageSize = 12;
        const frame = document.createElement("div");
        frame.setAttribute("aria-live", "polite");
        frame.textContent = "사진을 불러오는 중…";
        spread.replaceChildren(frame);
        try {
          const rows = await request(`/${id}/photos?day=${day}&offset=${page * pageSize}&limit=${pageSize}`);
          if (!frame.isConnected) return;
          const gallery = document.createElement("div");
          gallery.className = "tr-album-grid";
          for (const [i, photo] of rows.entries()) {
            gallery.append(photoButton(photo, timeOf(photo), () => {
              state.items = rows;
              openLightbox(i);
            }, i === 0));
          }
          frame.replaceChildren(gallery);
          if (!rows.length) frame.append("표시할 사진이 없어요.");
          if (count > pageSize) frame.append(pager(page, Math.ceil(count / pageSize), showPage));
        } catch (e) {
          if (frame.isConnected) frame.replaceChildren(e.message, button("다시 시도", () => showPage(page)));
        }
      }
      showPage(0);
    }
    change(0);
  }
  return {map, album};
})();
