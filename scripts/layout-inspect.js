"use strict";

// Runs inside the page (Playwright page.evaluate). Looks at every piece of
// visible text and reports what a reader would notice in any language:
//
//   clipped     text cut off by a parent that hides overflow (labels, buttons)
//   truncated   text shortened with "..." where the full text matters
//   spills      text sticking out of its own button, pill or card
//   offscreen   text partly past the edge of the window
//   overlap     two pieces of text drawn on top of each other
//   broken-word a word split across two lines with no hyphen
//   tiny        text below a readable size for its script
//   cramped     wrapped lines too close together for the script's marks
//   contrast    text too faint against its background (WCAG AA)
//
// Form controls count too: a placeholder, a value the app fills in and the
// chosen option of a closed list are checked for size and contrast, and a
// placeholder, button value or chosen option for being cut off.
//
// Self-contained on purpose: Playwright serialises the function into the page.
function inspectLayout(options = {}) {
  const lang = options.lang || document.documentElement.lang || "en";
  const truncateOk = (options.truncateOk || []).join(",") || null;
  const skip = ["script", "style", "noscript", "template", "title", "option", "svg"].join(",");
  const spaced = !/^(ja|zh|th)/.test(lang); // scripts that break between words at spaces
  const findings = [];

  const describe = (element) => {
    const parts = [];
    for (let node = element; node && node !== document.body && parts.length < 3; node = node.parentElement) {
      if (node.id) {
        parts.unshift(`#${node.id}`);
        break;
      }
      const cls = typeof node.className === "string" ? node.className.trim().split(/\s+/).filter(Boolean).slice(0, 2) : [];
      parts.unshift(node.tagName.toLowerCase() + (cls.length ? `.${cls.join(".")}` : ""));
    }
    return parts.join(" > ");
  };
  const report = (kind, element, text, detail = {}) =>
    findings.push({ kind, element: describe(element), text: text.replace(/\s+/g, " ").trim().slice(0, 70), ...detail });

  // Scripts whose vowel marks sit far above or below the line.
  const TALL = /[؀-ۿݐ-ݿࢠ-ࣿऀ-ॿঀ-৿஀-௿ఀ-౿฀-๿]/;
  const COMPLEX = /[؀-ۿऀ-෿฀-๿぀-ヿ㐀-鿿가-힯]/;
  const NASTALIQ = lang === "ur";

  const isHiddenForReaders = (element) => {
    for (let node = element; node && node !== document.documentElement; node = node.parentElement) {
      const style = getComputedStyle(node);
      if (style.clip && style.clip !== "auto" && /rect\(0(px)?,? 0(px)?/.test(style.clip)) return true; // screen-reader only
      if (style.clipPath && /inset\(50%|circle\(0/.test(style.clipPath)) return true;
      const rect = node.getBoundingClientRect();
      if (style.overflow !== "visible" && (rect.width <= 2 || rect.height <= 2)) return true;
    }
    return false;
  };

  const NO_CONTRAST = ":disabled, [aria-disabled='true'], .disabled, .logo";
  const parseColor = (value) => {
    const m = String(value || "").match(/rgba?\(([^)]+)\)/);
    if (!m) return null;
    const [r, g, b, a = 1] = m[1].split(/[\s,/]+/).filter(Boolean).map(Number);
    return { r, g, b, a };
  };
  const contrastNeed = (style) => {
    const size = parseFloat(style.fontSize);
    return size >= 24 || (size >= 18.66 && parseInt(style.fontWeight, 10) >= 700) ? 3 : 4.5;
  };
  // Contrast of text in `color` drawn in `holder` (at `rects`) against the first
  // solid background behind it, or against what is really painted there when the
  // parent chain is not enough. null when it cannot be told (a photo or gradient).
  // A background image that cannot paint behind the text, like the small arrow at
  // one end of a list: a single picture that does not repeat, has a set width and
  // sits clear of every text rectangle. Anything else might be behind the text.
  const imageClearOf = (node, s, rects) => {
    if (!/^url\([^)]*\)$/.test(s.backgroundImage.trim()) || !/^no-repeat( no-repeat)?$/.test(s.backgroundRepeat.trim())) return false;
    const width = s.backgroundSize.match(/^([\d.]+)px/);
    if (!width) return false;
    const box = node.getBoundingClientRect();
    const left = box.left + parseFloat(s.borderLeftWidth);
    const room = box.width - parseFloat(s.borderLeftWidth) - parseFloat(s.borderRightWidth);
    const w = parseFloat(width[1]);
    const pos = s.backgroundPositionX.trim();
    let x;
    let m;
    if ((m = pos.match(/^(-?[\d.]+)px$/))) x = +m[1];
    else if ((m = pos.match(/^(-?[\d.]+)%$/))) x = ((room - w) * m[1]) / 100;
    else if ((m = pos.match(/^right (-?[\d.]+)px$/))) x = room - w - m[1];
    else if ((m = pos.match(/^left (-?[\d.]+)px$/))) x = +m[1];
    else return false;
    const from = left + x;
    const to = from + w;
    return rects.every((rect) => rect.right <= from - 1 || rect.left >= to + 1);
  };
  const contrastFor = (holder, color, style, rects) => {
    const fg = parseColor(color);
    if (!fg) return null;
    let opacity = 1;
    const layers = [];
    for (let node = holder; node; node = node.parentElement) {
      const s = getComputedStyle(node);
      opacity *= parseFloat(s.opacity);
      if (s.backgroundImage !== "none" && node !== document.documentElement && !imageClearOf(node, s, rects)) return null;
      const bg = parseColor(s.backgroundColor);
      if (bg && bg.a > 0) {
        layers.push(bg);
        if (bg.a >= 1) break;
      }
    }
    const contrastOf = (stack) => {
      let base = { r: 255, g: 255, b: 255 };
      for (const layer of [...stack].reverse()) {
        base = { r: layer.r * layer.a + base.r * (1 - layer.a), g: layer.g * layer.a + base.g * (1 - layer.a), b: layer.b * layer.a + base.b * (1 - layer.a) };
      }
      const alpha = fg.a * opacity;
      const shown = { r: fg.r * alpha + base.r * (1 - alpha), g: fg.g * alpha + base.g * (1 - alpha), b: fg.b * alpha + base.b * (1 - alpha) };
      const lum = ({ r, g, b }) =>
        [r, g, b].map((v) => ((v /= 255) <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)).reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i], 0);
      const [hi, lo] = [lum(shown), lum(base)].sort((a, b) => b - a);
      return (hi + 0.05) / (lo + 0.05);
    };
    // What is really painted under the text: a photo, video or gradient on a sibling
    // layer does not show up in the parent chain. null when it cannot be told.
    const paintedBehind = () => {
      const rect = rects[0];
      const savedY = scrollY;
      const offView = rect.top < 0 || rect.bottom > innerHeight;
      if (offView) window.scrollTo({ top: rect.top + scrollY - innerHeight / 2, behavior: "instant" });
      const now = [...holder.getClientRects()][0] || rect;
      const x = Math.min(Math.max(now.left + Math.min(now.width / 2, 12), 0), innerWidth - 1);
      const y = Math.min(Math.max(now.top + now.height / 2, 0), innerHeight - 1);
      const stack = document.elementsFromPoint(x, y);
      if (offView) window.scrollTo({ top: savedY, behavior: "instant" });
      const start = stack.findIndex((el) => el === holder || holder.contains(el));
      if (start < 0) return null;
      const found = [];
      for (const el of stack.slice(start)) {
        if (el !== holder && holder.contains(el)) continue;
        const s = getComputedStyle(el);
        if (/^(img|video|canvas|picture|iframe|svg)$/i.test(el.tagName) || (s.backgroundImage !== "none" && el !== document.documentElement)) return null;
        // Layers drawn by ::before/::after (a tint or gradient over a card).
        for (const pseudo of ["::after", "::before"]) {
          const ps = getComputedStyle(el, pseudo);
          if (ps.content === "none" || ps.display === "none") continue;
          if (ps.backgroundImage !== "none") return null;
          const pbg = parseColor(ps.backgroundColor);
          if (pbg && pbg.a > 0) found.push({ ...pbg, a: pbg.a * parseFloat(ps.opacity) });
        }
        if (found.some((layer) => layer.a >= 1)) break;
        const bg = parseColor(s.backgroundColor);
        if (bg && bg.a > 0) {
          found.push(bg);
          if (bg.a >= 1) break;
        }
      }
      return found;
    };
    let ratio = contrastOf(layers);
    if (ratio < contrastNeed(style)) {
      const behind = paintedBehind();
      ratio = behind ? contrastOf(behind) : Infinity;
    }
    return ratio;
  };

  // Every visible text node, grouped by the element that holds it.
  const holders = new Map();
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (!node.textContent.trim()) continue;
    const parent = node.parentElement;
    if (!parent || parent.closest(skip)) continue;
    if (!parent.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) continue;
    if (!holders.has(parent)) holders.set(parent, []);
    holders.get(parent).push(node);
  }

  const lines = []; // { rect, holder } for the overlap pass
  const range = document.createRange();
  for (const [holder, nodes] of holders) {
    if (isHiddenForReaders(holder)) continue;
    const style = getComputedStyle(holder);
    const text = nodes.map((node) => node.textContent).join("");
    let rects = [];
    for (const node of nodes) {
      range.selectNodeContents(node);
      rects.push(...[...range.getClientRects()].filter((rect) => rect.width > 0.5 && rect.height > 0.5));
    }
    if (!rects.length) continue;

    // Clipping: walk up to the first parent that scrolls or hides overflow.
    let state = "shown";
    let clipper = null;
    let truncatedOnPurpose = false;
    for (let node = holder; node && node !== document.documentElement; node = node.parentElement) {
      const s = getComputedStyle(node);
      const scrollX = /auto|scroll/.test(s.overflowX);
      const scrollY = /auto|scroll/.test(s.overflowY);
      const hideX = /hidden|clip/.test(s.overflowX);
      const hideY = /hidden|clip/.test(s.overflowY);
      if (!scrollX && !scrollY && !hideX && !hideY) {
        if (s.position === "fixed") break;
        continue;
      }
      const box = node.getBoundingClientRect();
      const inner = {
        left: box.left + parseFloat(s.borderLeftWidth),
        right: box.right - parseFloat(s.borderRightWidth),
        top: box.top + parseFloat(s.borderTopWidth),
        bottom: box.bottom - parseFloat(s.borderBottomWidth),
      };
      const clipX = scrollX || hideX;
      const clipY = scrollY || hideY;
      const outsideX = (rect) => rect.right <= inner.left + 1 || rect.left >= inner.right - 1;
      const outsideY = (rect) => rect.bottom <= inner.top + 1 || rect.top >= inner.bottom - 1;
      // First the part a reader can scroll to: text scrolled away is not a problem.
      const scrolledAway = (rect) => (scrollX && outsideX(rect)) || (scrollY && outsideY(rect));
      const inView = rects.filter((rect) => !scrolledAway(rect));
      if (!inView.length) {
        state = "hidden";
        break;
      }
      const cutAway = (rect) => (hideX && outsideX(rect)) || (hideY && outsideY(rect));
      const kept = inView.filter((rect) => !cutAway(rect));
      // A box folded shut (or the 1px box of text meant only for screen readers)
      // hides its text on purpose. Anywhere else, text pushed fully past an edge
      // that does not scroll is cut off, not hidden.
      const folded = (hideX && inner.right - inner.left < 4) || (hideY && inner.bottom - inner.top < 4);
      if (!kept.length && folded) {
        state = "hidden";
        break;
      }
      // An axis that hides overflow cuts text off, even when the other axis scrolls
      // (a list that scrolls down but hides what runs past its sides).
      const cutX = hideX && (inView.some((rect) => outsideX(rect)) || kept.some((rect) => rect.left < inner.left - 1 || rect.right > inner.right + 1));
      const cutY = hideY && (inView.some((rect) => outsideY(rect)) || kept.some((rect) => rect.top < inner.top - 2 || rect.bottom > inner.bottom + 2));
      if (cutX || cutY) {
        state = "clipped";
        clipper = node;
        for (let n = holder; n; n = n.parentElement) {
          const ns = getComputedStyle(n);
          if (ns.textOverflow === "ellipsis" || (ns.webkitLineClamp && ns.webkitLineClamp !== "none")) truncatedOnPurpose = true;
          if (n === node) break;
        }
        break;
      }
      // A scrolling list or swipe row: only the part in view matters.
      rects = kept.map((rect) => {
        const left = scrollX ? Math.max(rect.left, inner.left) : rect.left;
        const right = scrollX ? Math.min(rect.right, inner.right) : rect.right;
        const top = scrollY ? Math.max(rect.top, inner.top) : rect.top;
        const bottom = scrollY ? Math.min(rect.bottom, inner.bottom) : rect.bottom;
        return new DOMRect(left, top, Math.max(0, right - left), Math.max(0, bottom - top));
      });
      if (s.position === "fixed") break;
    }
    if (state === "hidden") continue;
    // Decorative copies hidden from screen readers (a scrolling marquee) may run past their edges.
    const decorative = !!holder.closest("[aria-hidden='true']");
    if (state === "clipped" && !decorative) {
      const okToTruncate = truncateOk && holder.closest(truncateOk);
      if (truncatedOnPurpose && okToTruncate) {
        // A file name or title with "...": fine when the full text is one hover away.
        const full = holder.closest("[title]")?.getAttribute("title") || "";
        if (!full.trim()) report("truncated", holder, text, { note: "no tooltip with the full text" });
      } else {
        report(truncatedOnPurpose ? "truncated" : "clipped", holder, text, { by: describe(clipper) });
      }
    }

    // Off the edge of the window.
    if (!decorative && rects.some((rect) => rect.right > innerWidth + 1 || rect.left < -1) && !rects.every((rect) => rect.left >= innerWidth || rect.right <= 0)) {
      report("offscreen", holder, text, { left: Math.round(Math.min(...rects.map((r) => r.left))), right: Math.round(Math.max(...rects.map((r) => r.right))) });
    }

    // Text sticking out of its own visible box (button, pill, card).
    for (let node = decorative ? null : holder; node && node !== document.body; node = node.parentElement) {
      const s = getComputedStyle(node);
      const painted =
        /^(button|select|input|textarea)$/i.test(node.tagName) ||
        /button|tab|switch|menuitem/.test(node.getAttribute("role") || "") ||
        (s.backgroundColor !== "rgba(0, 0, 0, 0)" && s.backgroundColor !== "transparent") ||
        s.backgroundImage !== "none" ||
        ["Top", "Right", "Bottom", "Left"].some((side) => parseFloat(s[`border${side}Width`]) > 0 && s[`border${side}Style`] !== "none");
      if (!painted) {
        if (node !== holder && /absolute|fixed/.test(s.position)) break;
        continue;
      }
      const box = node.getBoundingClientRect();
      const out = rects.filter(
        (rect) => rect.left < box.left - 1.5 || rect.right > box.right + 1.5 || rect.top < box.top - 3 || rect.bottom > box.bottom + 3,
      );
      if (out.length && box.width > 0) report("spills", holder, text, { box: describe(node) });
      break;
    }

    // Readable size and spacing for the script in use.
    const size = parseFloat(style.fontSize);
    const letters = text.replace(/[\s\d\p{P}\p{S}]/gu, "");
    const minSize = COMPLEX.test(text) ? 12 : 11;
    if (letters.length >= 2 && size < minSize && !holder.closest("[aria-hidden='true']")) report("tiny", holder, text, { size });
    const tops = [...new Set(rects.map((rect) => Math.round(rect.top)))];
    if (tops.length > 1 && style.lineHeight !== "normal") {
      const ratio = parseFloat(style.lineHeight) / size;
      // Nastaliq only when the text is set in it (compact controls use Naskh).
      const nastaliq = NASTALIQ && /[؀-ۿ]/.test(text) && /nastaliq|GVL Urdu/i.test(style.fontFamily.split(",")[0]);
      // Large display headings may sit a little tighter than body text.
      const large = size >= 24;
      const need = nastaliq ? 1.7 : TALL.test(text) ? (large ? 1.3 : 1.35) : large ? 1.08 : 1.15;
      if (ratio < need - 0.005) report("cramped", holder, text, { lineHeight: +ratio.toFixed(2), need });
    }

    // Words split across lines (languages that put spaces between words).
    if (spaced && tops.length > 1 && style.hyphens !== "auto") {
      for (const node of nodes) {
        for (const match of node.textContent.matchAll(/[\p{L}\p{M}]{2,24}/gu)) {
          range.setStart(node, match.index);
          range.setEnd(node, match.index + match[0].length);
          const wordTops = new Set([...range.getClientRects()].filter((r) => r.width > 0.5).map((r) => Math.round(r.top)));
          if (wordTops.size > 1) {
            report("broken-word", holder, text, { word: match[0] });
            break;
          }
        }
      }
    }

    // Contrast against what is behind the text, digits included. Logotypes are exempt (WCAG 1.4.3).
    if (!holder.closest(NO_CONTRAST) && /[\p{L}\p{N}]/u.test(text)) {
      const ratio = contrastFor(holder, style.color, style, rects);
      if (ratio !== null && ratio < contrastNeed(style)) report("contrast", holder, text, { ratio: +ratio.toFixed(2) });
    }

    for (const rect of rects) lines.push({ rect, holder, text });
  }
  range.detach();

  // Text inside form controls is not a text node: placeholders, values the app
  // fills in (a folder path) and the chosen option of a closed list.
  const measure = document.createElement("canvas").getContext("2d");
  const textWidth = (value, s) => {
    measure.font = `${s.fontStyle} ${s.fontWeight} ${s.fontSize} ${s.fontFamily}`;
    measure.letterSpacing = s.letterSpacing === "normal" ? "0px" : s.letterSpacing;
    return measure.measureText(value).width;
  };
  const TEXT_INPUT = /^(text|search|url|email|tel|number|password|)$/;
  const BUTTON_INPUT = /^(button|submit|reset)$/;
  for (const control of document.querySelectorAll("input, textarea, select")) {
    if (control.closest("template, [aria-hidden='true']")) continue;
    if (!control.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) || isHiddenForReaders(control)) continue;
    const type = control.tagName === "INPUT" ? (control.getAttribute("type") || "").toLowerCase() : "";
    if (control.tagName === "INPUT" && !TEXT_INPUT.test(type) && !BUTTON_INPUT.test(type)) continue;
    const rect = control.getBoundingClientRect();
    if (rect.width < 1 || rect.height < 1) continue;
    const s = getComputedStyle(control);
    let text = "";
    let style = s;
    let canClip = false;
    let room = control.clientWidth - parseFloat(s.paddingLeft) - parseFloat(s.paddingRight);
    let source = "";
    if (control.tagName === "SELECT") {
      text = control.selectedOptions[0]?.text || "";
      canClip = control.size <= 1 && !control.multiple;
      if (s.appearance !== "none") room -= 20; // the list's own arrow
      source = "chosen option";
    } else if (BUTTON_INPUT.test(type)) {
      text = control.value;
      canClip = true;
      source = "button";
    } else if (!control.value && control.placeholder) {
      text = control.placeholder;
      const ps = getComputedStyle(control, "::placeholder");
      if (ps && ps.color) style = ps;
      // The placeholder's own opacity fades it on top of the field's (which the
      // contrast check already counts through the parent chain).
      const fade = parseFloat(ps?.opacity);
      if (fade < 1) {
        const c = parseColor(ps.color);
        if (c) style = {
            fontStyle: ps.fontStyle,
            fontWeight: ps.fontWeight,
            fontSize: ps.fontSize,
            fontFamily: ps.fontFamily,
            letterSpacing: ps.letterSpacing,
            color: `rgba(${c.r}, ${c.g}, ${c.b}, ${c.a * fade})`,
          };
      }
      canClip = control.tagName === "INPUT";
      source = "placeholder";
    } else if (control.value && (control.readOnly || control.tagName === "INPUT")) {
      // A value the app filled in or the reader typed: it scrolls, so only size and contrast.
      text = control.value;
      source = "value";
    }
    if (!text.trim()) continue;
    const size = parseFloat(style.fontSize);
    const letters = text.replace(/[\s\d\p{P}\p{S}]/gu, "");
    const detail = { in: source };
    if (canClip && room > 0 && textWidth(text, style) > room + 1) {
      const okToTruncate = truncateOk && control.closest(truncateOk);
      if (!okToTruncate) report("clipped", control, text, { ...detail, by: describe(control) });
    }
    if (letters.length >= 2 && size < (COMPLEX.test(text) ? 12 : 11)) report("tiny", control, text, { ...detail, size });
    if (!control.closest(NO_CONTRAST) && /[\p{L}\p{N}]/u.test(text)) {
      // Where the text itself sits, so a picture at the far end (a list's arrow) is not taken to be behind it.
      const padStart = parseFloat(s.direction === "rtl" ? s.paddingRight : s.paddingLeft);
      const shownWidth = Math.min(textWidth(text, style), Math.max(room, 1));
      const textLeft = s.direction === "rtl" ? rect.right - padStart - shownWidth : rect.left + padStart;
      const textRect = { left: textLeft, right: textLeft + shownWidth, top: rect.top, bottom: rect.bottom, width: shownWidth, height: rect.height };
      const ratio = contrastFor(control, style.color, style, [textRect]);
      if (ratio !== null && ratio < contrastNeed(style)) report("contrast", control, text, { ...detail, ratio: +ratio.toFixed(2) });
    }
  }

  // Text drawn over other text.
  lines.sort((a, b) => a.rect.top - b.rect.top);
  const seen = new Set();
  for (let i = 0; i < lines.length; i++) {
    const a = lines[i];
    for (let j = i + 1; j < lines.length && lines[j].rect.top < a.rect.bottom; j++) {
      const b = lines[j];
      if (a.holder === b.holder || a.holder.contains(b.holder) || b.holder.contains(a.holder)) continue;
      const w = Math.min(a.rect.right, b.rect.right) - Math.max(a.rect.left, b.rect.left);
      const h = Math.min(a.rect.bottom, b.rect.bottom) - Math.max(a.rect.top, b.rect.top);
      if (w <= 0 || h <= 0) continue;
      const smaller = Math.min(a.rect.width * a.rect.height, b.rect.width * b.rect.height);
      if ((w * h) / smaller < 0.25) continue;
      // Only when both are actually visible at that spot (not one covered by a dialog).
      const x = Math.max(a.rect.left, b.rect.left) + w / 2;
      const y = Math.max(a.rect.top, b.rect.top) + h / 2;
      const stack = document.elementsFromPoint(x, y);
      const ia = stack.findIndex((el) => a.holder === el || a.holder.contains(el));
      const ib = stack.findIndex((el) => b.holder === el || b.holder.contains(el));
      if (ia < 0 || ib < 0) continue;
      const [top, lower] = ia < ib ? [ia, ib] : [ib, ia];
      const lowerHolder = ia < ib ? b.holder : a.holder;
      const covered = stack.slice(top + 1, lower).some((el) => {
        if (el.contains(lowerHolder)) return false;
        const bg = getComputedStyle(el).backgroundColor;
        return bg !== "rgba(0, 0, 0, 0)" && bg !== "transparent";
      });
      if (covered) continue;
      const key = [describe(a.holder), describe(b.holder)].sort().join("|");
      if (seen.has(key)) continue;
      seen.add(key);
      report("overlap", a.holder, a.text, { with: describe(b.holder), withText: b.text.replace(/\s+/g, " ").trim().slice(0, 50) });
    }
  }

  return {
    lang,
    dir: document.documentElement.dir || getComputedStyle(document.documentElement).direction,
    scrollsSideways: document.documentElement.scrollWidth > innerWidth + 1,
    scrollWidth: document.documentElement.scrollWidth,
    positiveTabindex: [...document.querySelectorAll("[tabindex]")].filter((el) => el.tabIndex > 0).map(describe).slice(0, 10),
    findings,
  };
}

