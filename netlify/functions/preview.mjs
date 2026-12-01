export default async (req) => {
  const reqUrl = new URL(req.url);
  const targetParam = extractTargetParam(reqUrl);

  const shellHtml = getBaseShellHtml();

  if (!targetParam) {
    return htmlResponse(shellHtml, 200);
  }

  const normalizedTarget = normalizeTargetUrl(targetParam);
  if (!normalizedTarget || normalizedTarget.includes(reqUrl.hostname)) {
    return htmlResponse(shellHtml, 200);
  }

  try {
    const rawHtml = await fetchUncachedHtml(normalizedTarget);
    const meta = extractMetadata(rawHtml, normalizedTarget);
    const injectedHtml = injectMetadataIntoShell(shellHtml, meta, normalizedTarget);
    return htmlResponse(injectedHtml, 200);
  } catch (err) {
    return htmlResponse(shellHtml, 200);
  }
};

function htmlResponse(body, status = 200) {
  return new Response(body, {
    status,
    headers: {
      "content-type": "text/html; charset=UTF-8",
      "cache-control": "no-store, no-cache, must-revalidate, max-age=0",
      "pragma": "no-cache",
      "expires": "0",
    },
  });
}

function extractTargetParam(reqUrl) {
  // Supports ?https://... or ?url=https://...
  if (reqUrl.searchParams.has("url")) {
    return reqUrl.searchParams.get("url") || "";
  }
  const rawSearch = reqUrl.search.slice(1);
  if (!rawSearch) return "";
  try {
    return decodeURIComponent(rawSearch);
  } catch {
    return rawSearch;
  }
}

