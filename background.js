/**
 * MaxRes Image Downloader - Background Service Worker (Manifest V3)
 * Original-image-only mode (no screenshots):
 * - True pixel-dimension verification via createImageBitmap()
 * - Credentialed retry for hotlink/auth-protected CDNs
 * - In-page fetch fallback (carries Referer & session cookies)
 */
importScripts("resolver.js");

const CONTEXT_MENU_ID = "maxres-download-image";
const CONTEXT_MENU_PICKER_ID = "maxres-pick-image";

chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: CONTEXT_MENU_ID,
      title: "Download Highest Resolution Image",
      contexts: ["image"]
    });
    chrome.contextMenus.create({
      id: CONTEXT_MENU_PICKER_ID,
      title: "Pick Any Image on Screen (MaxRes)",
      contexts: ["page", "frame", "link", "video"]
    });
  });
});

async function ensureContentScripts(tabId, frameId = 0) {
  try {
    const res = await chrome.tabs.sendMessage(tabId, { type: "MAXRES_PING" }, { frameId });
    if (res && res.ok) return true;
  } catch {
    // Not injected yet
  }
  try {
    await chrome.scripting.executeScript({
      target: { tabId, frameIds: [frameId] },
      files: ["resolver.js", "content.js"]
    });
    return true;
  } catch (err) {
    console.warn("Could not inject content scripts:", err);
    return false;
  }
}

async function fetchWithTimeout(url, options, timeoutMs = 6000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal, redirect: "follow" });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Probe a candidate URL and measure its true pixel dimensions (when possible) and byte size.
 */
async function probeUrl(url, measurePixels = true) {
  if (!url || /^data:|^blob:/i.test(url)) return null;

  const tryModes = ["omit", "include"];
  for (const credentials of tryModes) {
    try {
      // Fast HEAD probe first if we don't need exact pixels, or to check validity & size
      let headRes = null;
      try {
        headRes = await fetchWithTimeout(url, { method: "HEAD", credentials }, 4500);
      } catch {
        headRes = null;
      }

      if (headRes && (headRes.status === 401 || headRes.status === 403) && credentials === "omit") {
        continue; // Retry with cookies
      }

      let contentType = "";
      let size = 0;
      let finalUrl = url;

      if (headRes && headRes.ok) {
        finalUrl = headRes.url || url;
        contentType = (headRes.headers.get("content-type") || "").toLowerCase();
        if (contentType && !contentType.startsWith("image/") && !contentType.includes("octet-stream")) {
          return null; // Reject HTML error pages
        }
        const cl = headRes.headers.get("content-length");
        if (cl) size = parseInt(cl, 10) || 0;
      }

      // Measure real pixel dimensions by fetching the blob (skip huge >35MB files)
      let width = 0;
      let height = 0;
      const canMeasure =
        measurePixels &&
        typeof createImageBitmap === "function" &&
        !contentType.includes("svg") &&
        (size === 0 || size < 35 * 1024 * 1024);

      if (canMeasure) {
        try {
          const getRes = await fetchWithTimeout(url, { method: "GET", credentials }, 7000);
          if ((getRes.status === 401 || getRes.status === 403) && credentials === "omit") {
            continue;
          }
          if (!getRes.ok) {
            if (headRes && headRes.ok) {
              return { url: finalUrl, contentType, size, width: 0, height: 0 };
            }
            return null;
          }
          finalUrl = getRes.url || finalUrl;
          const gType = (getRes.headers.get("content-type") || "").toLowerCase();
          if (gType && !gType.startsWith("image/") && !gType.includes("octet-stream")) {
            return null;
          }
          if (gType) contentType = gType;
          const blob = await getRes.blob();
          if (blob && blob.size > 0) {
            size = Math.max(size, blob.size);
            if (!gType.includes("svg")) {
              try {
                const bitmap = await createImageBitmap(blob);
                width = bitmap.width;
                height = bitmap.height;
                if (typeof bitmap.close === "function") bitmap.close();
              } catch {
                // Unsupported format for createImageBitmap; fall back to size
              }
            }
          }
          return { url: finalUrl, contentType, size, width, height };
        } catch {
          if (headRes && headRes.ok) {
            return { url: finalUrl, contentType, size, width: 0, height: 0 };
          }
          return null;
        }
      }

      if (headRes && headRes.ok) {
        return { url: finalUrl, contentType, size, width: 0, height: 0 };
      }

      // If HEAD failed outright, try a ranged GET probe
      const rangedRes = await fetchWithTimeout(
        url,
        { method: "GET", headers: { Range: "bytes=0-1023" }, credentials },
        4500
      );
      if ((rangedRes.status === 401 || rangedRes.status === 403) && credentials === "omit") {
        continue;
      }
      if (!rangedRes.ok) return null;
      const rType = (rangedRes.headers.get("content-type") || "").toLowerCase();
      if (rType && !rType.startsWith("image/") && !rType.includes("octet-stream")) {
        return null;
      }
      const cr = rangedRes.headers.get("content-range");
      if (cr) {
        const m = cr.match(/\/(\d+)$/);
        if (m) size = parseInt(m[1], 10) || size;
      }
      return { url: rangedRes.url || url, contentType: rType, size, width: 0, height: 0 };
    } catch {
      if (credentials === "include") return null;
    }
  }
  return null;
}

