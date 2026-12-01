// 실행 예: node scripts/smoke-travel.cjs server/build/libs/homephoto-server-<버전>.jar
// @playwright/test와 Chromium 설치 필요. 임시 저장소와 무작위 인증키만 사용한다.
const { chromium, expect } = require("@playwright/test");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const { randomUUID } = require("node:crypto");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const net = require("node:net");
const { setTimeout: delay } = require("node:timers/promises");

async function run() {
  const jar = path.resolve(process.argv[2]);
  await fs.access(jar);
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "homephoto-travel-"));
  const socket = net.createServer();
  socket.listen(0,"127.0.0.1");
  await once(socket,"listening");
  const port = socket.address().port;
  await new Promise(resolve => socket.close(resolve));
  const url = `http://127.0.0.1:${port}`;
  const mapsKeyFile = process.env.HOMEPHOTO_SMOKE_MAPS_KEY_FILE;
  const key = randomUUID();
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
    ["PATH","SYSTEMROOT","WINDIR","USERPROFILE","TEMP","TMP","HOME","JAVA_HOME"].includes(name.toUpperCase())));
  const server = spawn(process.env.JAVA_HOME ? path.join(process.env.JAVA_HOME,"bin","java") : "java",
    ["-Xmx512m","-jar",jar,"--server.address=127.0.0.1",`--server.port=${port}`,
      "--spring.config.location=classpath:/application.yml","--homephoto.storage-root=./data",
      ...(mapsKeyFile ? [`--homephoto.maps.browser-key-file=${path.resolve(mapsKeyFile)}`] : []),
      `--homephoto.api-key=${key}`,"--homephoto.face.enabled=false","--homephoto.caption-search.enabled=false",
      "--homephoto.upload-buffer.min-free-gi-b=1","--homephoto.upload-buffer.min-free-percent=1"],
    {cwd:dir,env,windowsHide:true,stdio:["ignore","pipe","pipe"]});
  let log = "";
  for (const stream of [server.stdout,server.stderr]) stream.on("data", d => {log=(log+d).slice(-3000);});
  const stopped = once(server,"exit");
  let browser;
  try {
    for (let attempt=0; attempt<120; attempt++) {
      if (server.exitCode !== null) throw Error(log.replaceAll(key,"[test key]"));
      if ((await fetch(`${url}/api/v1/health`).catch(()=>null))?.ok) break;
      await delay(500);
    }
    async function upload(n) {
      const bytes = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAFklEQVR4nGOIqE4mCTGMahjVMHw1AADD1jYQysr27gAAAABJRU5ErkJggg==","base64");
      const form = new FormData();
      form.set("file",new Blob([bytes,Buffer.from([n])],{type:"image/png"}),`IMG_20250101_1200${String(n).padStart(2,"0")}.png`);
      const r = await fetch(`${url}/api/v1/assets`,{method:"POST",headers:{"X-Api-Key":key},body:form});
      if (r.status !== 201) throw Error(`테스트 사진 백업 실패 ${r.status} ${await r.text()}`);
    }
    await upload(1);
    await upload(2);
    // 좌표를 넣는 곳은 이 프로세스가 만든 임시 DB뿐이다.
    const { DatabaseSync } = require("node:sqlite");
    const fixture = new DatabaseSync(path.join(dir,"data","db","photos.db"));
    try {
      fixture.exec("PRAGMA busy_timeout=5000");
      fixture.prepare("UPDATE assets SET gps_lat=?, gps_lon=? WHERE id=?").run(35,139,1);
      fixture.prepare("UPDATE assets SET gps_lat=?, gps_lon=? WHERE id=?").run(36,140,2);
    } finally { fixture.close(); }
    const invalid = await fetch(`${url}/api/v1/trips`, {method:"POST",
      headers:{"Content-Type":"application/json","X-Api-Key":key},
      body:JSON.stringify({info:{title:"인원 검증",start:"2025-01-01",end:"2025-01-01",travelers:1.5},photoIds:[1]})});
    if (invalid.status !== 400) throw Error(`소수 인원 검증 실패 ${invalid.status}`);
    browser = await chromium.launch({...(process.env.TRAVEL_CHROMIUM ? {executablePath:process.env.TRAVEL_CHROMIUM} : {})});
    const page = await browser.newPage({viewport:{width:1366,height:900}});
    const errors = [];
    let sdkRequests = 0;
    let loadedBasemap = false;
    page.on("response", response => {
      const url = new URL(response.url());
      if (response.ok() && url.hostname.endsWith(".googleapis.com") &&
          (/\/maps\/vt(?:\/|$)/.test(url.pathname) || /Get(?:VectorTile|MapImage)/.test(url.pathname))) loadedBasemap = true;
    });
    page.on("request", request => {
      if (request.url().startsWith("https://maps.googleapis.com/maps/api/js?")) sdkRequests++;
    });
    page.on("console", message => {
      const error = message.text().match(/Google Maps JavaScript API error:\s*(\w+)/);
      if (error) errors.push(error[1]);
    });
    page.on("pageerror", e => errors.push(e.message));
    page.on("dialog",d => d.accept());
    await page.goto(`${url}/?trip=list`);
    expect((await page.request.get(`${url}/api/v1/map/config`)).status()).toBe(401);
    await page.locator("#key-input").fill(key);
    await page.locator("#login-form button").click();
    const root = page.locator("#travel-view");
    const click = text => root.getByRole("button",{name:text,exact:true}).click();
    await expect(root.getByRole("button",{name:"＋ 새 여행",exact:true})).toBeVisible();
    expect(sdkRequests).toBe(0);
    const config = await page.request.get(`${url}/api/v1/map/config`);
    expect(config.status()).toBe(mapsKeyFile ? 200 : 503);
    if (mapsKeyFile) {
      expect(config.headers()["cache-control"]).toContain("no-store");
      await page.locator('[data-view="map"]').click();
      await expect(page.locator("#map .gm-style")).toBeVisible({timeout:30000});
      await page.locator("#map .photo-map-marker").first().click();
      await expect.poll(() => loadedBasemap, {timeout:30000, message:"Google 기본 지도 타일 응답"}).toBe(true);
      await expect(page.locator("#map-panel-items .cell").first()).toBeVisible();
      await page.locator("#map-panel-close").click();
      await page.locator('[data-view="timeline"]').click();
      await page.locator(".day-journey-btn").first().click();
      await page.locator("#day-map .photo-map-marker").first().click();
      await expect(page.locator("#day-strip .just-viewed")).toHaveCount(1);
      await page.locator("#day-viewer-close").click();
      await page.locator('[data-view="travel"]').click();
      expect(sdkRequests).toBe(1);
    }
    await click("＋ 새 여행");
    await root.getByLabel("여행 제목").fill("브라우저 여행");
    await root.getByLabel("시작일").fill("2025-01-01");
    await root.getByLabel("종료일").fill("2025-01-03");
    await click("사진 검색");
    await expect(root.locator(".tr-save strong")).toContainText("2장 중 2장");
    await upload(3);
    const latePhoto = new DatabaseSync(path.join(dir,"data","db","photos.db"));
    try {
      latePhoto.exec("PRAGMA busy_timeout=5000");
      latePhoto.prepare("UPDATE assets SET gps_lat=?, gps_lon=? WHERE id=?").run(35,139,3);
    } finally { latePhoto.close(); }
    await click("여행 만들기");
    await expect(root.locator(".tr-stats")).toContainText("2장");
    await click("대표 사진 변경");
    const coverPicker = root.getByRole("dialog");
    await expect(coverPicker.locator('[aria-current="true"] img')).toHaveAttribute("src",/assets\/1\/thumb/);
    await coverPicker.getByRole("button",{name:"취소"}).click();
    await expect(root.locator(".tr-hero img")).toHaveAttribute("src",/assets\/1\/thumb/);
    await click("대표 사진 변경");
    await coverPicker.locator(".tr-grid button").nth(1).click();
    await expect(root.locator(".tr-hero img")).toHaveAttribute("src",/assets\/2\/thumb/);
    await page.reload();
    await expect(root.locator(".tr-hero img")).toHaveAttribute("src",/assets\/2\/thumb/);
    await click("감성 앨범");
    await expect(root.locator(".tr-album-cover img")).toHaveAttribute("src",/assets\/2\/thumb/);
    await expect(root.locator(".tr-view-nav").getByRole("button",{name:"← 여행 목록"})).toBeVisible();
    await click("← 여행 목록");
    await expect(root.locator(".tr-trip img")).toHaveAttribute("src",/assets\/2\/thumb/);
    await root.locator(".tr-trip").click();
    await expect.poll(async () => (await page.request.get(`${url}/api/v1/assets/1/thumb?size=1600`)).status(),
      {timeout:30000}).toBe(200);
    await root.locator("#tr-photos .tr-grid button").first().click();
    await expect(page.locator("#lightbox")).toBeVisible();
    await expect.poll(() => page.locator("#lb-content img").evaluate(img => img.complete && img.naturalWidth > 0)).toBe(true);
    await page.locator("#lb-close").click();
    if (mapsKeyFile) await root.locator(".photo-map-marker").first().click();
    else {
      await root.locator("#tr-position summary").click();
      await root.locator("#tr-position details button").first().click();
    }
    await expect(page.locator("#lightbox")).toBeVisible().catch(async err => {
      throw Error(`${err.message}\n촬영 위치 화면: ${await root.locator("#tr-position").innerText()}\n${errors.join("\n")}`);
    });
    await page.locator("#lb-close").click();
    await page.reload();
    await expect(root.locator("#tr-photos .tr-grid button")).toHaveCount(2);
    await click("여행 지도");
    await expect(root.getByRole("status")).toHaveText("GPS 사진 2장 · 촬영 좌표 2곳");
    await expect(root.locator(".tr-location-results .tr-view-photo")).toHaveCount(2);
    const location = root.getByRole("combobox",{name:"촬영 지점"});
    const namedOption = location.locator("option").filter({hasText:/^\d+\. .+ 인근 \(.+\) · 사진/}).first();
    await expect(namedOption).toBeAttached({timeout:15000});
    if (mapsKeyFile) {
      await expect(root.getByRole("button",{name:await namedOption.textContent(), exact:true})).toHaveCount(1);
    }
    if (mapsKeyFile) await root.locator(".photo-map-marker").first().click();
    else await root.getByRole("combobox",{name:"촬영 지점"}).selectOption("35,139");
    await expect(root.locator(".tr-location-results .tr-view-photo")).toHaveCount(1);
    await root.locator(".tr-location-results .tr-view-photo").click();
    await expect(page.locator("#lightbox")).toBeVisible();
    await page.locator("#lb-close").click();
    const date = root.getByLabel("촬영 날짜");
    const prevDay = root.getByRole("button",{name:"이전 날짜",exact:true});
    const nextDay = root.getByRole("button",{name:"다음 날짜",exact:true});
    await nextDay.click();
    await expect(date).toHaveValue("2025-01-01");
    await expect(prevDay).toBeDisabled();
    await nextDay.click();
    await expect(date).toHaveValue("2025-01-02");
    await expect(root.getByRole("status")).toHaveText("위치 정보가 있는 여행 사진이 없어요.");
    await click("전체 기간");
    await prevDay.click();
    await expect(date).toHaveValue("2025-01-03");
    await expect(nextDay).toBeDisabled();
    await prevDay.click();
    await expect(date).toHaveValue("2025-01-02");
    await date.fill("2025-01-01");
    await expect(root.locator(".tr-location-results .tr-view-photo")).toHaveCount(2);
    await page.reload();
    await expect(root.getByRole("button",{name:"여행 지도",exact:true})).toHaveAttribute("aria-pressed","true");
    await click("감성 앨범");
    await expect(root.locator(".tr-album-grid button")).toHaveCount(2);
    await page.reload();
    await expect(root.getByRole("button",{name:"감성 앨범",exact:true})).toHaveAttribute("aria-pressed","true");
    await root.locator(".tr-album-grid button").first().click();
    await page.locator("#lb-next").click();
    await expect(page.locator("#lb-caption")).toContainText("120002");
    await page.locator("#lb-close").click();
    await page.setViewportSize({width:390,height:844});
    if (await root.evaluate(el => el.scrollWidth > el.clientWidth)) throw Error("모바일 앨범 너비 초과");
    await click("대시보드");
    await click("사진 추가 · 제외");
    await click("미포함 사진 검색");
    await root.locator(".tr-columns section").last().locator(".tr-tile input").check();
    await root.locator(".tr-columns section").first().locator(".tr-tile input").first().check();
    await expect(root.locator(".tr-save strong")).toContainText("추가 1장 · 제외 1장");
    if (await root.evaluate(el => el.getBoundingClientRect().right > innerWidth)) throw Error("모바일 화면 너비 초과");
    await click("취소");
    await expect(root.locator("#tr-photos .tr-grid button")).toHaveCount(2);
    await click("사진 추가 · 제외");
    await click("미포함 사진 검색");
    await root.locator(".tr-columns section").last().locator(".tr-tile input").check();
    await click("변경 사항 저장");
    await expect(root.locator("#tr-photos .tr-grid button")).toHaveCount(3);
    await click("Day 2 · 01-02 · 0장");
    await expect(root.locator("#tr-photos")).toContainText("연결된 사진이 없어요");
    await click("메모 편집");
    const dialog = root.getByRole("dialog");
    await dialog.getByLabel("메모",{exact:true}).fill("휴식");
    await dialog.getByRole("button",{name:"저장",exact:true}).click();
    await expect(root.locator("#tr-note")).toContainText("휴식");
    await click("감성 앨범");
    await expect(root.locator(".tr-album-grid button")).toHaveCount(3);
    await expect(root.getByRole("button",{name:"이전 날 기록"})).toBeDisabled();
    await expect(root.getByRole("button",{name:"다음 날 기록"}).locator("svg")).toBeVisible();
    await click("다음 날 기록");
    await expect(root.getByRole("button",{name:"다음 날 기록"})).toBeDisabled();
    await expect(root.locator(".tr-chapter")).toContainText("휴식");
    await expect(root.locator(".tr-chapter")).toContainText("이날은 메모만 남겼어요.");
    await click("여행 지도");
    await expect(root.getByRole("status")).toHaveText("GPS 사진 3장 · 촬영 좌표 2곳");
    await root.getByRole("combobox",{name:"촬영 지점"}).selectOption("35,139");
    await expect(root.locator(".tr-location-results .tr-view-photo")).toHaveCount(2);
    if (await root.evaluate(el => el.scrollWidth > el.clientWidth)) throw Error("모바일 지도 너비 초과");
    await click("대시보드");
    await root.locator("#tr-events section").last().getByRole("button",{name:"＋ 등록"}).click();
    await dialog.getByLabel("숙소명").fill("테스트 숙소");
    await dialog.getByRole("button",{name:"저장",exact:true}).click();
    await expect(root.locator("#tr-events")).toContainText("테스트 숙소");
    await root.locator("#tr-events section").first().getByRole("button",{name:"＋ 등록"}).click();
    for (const [label,value] of [["항공사","가족 항공"],["편명","TEST1"],["출발 공항","ICN"],["도착 공항","LAX"],
      ["출발 현지 일시","2025-01-01T12:00"],["도착 현지 일시","2025-01-01T06:00"],
      ["출발 UTC 오프셋","+09:00"],["도착 UTC 오프셋","-08:00"]]) {
      await dialog.getByLabel(label,{exact:true}).fill(value);
    }
    await dialog.getByRole("button",{name:"저장",exact:true}).click();
    await expect(root.locator("#tr-events")).toContainText("TEST1");
    await click("여행 정보 편집");
    await root.getByLabel("목적지").fill("여행지");
    await click("대표 사진 변경");
    await dialog.locator(".tr-grid button").nth(1).click();
    await click("여행 정보 저장");
    await expect(root.locator(".tr-hero img")).toHaveAttribute("src",/assets\/2\/thumb/);
    await click("사진 추가 · 제외");
    await root.locator(".tr-tile input").nth(1).check();
    await click("변경 사항 저장");
    await expect(root.locator(".tr-hero img")).toHaveAttribute("src",/assets\/1\/thumb/);
    if (!(await page.request.get(`${url}/api/v1/assets/2/file`)).ok()) throw Error("제외한 원본 조회 실패");
    await click("여행 지도");
    await expect(root.getByRole("status")).toHaveText("GPS 사진 2장 · 촬영 좌표 1곳");
    await click("감성 앨범");
    await expect(root.locator(".tr-album-grid button")).toHaveCount(2);
    await expect(root.locator(".tr-album-grid img[src*='/assets/2/']")).toHaveCount(0);
    await click("← 여행 목록");
    await expect(root.getByRole("link",{name:/브라우저 여행/})).toContainText("사진 2장");
    // 48장 경계를 넘겨 페이지 밖 ID와 날짜별 체크박스가 같은 선택 집합을 사용하는지 확인한다.
    for (let n=4; n<=50; n++) await upload(n);
    await click("＋ 새 여행");
    await root.getByLabel("여행 제목").fill("페이지 여행");
    await root.getByLabel("시작일").fill("2025-01-01");
    await root.getByLabel("종료일").fill("2025-01-01");
    await click("사진 검색");
    await expect(root.locator(".tr-save strong")).toContainText("50장 중 50장");
    await expect(root.locator(".tr-tile")).toHaveCount(48);
    await click("다음");
    await root.locator("h4 input").uncheck();
    await expect(root.locator(".tr-save strong")).toContainText("50장 중 0장");
    await root.locator(".tr-tile input").last().check();
    await click("이전");
    await root.locator(".tr-tile input").first().check();
    await click("여행 만들기");
    await expect(root.locator("#tr-photos .tr-grid button")).toHaveCount(2);
    await click("여행 정보 편집");
    await click("이 여행 삭제");
    await expect(root.locator(".tr-trip")).toHaveCount(1);
    await upload(51);
    await expect.poll(async () => (await page.request.get(`${url}/api/v1/assets/51/thumb?size=1600`)).status(),
      {timeout:60000}).toBe(200);
    const spreadTrip = await page.request.post(`${url}/api/v1/trips`, {data:{
      info:{title:"여러 쪽 앨범",start:"2025-01-01",end:"2025-01-01"},photoIds:Array.from({length:51},(_,i)=>i+1)}});
    if (!spreadTrip.ok()) throw Error("앨범 검증 여행 생성 실패");
    await page.goto(`${url}/?trip=${(await spreadTrip.json()).id}/album`);
    await expect(root.locator(".tr-album-grid button")).toHaveCount(50);
    await click("다음 사진 묶음");
    await expect(root.locator(".tr-album-grid button")).toHaveCount(1);
    await expect(root.locator(".tr-album-grid img")).toHaveAttribute("src",/assets\/51\/thumb/);
    await click("이전 사진 묶음");
    await expect(root.locator(".tr-album-grid button")).toHaveCount(50);
    if (errors.length) throw Error(errors.join("\n"));
    if (!mapsKeyFile) expect(sdkRequests).toBe(0);
    console.log("여행 UI 통과 · 데스크톱/모바일, 수동 매핑, 대시보드, 지도·촬영 지점 필터, 날짜별 감성 앨범·페이지·뷰어");
  } finally {
    if (browser) await browser.close();
    if (server.exitCode === null) server.kill();
    await stopped;
    if (path.dirname(path.resolve(dir)) === path.resolve(os.tmpdir()) && path.basename(dir).startsWith("homephoto-travel-"))
      await fs.rm(dir,{recursive:true,force:true,maxRetries:5,retryDelay:200});
  }
}
run().catch(e=>{console.error(String(e.stack || e).replace(/AIza[0-9A-Za-z_-]{35}/g,"[maps key]"));process.exitCode=1;});
