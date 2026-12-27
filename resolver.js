/**
 * MaxRes Image Resolver
 * Shared URL resolution upgrader & candidate extractor.
 * Loaded in both the content script and the service worker (via importScripts).
 */
(function (global) {
  "use strict";

  const IMAGE_EXT_RE = /\.(jpe?g|png|webp|avif|gif|bmp|tiff?|svg|ico|heic|heif)(\?|#|$)/i;
  const DATA_URL_RE = /^data:image\//i;
  const BLOB_URL_RE = /^blob:/i;

  function isLikelyImageUrl(url) {
    if (!url || typeof url !== "string") return false;
    const trimmed = url.trim();
    if (!trimmed) return false;
    if (DATA_URL_RE.test(trimmed) || BLOB_URL_RE.test(trimmed)) return true;
    if (IMAGE_EXT_RE.test(trimmed)) return true;
    // Known extensionless image CDN patterns
    if (
      /\/cdn\/shop\//i.test(trimmed) ||
      /cdn\.shopify\.com\//i.test(trimmed) ||
      /pbs\.twimg\.com\/media\//i.test(trimmed) ||
      /images\.unsplash\.com\//i.test(trimmed) ||
      /images\.pexels\.com\//i.test(trimmed) ||
      /lh\d+\.googleusercontent\.com\//i.test(trimmed) ||
      /i\.imgur\.com\//i.test(trimmed) ||
      /preview\.redd\.it\//i.test(trimmed) ||
      /i\.redd\.it\//i.test(trimmed) ||
      /res\.cloudinary\.com\//i.test(trimmed) ||
      /static\.wixstatic\.com\/media\//i.test(trimmed)
    ) {
      return true;
    }
    return false;
  }

  function safeUrl(raw, base) {
    if (!raw || typeof raw !== "string") return null;
    const trimmed = raw.trim();
    if (!trimmed) return null;
    if (DATA_URL_RE.test(trimmed) || BLOB_URL_RE.test(trimmed)) return trimmed;
    try {
      return new URL(trimmed, base || undefined).href;
    } catch {
      return null;
    }
  }

  /**
   * Detect whether a URL appears to be cryptographically signed (stripping params would 403).
   */
  function isSignedUrl(parsed) {
    const signedKeys = [
      "sig", "signature", "token", "expires", "exp", "hmac",
      "x-amz-signature", "x-amz-credential", "x-goog-signature",
      "oh", "oe", "key-pair-id", "policy"
    ];
    for (const k of parsed.searchParams.keys()) {
      if (signedKeys.includes(k.toLowerCase())) return true;
    }
    return false;
  }

  /**
   * Extract a normalized stem key (host + directory + filename without resize suffixes)
   * so resized variants of the SAME image collapse into 1 card while DIFFERENT products
   * sharing a generic filename (e.g. /p1/default.jpg vs /p2/default.jpg) never collide.
   */
  function getStemKey(rawUrl) {
    if (!rawUrl || DATA_URL_RE.test(rawUrl) || BLOB_URL_RE.test(rawUrl)) return "";
    try {
      const u = new URL(rawUrl);
      let pathname = decodeURIComponent(u.pathname).toLowerCase();
      // Normalize Magento / Adobe Commerce cache paths so cached & original share the same key
      pathname = pathname.replace(/\/media\/catalog\/product\/cache\/[a-f0-9]+\//i, "/media/catalog/product/");
      const parts = pathname.split("/").filter(Boolean);
      if (parts.length === 0) return "";
      let file = parts.pop();
      // Remove extension
      file = file.replace(/\.[a-z0-9]{2,5}$/i, "");
      // Remove common size/variant/retina/crop suffixes
      file = file
        .replace(/@[234]x$/i, "")
        .replace(/_crop_[a-z]+$/i, "")
        .replace(/-\d{2,4}x\d{2,4}$/i, "")
        .replace(/_(?:pico|icon|thumb|small|compact|medium|large|grande|master|original|\d+x\d*|x\d+)$/i, "")
        .replace(/\._[^/]+_$/i, "")
        .replace(/_(75sq|100|250|400|500|540|640|1280)$/i, "")
        .replace(/^\d+px-/i, "");

      if (file.length < 3) return "";
      const dir = parts.join("/");
      return `${u.hostname.toLowerCase()}/${dir}/${file}`;
    } catch {
      return "";
    }
  }

  /**
   * Parse CSS image-set(...) / -webkit-image-set(...) and return candidates sorted highest density first.
   */
  function parseCssImageSet(value, baseUrl) {
    if (!value || !/image-set\(/i.test(value)) return [];
    const results = [];
    const setMatch = value.match(/(?:-webkit-)?image-set\(([\s\S]*)\)/i);
    if (!setMatch) return [];
    const inner = setMatch[1];
    const itemRe = /(?:url\(\s*(['"]?)(.*?)\1\s*\)|(['"])(.*?)\3)(?:\s+([\d.]+)(x|dppx|dpi|dpcm))?/gi;
    let m;
    while ((m = itemRe.exec(inner)) !== null) {
      const raw = m[2] || m[4];
      const url = safeUrl(raw, baseUrl);
      if (!url) continue;
      let score = 1;
      if (m[5] && m[6]) {
        const val = parseFloat(m[5]);
        const unit = m[6].toLowerCase();
        if (unit === "dpi") score = val / 96;
        else if (unit === "dpcm") score = val / 37.8;
        else score = val;
      }
      results.push({ url, score });
    }
    results.sort((a, b) => b.score - a.score);
    return results;
  }

  /**
   * Extract all image URLs from a CSS property value (supports url(...) and image-set(...)).
   */
  function extractUrlsFromCssValue(value, baseUrl) {
    if (!value || value === "none") return [];
    const out = [];
    const seen = new Set();
    const push = (u) => {
      if (u && !seen.has(u)) {
        seen.add(u);
        out.push(u);
      }
    };
    if (/image-set\(/i.test(value)) {
      parseCssImageSet(value, baseUrl).forEach((item) => push(item.url));
    }
    const re = /url\(\s*(['"]?)(.*?)\1\s*\)/gi;
    let m;
    while ((m = re.exec(value)) !== null) {
      push(safeUrl(m[2], baseUrl));
    }
    return out;
  }

  /**
   * Parse an HTML srcset attribute and return candidates sorted highest resolution first.
   */
  function parseSrcset(srcset, baseUrl) {
    if (!srcset || typeof srcset !== "string") return [];
    const results = [];
    // Split carefully so commas inside URLs (e.g. Cloudinary transforms) aren't broken
    const parts = srcset.split(/,(?=\s*[^\s,]+\s*(?:\d+(?:\.\d+)?[wx])?\s*(?:,|$))/);
    for (const part of parts) {
      const match = part.trim().match(/^(\S+)(?:\s+(\d+(?:\.\d+)?)(w|x))?/i);
      if (!match) continue;
      const url = safeUrl(match[1], baseUrl);
      if (!url) continue;
      const num = match[2] ? parseFloat(match[2]) : 1;
      const unit = match[3] ? match[3].toLowerCase() : "x";
      // Weight w-descriptors higher as absolute pixel widths; scale x-descriptors
      const score = unit === "w" ? num : num * 1000;
      results.push({ url, score, descriptor: match[2] ? `${match[2]}${unit}` : "" });
    }
    results.sort((a, b) => b.score - a.score);
    return results;
  }

  /**
   * Given any image URL, generate ordered high-resolution upgrade candidates.
   * Returned array contains { url, label } ordered from highest-priority upgrade to fallback.
   */
  function getUpgradeCandidates(rawUrl) {
    const candidates = [];
    const seen = new Set();

    function add(url, label) {
      if (!url || typeof url !== "string") return;
      if (url === rawUrl) return;
      if (seen.has(url)) return;
      seen.add(url);
      candidates.push({ url, label });
    }

    if (!rawUrl || DATA_URL_RE.test(rawUrl) || BLOB_URL_RE.test(rawUrl)) {
      return candidates;
    }

    let parsed;
    try {
      parsed = new URL(rawUrl);
    } catch {
      return candidates;
    }

    const host = parsed.hostname.toLowerCase();
    const path = parsed.pathname;

    // 1. Twitter / X (pbs.twimg.com)
    if (host === "pbs.twimg.com" && path.includes("/media/")) {
      const orig = new URL(parsed.href);
      orig.searchParams.set("name", "orig");
      add(orig.href, "Twitter orig");

      const p4096 = new URL(parsed.href);
      p4096.searchParams.set("name", "4096x4096");
      add(p4096.href, "Twitter 4096");

      const large = new URL(parsed.href);
      large.searchParams.set("name", "large");
      add(large.href, "Twitter large");
    }

    // 2. Reddit (preview.redd.it -> i.redd.it)
    if (host === "preview.redd.it") {
      const cleanPath = path.replace(/^\/+/, "");
      const direct = `https://i.redd.it/${cleanPath}`;
      add(direct, "Reddit original");
    }

    // 3. Wikimedia / Wikipedia thumbnails
    if (host.includes("wikimedia.org") && path.includes("/thumb/")) {
      // /wikipedia/commons/thumb/a/ab/File.jpg/800px-File.jpg -> /wikipedia/commons/a/ab/File.jpg
      const m = path.match(/^(.*)\/thumb\/([^/]+\/[^/]+\/[^/]+)\/[^/]+$/);
      if (m) {
        add(`${parsed.origin}${m[1]}/${m[2]}`, "Wikimedia original");
      }
    }

    // 4. Imgur thumbnails (e.g., abcde123s.jpg, m, l, h -> abcde123.jpg)
    if (host === "i.imgur.com") {
      const m = path.match(/^(\/[a-zA-Z0-9]{5,8})[sbtmlh](\.[a-zA-Z0-9]+)$/);
      if (m) {
        add(`${parsed.origin}${m[1]}${m[2]}`, "Imgur original");
      }
    }

    // 5. Unsplash (images.unsplash.com)
    if (host === "images.unsplash.com") {
      const full = new URL(parsed.href);
      ["w", "h", "fit", "crop", "dpr", "auto", "q", "fm"].forEach((k) => full.searchParams.delete(k));
      full.searchParams.set("q", "100");
      add(full.href, "Unsplash full");

      const bare = new URL(parsed.href);
      bare.search = "";
      add(bare.href, "Unsplash raw");
    }

    // 6. Pexels (images.pexels.com)
    if (host === "images.pexels.com") {
      const bare = new URL(parsed.href);
      bare.search = "";
      add(bare.href, "Pexels original");
    }

    // 7. Google User Content (lh3.googleusercontent.com, etc.)
    if (/\.googleusercontent\.com$/i.test(host) || host === "blogger.googleusercontent.com") {
      // Suffix pattern: =w400-h300-c or =s400
      if (/=[whs]\d+[^/?#]*$/i.test(parsed.href)) {
        add(parsed.href.replace(/=[whs]\d+[^/?#]*$/i, "=s0"), "Google original (s0)");
      }
      // Path pattern: /s640/ or /w400-h300/
      if (/\/(?:s|w)\d+(?:-h\d+)?(?:-[a-z0-9]+)*\//i.test(path)) {
        const up = new URL(parsed.href);
        up.pathname = path.replace(/\/(?:s|w)\d+(?:-h\d+)?(?:-[a-z0-9]+)*\//i, "/s0/");
        add(up.href, "Google original (s0)");
      }
    }

    // 8. Shopify CDN
    if (host.includes("shopify.com") || path.includes("/cdn/shop/")) {
      const shopifySizeRe = /_(?:pico|icon|thumb|small|compact|medium|large|grande|\d+x\d*|x\d+)(?:_crop_[a-z]+)?(?:@[234]x)?(\.(?:jpe?g|png|webp|avif|gif))/i;
      if (shopifySizeRe.test(path)) {
        const up = new URL(parsed.href);
        up.pathname = path.replace(shopifySizeRe, "$1");
        ["width", "height", "crop"].forEach((k) => up.searchParams.delete(k));
        add(up.href, "Shopify original");
      } else if (parsed.searchParams.has("width") || parsed.searchParams.has("height")) {
        const up = new URL(parsed.href);
        ["width", "height", "crop"].forEach((k) => up.searchParams.delete(k));
        add(up.href, "Shopify original");
      }
    }

    // 9. WordPress resized images (image-1024x768.jpg -> image.jpg) & Jetpack/Photon params
    if (/-\d{2,4}x\d{2,4}(\.(?:jpe?g|png|webp|gif))$/i.test(path)) {
      const up = new URL(parsed.href);
      up.pathname = path.replace(/-\d{2,4}x\d{2,4}(\.(?:jpe?g|png|webp|gif))$/i, "$1");
      add(up.href, "WordPress original");
    }
    if (parsed.searchParams.has("resize") || parsed.searchParams.has("fit")) {
      const up = new URL(parsed.href);
      ["resize", "fit", "w", "h", "quality", "strip"].forEach((k) => up.searchParams.delete(k));
      add(up.href, "Stripped resize params");
    }

    // 10. Amazon product images (._AC_SX425_.jpg -> .jpg)
    if (host.includes("media-amazon.com") || host.includes("images-amazon.com") || host.includes("ssl-images-amazon.com")) {
      const amzRe = /\._[^/]+_(\.(?:jpe?g|png|webp|gif))$/i;
      if (amzRe.test(path)) {
        const up = new URL(parsed.href);
        up.pathname = path.replace(amzRe, "$1");
        add(up.href, "Amazon original");
      }
    }

    // 11. Pinterest (i.pinimg.com/236x/... -> /originals/...)
    if (host === "i.pinimg.com") {
      if (/^\/(?:\d+x\d*|\d+x)\//i.test(path)) {
        const up = new URL(parsed.href);
        up.pathname = path.replace(/^\/(?:\d+x\d*|\d+x)\//i, "/originals/");
        add(up.href, "Pinterest original");
      }
    }

    // 12. Tumblr (media.tumblr.com ..._500.jpg -> _1280.jpg / s2048x3072)
    if (host.includes("tumblr.com")) {
      const tRe = /_(?:75sq|100|250|400|500|540|640)(\.(?:jpe?g|png|gif|webp))$/i;
      if (tRe.test(path)) {
        const up1280 = new URL(parsed.href);
        up1280.pathname = path.replace(tRe, "_1280$1");
        add(up1280.href, "Tumblr 1280");
      }
      if (/\/s\d+x\d+\//.test(path)) {
        const up = new URL(parsed.href);
        up.pathname = path.replace(/\/s\d+x\d+\//, "/s2048x3072/");
        add(up.href, "Tumblr 2048");
      }
    }

    // 13. Next.js Image Optimizer (/_next/image?url=...&w=...)
    if (path === "/_next/image" && parsed.searchParams.has("url")) {
      const inner = parsed.searchParams.get("url");
      if (inner) {
        const resolved = safeUrl(inner, parsed.origin);
        if (resolved) add(resolved, "Next.js original");
      }
    }

    // 14. Cloudflare Image Resizing (/cdn-cgi/image/.../https://...)
    if (path.includes("/cdn-cgi/image/")) {
      const m = path.match(/\/cdn-cgi\/image\/[^/]+\/(https?:\/\/.+|\/.+)$/i);
      if (m) {
        const inner = m[1].startsWith("http") ? m[1] : `${parsed.origin}${m[1]}`;
        add(inner, "Cloudflare original");
      }
    }

    // 15. Cloudinary (/image/upload/w_400,c_scale/... -> /image/upload/...)
    if (host === "res.cloudinary.com" && path.includes("/image/upload/")) {
      const m = path.match(/^(.*\/image\/upload\/)(?:[^/]+\/)*?(v\d+\/.+)$/);
      if (m) {
        add(`${parsed.origin}${m[1]}${m[2]}`, "Cloudinary original");
      }
    }

    // 16. Medium (miro.medium.com/v2/resize:fit:640/... -> /max/...)
    if (host === "miro.medium.com") {
      if (/\/resize:fit:\d+\//.test(path)) {
        const up = new URL(parsed.href);
        up.pathname = path.replace(/\/resize:fit:\d+\//, "/");
        add(up.href, "Medium original");
      }
      if (/\/max\/\d+\//.test(path)) {
        const up = new URL(parsed.href);
        up.pathname = path.replace(/\/max\/\d+\//, "/max/4096/");
        add(up.href, "Medium 4096");
      }
    }

    // 17. Flickr (live.staticflickr.com ..._m/_n/_z/_c/_b.jpg -> _o/_k/_h/_b)
    if (host.includes("staticflickr.com")) {
      const fRe = /_([sqtmnwzcblh])(\.(?:jpe?g|png|gif))$/i;
      if (fRe.test(path)) {
        ["_k", "_h", "_b"].forEach((suffix) => {
          const up = new URL(parsed.href);
          up.pathname = path.replace(fRe, `${suffix}$2`);
          add(up.href, `Flickr ${suffix}`);
        });
      }
    }

    // 18. ArtStation (cdna/cdnb.artstation.com /smaller_square/ /medium/ /large/ -> /4k/ /large/)
    if (host.includes("artstation.com")) {
      if (/\/(?:smaller_square|small|medium|large|micro_square)\//i.test(path)) {
        const up4k = new URL(parsed.href);
        up4k.pathname = path.replace(/\/(?:smaller_square|small|medium|large|micro_square)\//i, "/4k/");
        add(up4k.href, "ArtStation 4K");

        const upLarge = new URL(parsed.href);
        upLarge.pathname = path.replace(/\/(?:smaller_square|small|medium|micro_square)\//i, "/large/");
        add(upLarge.href, "ArtStation large");
      }
    }

    // 19. Etsy (i.etsystatic.com ...il_340x270.xxx -> il_fullxfull.xxx)
    if (host.includes("etsystatic.com") && /\/il_\d+x\d+\./i.test(path)) {
      const up = new URL(parsed.href);
      up.pathname = path.replace(/\/il_\d+x\d+\./i, "/il_fullxfull.");
      add(up.href, "Etsy fullxfull");
    }

    // 20. eBay (i.ebayimg.com ...s-l300.jpg -> s-l1600.jpg)
    if (host.includes("ebayimg.com") && /\/s-l\d+\./i.test(path)) {
      const up = new URL(parsed.href);
      up.pathname = path.replace(/\/s-l\d+\./i, "/s-l1600.");
      add(up.href, "eBay 1600");
    }

    // 21. YouTube thumbnails (i.ytimg.com/vi/ID/hqdefault.jpg -> maxresdefault.jpg)
    if (host === "i.ytimg.com" || host === "img.youtube.com") {
      const ytRe = /\/(?:default|mqdefault|hqdefault|sddefault|hq720)\.(jpe?g|webp)$/i;
      if (ytRe.test(path)) {
        const upMax = new URL(parsed.href);
        upMax.pathname = path.replace(ytRe, "/maxresdefault.jpg");
        add(upMax.href, "YouTube maxres");

        const upSd = new URL(parsed.href);
        upSd.pathname = path.replace(ytRe, "/sddefault.jpg");
        add(upSd.href, "YouTube sd");
      }
    }

    // 22. Substack CDN (substackcdn.com/image/fetch/.../https%3A%2F%2F...)
    if (host.includes("substackcdn.com") && path.includes("/image/fetch/")) {
      const m = path.match(/\/image\/fetch\/[^/]+\/(https?(?:%3A|:).+)$/i);
      if (m) {
        try {
          const decoded = decodeURIComponent(m[1]);
          if (/^https?:\/\//i.test(decoded)) add(decoded, "Substack original");
        } catch {
          // ignore
        }
      }
    }

    // 23. Apple / iTunes artwork (mzstatic.com ...100x100bb.jpg -> 3000x3000bb.jpg / 1400x1400bb.jpg)
    if (host.includes("mzstatic.com") && /\/\d+x\d+[^/]*\.(jpe?g|png|webp)$/i.test(path)) {
      const up = new URL(parsed.href);
      up.pathname = path.replace(/\/\d+x\d+[^/]*\.(jpe?g|png|webp)$/i, "/3000x3000bb.$1");
      add(up.href, "Apple 3000px");
    }

    // 24. Squarespace (images.squarespace-cdn.com ...?format=500w -> ?format=2500w / original)
    if (host.includes("squarespace-cdn.com")) {
      const up = new URL(parsed.href);
      up.searchParams.delete("format");
      add(up.href, "Squarespace original");
    }

    // 25. Wix static (static.wixstatic.com/media/.../v1/fill/...)
    if (host.includes("wixstatic.com") && path.includes("/v1/")) {
      const m = path.match(/^(.*\/media\/[^/]+)\/v1\//);
      if (m) {
        add(`${parsed.origin}${m[1]}`, "Wix original");
      }
    }

    // 26. Steam CDN (capsule / header / screenshot thumbnails -> full)
    if (host.includes("steamstatic.com") || host.includes("steamusercontent.com")) {
      if (/\.\d+x\d+(\.(?:jpe?g|png))$/i.test(path)) {
        const up = new URL(parsed.href);
        up.pathname = path.replace(/\.\d+x\d+(\.(?:jpe?g|png))$/i, "$1");
        add(up.href, "Steam original");
      }
    }

    // 27. Magento / Adobe Commerce (/media/catalog/product/cache/<hash>/a/b/file.jpg -> /media/catalog/product/a/b/file.jpg)
    if (/\/media\/catalog\/product\/cache\/[a-f0-9]+\//i.test(path)) {
      const up = new URL(parsed.href);
      up.pathname = path.replace(/\/media\/catalog\/product\/cache\/[a-f0-9]+\//i, "/media/catalog/product/");
      add(up.href, "Magento original");
    }

    // 28. Imgix / Contentful / Sanity / Fastly / Generic size parameter stripping (skip signed URLs!)
    const sizeParams = ["w", "h", "width", "height", "maxwidth", "maxheight", "mw", "mh", "size", "sz", "dpr", "crop", "fit", "quality", "q", "auto", "fm", "rect", "fp-z"];
    const hasSizeParam = sizeParams.some((p) => parsed.searchParams.has(p));
    if (hasSizeParam && !isSignedUrl(parsed)) {
      const stripped = new URL(parsed.href);
      sizeParams.forEach((p) => stripped.searchParams.delete(p));
      add(stripped.href, "Original (no size params)");
    }

    // 28. If signed URL still contains quality/width hints, try only safe high-res variants? Skip to avoid 403.

    return candidates;
  }

  /**
   * Build a clean, safe filename from a URL and optional content type / page hint.
   */
  function buildFilename(url, contentType, fallbackTitle) {
    let baseName = "";
    let ext = "";

    const mimeToExt = {
      "image/jpeg": ".jpg",
      "image/jpg": ".jpg",
      "image/png": ".png",
      "image/webp": ".webp",
      "image/avif": ".avif",
      "image/gif": ".gif",
      "image/svg+xml": ".svg",
      "image/bmp": ".bmp",
      "image/tiff": ".tiff",
      "image/x-icon": ".ico",
      "image/heic": ".heic",
      "image/heif": ".heif"
    };

    if (contentType) {
      const mime = contentType.split(";")[0].trim().toLowerCase();
      if (mimeToExt[mime]) ext = mimeToExt[mime];
    }

    if (url && !DATA_URL_RE.test(url) && !BLOB_URL_RE.test(url)) {
      try {
        const u = new URL(url);
        const seg = u.pathname.split("/").filter(Boolean).pop() || "";
        const decoded = decodeURIComponent(seg);
        if (decoded) {
          const dotIdx = decoded.lastIndexOf(".");
          if (dotIdx > 0 && dotIdx < decoded.length - 1) {
            const candidateExt = decoded.slice(dotIdx).toLowerCase();
            if (/^\.(jpe?g|png|webp|avif|gif|bmp|tiff?|svg|ico|heic|heif)$/.test(candidateExt)) {
              baseName = decoded.slice(0, dotIdx);
              if (!ext) ext = candidateExt;
            } else {
              baseName = decoded;
            }
          } else {
            baseName = decoded;
          }
        }
        // Twitter format query param
        if (!ext && u.searchParams.has("format")) {
          const fmt = u.searchParams.get("format").toLowerCase();
          if (/^(jpe?g|png|webp|gif)$/.test(fmt)) ext = `.${fmt}`;
        }
      } catch {
        // Ignore parse errors
      }
    } else if (url && DATA_URL_RE.test(url)) {
      const m = url.match(/^data:(image\/[a-z0-9.+-]+)/i);
      if (m && mimeToExt[m[1].toLowerCase()]) {
        ext = mimeToExt[m[1].toLowerCase()];
      }
    }

    if (!baseName) {
      baseName = fallbackTitle || `image_${Date.now()}`;
    }
    if (!ext) {
      ext = ".jpg";
    }

    // Sanitize filename characters forbidden on macOS/Windows/Linux
    baseName = baseName
      .replace(/[<>:"/\\|?*\x00-\x1F]+/g, "_")
      .replace(/\s+/g, "_")
      .replace(/_+/g, "_")
      .replace(/^_+|_+$/g, "")
      .slice(0, 120);

    if (!baseName) baseName = `image_${Date.now()}`;
    return `${baseName}${ext}`;
  }

  global.MaxResResolver = {
    isLikelyImageUrl,
    isSignedUrl,
    getStemKey,
    safeUrl,
    parseSrcset,
    parseCssImageSet,
    extractUrlsFromCssValue,
    getUpgradeCandidates,
    buildFilename
  };
})(typeof self !== "undefined" ? self : window);