/**
 * Resolve the absolute highest-resolution reachable URL from a list of candidates.
 * Compares TRUE decoded pixel area (width * height) first, then byte size.
 */
async function resolveBestUrl(primaryUrl, extraCandidates = [], autoUpgrade = true, measurePixels = true) {
  const seen = new Set();
  const ordered = [];

  function push(url, label) {
    if (!url || seen.has(url)) return;
    seen.add(url);
    ordered.push({ url, label });
  }

  if (autoUpgrade) {
    // 1. Add CDN upgrade candidates for the primary URL and any extra candidates
    for (const u of [primaryUrl, ...extraCandidates]) {
      const upgrades = self.MaxResResolver.getUpgradeCandidates(u);
      for (const up of upgrades) {
        push(up.url, up.label);
      }
    }
  }

  // 2. Add explicit extra candidates (srcset max, data-original, JSON-LD, meta, network cache)
  for (const u of extraCandidates) {
    push(u, "Source candidate");
  }

  // 3. Fallback to primary URL itself
  push(primaryUrl, "Original");

  if (ordered.length === 1) {
    return { url: primaryUrl, contentType: "", size: 0, width: 0, height: 0, label: "Original", upgraded: false };
  }

  // Always include primaryUrl in the probe batch so we can compare fairly
  const probeTargets = ordered.slice(0, 9);
  if (!probeTargets.some((t) => t.url === primaryUrl)) {
    probeTargets.push({ url: primaryUrl, label: "Original" });
  }

  const results = [];
  const concurrency = 4;
  for (let i = 0; i < probeTargets.length; i += concurrency) {
    const chunk = probeTargets.slice(i, i + concurrency);
    const chunkRes = await Promise.all(
      chunk.map(async (item) => {
        if (/^data:|^blob:/i.test(item.url)) {
          return { ...item, contentType: "", size: 0, width: 0, height: 0, ok: true };
        }
        const info = await probeUrl(item.url, measurePixels);
        if (!info) return { ...item, ok: false };
        return {
          url: info.url,
          label: item.label,
          contentType: info.contentType,
          size: info.size,
          width: info.width || 0,
          height: info.height || 0,
          ok: true
        };
      })
    );
    results.push(...chunkRes);
  }

  const valid = results.filter((r) => r.ok);
  if (valid.length === 0) {
    return { url: primaryUrl, contentType: "", size: 0, width: 0, height: 0, label: "Original", upgraded: false };
  }

  // Score by pixel area first; if pixel dims unavailable, fall back to byte size
  valid.sort((a, b) => {
    const areaA = (a.width || 0) * (a.height || 0);
    const areaB = (b.width || 0) * (b.height || 0);
    if (areaA > 0 && areaB > 0 && areaA !== areaB) {
      return areaB - areaA;
    }
    if ((b.size || 0) !== (a.size || 0)) {
      return (b.size || 0) - (a.size || 0);
    }
    // Prefer explicit upgrade labels on exact ties
    if (a.label !== "Original" && b.label === "Original") return -1;
    if (b.label !== "Original" && a.label === "Original") return 1;
    return 0;
  });

  const best = valid[0];
  return {
    url: best.url,
    contentType: best.contentType,
    size: best.size,
    width: best.width,
    height: best.height,
    label: best.label,
    upgraded: best.url !== primaryUrl
  };
}

function downloadOnce(url, filename, saveAs = false) {
  return new Promise((resolve, reject) => {
    chrome.downloads.download(
      {
        url,
        filename: filename || undefined,
        saveAs,
        conflictAction: "uniquify"
      },
      (downloadId) => {
        if (chrome.runtime.lastError) {
          reject(new Error(chrome.runtime.lastError.message));
        } else {
          resolve(downloadId);
        }
      }
    );
  });
}

/**
 * Trigger download with automatic fallback to in-page fetch (carries Referer & session cookies).
 */
async function triggerDownloadWithFallback(url, filename, tabId = null, saveAs = false) {
  try {
    return await downloadOnce(url, filename, saveAs);
  } catch (err) {
    if (!tabId || /^data:|^blob:/i.test(url)) throw err;
    // Try fetching inside the top-frame tab context (preserves Referer + cookies)
    try {
      const resp = await chrome.tabs.sendMessage(
        tabId,
        { type: "MAXRES_FETCH_AS_DATAURL", url },
        { frameId: 0 }
      );
      if (resp && resp.ok && resp.dataUrl) {
        return await downloadOnce(resp.dataUrl, filename, saveAs);
      }
    } catch {
      // Preserve original download error
    }
    throw err;
  }
}

