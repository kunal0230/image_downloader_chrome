# MaxRes Image Downloader

A Manifest V3 Chrome extension to capture and download any image on the screen at the **highest possible resolution**.

## Features

- **Interactive Screen Picker (`Alt+Shift+I`)** — Hover over any image on the page (including Shadow DOM, CSS `::before`/`::after` backgrounds, `<video>` posters, untainted `<canvas>`, `<svg>`, embedded iframes, and images behind transparent overlays) and click to download the **actual original image file** (never a screenshot).
- **True Pixel-Dimension Verification** — Fetches candidate URLs and decodes actual `width × height` using `createImageBitmap()` in the service worker (falling back to `Content-Length` if unavailable) so a smaller high-res WebP/AVIF always beats a bloated thumbnail.
- **Authenticated & Hotlink-Safe Fallback** — Retries probes with `credentials: "include"` when CDNs return `401`/`403`, and falls back to an in-page `fetch()` (preserving page `Referer` and session cookies) if direct download fails.
- **Deep DOM, Script & Network Discovery** — Recursively scans:
  - Open **Shadow DOM** roots (Web Components) and embedded iframes (`all_frames: true`)
  - `<picture><source srcset>`, `srcset`, lazy-load attributes (`data-original`, `data-full-src`, `data-zoom-image`, etc.), and parent `<a href>` image links
  - CSS `background-image`, **`image-set()`**, and **`::before` / `::after`** pseudo-elements
  - **OpenGraph / Twitter Card meta tags**, `<link rel="preload" as="image">`, and **JSON-LD** (`application/ld+json`)
  - **Inline `<script>` / `__NEXT_DATA__` / JSON hydration payloads** for hidden original image URLs
  - **Performance Resource Timing** (`performance.getEntriesByType('resource')`) to catch dynamically loaded / virtualized images and stem-match them to thumbnails
  - **`<video>` original `poster` URLs**
- **Smart CDN Resolution Upgrader** — Automatically detects and probes full-resolution originals (while preserving cryptographically signed URLs) for:
  - Twitter/X, Reddit, Wikimedia, Imgur, Unsplash, Pexels, Google User Content
  - Shopify, WordPress, Amazon, Pinterest, Tumblr, Medium, Cloudinary
  - Flickr, ArtStation, Etsy, eBay, YouTube, Substack, Apple/iTunes, Squarespace, Wix, Steam
  - Next.js Image Optimizer (`/_next/image`) & Cloudflare Image Resizing (`/cdn-cgi/image/`)
  - Generic size/resize query parameter stripping (skipped automatically when signatures like `oh`, `oe`, `sig`, `token`, or `X-Amz-Signature` are detected)
- **Right-Click Context Menu** — Right-click any image and choose **Download Highest Resolution Image**, or pick any element on screen.
- **Popup Gallery & Batch Download** — Filter by keyword, minimum dimension, format, or **source** (`DOM <img>`, `Meta / JSON-LD`, `Shadow DOM`, `CSS / ::before`, `Video Frame`, `Network`), inspect source badges, copy/open max-res URLs, or batch-download selected images into `Downloads/MaxRes/<domain>/`.

## Installation (Developer Mode)

1. Open Chrome and navigate to `chrome://extensions/`.
2. Enable **Developer mode** using the toggle in the top-right corner.
3. Click **Load unpacked**.
4. Select this folder:
   ```
   /Users/kunalchaugule/Documents/GITHUB/Image_Download_extension
   ```
5. Pin **MaxRes Image Downloader** to your toolbar for quick access.

## Usage

- **Popup Gallery**: Click the extension icon on any webpage to scan all images sorted by resolution.
- **Screen Picker**: Click **Pick on Screen** in the popup, right-click the page → **Pick Any Image on Screen (MaxRes)**, or press `Alt+Shift+I` (`Option+Shift+I` on macOS). Press `Esc` to cancel.
- **Context Menu**: Right-click any image → **Download Highest Resolution Image**.
