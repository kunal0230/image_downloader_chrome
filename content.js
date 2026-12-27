/**
 * MaxRes Image Downloader - Content Script (Original Image Only)
 * Deep discovery: Shadow DOM, CSS ::before/::after & image-set(),
 * JSON-LD / OpenGraph meta tags, inline <script> / __NEXT_DATA__ state,
 * Performance Resource Timing, in-page authenticated fetch fallback,
 * and interactive screen picker that strictly downloads real original image files.
 */
(function () {
  "use strict";
  if (window.__maxresLoaded) return;
  window.__maxresLoaded = true;

  const resolver = window.MaxResResolver;

  const LAZY_ATTRS = [
    "data-full-src",
    "data-high-res-src",
    "data-highres",
    "data-original",
    "data-orig-src",
    "data-large_image",
    "data-zoom-image",
    "data-zoom-src",
    "data-super-src",
    "data-raw-src",
    "data-hires",
    "data-src",
    "data-lazy-src",
    "data-echo",
    "data-url"
  ];

  const SRCSET_ATTRS = ["srcset", "data-srcset", "data-lazy-srcset"];

  /**
   * Collect all elements in document including open Shadow DOM roots.
   */
  function collectAllElements(root = document, maxCount = 5500) {
    const out = [];
    const stack = [root];
    while (stack.length > 0 && out.length < maxCount) {
      const current = stack.pop();
      let nodes;
      try {
        nodes = current.querySelectorAll ? current.querySelectorAll("*") : [];
      } catch {
        continue;
      }
      for (let i = 0; i < nodes.length && out.length < maxCount; i++) {
        const el = nodes[i];
        out.push(el);
        if (el.shadowRoot) {
          stack.push(el.shadowRoot);
        }
      }
    }
    return out;
  }

  function extractCssUrlsForElement(el) {
    const urls = [];
    const seen = new Set();
    const addList = (list) => {
      for (const u of list) {
        if (u && !seen.has(u)) {
          seen.add(u);
          urls.push(u);
        }
      }
    };
    const pseudos = [null, "::before", "::after"];
    for (const pseudo of pseudos) {
      let style;
      try {
        style = window.getComputedStyle(el, pseudo);
      } catch {
        continue;
      }
      if (!style) continue;
      if (style.backgroundImage && style.backgroundImage !== "none") {
        addList(resolver.extractUrlsFromCssValue(style.backgroundImage, location.href));
      }
      if (pseudo && style.content && style.content.includes("url(")) {
        addList(resolver.extractUrlsFromCssValue(style.content, location.href));
      }
    }
    return urls;
  }

  /**
   * Extract image URLs from OpenGraph/Twitter meta tags, preload links, and JSON-LD scripts.
   */
  function collectMetadataImages() {
    const results = [];
    const seen = new Set();

    function add(rawUrl, alt, source) {
      const url = resolver.safeUrl(rawUrl, location.href);
      if (!url || seen.has(url)) return;
      if (/^javascript:/i.test(url)) return;
      seen.add(url);
      results.push({
        url,
        previewUrl: url,
        candidates: [url],
        alt: alt || document.title || "page_image",
        width: 0,
        height: 0,
        displayWidth: 0,
        displayHeight: 0,
        source,
        format: getImageTypeLabel(url),
        hasUpgrade: resolver.getUpgradeCandidates(url).length > 0
      });
    }

    // Meta tags
    const metaSelectors = [
      'meta[property="og:image"]',
      'meta[property="og:image:secure_url"]',
      'meta[property="og:image:url"]',
      'meta[name="twitter:image"]',
      'meta[name="twitter:image:src"]',
      'meta[itemprop="image"]'
    ];
    document.querySelectorAll(metaSelectors.join(",")).forEach((meta) => {
      const content = meta.getAttribute("content");
      if (content) add(content, meta.getAttribute("property") || meta.getAttribute("name"), "meta");
    });

    // <link rel="image_src"> and <link rel="preload" as="image">
    document.querySelectorAll('link[rel="image_src"], link[rel="preload"][as="image"]').forEach((link) => {
      const href = link.getAttribute("href");
      if (href) add(href, "preload_image", "meta");
      const srcset = link.getAttribute("imagesrcset");
      if (srcset) {
        resolver.parseSrcset(srcset, location.href).forEach((item) => add(item.url, "preload_image", "meta"));
      }
    });

    // JSON-LD scripts
    function walkJson(node, depth = 0) {
      if (!node || depth > 8) return;
      if (typeof node === "string") {
        if (/^https?:\/\//i.test(node) && resolver.isLikelyImageUrl(node)) {
          add(node, "jsonld_image", "jsonld");
        }
        return;
      }
      if (Array.isArray(node)) {
        for (const item of node) walkJson(item, depth + 1);
        return;
      }
      if (typeof node === "object") {
        for (const [k, v] of Object.entries(node)) {
          if (/image|photo|thumbnail|logo|screenshot|contentUrl/i.test(k)) {
            walkJson(v, depth + 1);
          } else if (typeof v === "object" && v !== null) {
            walkJson(v, depth + 1);
          }
        }
      }
    }

    document.querySelectorAll('script[type="application/ld+json"]').forEach((script) => {
      try {
        const data = JSON.parse(script.textContent || "");
        walkJson(data, 0);
      } catch {
        // Ignore malformed JSON-LD
      }
    });

    return results;
  }

  /**
   * Harvest real image URLs embedded in inline <script> tags (e.g., __NEXT_DATA__,
   * __INITIAL_STATE__, application/json hydration payloads, gallery configs).
   */
  function collectScriptImageUrls() {
    const results = [];
    const seen = new Set();
    // Matches both http(s)://... and Shopify-style protocol-relative //cdn.../file.jpg (escaped or unescaped)
    const urlRe = /(?:https?:)?\\?\/\\?\/[a-z0-9.-]+\.[a-z]{2,}[^\s"'<>()\\]*?(?:\.(?:jpe?g|png|webp|avif|gif|bmp|tiff?|svg)(?:[?#][^\s"'<>()\\]*)?)/gi;
    const scripts = document.querySelectorAll("script:not([src])");

    for (const script of scripts) {
      const type = (script.getAttribute("type") || "").toLowerCase();
      if (type && !type.includes("json") && !type.includes("javascript")) continue;
      const text = script.textContent;
      if (!text || text.length < 20 || text.length > 1500000) continue;

      let match;
      urlRe.lastIndex = 0;
      let count = 0;
      while ((match = urlRe.exec(text)) !== null && count < 180) {
        let raw = match[0]
          .replace(/\\\//g, "/")
          .replace(/\\u002F/gi, "/")
          .replace(/\\u0026/gi, "&")
          .replace(/\\u003D/gi, "=")
          .replace(/\\u003F/gi, "?");
        const url = resolver.safeUrl(raw, location.href);
        if (!url || seen.has(url)) continue;
        if (/\.js(\?|$)|\.css(\?|$)|\.json(\?|$)/i.test(url)) continue;
        seen.add(url);
        count++;
        results.push({
          url,
          previewUrl: url,
          candidates: [url],
          alt: "script_image",
          width: 0,
          height: 0,
          displayWidth: 0,
          displayHeight: 0,
          source: "script",
          format: getImageTypeLabel(url),
          hasUpgrade: resolver.getUpgradeCandidates(url).length > 0
        });
      }
    }
    return results;
  }

  /**
   * Collect image URLs observed by the browser's Performance Resource Timing API.
   * Great for catching dynamically loaded or virtualized images!
   */
  function collectPerformanceImages() {
    const results = [];
    const seen = new Set();
    let entries = [];
    try {
      entries = performance.getEntriesByType("resource") || [];
    } catch {
      return results;
    }

    for (const entry of entries) {
      const name = entry.name;
      if (!name || seen.has(name)) continue;
      const isImg =
        entry.initiatorType === "img" ||
        entry.initiatorType === "image" ||
        entry.initiatorType === "css" ||
        resolver.isLikelyImageUrl(name);
      if (!isImg) continue;
      if (!resolver.isLikelyImageUrl(name) && entry.initiatorType !== "img") continue;
      if (/\.css(\?|$)|\.js(\?|$)|\.woff2?(\?|$)|\.ttf(\?|$)/i.test(name)) continue;
      seen.add(name);
      results.push({
        url: name,
        previewUrl: name,
        candidates: [name],
        alt: "network_image",
        width: 0,
        height: 0,
        displayWidth: 0,
        displayHeight: 0,
        source: "network",
        format: getImageTypeLabel(name),
        hasUpgrade: resolver.getUpgradeCandidates(name).length > 0
      });
    }
    return results;
  }

  function collectImgCandidates(img) {
    const candidates = [];
    const seen = new Set();

    function add(url) {
      const resolved = resolver.safeUrl(url, location.href);
      if (!resolved || seen.has(resolved)) return;
      seen.add(resolved);
      candidates.push(resolved);
    }

    const picture = img.closest && img.closest("picture");
    if (picture) {
      picture.querySelectorAll("source").forEach((source) => {
        for (const attr of SRCSET_ATTRS) {
          const val = source.getAttribute(attr);
          if (val) {
            resolver.parseSrcset(val, location.href).forEach((item) => add(item.url));
          }
        }
      });
    }

    for (const attr of SRCSET_ATTRS) {
      const val = img.getAttribute(attr);
      if (val) {
        resolver.parseSrcset(val, location.href).forEach((item) => add(item.url));
      }
    }

    for (const attr of LAZY_ATTRS) {
      const val = img.getAttribute(attr);
      if (val) add(val);
    }

    const link = img.closest && img.closest("a[href]");
    if (link) {
      const href = resolver.safeUrl(link.getAttribute("href"), location.href);
      if (href && resolver.isLikelyImageUrl(href)) {
        add(href);
      }
    }

    if (img.currentSrc) add(img.currentSrc);
    if (img.getAttribute("src")) add(img.getAttribute("src"));

    return candidates;
  }

  function getImageTypeLabel(url) {
    if (!url) return "IMG";
    if (/^data:image\/svg/i.test(url)) return "SVG";
    if (/^data:image\/(\w+)/i.test(url)) {
      return url.match(/^data:image\/(\w+)/i)[1].toUpperCase().replace("JPEG", "JPG");
    }
    if (/^blob:/i.test(url)) return "BLOB";
    try {
      const u = new URL(url);
      const m = u.pathname.match(/\.([a-z0-9]{2,5})$/i);
      if (m) return m[1].toUpperCase().replace("JPEG", "JPG");
      if (u.searchParams.has("format")) return u.searchParams.get("format").toUpperCase().replace("JPEG", "JPG");
    } catch {
      // ignore
    }
    return "IMG";
  }

  function extractElementInfo(el, inShadow = false) {
    if (!el) return null;

    if (el.tagName === "IMG") {
      const rect = el.getBoundingClientRect();
      const candidates = collectImgCandidates(el);
      const current = el.currentSrc || resolver.safeUrl(el.getAttribute("src"), location.href);
      // Skip 1x1 tracking pixels / ad beacons that have no larger candidate
      if (
        candidates.length <= 1 &&
        current &&
        (/doubleclick\.net|facebook\.com\/tr|google-analytics\.com|bat\.bing\.com|pixel\.wp\.com/i.test(current) ||
          (el.naturalWidth > 0 && el.naturalWidth <= 2 && el.naturalHeight <= 2))
      ) {
        return null;
      }
      const isPlaceholder =
        !current ||
        /^data:image\/(?:svg\+xml|gif)/i.test(current) ||
        (el.naturalWidth > 0 && el.naturalWidth <= 2 && el.naturalHeight <= 2 && candidates.length > 1);
      const nonPlaceholder = candidates.find((c) => !/^data:image\/(?:svg\+xml|gif)/i.test(c));
      const primaryUrl = isPlaceholder ? (nonPlaceholder || current || candidates[0]) : current;
      if (!primaryUrl) return null;
      const upgrades = resolver.getUpgradeCandidates(primaryUrl);
      const width = isPlaceholder ? 0 : (el.naturalWidth || Math.round(rect.width) || 0);
      const height = isPlaceholder ? 0 : (el.naturalHeight || Math.round(rect.height) || 0);
      return {
        url: primaryUrl,
        previewUrl: primaryUrl,
        candidates,
        alt: el.alt || el.title || "",
        width,
        height,
        displayWidth: Math.round(rect.width),
        displayHeight: Math.round(rect.height),
        source: inShadow ? "shadow" : "img",
        format: getImageTypeLabel(primaryUrl),
        hasUpgrade: upgrades.length > 0 || candidates.some((c) => c !== primaryUrl)
      };
    }

    if (el.tagName === "VIDEO") {
      const rect = el.getBoundingClientRect();
      const poster = resolver.safeUrl(el.getAttribute("poster"), location.href);
      if (!poster) return null;
      return {
        url: poster,
        previewUrl: poster,
        candidates: [poster],
        alt: el.getAttribute("aria-label") || "video_poster",
        width: el.videoWidth || Math.round(rect.width) || 0,
        height: el.videoHeight || Math.round(rect.height) || 0,
        displayWidth: Math.round(rect.width),
        displayHeight: Math.round(rect.height),
        source: "video",
        format: getImageTypeLabel(poster),
        hasUpgrade: resolver.getUpgradeCandidates(poster).length > 0
      };
    }

    if (el.tagName === "CANVAS") {
      const rect = el.getBoundingClientRect();
      if (rect.width < 32 || rect.height < 32) return null;
      try {
        const dataUrl = el.toDataURL("image/png");
        if (!dataUrl || dataUrl.length < 100) return null;
        return {
          url: dataUrl,
          previewUrl: dataUrl,
          candidates: [],
          alt: el.getAttribute("aria-label") || "canvas_image",
          width: el.width || Math.round(rect.width),
          height: el.height || Math.round(rect.height),
          displayWidth: Math.round(rect.width),
          displayHeight: Math.round(rect.height),
          source: "canvas",
          format: "PNG",
          hasUpgrade: false
        };
      } catch {
        return null; // Tainted canvas has no extractable original image
      }
    }

    if (el.tagName === "SVG" || el.tagName === "svg") {
      const rect = el.getBoundingClientRect();
      if (rect.width < 48 || rect.height < 48) return null;
      try {
        const clone = el.cloneNode(true);
        if (!clone.getAttribute("xmlns")) {
          clone.setAttribute("xmlns", "http://www.w3.org/2000/svg");
        }
        const serialized = new XMLSerializer().serializeToString(clone);
        const dataUrl = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(serialized);
        return {
          url: dataUrl,
          previewUrl: dataUrl,
          candidates: [],
          alt: el.getAttribute("aria-label") || "vector_graphic",
          width: Math.round(rect.width),
          height: Math.round(rect.height),
          displayWidth: Math.round(rect.width),
          displayHeight: Math.round(rect.height),
          source: "svg",
          format: "SVG",
          hasUpgrade: false
        };
      } catch {
        return null;
      }
    }

    // CSS background-image, image-set(), and ::before / ::after content url()
    const cssUrls = extractCssUrlsForElement(el);
    if (cssUrls.length > 0) {
      const rect = el.getBoundingClientRect();
      const primaryUrl = cssUrls[0];
      const upgrades = resolver.getUpgradeCandidates(primaryUrl);
      return {
        url: primaryUrl,
        previewUrl: primaryUrl,
        candidates: cssUrls,
        alt: el.getAttribute("aria-label") || el.title || "background_image",
        width: Math.round(rect.width),
        height: Math.round(rect.height),
        displayWidth: Math.round(rect.width),
        displayHeight: Math.round(rect.height),
        source: inShadow ? "shadow" : "background",
        format: getImageTypeLabel(primaryUrl),
        hasUpgrade: upgrades.length > 0 || cssUrls.length > 1
      };
    }

    return null;
  }

  /**
   * Scan the entire document (including Shadow DOM, pseudo-elements, meta/JSON-LD,
   * performance resource entries, canvases, videos, and large SVGs).
   */
  function scanPageImages() {
    const byUrl = new Map();
    const stemIndex = new Map(); // stemKey -> Set of URLs for cross-matching thumbnails with full-res URLs

    function registerStem(url) {
      const stem = resolver.getStemKey(url);
      if (!stem) return;
      if (!stemIndex.has(stem)) stemIndex.set(stem, new Set());
      stemIndex.get(stem).add(url);
    }

    function upsert(info) {
      if (!info || !info.url) return;
      registerStem(info.url);
      (info.candidates || []).forEach(registerStem);

      const existing = byUrl.get(info.url);
      if (!existing) {
        byUrl.set(info.url, info);
      } else {
        const merged = new Set([...existing.candidates, ...(info.candidates || [])]);
        existing.candidates = Array.from(merged);
        if ((info.width * info.height) > (existing.width * existing.height)) {
          existing.width = info.width;
          existing.height = info.height;
        }
        if (!existing.alt && info.alt) existing.alt = info.alt;
        if (info.hasUpgrade) existing.hasUpgrade = true;
      }
    }

    // 1a. Always scan ALL <img>, <video>, <canvas>, and <svg> directly (no node limit!)
    document.querySelectorAll("img, video, canvas, svg").forEach((el) => {
      if (el.closest && el.closest("#maxres-picker-root, #maxres-toast-root")) return;
      upsert(extractElementInfo(el, false));
    });

    // 1b. Scan open Shadow DOM roots & CSS backgrounds / pseudo-elements
    const allEls = collectAllElements(document, 6000);
    for (const el of allEls) {
      if (el.tagName === "SCRIPT" || el.tagName === "STYLE" || el.tagName === "META" || el.tagName === "LINK") continue;
      if (el.closest && el.closest("#maxres-picker-root, #maxres-toast-root")) continue;
      const inShadow = el.getRootNode && el.getRootNode() !== document;
      if (inShadow && (el.tagName === "IMG" || el.tagName === "CANVAS" || el.tagName === "VIDEO" || el.tagName === "SVG" || el.tagName === "svg")) {
        upsert(extractElementInfo(el, true));
      } else if (el.tagName !== "IMG" && el.tagName !== "CANVAS" && el.tagName !== "VIDEO" && el.tagName !== "SVG" && el.tagName !== "svg") {
        const info = extractElementInfo(el, inShadow);
        if (info && info.width >= 32 && info.height >= 32) {
          upsert(info);
        }
      }
    }

    // 2. Structured Metadata (OpenGraph, Twitter Card, preload links, JSON-LD)
    collectMetadataImages().forEach(upsert);

    // 3. Inline <script> / __NEXT_DATA__ hydrated JSON image URLs
    collectScriptImageUrls().forEach(upsert);

    // 4. Performance Resource Timing (network-loaded / virtualized images)
    collectPerformanceImages().forEach(upsert);

    // 5. Cross-match stems so thumbnails automatically gain matching high-res candidates
    for (const item of byUrl.values()) {
      const stem = resolver.getStemKey(item.url);
      if (!stem || !stemIndex.has(stem)) continue;
      const matches = stemIndex.get(stem);
      if (matches.size > 1) {
        const merged = new Set([...item.candidates, ...matches]);
        item.candidates = Array.from(merged);
        if (merged.size > 1) item.hasUpgrade = true;
      }
    }

    // 6. Collapse duplicate size variants of the SAME image (same stemKey) into 1 card,
    //    keeping the highest-resolution visible source and merging all candidate URLs.
    const sourcePriority = { img: 6, shadow: 5, video: 4, background: 3, meta: 2, jsonld: 2, canvas: 2, svg: 1, script: 0, network: 0 };
    const byStem = new Map();
    const unkeyed = [];

    for (const item of byUrl.values()) {
      const stem = resolver.getStemKey(item.url);
      if (!stem) {
        unkeyed.push(item);
        continue;
      }
      const existing = byStem.get(stem);
      if (!existing) {
        byStem.set(stem, item);
        continue;
      }
      const merged = new Set([...existing.candidates, ...item.candidates]);
      const existArea = (existing.width || 0) * (existing.height || 0);
      const itemArea = (item.width || 0) * (item.height || 0);
      const existRank = sourcePriority[existing.source] ?? 0;
      const itemRank = sourcePriority[item.source] ?? 0;

      const pickNew =
        (itemArea > existArea) ||
        (itemArea === existArea && itemRank > existRank);

      const winner = pickNew ? item : existing;
      const loser = pickNew ? existing : item;
      winner.candidates = Array.from(merged);
      winner.hasUpgrade = winner.hasUpgrade || loser.hasUpgrade || merged.size > 1;
      if (!winner.alt && loser.alt) winner.alt = loser.alt;
      byStem.set(stem, winner);
    }

    const list = [...byStem.values(), ...unkeyed];
    list.sort((a, b) => {
      const areaA = (a.width || 0) * (a.height || 0);
      const areaB = (b.width || 0) * (b.height || 0);
      if (areaA !== areaB) return areaB - areaA;
      return (sourcePriority[b.source] || 0) - (sourcePriority[a.source] || 0);
    });
    return list;
  }

  // ---- Toast Notification UI ----
  let toastTimer = null;
  function showToast(message, status = "info") {
    let root = document.getElementById("maxres-toast-root");
    if (!root) {
      root = document.createElement("div");
      root.id = "maxres-toast-root";
      root.style.cssText =
        "position:fixed;bottom:20px;right:20px;z-index:2147483647;pointer-events:none;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;";
      document.documentElement.appendChild(root);
    }

    const bgColor =
      status === "success" ? "#0f172a" : status === "error" ? "#7f1d1d" : "#1e293b";
    const accent =
      status === "success" ? "#38bdf8" : status === "error" ? "#fca5a5" : "#818cf8";

    root.innerHTML = "";
    const el = document.createElement("div");
    el.style.cssText = `
      display:flex;align-items:center;gap:10px;
      background:${bgColor};color:#f8fafc;
      padding:11px 16px;border-radius:10px;
      font-size:13px;font-weight:500;line-height:1.3;
      border:1px solid rgba(255,255,255,0.12);
      border-left:3px solid ${accent};
      box-shadow:0 12px 32px rgba(0,0,0,0.4);
      max-width:360px;word-break:break-word;
      opacity:1;transition:opacity .2s ease;
    `;
    const dot = document.createElement("span");
    dot.style.cssText = `width:8px;height:8px;border-radius:50%;background:${accent};flex-shrink:0;`;
    const text = document.createElement("span");
    text.textContent = message;
    el.appendChild(dot);
    el.appendChild(text);
    root.appendChild(el);

    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      if (el) el.style.opacity = "0";
      setTimeout(() => {
        if (root && root.parentNode) root.remove();
      }, 220);
    }, 3400);
  }

  // ---- Interactive "Pick Image on Screen" Overlay ----
  let pickerActive = false;
  let pickerRoot = null;
  let highlightBox = null;
  let infoBadge = null;
  let hoveredHit = null;

  function findElementsAtPointDeep(x, y) {
    const results = [];
    const seen = new Set();

    function pushStack(root) {
      let stack = [];
      try {
        stack = root.elementsFromPoint ? root.elementsFromPoint(x, y) : [];
      } catch {
        return;
      }
      for (const el of stack) {
        if (!el || seen.has(el)) continue;
        if (el.id === "maxres-picker-root" || (el.closest && el.closest("#maxres-picker-root, #maxres-toast-root"))) continue;
        seen.add(el);
        results.push(el);
        if (el.shadowRoot) {
          pushStack(el.shadowRoot);
        }
      }
    }
    pushStack(document);
    return results;
  }

  function findBestImageAtPoint(x, y) {
    const stack = findElementsAtPointDeep(x, y);

    // Pass 1: <img>, <video>, <canvas> (even underneath transparent click shields!)
    for (const el of stack) {
      if (el.tagName === "IMG" || el.tagName === "VIDEO" || el.tagName === "CANVAS") {
        const inShadow = el.getRootNode && el.getRootNode() !== document;
        const info = extractElementInfo(el, inShadow);
        if (info) return { el, info };
      }
    }

    // Pass 2: Large <svg> or CSS background / pseudo-element images
    for (const el of stack) {
      const inShadow = el.getRootNode && el.getRootNode() !== document;
      const info = extractElementInfo(el, inShadow);
      if (info && info.width >= 32 && info.height >= 32) {
        return { el, info };
      }
    }

    return null;
  }

  function onPickerMove(e) {
    if (!pickerActive) return;
    const hit = findBestImageAtPoint(e.clientX, e.clientY);
    if (!hit) {
      hoveredHit = null;
      highlightBox.style.display = "none";
      infoBadge.style.display = "none";
      return;
    }
    hoveredHit = hit;
    const { el, info } = hit;
    const rect = el.getBoundingClientRect();

    highlightBox.style.display = "block";
    highlightBox.style.left = `${rect.left}px`;
    highlightBox.style.top = `${rect.top}px`;
    highlightBox.style.width = `${rect.width}px`;
    highlightBox.style.height = `${rect.height}px`;
    highlightBox.style.borderColor = "#38bdf8";

    const dims = info.width && info.height ? `${info.width}×${info.height}` : "Unknown";
    const modeLabel = info.hasUpgrade ? "MaxRes Upgrade Ready" : info.source.toUpperCase();
    infoBadge.textContent = `${dims} · ${info.format} · ${modeLabel}`;
    infoBadge.style.display = "block";
    const badgeTop = rect.top > 34 ? rect.top - 30 : Math.min(window.innerHeight - 36, rect.top + 8);
    infoBadge.style.left = `${Math.max(8, Math.min(window.innerWidth - 290, rect.left))}px`;
    infoBadge.style.top = `${badgeTop}px`;
  }

  function onPickerClick(e) {
    if (!pickerActive) return;
    e.preventDefault();
    e.stopPropagation();
    e.stopImmediatePropagation();

    const hit = hoveredHit || findBestImageAtPoint(e.clientX, e.clientY);
    stopPicker();

    if (!hit || !hit.info || !hit.info.url) {
      showToast("No original image source found here", "error");
      return;
    }

    const target = hit.info;
    // Also attach stem-matched high-res URLs from inline scripts, meta/JSON-LD, and network logs
    const targetStem = resolver.getStemKey(target.url);
    let extraCandidates = [...(target.candidates || [])];
    if (targetStem) {
      const seen = new Set(extraCandidates);
      const pool = [
        ...collectMetadataImages(),
        ...collectScriptImageUrls(),
        ...collectPerformanceImages()
      ];
      for (const item of pool) {
        if (resolver.getStemKey(item.url) === targetStem && !seen.has(item.url)) {
          seen.add(item.url);
          extraCandidates.push(item.url);
        }
      }
    }

    showToast("Verifying highest-res original image…", "info");
    chrome.runtime.sendMessage(
      {
        type: "MAXRES_RESOLVE_AND_DOWNLOAD",
        url: target.url,
        candidates: extraCandidates,
        alt: target.alt,
        autoUpgrade: true
      },
      (resp) => {
        if (chrome.runtime.lastError || !resp || !resp.ok) {
          showToast(`Download failed: ${resp?.error || chrome.runtime.lastError?.message || "Unknown error"}`, "error");
          return;
        }
        const best = resp.best || {};
        const dims = best.width && best.height ? ` ${best.width}×${best.height}` : "";
        const label = best.upgraded ? ` · ${best.label}` : "";
        showToast(`Saved ${resp.filename}${dims}${label}`, "success");
      }
    );
  }

  function onPickerKeydown(e) {
    if (e.key === "Escape") {
      e.preventDefault();
      stopPicker();
      showToast("Image picker cancelled", "info");
    }
  }

  function startPicker() {
    if (pickerActive) {
      stopPicker();
      return;
    }
    pickerActive = true;
    hoveredHit = null;

    pickerRoot = document.createElement("div");
    pickerRoot.id = "maxres-picker-root";
    pickerRoot.style.cssText =
      "position:fixed;inset:0;z-index:2147483646;pointer-events:none;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;";

    highlightBox = document.createElement("div");
    highlightBox.style.cssText = `
      display:none;position:fixed;
      border:2px solid #38bdf8;
      background:rgba(56,189,248,0.14);
      border-radius:4px;
      box-shadow:0 0 0 1px rgba(15,23,42,0.5), 0 8px 24px rgba(56,189,248,0.25);
      pointer-events:none;
      transition:all .05s linear;
    `;

    infoBadge = document.createElement("div");
    infoBadge.style.cssText = `
      display:none;position:fixed;
      background:#0f172a;color:#f8fafc;
      padding:4px 9px;border-radius:6px;
      font-size:11px;font-weight:600;letter-spacing:0.2px;
      border:1px solid rgba(56,189,248,0.5);
      box-shadow:0 4px 14px rgba(0,0,0,0.45);
      pointer-events:none;white-space:nowrap;
    `;

    const banner = document.createElement("div");
    banner.style.cssText = `
      position:fixed;top:14px;left:50%;transform:translateX(-50%);
      background:#0f172a;color:#f8fafc;
      padding:8px 16px;border-radius:999px;
      font-size:12px;font-weight:600;
      border:1px solid rgba(56,189,248,0.45);
      box-shadow:0 10px 28px rgba(0,0,0,0.45);
      pointer-events:none;white-space:nowrap;
    `;
    banner.textContent = "Hover any image & click to download original MaxRes · Esc to cancel";

    pickerRoot.appendChild(highlightBox);
    pickerRoot.appendChild(infoBadge);
    pickerRoot.appendChild(banner);
    document.documentElement.appendChild(pickerRoot);

    document.documentElement.style.cursor = "crosshair";
    window.addEventListener("mousemove", onPickerMove, true);
    window.addEventListener("click", onPickerClick, true);
    window.addEventListener("keydown", onPickerKeydown, true);
  }

  function stopPicker() {
    if (!pickerActive) return;
    pickerActive = false;
    hoveredHit = null;
    document.documentElement.style.cursor = "";
    window.removeEventListener("mousemove", onPickerMove, true);
    window.removeEventListener("click", onPickerClick, true);
    window.removeEventListener("keydown", onPickerKeydown, true);
    if (pickerRoot && pickerRoot.parentNode) {
      pickerRoot.remove();
    }
    pickerRoot = null;
    highlightBox = null;
    infoBadge = null;
  }

  // ---- Message Listener ----
  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (!message || !message.type) return false;

    if (message.type === "MAXRES_PING") {
      sendResponse({ ok: true });
      return false;
    }

    if (message.type === "MAXRES_SCAN_IMAGES") {
      // Only the top-level frame answers gallery scans so empty iframes never race it
      if (window !== window.top) return false;
      const images = scanPageImages();
      sendResponse({ ok: true, images, pageTitle: document.title, pageUrl: location.href });
      return false;
    }

    if (message.type === "MAXRES_START_PICKER") {
      startPicker();
      sendResponse({ ok: true });
      return false;
    }

    if (message.type === "MAXRES_GET_ELEMENT_INFO_BY_SRC") {
      const target = message.srcUrl;
      const allEls = collectAllElements(document, 4500);
      for (const el of allEls) {
        if (el.tagName === "IMG" && (el.currentSrc === target || el.src === target || el.getAttribute("src") === target)) {
          const info = extractElementInfo(el, el.getRootNode && el.getRootNode() !== document);
          sendResponse(info || { candidates: [], alt: "" });
          return false;
        }
      }
      sendResponse({ candidates: [], alt: "" });
      return false;
    }

    if (message.type === "MAXRES_FETCH_AS_DATAURL") {
      (async () => {
        try {
          const res = await fetch(message.url, { credentials: "include" });
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const blob = await res.blob();
          const dataUrl = await new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onloadend = () => resolve(reader.result);
            reader.onerror = () => reject(new Error("FileReader failed"));
            reader.readAsDataURL(blob);
          });
          sendResponse({ ok: true, dataUrl, contentType: blob.type });
        } catch (err) {
          sendResponse({ ok: false, error: err.message });
        }
      })();
      return true;
    }

    if (message.type === "MAXRES_TOAST") {
      showToast(message.message, message.status || "info");
      sendResponse({ ok: true });
      return false;
    }

    return false;
  });
})();
