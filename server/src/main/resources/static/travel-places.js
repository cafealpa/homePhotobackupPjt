"use strict";

const travelPlaces = (() => {
  const bands = new Map();
  const cells = new Map();
  const kmPerDegree = 111.2, radius = 25, latSpan = radius / kmPerDegree, radians = Math.PI / 180;
  const cellKey = (lat, lon) => lat * 360 + ((lon + 180) % 360 + 360) % 360;
  const lonSpanAt = lat => Math.min(180, latSpan / Math.cos(Math.min(90, Math.abs(lat) + latSpan) * radians));

  async function load(points) {
    const needed = new Set();
    for (const {lat, lon} of points) {
      const span = lonSpanAt(lat);
      for (let i = Math.floor((lon + 180 - span) / 30); i <= Math.floor((lon + 180 + span) / 30); i++) {
        needed.add((i + 12) % 12);
      }
    }
    await Promise.all([...needed].map(i => {
      if (!bands.has(i)) bands.set(i, loadBand(i).catch(error => { bands.delete(i); throw error; }));
      return bands.get(i);
    }));
  }

  async function loadBand(band) {
    const response = await fetch(`vendor/geonames/${band}.tsv.gz?v=1`);
    if (!response.ok) throw new Error("지명 자료를 불러올 수 없어요.");
    const blob = await response.blob();
    const signature = new Uint8Array(await blob.slice(0, 2).arrayBuffer());
    const data = signature[0] === 31 && signature[1] === 139
      ? await new Response(blob.stream().pipeThrough(new DecompressionStream("gzip"))).text()
      : await blob.text();
    for (const line of data.trimEnd().split("\n")) {
      if (!line) continue;
      const [latText, lonText, name] = line.split("\t");
      const lat = Number(latText), lon = Number(lonText);
      const key = cellKey(Math.floor(lat), Math.floor(lon));
      if (!cells.has(key)) cells.set(key, []);
      cells.get(key).push({lat, lon, name});
    }
  }

  // Search only grid cells within 25 km, including across the date line.
  function nearby(lat, lon) {
    const lonSpan = lonSpanAt(lat);
    let closest, distance = radius;
    for (let y = Math.floor(lat - latSpan); y <= Math.floor(lat + latSpan); y++) {
      for (let x = Math.floor(lon - lonSpan); x <= Math.floor(lon + lonSpan); x++) {
        for (const place of cells.get(cellKey(y, x)) || []) {
          const deltaLon = ((place.lon - lon + 540) % 360) - 180;
          const km = kmPerDegree * Math.hypot(place.lat - lat, deltaLon * Math.cos((lat + place.lat) / 2 * radians));
          if (km < distance) { distance = km; closest = place; }
        }
      }
    }
    if (!closest) return null;
    const offset = distance < 1 ? `${Math.round(distance * 1000)}m` : `${distance.toFixed(1)}km`;
    return `${closest.name} 인근 (${offset})`;
  }
  return {load, nearby};
})();
