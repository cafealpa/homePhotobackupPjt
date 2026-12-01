"use strict";

const photoMaps = (() => {
  let loading;
  async function load() {
    if (!loading) loading = loadScript().catch(error => { loading = null; throw error; });
    await loading;
  }
  async function loadScript() {
    const config = await (await api("/api/v1/map/config", {cache:"no-store"}, true)).json();
    await new Promise((resolve, reject) => {
      const script = document.createElement("script");
      window.homePhotoMapsReady = () => { delete window.homePhotoMapsReady; resolve(); };
      const params = new URLSearchParams({ key:config.browserKey, callback:"homePhotoMapsReady", loading:"async", v:"quarterly", language:"ko" });
      script.src = `https://maps.googleapis.com/maps/api/js?${params}`;
      script.async = true;
      script.onerror = () => {
        script.remove();
        delete window.homePhotoMapsReady;
        reject(new Error("Google 지도를 불러올 수 없어요. 네트워크 연결을 확인해 주세요."));
      };
      document.head.append(script);
    });
  }
  function create(canvas, options = {}) {
    return new google.maps.Map(canvas, {center:{lat:36.5,lng:127.8}, zoom:7, maxZoom:19,
      streetViewControl:false, mapTypeControl:false, fullscreenControl:false, clickableIcons:false, ...options});
  }
  function fit(map, points, maxZoom, padding = 24) {
    if (!points.length) return;
    const bounds = new google.maps.LatLngBounds();
    for (const p of points) bounds.extend(p);
    if (bounds.getNorthEast().equals(bounds.getSouthWest())) {
      map.setCenter(bounds.getCenter());
      map.setZoom(maxZoom);
    } else {
      google.maps.event.addListenerOnce(map, "idle", () => {
        if (map.getZoom() > maxZoom) map.setZoom(maxZoom);
      });
      map.fitBounds(bounds, padding);
    }
  }
  // 지도 오버레이에 앱의 사진·번호 버튼을 올린다. 별도 클라우드 Map ID가 필요하지 않다.
  function pin(map, position, title, select, content) {
    const overlay = new google.maps.OverlayView();
    const button = document.createElement("button");
    button.type = "button";
    button.className = "photo-map-marker";
    overlay.setTitle = label => {
      button.title = label;
      button.setAttribute("aria-label", label);
    };
    overlay.setTitle(title);
    if (content) button.append(content);
    else button.classList.add("photo-map-dot");
    button.onclick = select;
    google.maps.OverlayView.preventMapHitsAndGesturesFrom(button);
    const point = new google.maps.LatLng(position);
    overlay.onAdd = () => overlay.getPanes().overlayMouseTarget.append(button);
    overlay.draw = () => {
      const xy = overlay.getProjection().fromLatLngToDivPixel(point);
      if (xy) { button.style.left = `${xy.x}px`; button.style.top = `${xy.y}px`; }
    };
    overlay.onRemove = () => button.remove();
    overlay.setMap(map);
    return overlay;
  }
  function clear(pins) {
    for (const pin of pins) pin.setMap(null);
    pins.length = 0;
  }
  return {load, create, fit, pin, clear};
})();
