"use strict";

// Runs in the page when the popup opens, and only then. Looks for the video on
// it and answers with what the popup shows: a title, a picture and a length. A
// page with several (a feed, a channel, an article) answers with a list.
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

  // ---------- Several videos on one page ----------

  const MOST = 30;
  const clockSeconds = (value) => {
    const time = text(value).match(/^(?:(\d{1,2}):)?(\d{1,2}):(\d{2})$/);
    return time ? (Number(time[1]) || 0) * 3600 + Number(time[2]) * 60 + Number(time[3]) : 0;
  };
  const pictureIn = (element) => {
    const image = [...element.querySelectorAll("img")].find((one) => one.offsetWidth >= 90) || element.querySelector("img");
    return webUrl(element.querySelector("video")?.poster) || webUrl(image?.currentSrc || image?.src);
  };
  // One address per video: where it starts and which list it came from do not matter.
  const videoAddress = (value) => {
    const address = webUrl(value);
    if (!address) return "";
    const url = new URL(address);
    url.hash = "";
    const id = url.searchParams.get("v");
    if (id) url.search = `?v=${encodeURIComponent(id)}`;
    return url.href;
  };

  // Links with a thumbnail that lead to a video: they carry a length, or their
  // address says so.
  const linkedVideos = () => {
    const groups = new Map();
    for (const link of document.querySelectorAll("a[href]")) {
      const url = videoAddress(link.href);
      if (!url || url === videoAddress(location.href) || !link.offsetWidth) continue;
      if (!groups.has(url)) groups.set(url, []);
      groups.get(url).push(link);
    }
    const list = [];
    for (const [url, links] of groups) {
      const cover = links.find((link) => link.offsetWidth >= 90 && link.offsetHeight >= 50 && (link.querySelector("img, video, picture") || youtubeId(url)));
      if (!cover) continue;
      const { pathname, search } = new URL(url);
      const named = /\/(watch|videos?|shorts|reels?|clips?|embed)(\/|$)/i.test(pathname) && (/\/(watch|videos?|shorts|reels?|clips?|embed)\/[^/]/i.test(pathname) || search);
      const parts = links.flatMap((link) => [...link.querySelectorAll("*")].filter((one) => !one.children.length).concat(link));
      const duration = parts.map((one) => clockSeconds(one.textContent)).find(Boolean) || 0;
      if (!named && !duration) continue;
      const wordy = (value) => {
        const line = text(value);
        return line.length > 2 && !clockSeconds(line) ? line : "";
      };
      const title = links.map((link) => wordy(link.title) || wordy(link.querySelector("h1, h2, h3, h4")?.textContent) || (link.closest("h1, h2, h3, h4") && wordy(link.textContent))).find(Boolean)
        || links.filter((link) => link !== cover).map((link) => wordy(link.textContent)).find(Boolean)
        || wordy(cover.querySelector("img")?.alt) || wordy(cover.getAttribute("aria-label")) || wordy(cover.textContent);
      const id = youtubeId(url);
      list.push({ url, title: title.slice(0, 200), picture: id ? youtubePicture(id) : pictureIn(cover), duration, element: cover });
    }
    return list;
  };

  // Posts in a feed that hold a video. The time of a post links to the post.
  const postedVideos = () => {
    const list = [];
    for (const post of document.querySelectorAll("article, shreddit-post, [role='article']")) {
      const holder = post.querySelector("shreddit-player, shreddit-player-2, video");
      if (!holder || !post.offsetWidth) continue;
      const url = videoAddress(post.getAttribute("permalink") || post.querySelector("a[href] time")?.closest("a")?.href);
      if (!url) continue;
      const title = text(post.getAttribute("post-title")) || text(post.querySelector("h1, h2, h3, [lang]")?.textContent) || pageTitle;
      list.push({ url, title: title.slice(0, 200), picture: webUrl(holder.getAttribute("poster")) || pictureIn(post), duration: seconds(holder.duration), element: post });
    }
    return list;
  };

  // Players from other sites placed in this page, each with its own address.
  const placedVideos = () => {
    const list = [];
    for (const frame of document.querySelectorAll("iframe")) {
      const source = webUrl(frame.src || frame.dataset.src);
      if (!source || frame.offsetWidth * frame.offsetHeight <= 120 * 90) continue;
      const id = youtubeId(source);
      const vimeo = source.match(/player\.vimeo\.com\/video\/(\d+)/)?.[1];
      const dailymotion = source.match(/dailymotion\.com\/embed\/video\/(\w+)/)?.[1];
      const url = id ? `https://www.youtube.com/watch?v=${id}` : vimeo ? `https://vimeo.com/${vimeo}` : dailymotion ? `https://www.dailymotion.com/video/${dailymotion}` : "";
      if (url) list.push({ url, title: text(frame.title).slice(0, 200) || pageTitle, picture: id ? youtubePicture(id) : "", duration: 0, element: frame });
    }
    return list;
  };

  // The answer for a page whose own address is not one video.
  const several = (...finders) => {
    const list = [];
    for (const find of finders) {
      for (const video of find()) if (list.length < MOST && !list.some((other) => other.url === video.url)) list.push(video);
    }
    if (!list.length) return null;
    // Starts at the one being looked at.
    let at = list.findIndex((video) => video.url === videoAddress(location.href));
    if (at < 0) at = list.reduce((best, video, index) => (inView(video.element) > inView(list[best].element) * 1.05 ? index : best), 0);
    return { found: true, loaded, at, videos: list.map(({ element, ...video }) => video) };
  };

  // YouTube: everything follows from the address, which is always current.
  const onYouTube = /(^|\.)youtube\.com$/.test(location.hostname);
  if (onYouTube) {
    const id = youtubeId(location.href);
    if (!id) return several(linkedVideos) || { found: false, loaded };
    const advert = document.querySelector(".ad-showing");
    return {
      found: true,
      loaded,
      // Plain "YouTube" is the page before the video's own title is there.
      title: pageTitle.replace(/(^|\s+-\s+)YouTube( Music)?$/, ""),
      picture: youtubePicture(id),
      duration: advert ? 0 : seconds(player?.duration),
    };
  }

  // A home page or a feed plays videos too, but its address names none of them.
  if (/^\/((home|feed|foryou|following|explore)\/?)?$/.test(location.pathname) && !location.search) return several(postedVideos, linkedVideos, placedVideos) || { found: false, loaded };

  const type = fresh ? meta("og:type") : "";
  const saysVideo = /^(video|music\.song)/i.test(type) || Boolean(fresh && (meta("og:video", "og:video:url", "og:video:secure_url") || /^player$/i.test(meta("twitter:card"))));
  // A video placed in the page from another site.
  const frame = biggest([...document.querySelectorAll("iframe")].filter((element) =>
    /(youtube(-nocookie)?\.com\/embed\/|player\.vimeo\.com\/video\/|dailymotion\.com\/embed|player\.twitch\.tv|streamable\.com\/|embedly|jwplayer|brightcove|wistia)/i.test(element.src || element.dataset.src || "")));
  const frameId = frame ? youtubeId(frame.src || frame.dataset.src) : "";

  const item = fresh ? described : null;
  // A page that does not call itself one video may hold several.
  if (!item && !saysVideo) {
    const list = several(postedVideos, placedVideos, ...(player || wrapped || frame ? [] : [linkedVideos]));
    if (list?.videos.length > 1) return list;
  }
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
