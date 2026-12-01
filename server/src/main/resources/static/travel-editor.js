"use strict";
const travelEditor = (() => {
  const {root,esc,image,button,save,request,go,markDirty} = travel;
  const unit = 48;
  const field = (label,name,type,value="",attrs="") =>
    `<label>${label}<input type="${type}" name="${name}" value="${esc(value)}" ${attrs}></label>`;
  const memoField = value => `<label>메모<textarea name="memo" rows="3">${esc(value)}</textarea></label>`;
  function start(title,back) {
    root.innerHTML = `<div class="tr-tools"></div><h2>${title}</h2><p class="tr-error" role="alert"></p>`;
    root.firstChild.append(button("← 돌아가기", () => go(back)));
  }
  function section(title) {
    const box = document.createElement("section");
    box.className = "tr-card";
    box.innerHTML = `<h3>${title}</h3>`;
    root.append(box);
    return box;
  }
  function infoForm(i = {}) {
    const form = document.createElement("form");
    form.className = "tr-card tr-fields";
    form.innerHTML = field("여행 제목","title","text",i.title,"required") +
      field("시작일","start","date",i.start,"required") + field("종료일","end","date",i.end,"required") +
      field("목적지","destination","text",i.destination) +
      field("여행 인원","travelers","number",i.travelers,"min=1 step=1") + memoField(i.memo);
    form.oninput = () => {
      markDirty();
      form.elements.end.min = form.elements.start.value;
    };
    form.onsubmit = e => e.preventDefault();
    root.append(form);
    return form;
  }
  function readInfo(form) {
    const info = Object.fromEntries(new FormData(form));
    info.title = info.title.trim();
    info.travelers = info.travelers ? Number(info.travelers) : null;
    form.elements.title.setCustomValidity(info.title ? "" : "여행 제목을 입력해 주세요.");
    form.elements.end.min = info.start;
    return form.reportValidity() ? info : null;
  }
  // 페이지 단위로 썸네일을 만들고, 선택과 날짜별 체크박스는 전체 ID 스냅샷을 기준으로 처리한다.
  function selector(box,rows,selected,onChange,prefix="선택") {
    const wrap = document.createElement("div");
    box.append(wrap);
    let page = 0;
    const groups = new Map();
    for (const row of rows) {
      const day = row.takenAt.slice(0,10);
      if (!groups.has(day)) groups.set(day,[]);
      groups.get(day).push(row.id);
    }
    const allIds = rows.map(p => p.id);
    function render(focusId) {
      wrap.innerHTML = "";
      const checks = [];
      function groupCheck(parent,label,ids) {
        const line = document.createElement("label");
        const check = document.createElement("input");
        check.type = "checkbox";
        check.onchange = () => {
          for (const id of ids) { if (check.checked) selected.add(id); else selected.delete(id); }
          onChange();
          sync();
        };
        const text = document.createElement("span");
        line.append(check,text);
        parent.append(line);
        checks.push(() => {
          let count = 0;
          for (const id of ids) if (selected.has(id)) count++;
          check.checked = count > 0 && count === ids.length;
          check.indeterminate = count > 0 && count < ids.length;
          text.textContent = `${label} · ${count}/${ids.length}장`;
        });
      }
      if (!rows.length) { wrap.textContent = "해당하는 사진이 없어요."; return; }
      groupCheck(wrap,`전체 ${prefix}`,allIds);
      let current,grid;
      for (const row of rows.slice(page*unit,(page+1)*unit)) {
        const day = row.takenAt.slice(0,10);
        if (current !== day) {
          current = day;
          const head = document.createElement("h4");
          wrap.append(head);
          groupCheck(head,day,groups.get(day));
          grid = document.createElement("div");
          grid.className = "tr-grid";
          wrap.append(grid);
        }
        const tile = document.createElement("label");
        tile.className = "tr-tile";
        const input = document.createElement("input");
        input.type = "checkbox";
        input.setAttribute("aria-label",`${row.takenAt} 사진 ${row.id} ${prefix}`);
        input.onchange = () => {
          if (input.checked) selected.add(row.id); else selected.delete(row.id);
          sync();
          onChange();
        };
        checks.push(() => { input.checked = selected.has(row.id); });
        tile.append(input);
        image(tile,row.id,`${day} 촬영 사진`);
        tile.append(document.createTextNode(row.takenAt.slice(11,16)));
        grid.append(tile);
      }
      function sync() { checks.forEach(update => update()); }
      sync();
      if (rows.length > unit) {
        const nav = document.createElement("div");
        nav.className = "tr-tools";
        const prev = button("이전", () => { page--; render("prev"); });
        const next = button("다음", () => { page++; render("next"); });
        prev.disabled = page === 0;
        next.disabled = (page+1)*unit >= rows.length;
        nav.append(prev,`${page+1} / ${Math.ceil(rows.length/unit)}쪽`,next);
        wrap.append(nav);
        if (focusId) ((focusId === "next" && !next.disabled) || prev.disabled ? next : prev).focus();
      }
    }
    render();
  }
  function footer(cancel,label,callback) {
    const bar = document.createElement("footer");
    bar.className = "tr-card tr-tools tr-save";
    const status = document.createElement("strong");
    status.setAttribute("aria-live","polite");
    const submit = button(label,callback,true);
    bar.append(status,button("취소", () => go(cancel)),submit);
    root.append(bar);
    return {status,submit};
  }
  function create() {
    start("새 여행 만들기","list");
    const form = infoForm();
    form.classList.add("tr-create-form");
    const search = button("사진 검색",run,true);
    form.append(search);
    const box = section("선택할 사진");
    box.insertAdjacentHTML("beforeend","<p>파일명·EXIF에서 확인한 촬영일로 검색해요. 수정·업로드 시각만 있는 사진은 제외해요.</p>");
    const results = document.createElement("div");
    box.append(results);
    const selected = new Set();
    let snapshot, serial = 0;
    const token = travel.token();
    const bar = footer("list","여행 만들기", () => {
      const info = readInfo(form);
      if (!info || !matches() || !selected.size) return;
      save(() => request("","POST",{info,photoIds:[...selected]}), result => String(result.id));
    });
    function matches() {
      return snapshot?.start === form.elements.start.value && snapshot?.end === form.elements.end.value;
    }
    function sync() {
      const outdated = snapshot && !matches();
      bar.status.textContent = `${snapshot?.count || 0}장 중 ${selected.size}장 선택${outdated ? " · 변경한 기간으로 다시 검색해 주세요." : ""}`;
      bar.submit.disabled = !selected.size || !matches() || search.disabled;
    }
    form.addEventListener("input",sync);
    form.onsubmit = e => { e.preventDefault(); run(); };
    async function run() {
      const {start,end} = form.elements;
      end.min = start.value;
      if (!start.reportValidity() || !end.reportValidity()) return;
      if (snapshot && !confirm("다시 검색하면 기존 선택이 새 결과의 전체 선택으로 바뀌어요. 계속할까요?")) return;
      const seq = ++serial;
      const query = {start:start.value,end:end.value};
      search.disabled = true;
      bar.submit.disabled = true;
      root.querySelector(".tr-error").textContent = "";
      search.textContent = "검색 중…";
      try {
        const rows = await request(`/candidates?${new URLSearchParams(query)}`);
        if (token !== travel.token() || seq !== serial || query.start !== start.value || query.end !== end.value) return;
        snapshot = {...query,count:rows.length};
        selected.clear();
        rows.forEach(r => selected.add(r.id));
        results.replaceChildren();
        selector(results,rows,selected,() => { markDirty(); sync(); });
        markDirty();
      } catch (e) { if (seq === serial && token === travel.token()) root.querySelector(".tr-error").textContent = e.message; }
      finally { search.disabled = false; search.textContent = "사진 검색"; sync(); }
    }
    sync();
  }
  function info(data) {
    const t = data.summary, id = String(t.id);
    start("여행 정보 편집",id);
    const form = infoForm(t.info);
    const cover = section("대표 사진");
    let coverId = null;
    const preview = document.createElement("div");
    cover.append(preview);
    image(preview,t.cover,"현재 대표 사진");
    if (data.photos.length) cover.append(button("대표 사진 변경", () => {
      choosePhoto(data.photos, photoId => {
        coverId = photoId;
        preview.replaceChildren();
        image(preview,coverId,"저장할 대표 사진");
        markDirty();
      }, coverId ?? t.cover);
    }));
    const bar = footer(id,"여행 정보 저장", () => {
      const info = readInfo(form);
      if (info) save(() => request(`/${id}`,"PUT",{revision:t.revision,info,coverId}),id);
    });
    bar.status.textContent = `${t.count}장의 사진이 연결돼 있어요.`;
    const danger = section("여행 삭제");
    danger.append(button("이 여행 삭제", () => {
      if (confirm(`‘${t.info.title}’ 여행과 항공·숙박·메모를 삭제할까요?\n원본 사진과 다른 여행에 연결한 사진은 보존돼요.`))
        save(() => request(`/${id}?revision=${t.revision}`,"DELETE"),"list");
    }));
  }
  function photos(data) {
    const t = data.summary,id=String(t.id),add=new Set(),remove=new Set();
    const known = new Set(data.photos.map(p=>p.id));
    start("여행 사진 편집",id);
    root.insertAdjacentHTML("beforeend",`<p>${esc(t.info.title)} · ${t.info.start} ~ ${t.info.end}</p>
      <p>여행에서 제외한 사진은 원본 보관함에 남아요. 새로 백업한 사진은 직접 선택해 추가해 주세요.</p>`);
    const columns = document.createElement("div");
    columns.className = "tr-columns";
    root.append(columns);
    const existing = section("현재 사진 · 여행에서 제외");
    const candidates = section("추가할 사진 검색");
    columns.append(existing,candidates);
    const form = document.createElement("form");
    form.className = "tr-fields";
    const attrs = `required min="${t.info.start}" max="${t.info.end}"`;
    form.innerHTML = field("시작일","start","date",t.info.start,attrs)+field("종료일","end","date",t.info.end,attrs)+
      '<button>미포함 사진 검색</button>';
    candidates.append(form);
    candidates.insertAdjacentHTML("beforeend","<p>기간 밖의 사진을 추가하려면 여행 정보를 먼저 수정해 주세요.</p>");
    const results = document.createElement("div");
    candidates.append(results);
    const token = travel.token();
    let serial = 0;
    form.onsubmit = async e => {
      e.preventDefault();
      const query = Object.fromEntries(new FormData(form));
      if (query.end < query.start) { results.textContent = "시작일과 종료일을 확인해 주세요."; return; }
      const seq = ++serial;
      results.textContent = "검색 중…";
      try {
        const rows = await request(`/candidates?${new URLSearchParams(query)}`);
        if (seq !== serial || token !== travel.token()) return;
        const available = rows.filter(p => !known.has(p.id));
        results.textContent = `총 ${rows.length}장 · 이미 포함 ${rows.length-available.length}장 · 추가 가능 ${available.length}장`;
        selector(results,available,add,changed,"추가");
      } catch (err) { if (seq === serial) results.textContent = err.message; }
    };
    const bar = footer(id,"변경 사항 저장",() =>
      save(() => request(`/${id}/photos`,"PATCH",{revision:t.revision,add:[...add],remove:[...remove]}),id));
    function changed() { markDirty(); sync(); }
    function sync() {
      const final = t.count + add.size - remove.size;
      bar.status.textContent = `현재 ${t.count}장 · 추가 ${add.size}장 · 제외 ${remove.size}장 → 저장 후 ${final}장` +
        (final === 0 ? " · 사진을 한 장 이상 남겨 주세요." : "");
      bar.submit.disabled = !final || !(add.size || remove.size);
    }
    selector(existing,data.photos,remove,changed,"제외");
    sync();
  }
  function dialog(title) {
    const el = document.createElement("dialog");
    el.className = "tr-dialog";
    el.innerHTML = `<form><fieldset><h2>${title}</h2><div class="tr-fields"></div><p class="tr-error" role="alert"></p><footer class="tr-tools"></footer></fieldset></form>`;
    el.addEventListener("close", () => el.remove());
    el.addEventListener("cancel", e => { if (el.querySelector("fieldset").disabled) e.preventDefault(); });
    root.append(el);
    el.showModal();
    el.querySelector("footer").append(button("취소", () => el.close()));
    return el;
  }
  function changeCover(data) {
    const {id, revision, cover} = data.summary;
    choosePhoto(data.photos, photoId =>
      save(() => request(`/${id}/cover`, "PUT", {revision, photoId}), String(id)), cover);
  }
  function choosePhoto(rows,chosen,currentCover) {
    const el = dialog(currentCover === undefined ? "여행 사진 선택" : "대표 사진으로 지정할 사진 선택");
    const body = el.querySelector(".tr-fields");
    body.className = "";
    let page = 0;
    function draw() {
      body.innerHTML = '<div class="tr-grid"></div>';
      for (const row of rows.slice(page*unit,(page+1)*unit)) {
        const tile = button("",() => { el.close(); chosen(row.id); });
        image(tile,row.id,`${row.takenAt} 사진`);
        tile.append(document.createTextNode(row.takenAt.slice(5,16).replace("T"," ")));
        if (row.id === currentCover) {
          tile.setAttribute("aria-current","true");
          tile.append(document.createElement("br"),"현재 대표 사진");
        }
        body.firstChild.append(tile);
      }
      if (page > 0) body.append(button("이전",()=>{page--;draw();}));
      if ((page+1)*unit < rows.length) body.append(button("다음",()=>{page++;draw();}));
    }
    draw();
  }
  function submitDialog(el,fn) {
    const ok = document.createElement("button");
    ok.className = "tr-primary";
    ok.textContent = "저장";
    el.querySelector("footer").append(ok);
    el.querySelector("form").onsubmit = e => { e.preventDefault(); fn(Object.fromEntries(new FormData(e.target))); };
  }
  function note(data,day) {
    const el = dialog(`${day} 메모`);
    el.querySelector(".tr-fields").innerHTML = memoField(data.notes[day] || "");
    const {id,revision} = data.summary;
    submitDialog(el,fields => save(() => request(`/${id}/notes/${day}`,"PUT",{revision,memo:fields.memo}),String(id),el));
  }
  function event(data,kind,entry) {
    const {id,revision,info} = data.summary;
    const value = entry?.info || {};
    const flight = kind === "FLIGHT";
    const el = dialog(`${flight ? "항공편" : "숙박"} ${entry ? "수정" : "등록"}`);
    const box = el.querySelector(".tr-fields");
    let photoId = value.photoId ?? null;
    box.innerHTML = field(flight ? "항공사" : "숙소명","name","text",value.name,"required") +
      field(flight ? "출발 공항" : "주소 · 위치","location","text",value.location,flight ? "required" : "");
    if (flight) box.insertAdjacentHTML("beforeend",field("편명","flightNumber","text",value.flightNumber,"required")+
      field("도착 공항","arrival","text",value.arrival,"required"));
    for (const key of ["start","end"]) {
      const label = flight ? (key === "start" ? "출발" : "도착") : (key === "start" ? "체크인" : "체크아웃");
      if (flight) {
        const parts = value[key]?.match(/^(.*?)(Z|[+-]\d\d:\d\d)$/);
        box.insertAdjacentHTML("beforeend",field(`${label} 현지 일시`,key,"datetime-local",parts?.[1],"required step=any")+
          field(`${label} UTC 오프셋`,key+"Offset","text",parts?.[2],
            'required placeholder="+09:00" pattern="Z|[+\\-][0-9]{2}:[0-9]{2}"'));
      } else box.insertAdjacentHTML("beforeend",field(label,key,"date",value[key] || info[key],"required"));
    }
    box.insertAdjacentHTML("beforeend",memoField(value.memo));
    if (!flight && data.photos.length) {
      const photo = document.createElement("div");
      box.append(photo);
      function draw() {
        photo.replaceChildren();
        if (photoId) image(photo,photoId,"선택한 숙소 사진");
        photo.append(button("숙소 사진 선택",() => choosePhoto(data.photos,id => {photoId=id;draw();})));
        if (photoId) photo.append(button("연결 해제",()=>{photoId=null;draw();}));
      }
      draw();
    }
    submitDialog(el,fields => {
      if (flight) {
        fields.start += fields.startOffset;
        fields.end += fields.endOffset;
        delete fields.startOffset;
        delete fields.endOffset;
      }
      save(() => request(`/${id}/events${entry ? "/"+entry.id : ""}`,entry ? "PUT" : "POST",
        {revision,event:{...fields,kind,photoId}}),String(id),el);
    });
  }
  return {create,info,photos,note,event,changeCover};
})();