// The element that has focus, as a stable name plus where it is drawn.
function focusedElement() {
  let element = document.activeElement;
  while (element && element.shadowRoot && element.shadowRoot.activeElement) element = element.shadowRoot.activeElement;
  if (!element || element === document.body || element === document.documentElement) return null;
  const path = [];
  for (let node = element; node && node !== document.body; node = node.parentElement) {
    if (node.id) {
      path.unshift(`#${node.id}`);
      break;
    }
    const siblings = node.parentElement ? [...node.parentElement.children].filter((c) => c.tagName === node.tagName) : [];
    path.unshift(`${node.tagName.toLowerCase()}${siblings.length > 1 ? `:nth-of-type(${siblings.indexOf(node) + 1})` : ""}`);
  }
  const rect = element.getBoundingClientRect();
  const hider = () => {
    for (let n = element; n; n = n.parentElement) {
      const s = getComputedStyle(n);
      if (s.opacity === "0" || s.visibility !== "visible" || s.display === "none" || s.contentVisibility === "hidden")
        return `hidden by ${n.tagName.toLowerCase()}${n.className && typeof n.className === "string" ? `.${n.className.trim().split(/\s+/).join(".")}` : ""} (opacity ${s.opacity}, visibility ${s.visibility})`;
    }
    return "invisible or transparent";
  };
  const why = !element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })
    ? hider()
    : !(rect.width > 0 && rect.height > 0)
      ? "no size"
      : !(rect.right > 0 && rect.bottom > 0 && rect.left < innerWidth && rect.top < innerHeight)
        ? `outside the window at ${Math.round(rect.left)},${Math.round(rect.top)}`
        : "";
  const visible = !why;
  // A swipe row scrolls to bring each card in: positions inside it only compare at the same scroll.
  let row = "";
  for (let n = element.parentElement; n && n !== document.body; n = n.parentElement) {
    if (/auto|scroll/.test(getComputedStyle(n).overflowX) && n.scrollWidth > n.clientWidth + 1) {
      row = `${path.slice(0, 2).join(" > ")}@${Math.round(n.scrollLeft)}`;
      break;
    }
  }
  // Page coordinates, so two stops compare even when focusing the second one scrolled the page.
  // Anything pinned to the window (a sticky bar) moves with the window, so it keeps window coordinates.
  let pinned = false;
  for (let n = element; n && n !== document.body; n = n.parentElement) {
    if (/fixed|sticky/.test(getComputedStyle(n).position)) {
      pinned = true;
      break;
    }
  }
  const offsetX = pinned ? 0 : scrollX;
  const offsetY = pinned ? 0 : scrollY;
  return {
    key: path.join(" > "),
    label: (element.getAttribute("aria-label") || element.textContent || element.value || element.placeholder || "").replace(/\s+/g, " ").trim().slice(0, 40),
    x: offsetX + rect.left + rect.width / 2,
    y: offsetY + rect.top + rect.height / 2,
    h: rect.height,
    visible,
    why,
    row,
  };
}

