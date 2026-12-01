const {test} = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const {gzipSync} = require("node:zlib");

test("날짜 변경선 양쪽에서 가까운 지명을 찾고 25km 밖의 지명은 제외한다", async () => {
  const requests = [];
  const context = vm.createContext({
    Response, DecompressionStream,
    async fetch(url) {
      requests.push(url);
      const data = url.includes("/0.tsv") ? "0\t-179.99\t동쪽 마을\n" : "0\t179.8\t서쪽 마을\n";
      return new Response(gzipSync(data));
    },
  });
  const script = fs.readFileSync(path.join(__dirname, "../server/src/main/resources/static/travel-places.js"), "utf8");
  const places = vm.runInContext(script + "\ntravelPlaces", context);
  const points = [{lat:0, lon:179.99}, {lat:0, lon:-179.99}];
  await Promise.all([places.load(points), places.load(points)]);
  assert.equal(requests.length, 2);
  assert.match(places.nearby(0, 179.99), /^동쪽 마을 인근/);
  assert.equal(places.nearby(0, -179.99), "동쪽 마을 인근 (0m)");
  assert.equal(places.nearby(1, -179.99), null);
});
