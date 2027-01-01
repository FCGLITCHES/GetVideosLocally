"use strict";

// Runs in the page when the popup opens, and only then. Looks for the video on
// it and answers with what the popup shows: a title, a picture and a length.
// Nothing is kept or sent anywhere; the answer goes to the popup.
(() => {
  const loaded = document.readyState === "complete";
  const text = (value) => String(value || "").replace(/\s+/g, " ").trim();
  const meta = (...names) => {
    for (const name of names) {
      const found = document.querySelector(`meta[property="${name}"], meta[name="${name}"]`);
      const value = text(found?.content);
      if (value) return value;
    }
    return "";
  };
  const webUrl = (value) => {
    if (!value) return "";
    try {
      const url = new URL(value, location.href);
      return /^https?:$/.test(url.protocol) ? url.href : "";
    } catch (_) {
      return "";
    }
  };
  const youtubeId = (value) => {
    try {
      const url = new URL(value, location.href);
      const host = url.hostname.replace(/^(www|m|music)\./, "");
      const id = host === "youtu.be" ? url.pathname.slice(1)
        : /^youtube(-nocookie)?\.com$/.test(host) ? url.searchParams.get("v") || url.pathname.match(/^\/(?:shorts|live|embed|v)\/([^/]+)/)?.[1]
        : "";
      return /^[\w-]{11}$/.test(id || "") ? id : "";
    } catch (_) {
      return "";
    }
  };
  const youtubePicture = (id) => `https://i.ytimg.com/vi/${id}/mqdefault.jpg`;

  // Sites that change page without loading a new one (YouTube, TikTok) leave
  // the first page's tags behind. Tags only count while they name this page.
  const samePage = (value) => {
    const url = webUrl(value);
    if (!url) return true;
    const clean = (address) => decodeURIComponent(new URL(address).pathname).replace(/\/+$/, "").toLowerCase();
    try {
      return clean(url) === clean(location.href);
    } catch (_) {
      return true;
    }
  };
  const fresh = samePage(meta("og:url") || document.querySelector('link[rel="canonical"]')?.href);

  // The video someone is looking at: the biggest one in view.
  const inView = (element) => {
    const box = element.getBoundingClientRect();
    const width = Math.min(box.right, innerWidth) - Math.max(box.left, 0);
    const height = Math.min(box.bottom, innerHeight) - Math.max(box.top, 0);
    return width > 0 && height > 0 ? width * height : 0;
  };
  const biggest = (elements) => {
    const sized = [...elements].map((element) => ({ element, area: inView(element), size: element.offsetWidth * element.offsetHeight }));
    // Tiny ones are icons and sounds of the page itself.
    return sized.filter(({ element, size }) => size > 120 * 90 ).sort((a, b) => b.area - a.area || b.size - a.size)[0]?.element || null;
  };
  // Reddit keeps its video inside an element of its own.
  const wrapped = biggest(document.querySelectorAll("shreddit-player, shreddit-player-2"));
  const player = biggest(document.querySelectorAll("video")) || wrapped?.shadowRoot?.querySelector("video") || null;

  // A still of the video itself, for pages that offer no picture. A protected
  // video or one from another site refuses this, and an empty one is skipped.
  const still = () => {
    try {
      if (!player || player.readyState < 2 || !player.videoWidth) return "";
      const canvas = document.createElement("canvas");
      canvas.width = 480;
      canvas.height = Math.round((480 * player.videoHeight) / player.videoWidth);
      const context = canvas.getContext("2d");
      context.drawImage(player, 0, 0, canvas.width, canvas.height);
      const { data } = context.getImageData(0, 0, canvas.width, canvas.height);
      let bright = 0;
      for (let at = 0; at < data.length; at += 4096) bright = Math.max(bright, data[at], data[at + 1], data[at + 2]);
      return bright > 24 ? canvas.toDataURL("image/jpeg", 0.8) : "";
    } catch (_) {
      return "";
    }
  };

  // What the page says about itself for search engines.
  const described = (() => {
    const isVideo = (item) => [].concat(item?.["@type"] || []).some((type) => /^(VideoObject|Movie|TVEpisode|Clip|MusicRecording|AudioObject|PodcastEpisode)$/.test(type));
    for (const script of document.querySelectorAll('script[type="application/ld+json"]')) {
      try {
        const queue = [JSON.parse(script.textContent)];
        for (let step = 0; queue.length && step < 500; step += 1) {
          const item = queue.shift();
          if (Array.isArray(item)) queue.push(...item);
          else if (item && typeof item === "object") {
            if (isVideo(item)) return item;
            queue.push(...[item["@graph"], item.video, item.mainEntity].filter(Boolean));
          }
        }
      } catch (_) {
        // Not valid JSON: the page's own mistake.
      }
    }
    return null;
  })();

  const seconds = (value) => {
    if (Number.isFinite(value) && value > 0 && value < 360000) return Math.round(value);
    const parts = String(value || "").match(/^P(?:(\d+)D)?T?(?:(\d+)H)?(?:(\d+)M)?(?:([\d.]+)S)?$/);
    return parts ? Math.round((Number(parts[1]) || 0) * 86400 + (Number(parts[2]) || 0) * 3600 + (Number(parts[3]) || 0) * 60 + (Number(parts[4]) || 0)) : 0;
  };
  const firstPicture = (value) => {
    const one = Array.isArray(value) ? value[0] : value;
    return typeof one === "string" ? one : one?.url || one?.contentUrl || "";
  };
  const pageTitle = text(document.title).replace(/^\(\d+\+?\)\s*/, "");

  // YouTube: everything follows from the address, which is always current.
  const onYouTube = /(^|\.)youtube\.com$/.test(location.hostname);
  if (onYouTube) {
    const id = youtubeId(location.href);
    if (!id) return { found: false, loaded };
    const advert = document.querySelector(".ad-showing");
    return {
      found: true,
      loaded,
      title: pageTitle.replace(/\s+-\s+YouTube( Music)?$/, ""),
      picture: youtubePicture(id),
      duration: advert ? 0 : seconds(player?.duration),
    };
  }

  // A home page or a feed plays videos too, but its address names none of them.
  if (/^\/((home|feed|foryou|following|explore)\/?)?$/.test(location.pathname) && !location.search) return { found: false, loaded };

  const type = fresh ? meta("og:type") : "";
  const saysVideo = /^(video|music\.song)/i.test(type) || Boolean(fresh && (meta("og:video", "og:video:url", "og:video:secure_url") || /^player$/i.test(meta("twitter:card"))));
  // A video placed in the page from another site.
  const frame = biggest([...document.querySelectorAll("iframe")].filter((element) =>
    /(youtube(-nocookie)?\.com\/embed\/|player\.vimeo\.com\/video\/|dailymotion\.com\/embed|player\.twitch\.tv|streamable\.com\/|embedly|jwplayer|brightcove|wistia)/i.test(element.src || element.dataset.src || "")));
  const frameId = frame ? youtubeId(frame.src || frame.dataset.src) : "";

  const item = fresh ? described : null;
  if (!player && !wrapped && !frame && !item && !saysVideo) return { found: false, loaded };
  const picture = webUrl(firstPicture(item?.thumbnailUrl || item?.image) || "") ||
    (fresh ? webUrl(meta("og:image:secure_url", "og:image", "twitter:image")) : "");
  return {
    found: true,
    loaded,
    title: text(item?.name) || (fresh && meta("og:title", "twitter:title")) || pageTitle,
    picture: webUrl(player?.poster || wrapped?.getAttribute("poster")) || picture || (frameId && youtubePicture(frameId)) || still(),
    duration: seconds(player?.duration) || seconds(item?.duration),
  };
})();