function normalizeTargetUrl(raw) {
  let q = (raw || "").trim();
  if (!q) return "";
  if (!/^https?:\/\//i.test(q)) q = "https://" + q;
  q = q
    .replace(/\/\/github\.com/i, "//raw.githubusercontent.com")
    .replace(/\/blob\//, "/");
  return q;
}

function toUncachedInfo(u) {
  const clean = u.split("#")[0].split("?")[0];
  const m = clean.match(
    /^https?:\/\/raw\.githubusercontent\.com\/([^/]+)\/([^/]+)\/(?:refs\/heads\/)?([^/]+)\/(.+)$/i
  );
  if (m) {
    const [, owner, repo, branch, filePath] = m;
    return {
      isGitHubApi: true,
      apiUrl: `https://api.github.com/repos/${owner}/${repo}/contents/${filePath}?ref=${encodeURIComponent(branch)}&_cb=${Date.now()}`,
      fallbackUrl: `${clean}?_cb=${Date.now()}`,
    };
  }
  const sep = u.includes("?") ? "&" : "?";
  return {
    isGitHubApi: false,
    apiUrl: null,
    fallbackUrl: `${u}${sep}_cb=${Date.now()}`,
  };
}

async function fetchUncachedHtml(targetUrl) {
  const info = toUncachedInfo(targetUrl);

  if (info.isGitHubApi && info.apiUrl) {
    try {
      const apiRes = await fetch(info.apiUrl, {
        cache: "no-store",
        headers: {
          "accept": "application/vnd.github.raw+json",
          "user-agent": "netlify-html-preview-fn",
        },
      });
      if (apiRes.ok) {
        return await apiRes.text();
      }
    } catch {
      // Fall through to direct/proxy fetch
    }
  }

  const endpoints = [
    info.fallbackUrl,
    `https://api.codetabs.com/v1/proxy/?quest=${encodeURIComponent(info.fallbackUrl)}`,
  ];

  let lastErr;
  for (const ep of endpoints) {
    try {
      const res = await fetch(ep, {
        cache: "no-store",
        headers: { "user-agent": "netlify-html-preview-fn" },
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.text();
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr || new Error("Failed to fetch target HTML");
}

function resolveUrl(href, baseUrl) {
  if (!href) return "";
  const trimmed = href.trim();
  if (/^(data:|blob:)/i.test(trimmed)) return trimmed;
  try {
    return new URL(trimmed, baseUrl).href;
  } catch {
    return trimmed;
  }
}

function escapeHtml(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function extractMetadata(html, baseUrl) {
  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const title = titleMatch ? titleMatch[1].replace(/\s+/g, " ").trim() : "";

  const metas = [];
  const metaRegex = /<meta\b[^>]*>/gi;
  let m;
  while ((m = metaRegex.exec(html)) !== null) {
    const tag = m[0];
    const attrs = {};
    const attrRegex = /([a-zA-Z0-9:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g;
    let a;
    while ((a = attrRegex.exec(tag)) !== null) {
      attrs[a[1].toLowerCase()] = a[2] ?? a[3] ?? a[4] ?? "";
    }
    if (Object.keys(attrs).length === 0) continue;

    // Resolve relative URLs in og:image / twitter:image / image meta tags
    const keyVal = (attrs.property || attrs.name || attrs.itemprop || "").toLowerCase();
    if (
      attrs.content &&
      (keyVal === "og:image" ||
        keyVal === "og:image:url" ||
        keyVal === "og:image:secure_url" ||
        keyVal === "twitter:image" ||
        keyVal === "image")
    ) {
      attrs.content = resolveUrl(attrs.content, baseUrl);
    }

    metas.push(attrs);
  }

  const icons = [];
  const iconRels = new Set([
    "icon",
    "shortcut",
    "apple-touch-icon",
    "apple-touch-icon-precomposed",
    "mask-icon",
  ]);
  const linkRegex = /<link\b[^>]*>/gi;
  let l;
  while ((l = linkRegex.exec(html)) !== null) {
    const tag = l[0];
    const attrs = {};
    const attrRegex = /([a-zA-Z0-9:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g;
    let a;
    while ((a = attrRegex.exec(tag)) !== null) {
      attrs[a[1].toLowerCase()] = a[2] ?? a[3] ?? a[4] ?? "";
    }
    if (!attrs.rel || !attrs.href) continue;
    const relParts = attrs.rel.toLowerCase().trim().split(/\s+/);
    if (relParts.some((p) => iconRels.has(p))) {
      const resolvedHref = resolveUrl(attrs.href, baseUrl);
      const sep = resolvedHref.includes("?") ? "&" : "?";
      attrs.href = /^(data:|blob:)/i.test(resolvedHref)
        ? resolvedHref
        : `${resolvedHref}${sep}_cb=${Date.now()}`;
      icons.push(attrs);
    }
  }

  return { title, metas, icons };
}

function serializeAttrs(attrs) {
  return Object.entries(attrs)
    .map(([k, v]) => `${k}="${escapeHtml(v)}"`)
    .join(" ");
}

function injectMetadataIntoShell(shellHtml, meta, targetUrl) {
  let out = shellHtml;

  if (meta.title) {
    out = out.replace(/<title[^>]*>[\s\S]*?<\/title>/i, `<title>${escapeHtml(meta.title)}</title>`);
  }

  const metaLines = [];

  for (const attrs of meta.metas) {
    const keyAttr = attrs.property
      ? "property"
      : attrs.name
        ? "name"
        : attrs["http-equiv"]
          ? "http-equiv"
          : attrs.itemprop
            ? "itemprop"
            : "";

    if (keyAttr) {
      const keyVal = attrs[keyAttr].toLowerCase();
      const mediaVal = (attrs.media || "").toLowerCase();
      // Remove existing matching meta tag in shell
      const existingRegex = new RegExp(`<meta\\b[^>]*${keyAttr}\\s*=\\s*["']?${escapeRegex(attrs[keyAttr])}["']?[^>]*>`, "gi");
      out = out.replace(existingRegex, (match) => {
        if (!mediaVal) return "";
        return new RegExp(`media\\s*=\\s*["']?${escapeRegex(attrs.media)}["']?`, "i").test(match)
          ? ""
          : match;
      });
      // Also ensure og:title / twitter:title fall back cleanly if page only set <title>
      if (keyVal === "description" && !meta.metas.some((x) => (x.property || "").toLowerCase() === "og:description")) {
        metaLines.push(`<meta property="og:description" content="${escapeHtml(attrs.content || "")}">`);
      }
    }
    metaLines.push(`<meta ${serializeAttrs(attrs)}>`);
  }

  if (meta.title) {
    if (!meta.metas.some((x) => (x.property || "").toLowerCase() === "og:title")) {
      metaLines.push(`<meta property="og:title" content="${escapeHtml(meta.title)}">`);
    }
    if (!meta.metas.some((x) => (x.name || "").toLowerCase() === "twitter:title")) {
      metaLines.push(`<meta name="twitter:title" content="${escapeHtml(meta.title)}">`);
    }
  }

  if (meta.icons.length > 0) {
    // Strip default icons from shell so target icons take over immediately
    out = out.replace(
      /<link\b[^>]*rel\s*=\s*["'][^"']*(?:icon|apple-touch-icon|mask-icon)[^"']*["'][^>]*>/gi,
      ""
    );
    for (const iconAttrs of meta.icons) {
      metaLines.push(`<link ${serializeAttrs(iconAttrs)}>`);
      if ((iconAttrs.rel || "").toLowerCase() === "icon") {
        metaLines.push(`<link ${serializeAttrs({ ...iconAttrs, rel: "shortcut icon" })}>`);
      }
    }
  }

  if (metaLines.length > 0) {
    const block = `\n<!-- Injected Target Metadata for ${escapeHtml(targetUrl)} -->\n${metaLines.join("\n")}\n`;
    out = out.replace(/<\/head>/i, `${block}</head>`);
  }

  return out;
}

function escapeRegex(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function getBaseShellHtml() {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<meta http-equiv="Cache-Control" content="no-cache, no-store, must-revalidate">
<meta http-equiv="Pragma" content="no-cache">
<meta http-equiv="Expires" content="0">
<title>GitHub &amp; BitBucket HTML Preview</title>
<meta name="description" content="Preview HTML files hosted on GitHub and BitBucket directly in the browser with live asset rewriting and cache-busting.">
<meta name="color-scheme" content="light dark">
<meta name="theme-color" content="#f5f5f5" media="(prefers-color-scheme: light)">
<meta name="theme-color" content="#161b22" media="(prefers-color-scheme: dark)">
<meta property="og:type" content="website">
<meta property="og:title" content="GitHub &amp; BitBucket HTML Preview">
<meta property="og:description" content="Preview HTML files hosted on GitHub and BitBucket directly in the browser with live asset rewriting and cache-busting.">
<meta property="og:image" content="https://raw.githubusercontent.com/igiteam/htmlpreview/refs/heads/master/htmlpreview.png">
<meta name="twitter:card" content="summary">
<meta name="twitter:title" content="GitHub &amp; BitBucket HTML Preview">
<meta name="twitter:description" content="Preview HTML files hosted on GitHub and BitBucket directly in the browser with live asset rewriting and cache-busting.">
<meta name="twitter:image" content="https://raw.githubusercontent.com/igiteam/htmlpreview/refs/heads/master/htmlpreview.png">
<link rel="icon" href="https://raw.githubusercontent.com/igiteam/htmlpreview/refs/heads/master/htmlpreview.png">
<link rel="shortcut icon" href="https://raw.githubusercontent.com/igiteam/htmlpreview/refs/heads/master/htmlpreview.png">
<link rel="apple-touch-icon" href="https://raw.githubusercontent.com/igiteam/htmlpreview/refs/heads/master/htmlpreview.png">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-status-bar-style" content="default">
<meta name="apple-mobile-web-app-title" content="HTML Preview">
</head>
<body>
  <p>Loading preview...</p>
</body>
</html>`;
}

export const config = {
  path