// Handle right-click context menu clicks
chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  if (!tab || !tab.id) return;

  if (info.menuItemId === CONTEXT_MENU_PICKER_ID) {
    const ok = await ensureContentScripts(tab.id, 0);
    if (ok) {
      chrome.tabs.sendMessage(tab.id, { type: "MAXRES_START_PICKER" }, { frameId: 0 }).catch(() => {});
    }
    return;
  }

  if (info.menuItemId === CONTEXT_MENU_ID && info.srcUrl) {
    const targetFrame = typeof info.frameId === "number" ? info.frameId : 0;
    const ok = await ensureContentScripts(tab.id, targetFrame);
    let extraCandidates = [];
    let altHint = "";
    if (ok) {
      try {
        const resp = await chrome.tabs.sendMessage(
          tab.id,
          { type: "MAXRES_GET_ELEMENT_INFO_BY_SRC", srcUrl: info.srcUrl },
          { frameId: targetFrame }
        );
        if (resp) {
          extraCandidates = resp.candidates || [];
          altHint = resp.alt || "";
        }
      } catch {
        // Fallback to srcUrl alone
      }
    }

    const best = await resolveBestUrl(info.srcUrl, extraCandidates, true, true);
    const filename = self.MaxResResolver.buildFilename(best.url, best.contentType, altHint);
    try {
      await triggerDownloadWithFallback(best.url, filename, tab.id, false);
      if (ok) {
        const dimTxt = best.width && best.height ? ` · ${best.width}×${best.height}` : "";
        chrome.tabs.sendMessage(
          tab.id,
          {
            type: "MAXRES_TOAST",
            message: best.upgraded
              ? `Saved upgraded (${best.label}${dimTxt})`
              : `Saved highest resolution${dimTxt}`,
            status: "success"
          },
          { frameId: 0 }
        ).catch(() => {});
      }
    } catch (err) {
      if (ok) {
        chrome.tabs.sendMessage(
          tab.id,
          {
            type: "MAXRES_TOAST",
            message: `Download failed: ${err.message}`,
            status: "error"
          },
          { frameId: 0 }
        ).catch(() => {});
      }
    }
  }
});

// Keyboard shortcut to toggle screen picker
chrome.commands.onCommand.addListener(async (command) => {
  if (command !== "toggle-picker") return;
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab || !tab.id) return;
  const ok = await ensureContentScripts(tab.id, 0);
  if (ok) {
    chrome.tabs.sendMessage(tab.id, { type: "MAXRES_START_PICKER" }, { frameId: 0 }).catch(() => {});
  }
});

// Message hub for popup & content script
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || !message.type) return false;

  if (message.type === "MAXRES_RESOLVE_AND_DOWNLOAD") {
    (async () => {
      try {
        const { url, candidates = [], alt = "", autoUpgrade = true, saveAs = false, tabId = null } = message;
        const targetTabId = tabId || sender?.tab?.id || null;
        const best = await resolveBestUrl(url, candidates, autoUpgrade, true);
        const filename = self.MaxResResolver.buildFilename(best.url, best.contentType, alt);
        const downloadId = await triggerDownloadWithFallback(best.url, filename, targetTabId, saveAs);
        sendResponse({ ok: true, downloadId, best, filename });
      } catch (err) {
        sendResponse({ ok: false, error: err.message });
      }
    })();
    return true;
  }

  if (message.type === "MAXRES_RESOLVE_URL") {
    (async () => {
      try {
        const { url, candidates = [], autoUpgrade = true, measurePixels = true } = message;
        const best = await resolveBestUrl(url, candidates, autoUpgrade, measurePixels);
        sendResponse({ ok: true, best });
      } catch (err) {
        sendResponse({ ok: false, error: err.message });
      }
    })();
    return true;
  }

  if (message.type === "MAXRES_BATCH_DOWNLOAD") {
    (async () => {
      const { items = [], autoUpgrade = true, subfolder = "", tabId = null } = message;
      let succeeded = 0;
      let failed = 0;
      for (const item of items) {
        try {
          const best = await resolveBestUrl(item.url, item.candidates || [], autoUpgrade, true);
          let filename = self.MaxResResolver.buildFilename(best.url, best.contentType, item.alt || "");
          if (subfolder) {
            const cleanFolder = subfolder
              .split("/")
              .map((seg) => seg.replace(/[<>:"/\\|?*\x00-\x1F]+/g, "_").replace(/^_+|_+$/g, "").trim())
              .filter((seg) => seg && seg !== "." && seg !== "..")
              .join("/");
            if (cleanFolder) filename = `${cleanFolder}/${filename}`;
          }
          await triggerDownloadWithFallback(best.url, filename, tabId, false);
          succeeded++;
        } catch {
          failed++;
        }
      }
      sendResponse({ ok: true, succeeded, failed });
    })();
    return true;
  }

  return false;
});