// Tab order rules, given the order walked in this language and in English.
//   - focus never lands on something the reader cannot see
//   - the same controls in the same order as English
//   - across a row, the order follows the reading direction (mirrored in RTL)
function compareTabOrder(walk, englishWalk, rtl) {
  const problems = [];
  for (const stop of walk) if (!stop.visible) problems.push(`focus goes to something hidden: ${stop.key}${stop.why ? ` (${stop.why})` : ""}`);
  if (englishWalk) {
    // "Back to top" only appears once the page has scrolled, which depends on text length.
    const scrollDependent = (key) => /scrollToTop/i.test(key);
    const keys = walk.map((s) => s.key).filter((key) => !scrollDependent(key));
    const englishKeys = englishWalk.map((s) => s.key).filter((key) => !scrollDependent(key));
    const at = keys.findIndex((key, i) => key !== englishKeys[i]);
    if (at >= 0 || keys.length !== englishKeys.length) {
      const i = at >= 0 ? at : Math.min(keys.length, englishKeys.length);
      problems.push(`tab order differs from English at stop ${i + 1}: ${keys[i] || "(end)"} instead of ${englishKeys[i] || "(end)"}`);
    }
    const byKey = new Map(englishWalk.map((s, i) => [s.key, { stop: s, next: englishWalk[i + 1] }]));
    for (let i = 0; i + 1 < walk.length; i++) {
      const a = walk[i];
      const b = walk[i + 1];
      const english = byKey.get(a.key);
      if (!english || !english.next || english.next.key !== b.key) continue;
      const sameRow = Math.abs(a.y - b.y) < Math.min(a.h, b.h) / 2;
      const englishSameRow = Math.abs(english.stop.y - english.next.y) < Math.min(english.stop.h, english.next.h) / 2;
      if (!sameRow || !englishSameRow || !a.visible || !b.visible) continue;
      const scrolled = (p, q) => (p.row || q.row) && p.row !== q.row;
      if (scrolled(a, b) || scrolled(english.stop, english.next)) continue;
      const dx = Math.sign(Math.round(b.x - a.x));
      const englishDx = Math.sign(Math.round(english.next.x - english.stop.x));
      if (dx && englishDx && dx !== (rtl ? -englishDx : englishDx)) {
        problems.push(`Tab jumps against the reading direction: "${a.label || a.key}" → "${b.label || b.key}"`);
      }
    }
  }
  return problems;
}

if (typeof module !== "undefined") module.exports = { inspectLayout, focusedElement, compareTabOrder };
