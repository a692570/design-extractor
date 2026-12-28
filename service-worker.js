// Service worker (MV3) — orchestrates injection, receives data, generates all outputs
// Uses ES module imports (manifest declares "type": "module")

import { generateDesignMd } from './lib/generate-design-md.js';
import { generateStructureMd } from './lib/generate-structure-md.js';
import { generateStylesMd } from './lib/generate-styles-md.js';
import { resolveCssVarsMap } from './lib/var-resolver.js';
import { detectBrandColors, detectPitfalls } from './lib/brand-colors.js';
import { generateHtmlReport } from './lib/generate-html-report.js';

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.type === 'EXTRACT') {
    handleExtraction(message.tabId, message.includeContent === true);
    return false;
  }
});

async function sendProgress(pct, msg) {
  try {
    await chrome.runtime.sendMessage({ type: 'EXTRACTION_PROGRESS', pct, msg });
  } catch (_e) {}
}

// Page URLs carry ids and tokens in the path and query, so only the origin is
// exported unless the user opted in to real content.
function exportedPageUrl(url, includeContent) {
  if (includeContent) return url;
  return /^https?:/.test(url) ? new URL(url).origin : '[URL]';
}

// includeContent is the popup opt-in. When false, page text, links and images are
// replaced with [TEXT] and [URL] placeholders inside the page, before anything is returned.
async function handleExtraction(tabId, includeContent) {
  try {
    await sendProgress(3, 'Triggering lazy-loaded sections...');

    // Force-trigger IntersectionObserver-based lazy rendering (Next.js, Astro, React sites)
    // by scrolling to the bottom and back before extracting sections. Without this,
    // below-the-fold sections are captured as empty <div></div> placeholders.
    try {
      await chrome.scripting.executeScript({
        target: { tabId },
        func: triggerLazyLoad,
      });
    } catch (e) {
      console.warn('[Design Extractor] Lazy-load trigger failed (non-fatal):', e);
    }

    await sendProgress(5, 'Injecting extraction script...');

    const results = await chrome.scripting.executeScript({
      target: { tabId },
      func: runContentScript,
    });

    if (!results || !results[0]) {
      throw new Error('Script injection returned no results.');
    }

    const data = results[0].result;
    if (!data) {
      throw new Error('Content script returned null — page may be restricted (chrome://, about:, etc.).');
    }

    await sendProgress(25, 'Resolving var() chains...');

    const normalized = normalizeData(data);
    normalized.meta.url = exportedPageUrl(normalized.meta.url, includeContent);

    const resolvedMap = resolveCssVarsMap(normalized.cssVars);

    await sendProgress(38, 'Scanning role colors (CTAs, nav, buttons)...');

    let roleColors = [];
    try {
      const roleResults = await chrome.scripting.executeScript({
        target: { tabId },
        func: runRoleColorsScript,
      });
      if (roleResults && roleResults[0] && roleResults[0].result) {
        roleColors = roleResults[0].result;
      }
    } catch (e) {
      console.warn('[Design Extractor] Role color scan failed (non-fatal):', e);
    }

    await sendProgress(42, 'Detecting brand colors...');

    const allCssText = buildAllCssText(normalized.cssVars);

    const brandColors = detectBrandColors(
      normalized.cssVars,
      resolvedMap.vars,
      allCssText,
      data.htmlSnapshot || '',
      roleColors
    );

    await sendProgress(50, 'Running pitfall detection...');

    const warnings = detectPitfalls(normalized.cssVars, normalized.fonts, normalized.stylesheetData);

    await sendProgress(55, 'Extracting assets...');

    let assets = {};
    try {
      const assetResults = await chrome.scripting.executeScript({
        target: { tabId },
        func: runAssetScript,
        args: [includeContent],
      });
      if (assetResults && assetResults[0] && assetResults[0].result) {
        assets = assetResults[0].result;
      }
    } catch (e) {
      console.warn('[Design Extractor] Asset extraction failed (non-fatal):', e);
    }

    await sendProgress(58, 'Fetching images (base64 embed)...');

    try {
      const imgUrlResults = includeContent && await chrome.scripting.executeScript({
        target: { tabId },
        func: runImageUrlScript,
      });
      if (imgUrlResults && imgUrlResults[0] && imgUrlResults[0].result) {
        const { topImages, urlMap } = imgUrlResults[0].result;
        // Run the fetch INSIDE the page context — images are already loaded there
        // (HTTP cache) and the page's origin is less CORS-restricted than ours
        const embedResults = await chrome.scripting.executeScript({
          target: { tabId },
          func: pageEmbedImages,
          args: [topImages],
        });
        assets.embeddedImages = embedResults?.[0]?.result || [];
        assets.imageMap = urlMap || [];
      }
    } catch (e) {
      console.warn('[Design Extractor] Image embed failed (non-fatal):', e);
    }

    await sendProgress(62, 'Fetching fonts (base64 embed)...');

    try {
      const fontUrlResults = await chrome.scripting.executeScript({
        target: { tabId },
        func: runFontUrlScript,
      });
      if (fontUrlResults && fontUrlResults[0] && fontUrlResults[0].result) {
        const fontUrls = fontUrlResults[0].result;
        // Same treatment — fetch fonts from the page context where they already loaded
        const embedResults = await chrome.scripting.executeScript({
          target: { tabId },
          func: pageEmbedFonts,
          args: [fontUrls],
        });
        assets.embeddedFonts = embedResults?.[0]?.result || [];
      }
    } catch (e) {
      console.warn('[Design Extractor] Font embed failed (non-fatal):', e);
    }

    await sendProgress(65, 'Capturing component structure...');

    let structureComponents = {};
    try {
      const structureResults = await chrome.scripting.executeScript({
        target: { tabId },
        func: runStructureScript,
        args: [includeContent],
      });
      if (structureResults && structureResults[0] && structureResults[0].result) {
        structureComponents = structureResults[0].result;
      }
    } catch (structErr) {
      console.warn('[Design Extractor] Structure extraction failed (non-fatal):', structErr);
    }

    await sendProgress(75, 'Extracting component CSS rules...');

    let cssRules = {};
    try {
      const stylesResults = await chrome.scripting.executeScript({
        target: { tabId },
        func: runStylesScript,
        args: [structureComponents, includeContent],
      });
      if (stylesResults && stylesResults[0] && stylesResults[0].result) {
        cssRules = stylesResults[0].result;
      }
    } catch (stylesErr) {
      console.warn('[Design Extractor] Styles extraction failed (non-fatal):', stylesErr);
    }

    await sendProgress(82, 'Generating DESIGN.md...');

    const enrichedData = {
      ...normalized,
      resolvedMap,
      brandColors,
      warnings,
      assets,
      roleColors,
    };

    const markdown = generateDesignMd(enrichedData);

    await sendProgress(90, 'Generating STRUCTURE.md...');

    const structureData = {
      meta: normalized.meta,
      components: structureComponents,
    };
    const { markdown: structureMarkdown, capturedCount } = generateStructureMd(structureData);

    await sendProgress(93, 'Generating STYLES.md...');

    const stylesData = {
      meta: normalized.meta,
      components: structureComponents,
      rules: cssRules,
      keyframes: normalized.keyframes || {},
      framework: normalized.framework?.primary || '',
    };
    const stylesMarkdown = generateStylesMd(stylesData);

    await sendProgress(96, 'Generating HTML report...');

    const htmlReport = generateHtmlReport(enrichedData);

    await sendProgress(98, 'Done!');

    const summary = buildSummary(normalized, capturedCount, resolvedMap, brandColors, warnings);

    await chrome.runtime.sendMessage({
      type: 'EXTRACTION_COMPLETE',
      pageUrl: normalized.meta.url,
      markdown,
      structureMarkdown,
      stylesMarkdown,
      htmlReport,
      summary,
    });

  } catch (err) {
    console.error('[Design Extractor] Error:', err);
    try {
      await chrome.runtime.sendMessage({
        type: 'EXTRACTION_ERROR',
        error: err.message || 'Unknown error during extraction.',
      });
    } catch (_e) {}
  }
}

function buildAllCssText(cssVars) {
  return Object.entries(cssVars)
    .map(([name, data]) => `${name}: ${data.value || ''};`)
    .join('\n');
}

// This function runs inside the page context (not service worker)
function runContentScript() {
  'use strict';

  // ─── CSS CUSTOM PROPERTY EXTRACTION ───────────────────────────────────────

  function extractCSSVars() {
    const vars = new Map();
    const rootDeclared = new Set();

    for (const sheet of document.styleSheets) {
      try {
        walkRules(sheet.cssRules, vars, sheet.href || 'inline', rootDeclared);
      } catch (_e) {}
    }

    const rootComputed = getComputedStyle(document.documentElement);
    for (let i = 0; i < rootComputed.length; i++) {
      const prop = rootComputed[i];
      if (prop.startsWith('--')) {
        const rawVal = rootComputed.getPropertyValue(prop).trim();
        if (!vars.has(prop)) {
          vars.set(prop, { value: rawVal, rawValue: rawVal, source: ':root computed', onRoot: true });
        } else {
          vars.get(prop).resolvedValue = rawVal;
          vars.get(prop).onRoot = true;
        }
      }
    }

    const bodyComputed = getComputedStyle(document.body);
    for (let i = 0; i < bodyComputed.length; i++) {
      const prop = bodyComputed[i];
      if (!prop.startsWith('--')) continue;
      const rawVal = bodyComputed.getPropertyValue(prop).trim();
      if (!vars.has(prop)) {
        vars.set(prop, { value: rawVal, rawValue: rawVal, source: 'body computed', onRoot: true });
      } else if (!vars.get(prop).onRoot) {
        vars.get(prop).resolvedValue = rawVal;
        vars.get(prop).onRoot = true;
      }
    }

    const EXTENSION_PREFIXES = [
      '--speechify-', '--grammarly-', '--__ext-', '--loom-', '--honey-',
      '--dashlane-', '--lastpass-', '--1password-', '--bitwarden-',
      '--dark-reader-', '--ublock-', '--metamask-'
    ];
    for (const key of vars.keys()) {
      if (EXTENSION_PREFIXES.some(p => key.startsWith(p))) {
        vars.delete(key);
      }
    }

    return Object.fromEntries(vars);
  }

  // Plain style rules have a cssRules list too (CSS nesting), so read a rule's
  // own declarations before recursing. Type 0 with a style is CSSNestedDeclarations.
  function hasDeclarations(rule) {
    return !!rule.style && (rule.type === CSSRule.STYLE_RULE || rule.type === 0);
  }

  function matchesRoot(sel) {
    try { return document.documentElement.matches(sel) || document.body.matches(sel); } catch (_e) { return false; }
  }

  function walkRules(ruleList, vars, source, rootDeclared) {
    if (!ruleList) return;
    for (const rule of ruleList) {
      if (hasDeclarations(rule)) {
        const sel = rule.selectorText || '';
        const onRoot = matchesRoot(sel);
        for (let i = 0; i < rule.style.length; i++) {
          const prop = rule.style[i];
          if (!prop.startsWith('--')) continue;
          // A :root declaration wins over a scoped override such as [data-theme=dark]
          if (vars.has(prop) && (!onRoot || rootDeclared.has(prop))) continue;
          if (onRoot) rootDeclared.add(prop);
          const rawVal = rule.style.getPropertyValue(prop).trim();
          vars.set(prop, { value: rawVal, rawValue: rawVal, source: `${source.slice(-60)}::${sel.slice(0, 40)}` });
        }
      }
      if (rule.cssRules) walkRules(rule.cssRules, vars, source, rootDeclared);
    }
  }

  // ─── KEYFRAMES EXTRACTION ─────────────────────────────────────────────────

  function extractKeyframes() {
    const keyframes = {};
    for (const sheet of document.styleSheets) {
      try {
        for (const rule of sheet.cssRules) {
          collectKeyframes(rule, keyframes);
        }
      } catch (_e) {}
    }
    return keyframes;
  }

  function collectKeyframes(rule, keyframes) {
    if (rule.type === 7) {
      const name = rule.name;
      if (name && !keyframes[name]) {
        keyframes[name] = rule.cssText;
      }
      return;
    }
    if (rule.cssRules) {
      for (const child of rule.cssRules) {
        collectKeyframes(child, keyframes);
      }
    }
  }

  // ─── STYLESHEET WALKING ────────────────────────────────────────────────────

  function extractStylesheetData() {
    const fonts = new Set();
    const colors = new Set();
    const fontSizes = new Set();
    const spacings = new Set();
    const borderRadii = new Set();
    const shadows = new Set();
    const zIndices = new Set();
    const transitions = new Set();

    for (const sheet of document.styleSheets) {
      try {
        walkRulesForValues(sheet.cssRules, { fonts, colors, fontSizes, spacings, borderRadii, shadows, zIndices, transitions });
      } catch (_e) {}
    }

    return {
      fontFamilies: [...fonts],
      colors: [...colors],
      fontSizes: sortedValues([...fontSizes]),
      spacings: sortedValues([...spacings]),
      borderRadii: sortedValues([...borderRadii]),
      shadows: [...shadows],
      zIndices: [...zIndices].map(Number).filter(n => !isNaN(n)).sort((a, b) => a - b),
      transitions: [...transitions],
    };
  }

  function walkRulesForValues(ruleList, acc) {
    if (!ruleList) return;
    for (const rule of ruleList) {
      if (rule.cssRules) walkRulesForValues(rule.cssRules, acc);
      if (!hasDeclarations(rule)) continue;
      const s = rule.style;

      const ff = s.getPropertyValue('font-family').trim();
      if (ff && !ff.startsWith('var(')) acc.fonts.add(ff);

      const fs = s.getPropertyValue('font-size').trim();
      if (fs && !fs.startsWith('var(')) acc.fontSizes.add(fs);

      ['color', 'background-color', 'background', 'border-color', 'fill', 'stroke'].forEach(p => {
        const v = s.getPropertyValue(p).trim();
        if (v && isColorValue(v)) acc.colors.add(v);
      });

      ['margin', 'padding', 'gap', 'row-gap', 'column-gap'].forEach(p => {
        const v = s.getPropertyValue(p).trim();
        if (v && !v.startsWith('var(')) acc.spacings.add(v);
      });

      const br = s.getPropertyValue('border-radius').trim();
      if (br && !br.startsWith('var(')) acc.borderRadii.add(br);

      const bs = s.getPropertyValue('box-shadow').trim();
      if (bs && bs !== 'none' && !bs.startsWith('var(')) acc.shadows.add(bs);

      const zi = s.getPropertyValue('z-index').trim();
      if (zi && zi !== 'auto') acc.zIndices.add(zi);

      const tr = s.getPropertyValue('transition').trim();
      if (tr && tr !== 'none' && !tr.startsWith('var(')) acc.transitions.add(tr);
    }
  }

  function isColorValue(v) {
    return v.startsWith('#') || v.startsWith('rgb') || v.startsWith('hsl') ||
      v.startsWith('oklch') || v.startsWith('color(') || v.startsWith('lch(');
  }

  function sortedValues(arr) {
    const parsed = arr.map(v => v.trim()).filter(Boolean)
      .map(v => ({ raw: v, n: parseFloat(v) }));
    parsed.sort((a, b) => (isNaN(a.n) || isNaN(b.n)) ? 0 : a.n - b.n);
    return [...new Set(parsed.map(x => x.raw))];
  }

  // ─── FRAMEWORK DETECTION ──────────────────────────────────────────────────

  function detectFramework(cssVars) {
    const varNames = Object.keys(cssVars);
    const allClasses = getAllClasses();

    const scores = {
      'shadcn/ui': 0, 'Tailwind CSS': 0, 'Material UI': 0,
      'Bootstrap': 0, 'Radix UI': 0, 'Ant Design': 0, 'Chakra UI': 0,
    };

    const shadcnVars = ['--background', '--foreground', '--primary', '--primary-foreground',
      '--secondary', '--secondary-foreground', '--muted', '--muted-foreground',
      '--accent', '--accent-foreground', '--destructive', '--destructive-foreground',
      '--border', '--input', '--ring', '--radius', '--card', '--card-foreground'];
    scores['shadcn/ui'] += shadcnVars.filter(v => varNames.includes(v)).length * 3;

    const tailwindPat = /\b(?:text|bg|p[xy]?|[mp][tlrbxy]?|gap|flex|grid|w|h|rounded|border|shadow|font|ring|z|opacity)-/;
    scores['Tailwind CSS'] += Math.min(allClasses.filter(c => tailwindPat.test(c + '-')).length * 0.5, 40);
    if (varNames.some(v => v.startsWith('--tw-'))) scores['Tailwind CSS'] += 20;

    if (varNames.some(v => v.startsWith('--mui-'))) scores['Material UI'] += 30;
    if (document.querySelector('[class*="Mui"]')) scores['Material UI'] += 20;

    if (varNames.some(v => v.startsWith('--bs-'))) scores['Bootstrap'] += 30;
    if (document.querySelector('.btn') && document.querySelector('.container')) scores['Bootstrap'] += 10;

    if (varNames.some(v => v.startsWith('--radix-'))) scores['Radix UI'] += 30;
    if (document.querySelector('[data-radix-popper-content-wrapper]')) scores['Radix UI'] += 20;

    if (varNames.some(v => v.startsWith('--ant-'))) scores['Ant Design'] += 30;
    if (document.querySelector('[class*="ant-"]')) scores['Ant Design'] += 20;

    if (varNames.some(v => v.startsWith('--chakra-'))) scores['Chakra UI'] += 30;
    if (document.querySelector('[class*="chakra-"]')) scores['Chakra UI'] += 20;

    let topFramework = 'Custom Design System';
    let topScore = 5;
    for (const [name, score] of Object.entries(scores)) {
      if (score > topScore) { topScore = score; topFramework = name; }
    }

    if (scores['Tailwind CSS'] >= 10 && topFramework !== 'Tailwind CSS' && topFramework !== 'Custom Design System') {
      topFramework = `${topFramework} on Tailwind CSS`;
    }

    return { primary: topFramework, scores };
  }

  function getAllClasses() {
    const classes = new Set();
    document.querySelectorAll('[class]').forEach(el => {
      el.className.toString().split(/\s+/).filter(Boolean).forEach(c => classes.add(c));
    });
    return [...classes];
  }

  // ─── FONT DETECTION ───────────────────────────────────────────────────────

  function detectFonts() {
    const loaded = [];
    if (document.fonts) {
      for (const face of document.fonts) {
        loaded.push({ family: face.family.replace(/['"]/g, '').trim(), style: face.style, weight: face.weight, status: face.status });
      }
    }

    const googleFonts = [];
    const externalSources = [];
    document.querySelectorAll('link[rel="stylesheet"]').forEach(link => {
      const href = link.href || '';
      if (href.includes('fonts.googleapis.com')) {
        const m = href.match(/family=([^&]+)/);
        if (m) {
          decodeURIComponent(m[1]).split('|').map(f => f.split(':')[0].replace(/\+/g, ' ')).forEach(f => googleFonts.push(f));
        }
        externalSources.push({ provider: 'Google Fonts', url: href });
      } else if (href.includes('use.typekit.net') || href.includes('fonts.adobe.com')) {
        externalSources.push({ provider: 'Adobe Fonts', url: href });
      } else if (href.includes('fonts.bunny.net')) {
        externalSources.push({ provider: 'Bunny Fonts', url: href });
      }
    });

    const declared = new Set();
    document.querySelectorAll('h1, h2, h3, p, a, button, input, code').forEach(el => {
      getComputedStyle(el).fontFamily.split(',').map(f => f.trim().replace(/['"]/g, '')).forEach(f => declared.add(f));
    });

    return {
      loaded: loaded.filter((f, i, a) => a.findIndex(x => x.family === f.family) === i),
      googleFonts: [...new Set(googleFonts)],
      externalSources,
      declaredFamilies: [...declared].filter(f => f && !['inherit', 'initial', 'unset'].includes(f)),
    };
  }

  // ─── COMPONENT DETECTION ──────────────────────────────────────────────────

  function detectComponents() {
    const components = { buttons: [], dialogs: [], forms: [], navs: [], cards: [], alerts: [], tables: [], inputs: [], badges: [], dropdowns: [] };

    document.querySelectorAll('button, [role="button"], input[type="button"], input[type="submit"]').forEach(el => {
      const classes = el.className.toString().toLowerCase();
      let variant = 'default';
      if (/ghost|outline/.test(classes)) variant = 'ghost/outline';
      else if (/destructive|danger/.test(classes)) variant = 'destructive';
      else if (/secondary/.test(classes)) variant = 'secondary';
      else if (/primary|solid/.test(classes)) variant = 'primary';
      components.buttons.push({ tag: el.tagName.toLowerCase(), variant, text: el.textContent.trim().slice(0, 50) });
    });

    document.querySelectorAll('[role="dialog"], [role="alertdialog"], dialog, [aria-modal="true"], [class*="modal"], [class*="dialog"]').forEach(el => {
      const r = el.getBoundingClientRect();
      components.dialogs.push({ tag: el.tagName.toLowerCase(), visible: r.width > 0 && r.height > 0 });
    });

    document.querySelectorAll('form').forEach(el => {
      components.forms.push({ inputs: el.querySelectorAll('input, select, textarea').length });
    });

    document.querySelectorAll('input:not([type="hidden"]):not([type="submit"]):not([type="button"]), select, textarea').forEach(el => {
      components.inputs.push({ type: el.type || el.tagName.toLowerCase() });
    });

    document.querySelectorAll('[role="navigation"], nav').forEach(el => {
      components.navs.push({ tag: el.tagName.toLowerCase() });
    });

    document.querySelectorAll('[class*="card"], [data-slot="card"]').forEach(el => {
      components.cards.push({ tag: el.tagName.toLowerCase() });
    });

    document.querySelectorAll('[role="alert"], [class*="alert"], [class*="toast"]').forEach(el => {
      components.alerts.push({ tag: el.tagName.toLowerCase() });
    });

    document.querySelectorAll('table, [role="table"]').forEach(el => {
      components.tables.push({ rows: el.querySelectorAll('tr, [role="row"]').length });
    });

    document.querySelectorAll('[class*="badge"], [class*="chip"], [class*="tag"]').forEach(el => {
      components.badges.push({ text: el.textContent.trim().slice(0, 30) });
    });

    document.querySelectorAll('[role="listbox"], [role="combobox"], [class*="dropdown"]').forEach(el => {
      components.dropdowns.push({ tag: el.tagName.toLowerCase() });
    });

    for (const key of Object.keys(components)) components[key] = components[key].slice(0, 50);
    return components;
  }

  // ─── SPACING SCALE ────────────────────────────────────────────────────────

  function inferSpacingScale(cssVars) {
    const spacingVars = Object.entries(cssVars).filter(([k]) =>
      k.includes('spacing') || k.includes('space') || k.includes('gap') ||
      k.includes('padding') || k.includes('margin')
    );

    const vals = new Set();
    Array.from(document.querySelectorAll('*')).slice(0, 200).forEach(el => {
      try {
        const s = getComputedStyle(el);
        for (const p of ['paddingTop', 'paddingBottom', 'paddingLeft', 'paddingRight', 'marginTop', 'marginBottom']) {
          const v = parseFloat(s[p]);
          if (v > 0 && v <= 200) vals.add(v);
        }
        const g = parseFloat(s.gap);
        if (g > 0 && g <= 200) vals.add(g);
      } catch (_e) {}
    });

    return {
      detectedValues: [...vals].sort((a, b) => a - b).map(v => `${v}px`),
      spacingVars,
    };
  }

  // ─── CSS VAR CLASSIFICATION ───────────────────────────────────────────────

  function classifyCSSVars(cssVars) {
    const colors = {}, typography = {}, spacing = {}, radius = {}, shadow = {}, animation = {}, zIndex = {}, breakpoints = {}, other = {};

    for (const [name, data] of Object.entries(cssVars)) {
      const n = name.toLowerCase();
      const v = (data.value || '').trim();

      if (isColorValue(v) || /color|background|foreground|primary|secondary|accent|muted|border|ring|fill|stroke|surface|brand|success|warning|error|danger|info|destructive|neutral|canvas|card|popover|input|chart|sidebar/.test(n)) {
        colors[name] = data;
      } else if (/font|text|type|weight|size|line-height|letter/.test(n)) {
        typography[name] = data;
      } else if (/spacing|space|gap|padding|margin|inset/.test(n)) {
        spacing[name] = data;
      } else if (/radius|rounded|corner/.test(n)) {
        radius[name] = data;
      } else if (/shadow|elevation/.test(n)) {
        shadow[name] = data;
      } else if (/duration|easing|timing|transition|animation/.test(n)) {
        animation[name] = data;
      } else if (/z-index|zindex|layer/.test(n)) {
        zIndex[name] = data;
      } else if (/breakpoint|screen|viewport/.test(n)) {
        breakpoints[name] = data;
      } else {
        other[name] = data;
      }
    }
    return { colors, typography, spacing, radius, shadow, animation, zIndex, breakpoints, other };
  }

  // ─── HTML SNAPSHOT (for brand color analysis) ─────────────────────────────

  // Only scanned for hex colors. Text, scripts and text-like attributes are dropped
  // first, otherwise "Order #482913" is reported as a color.
  function captureHtmlSnapshot() {
    try {
      const inert = document.implementation.createHTMLDocument('');
      const root = inert.importNode(document.documentElement, true);
      root.querySelectorAll('script, noscript').forEach(el => el.remove());
      root.querySelectorAll('*').forEach(el => {
        for (const { name, value } of [...el.attributes]) {
          if (/^(href|xlink:href|src|srcset|action|title|alt|value|placeholder|aria-.*)$/.test(name) ||
            (name.startsWith('data-') && value.includes('#'))) el.removeAttribute(name);
        }
        if (el.localName === 'style') return;
        for (const node of [...el.childNodes]) {
          if (node.nodeType === Node.TEXT_NODE || node.nodeType === Node.COMMENT_NODE) node.remove();
        }
      });
      return root.outerHTML.slice(0, 500000);
    } catch (_e) {
      return '';
    }
  }

  // ─── MAIN ─────────────────────────────────────────────────────────────────

  const cssVars = extractCSSVars();
  const stylesheetData = extractStylesheetData();
  const framework = detectFramework(cssVars);
  const fonts = detectFonts();
  const components = detectComponents();
  const spacing = inferSpacingScale(cssVars);
  const classified = classifyCSSVars(cssVars);

  return {
    meta: {
      title: document.title,
      url: window.location.href,
      hostname: window.location.hostname,
      viewport: `${window.innerWidth}x${window.innerHeight}`,
      darkMode: window.matchMedia('(prefers-color-scheme: dark)').matches,
      timestamp: new Date().toISOString(),
    },
    cssVars,
    classified,
    stylesheetData,
    keyframes: extractKeyframes(),
    framework,
    fonts,
    components,
    spacing,
    htmlSnapshot: captureHtmlSnapshot(),
  };
}

// ─── ASSET EXTRACTION SCRIPT ─────────────────────────────────────────────────
function runAssetScript(includeContent) {
  'use strict';

  function withoutQuery(src) {
    return includeContent || src.startsWith('data:') ? src : src.replace(/[?#].*$/, '');
  }

  // Portable copy of an inline SVG: no scripts, event handlers, class, id or style.
  // Built in an inert document and serialized as XML so it also loads as a standalone image.
  function cleanSvg(el) {
    const svg = document.implementation.createHTMLDocument('').importNode(el, true);
    svg.querySelectorAll('script').forEach(s => s.remove());
    for (const node of [svg, ...svg.querySelectorAll('*')]) {
      for (const { name, value } of [...node.attributes]) {
        const isLink = /^(xlink:)?href$/i.test(name);
        if (/^(class|id|style|on.*)$/i.test(name) || (isLink && /^\s*javascript:/i.test(value))) {
          node.removeAttribute(name);
        } else if (!includeContent && (/^(aria-.*|data-.*|title|alt|src)$/i.test(name) || (isLink && !value.startsWith('#')))) {
          node.removeAttribute(name);
        }
      }
      if (includeContent || node.localName === 'style') continue;
      for (const child of node.childNodes) {
        if (child.nodeType === Node.COMMENT_NODE) child.data = '';
        else if (child.nodeType !== Node.ELEMENT_NODE && child.data && child.data.trim()) child.data = '[TEXT]';
      }
    }
    return new XMLSerializer().serializeToString(svg);
  }

  const images = [];
  const svgs = [];
  const icons = [];
  const seen = new Set();

  document.querySelectorAll('img').forEach(el => {
    const src = el.currentSrc || el.src;
    if (!src || seen.has(src) || src.startsWith('data:')) return;
    seen.add(src);
    const r = el.getBoundingClientRect();
    images.push({ src, alt: el.alt || '', width: el.naturalWidth || r.width, height: el.naturalHeight || r.height, visible: r.width > 0 && r.height > 0 });
  });

  document.querySelectorAll('picture source').forEach(el => {
    const srcset = el.srcset;
    if (!srcset) return;
    srcset.split(',').forEach(entry => {
      const url = entry.trim().split(/\s+/)[0];
      if (url && !seen.has(url) && !url.startsWith('data:')) {
        seen.add(url);
        images.push({ src: url, alt: '', width: 0, height: 0, visible: true });
      }
    });
  });

  document.querySelectorAll('svg').forEach(el => {
    const r = el.getBoundingClientRect();
    if (r.width < 8 || r.height < 8) return;
    const raw = el.outerHTML;
    if (raw.length > 3000) return; // skip large decorative SVGs
    const cleaned = cleanSvg(el);
    // Deduplicate by cleaned content (same shape = same icon)
    const contentKey = cleaned.replace(/\s+/g, '');
    const hash = 'svg:' + contentKey.length.toString(36) + contentKey.slice(0, 60);
    if (seen.has(hash)) return;
    seen.add(hash);
    const isIcon = r.width <= 48 && r.height <= 48;
    const entry = { html: cleaned, width: Math.round(r.width), height: Math.round(r.height), viewBox: el.getAttribute('viewBox') || '', isIcon };
    svgs.push(entry);
    if (isIcon) icons.push(entry);
  });

  document.querySelectorAll('link[rel*="icon"], link[rel="apple-touch-icon"], link[rel="mask-icon"]').forEach(el => {
    const href = el.href;
    if (!href || seen.has(href)) return;
    seen.add(href);
    icons.push({ src: withoutQuery(href), rel: el.rel, sizes: el.getAttribute('sizes') || '', type: el.type || '' });
  });

  const logoCandidates = [];
  document.querySelectorAll('header a, [role="banner"] a, nav:first-of-type a').forEach(el => {
    const img = el.querySelector('img, svg');
    if (!img) return;
    const r = img.getBoundingClientRect();
    if (r.width < 20 || r.height < 10 || r.width > 600) return;
    const isSvg = img.tagName === 'SVG';
    const src = isSvg ? '' : (img.currentSrc || img.src || '');
    logoCandidates.push({ tag: img.tagName.toLowerCase(), src: includeContent ? src : src && '[URL]', svgHtml: isSvg ? cleanSvg(img) : '', width: Math.round(r.width), height: Math.round(r.height), alt: img.alt || '' });
  });

  return { images: images.slice(0, 50), svgs: svgs.slice(0, 30), icons: icons.slice(0, 30), logo: logoCandidates[0] || null };
}

// ─── IMAGE URL COLLECTION SCRIPT (page context) ──────────────────────────────
// Returns resolved absolute URLs for up to 8 visible images (no fetching here —
// fetch happens in the service worker context where CORS rules differ).
function runImageUrlScript() {
  'use strict';

  function resolveNextImageUrl(src) {
    // Next.js proxy: /_next/image?url=%2Fimages%2Ffoo.png&w=1080&q=75
    // Extract the encoded `url` parameter and use that instead.
    try {
      const u = new URL(src, location.href);
      if (u.pathname === '/_next/image') {
        const inner = u.searchParams.get('url');
        if (inner) return new URL(inner, location.href).href;
      }
    } catch (_e) {}
    return null;
  }

  function absUrl(src) {
    try { return new URL(src, location.href).href; } catch (_e) { return src; }
  }

  function resolveImgSrc(img) {
    const raw = img.currentSrc || img.src || '';
    if (!raw || raw.startsWith('data:')) return null;
    return resolveNextImageUrl(raw) || absUrl(raw);
  }

  const seenTop = new Set();
  const topImages = [];

  // Priority: hero, nav, main, footer
  const ZONE_SELECTORS = [
    '[class*="hero"] img, [id*="hero"] img, section:first-of-type img',
    'header img, nav img',
    'main img',
    'footer img',
    'img',
  ];

  for (const selector of ZONE_SELECTORS) {
    if (topImages.length >= 8) break;
    for (const img of document.querySelectorAll(selector)) {
      if (topImages.length >= 8) break;
      const resolved = resolveImgSrc(img);
      if (!resolved || seenTop.has(resolved)) continue;
      seenTop.add(resolved);

      const r = img.getBoundingClientRect();
      topImages.push({
        url: resolved,
        originalUrl: absUrl(img.currentSrc || img.src || ''),
        alt: img.alt || '',
        width: img.naturalWidth || Math.round(r.width),
        height: img.naturalHeight || Math.round(r.height),
        visible: r.width > 0 && r.height > 0,
      });
    }
  }

  // ── URL Map: resolve every image on the page, dedup by URL, cap at 50 ──
  const seenMap = new Set();
  const urlMap = [];

  for (const img of document.querySelectorAll('img')) {
    if (urlMap.length >= 50) break;
    const resolved = resolveImgSrc(img);
    if (!resolved) continue;
    // Skip if still a Next.js proxy (shouldn't happen after resolve, but defensive)
    if (resolved.includes('/_next/image')) continue;
    if (seenMap.has(resolved)) continue;
    seenMap.add(resolved);

    const r = img.getBoundingClientRect();
    urlMap.push({
      alt: img.alt || '',
      url: resolved,
      width: img.naturalWidth || Math.round(r.width),
      height: img.naturalHeight || Math.round(r.height),
    });
  }

  return { topImages, urlMap };
}

// ─── FONT URL COLLECTION SCRIPT (page context) ───────────────────────────────
// Walks @font-face rules, returns font file URLs for faces the page actually uses.
function runFontUrlScript() {
  'use strict';

  // Collect font families actually applied to visible text elements
  const usedFamilies = new Set();
  const TEXT_SELECTORS = ['h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'p', 'body', 'nav', 'a', 'button', 'span'];
  for (const sel of TEXT_SELECTORS) {
    for (const el of document.querySelectorAll(sel)) {
      try {
        const ff = getComputedStyle(el).fontFamily;
        for (const part of ff.split(',')) {
          usedFamilies.add(part.trim().replace(/['"]/g, '').toLowerCase());
        }
      } catch (_e) {}
    }
  }

  const results = [];
  const seenUrl = new Set();

  for (const sheet of document.styleSheets) {
    let rules;
    try { rules = sheet.cssRules; } catch (_e) { continue; }
    if (!rules) continue;

    for (const rule of rules) {
      if (rule.type !== CSSRule.FONT_FACE_RULE) continue;

      const family = (rule.style.getPropertyValue('font-family') || '').replace(/['"]/g, '').trim();
      const weight = rule.style.getPropertyValue('font-weight') || '400';
      const style = rule.style.getPropertyValue('font-style') || 'normal';

      // Only include fonts the page actually uses
      const familyLower = family.toLowerCase();
      const isUsed = [...usedFamilies].some(f => f === familyLower || familyLower.startsWith(f) || f.startsWith(familyLower));
      if (!isUsed) continue;

      // Skip browser-synthesized fallback fonts (Next.js metric fallbacks)
      if (/Fallback/i.test(family)) continue;

      const srcText = rule.style.getPropertyValue('src') || '';
      // Extract url(...) values — prefer woff2, then woff, then ttf
      const urlMatches = [];
      const urlRe = /url\(['"]?([^'")\s]+)['"]?\)\s*format\(['"]?([^'")\s]+)['"]?\)/gi;
      let m;
      while ((m = urlRe.exec(srcText)) !== null) {
        urlMatches.push({ url: m[1], format: m[2].toLowerCase() });
      }
      // Also catch url() without format()
      const urlOnlyRe = /url\(['"]?([^'")\s]+)['"]?\)/gi;
      while ((m = urlOnlyRe.exec(srcText)) !== null) {
        if (!urlMatches.some(x => x.url === m[1])) {
          urlMatches.push({ url: m[1], format: '' });
        }
      }

      // Pick best format: woff2 > woff > ttf
      const FORMAT_RANK = { woff2: 0, woff: 1, ttf: 2, truetype: 2, opentype: 3 };
      urlMatches.sort((a, b) => (FORMAT_RANK[a.format] ?? 99) - (FORMAT_RANK[b.format] ?? 99));

      const best = urlMatches[0];
      if (!best) continue;

      let absUrl;
      try { absUrl = new URL(best.url, sheet.href || location.href).href; } catch (_e) { continue; }
      if (seenUrl.has(absUrl)) continue;
      seenUrl.add(absUrl);

      results.push({ family, weight, style, url: absUrl, format: best.format || 'woff2' });
    }
  }

  return results;
}

// ─── SERVICE WORKER: FETCH + BASE64 HELPERS ──────────────────────────────────

async function blobToBase64(blob) {
  const arrayBuffer = await blob.arrayBuffer();
  const bytes = new Uint8Array(arrayBuffer);
  // Process in 8KB chunks to avoid stack overflow on large files
  const CHUNK = 8192;
  let binary = '';
  for (let i = 0; i < bytes.byteLength; i += CHUNK) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
  }
  return btoa(binary);
}

async function embedImages(imgUrls) {
  if (!Array.isArray(imgUrls) || imgUrls.length === 0) return [];

  const MAX_TOTAL_BYTES = 100 * 1024; // 100 KB base64 cap
  let totalBytes = 0;
  const results = [];

  for (const item of imgUrls.slice(0, 8)) {
    const entry = {
      url: item.url,
      originalUrl: item.originalUrl,
      alt: item.alt,
      width: item.width,
      height: item.height,
      embedded: false,
      dataUri: null,
    };

    if (totalBytes < MAX_TOTAL_BYTES) {
      try {
        const resp = await fetch(item.url, { signal: AbortSignal.timeout(5000) });
        if (resp.ok) {
          const blob = await resp.blob();
          const mimeType = blob.type || 'image/png';
          const b64 = await blobToBase64(blob);
          const candidate = `data:${mimeType};base64,${b64}`;
          if (totalBytes + b64.length <= MAX_TOTAL_BYTES) {
            entry.dataUri = candidate;
            entry.embedded = true;
            totalBytes += b64.length;
          }
        }
      } catch (_e) {
        // CORS or network failure — fall through to URL-only
      }
    }

    results.push(entry);
  }

  return results;
}

async function embedFonts(fontUrls) {
  if (!Array.isArray(fontUrls) || fontUrls.length === 0) return [];

  const MAX_TOTAL_BYTES = 400 * 1024; // 400 KB base64 cap
  let totalBytes = 0;
  const results = [];

  for (const item of fontUrls) {
    const entry = {
      family: item.family,
      weight: item.weight,
      style: item.style,
      url: item.url,
      format: item.format,
      embedded: false,
      dataUri: null,
    };

    if (totalBytes < MAX_TOTAL_BYTES) {
      try {
        const resp = await fetch(item.url, { signal: AbortSignal.timeout(8000) });
        if (resp.ok) {
          const blob = await resp.blob();
          const mimeType = item.format === 'woff2' ? 'font/woff2' : item.format === 'woff' ? 'font/woff' : 'font/truetype';
          const b64 = await blobToBase64(blob);
          if (totalBytes + b64.length <= MAX_TOTAL_BYTES) {
            entry.dataUri = `data:${mimeType};base64,${b64}`;
            entry.embedded = true;
            totalBytes += b64.length;
          }
        }
      } catch (_e) {
        // CORS or network failure — fall through to URL-only
      }
    }

    results.push(entry);
  }

  return results;
}

function normalizeData(data) {
  return {
    meta: data.meta || { title: '', url: '', hostname: 'unknown', viewport: '', darkMode: false, timestamp: new Date().toISOString() },
    cssVars: data.cssVars || {},
    classified: data.classified || { colors: {}, typography: {}, spacing: {}, radius: {}, shadow: {}, animation: {}, zIndex: {}, breakpoints: {}, other: {} },
    stylesheetData: data.stylesheetData || { fontFamilies: [], colors: [], fontSizes: [], spacings: [], borderRadii: [], shadows: [], zIndices: [], transitions: [] },
    framework: data.framework || { primary: 'Custom Design System', scores: {} },
    fonts: data.fonts || { loaded: [], googleFonts: [], externalSources: [], declaredFamilies: [] },
    components: data.components || { buttons: [], dialogs: [], forms: [], navs: [], cards: [], alerts: [], tables: [], inputs: [], badges: [], dropdowns: [] },
    spacing: data.spacing || { detectedValues: [], spacingVars: [] },
    keyframes: data.keyframes || {},
    htmlSnapshot: data.htmlSnapshot || '',
  };
}

function buildSummary(data, capturedCount, resolvedMap, brandColors, warnings) {
  const cssVarCount = Object.keys(data.cssVars).length;
  const colorCount = Object.keys(data.classified.colors).length;
  const loadedFamilies = [...new Set(data.fonts.loaded.map(f => f.family))];
  const fontCount = loadedFamilies.length || data.fonts.googleFonts.length || data.fonts.declaredFamilies.length;
  const componentCount = Object.values(data.components).reduce((sum, arr) => sum + arr.length, 0);

  return {
    cssVarCount,
    colorCount,
    fontCount,
    componentCount,
    capturedCount,
    framework: data.framework.primary,
    resolvedCount: resolvedMap ? resolvedMap.resolvedCount : 0,
    totalVars: resolvedMap ? resolvedMap.totalVars : cssVarCount,
    brandColor: brandColors ? brandColors.brandColor : null,
    warningCount: warnings ? warnings.length : 0,
  };
}

// ─── ROLE COLORS SCRIPT (page context) ───────────────────────────────────────
// Harvests computed styles from buttons / CTAs / nav links on the live page.
// The browser has already resolved var(), rgb(), hsl(), oklch(), color-mix() —
// so this side-steps every "the regex didn't match" failure mode in CSS-text scans.
function runRoleColorsScript() {
  'use strict';

  const PRIMARY_HINT = /(primary|cta|hero|action|get-started|signup|sign-up|try|start|launch|join)/i;
  const SELECTORS = [
    'button',
    'a[class*="btn"]',
    'a[class*="button"]',
    'a[class*="cta"]',
    '[role="button"]',
    'header a', 'nav a',
    'input[type="submit"]',
    'input[type="button"]',
  ].join(',');

  function inferRole(el) {
    const cls = (el.className && el.className.toString ? el.className.toString() : '') + ' ' + (el.id || '');
    if (PRIMARY_HINT.test(cls)) return 'cta';
    if (el.closest('header,nav')) return 'nav-link';
    const tag = el.tagName.toLowerCase();
    if (tag === 'button' || tag === 'input') return 'button';
    return 'link';
  }

  const seen = new Set();
  const results = [];

  for (const el of document.querySelectorAll(SELECTORS)) {
    const rect = el.getBoundingClientRect();
    if (rect.width < 24 || rect.height < 16) continue;     // skip tiny/hidden

    const cs = getComputedStyle(el);
    if (cs.visibility === 'hidden' || cs.display === 'none') continue;
    if (parseFloat(cs.opacity) < 0.1) continue;

    const bg = cs.backgroundColor;
    const fg = cs.color;
    const border = cs.borderColor || cs.borderTopColor || '';

    // Skip elements with no paintable background and no border color — they're text links
    const bgIsInvisible = !bg || bg === 'rgba(0, 0, 0, 0)' || bg === 'transparent';
    const borderIsInvisible = !border || border === 'rgba(0, 0, 0, 0)' || border === 'transparent';
    if (bgIsInvisible && borderIsInvisible) continue;

    const role = inferRole(el);
    const sampleClass = (el.className && el.className.toString ? el.className.toString() : '')
      .split(/\s+/).filter(Boolean).slice(0, 3).join('.');
    const selector = el.tagName.toLowerCase() + (sampleClass ? '.' + sampleClass : '');

    const dedupeKey = `${role}|${bg}|${border}|${fg}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);

    results.push({
      role,
      selector,
      bg,
      fg,
      border,
      area: Math.round(rect.width * rect.height),
      hasPrimaryHint: PRIMARY_HINT.test((el.className || '').toString()),
    });

    if (results.length >= 80) break; // cap
  }

  return results;
}

// ─── STRUCTURE EXTRACTION SCRIPT ─────────────────────────────────────────────
function runStructureScript(includeContent) {
  'use strict';

  const MAX_DEPTH = 10;          // bumped from 6 — modern sites nest sections 7-8 deep
  const MAX_TEXT_LEN = 240;      // cap individual text nodes so we don't eat whole articles
  const PRIMARY_HINT = /(primary|cta|hero|action|get-started|signup|sign-up|try|start|launch|join)/i;

  function escapeText(s) {
    return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }

  function captureText(raw) {
    const t = (raw || '').replace(/\s+/g, ' ').trim();
    if (!t) return '';
    if (!includeContent) return '[TEXT]';
    if (t.length <= MAX_TEXT_LEN) return escapeText(t);
    return escapeText(t.slice(0, MAX_TEXT_LEN)) + '…';
  }

  // ids and names are kept as structural hooks, minus emails and long numbers (account ids)
  function captureId(value) {
    return includeContent ? value : value.replace(/\S*@\S*/g, '[ID]').replace(/\d{5,}/g, '[ID]');
  }

  function skeletonize(el, depth) {
    if (depth > MAX_DEPTH) return null;
    const tag = el.tagName.toLowerCase();
    if (tag === 'script' || tag === 'style' || tag === 'noscript') return null;
    if (tag === 'iframe') { try { void el.contentDocument; } catch (_e) { return null; } }

    const attrs = [];
    const KEEP_ATTRS = new Set(['class', 'id', 'role', 'type', 'aria-label', 'aria-expanded',
      'aria-haspopup', 'aria-controls', 'aria-current', 'aria-selected', 'aria-hidden',
      'aria-labelledby', 'aria-describedby', 'tabindex', 'for', 'name', 'method', 'alt', 'placeholder']);
    const URL_ATTRS = new Set(['href', 'src', 'action']);
    const TEXT_ATTRS = new Set(['aria-label', 'alt', 'placeholder']);
    const ID_ATTRS = new Set(['id', 'for', 'name', 'aria-controls', 'aria-labelledby', 'aria-describedby']);

    for (const attr of el.attributes) {
      const name = attr.name;
      if (KEEP_ATTRS.has(name)) {
        // Keep all class tokens verbatim — cutting at 6 strips Tailwind arbitrary breakpoints like min-[391px]:pt-[85px]
        let v = attr.value;
        if (TEXT_ATTRS.has(name) && !includeContent && v.trim()) v = '[TEXT]';
        else if (ID_ATTRS.has(name)) v = captureId(v);
        attrs.push(`${name}="${escapeAttr(v)}"`);
      } else if (URL_ATTRS.has(name) && !includeContent) {
        attrs.push(`${name}="[URL]"`);
      } else if (URL_ATTRS.has(name)) {
        // Keep same-origin path, strip full URLs (privacy + noise)
        try {
          const u = new URL(attr.value, location.origin);
          attrs.push(`${name}="${escapeAttr(u.pathname || attr.value)}"`);
        } catch (_e) { attrs.push(`${name}="${escapeAttr(attr.value)}"`); }
      }
    }

    const attrStr = attrs.length ? ' ' + attrs.join(' ') : '';
    const VOID_TAGS = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);
    if (VOID_TAGS.has(tag)) return `<${tag}${attrStr}>`;

    const childParts = [];
    for (const child of el.childNodes) {
      if (child.nodeType === Node.TEXT_NODE) {
        const text = captureText(child.textContent);
        if (text) childParts.push(text);
      } else if (child.nodeType === Node.ELEMENT_NODE) {
        const h = skeletonize(child, depth + 1);
        if (h !== null) childParts.push(h);
      }
    }
    if (childParts.length === 0) return `<${tag}${attrStr}></${tag}>`;
    const innerLines = childParts.join('\n').split('\n').map(line => '  ' + line).join('\n');
    return `<${tag}${attrStr}>\n${innerLines}\n</${tag}>`;
  }

  function escapeAttr(val) { return val.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }

  function captureElement(el) { if (!el) return null; try { return skeletonize(el, 0); } catch (_e) { return null; } }

  function findNav() {
    const candidates = [document.querySelector('header nav'), document.querySelector('nav[role="navigation"]'), document.querySelector('[role="navigation"]'), document.querySelector('nav'), document.querySelector('header')];
    for (const el of candidates) { if (el) return el; }
    return null;
  }

  function findHero() {
    const h1 = document.querySelector('h1');
    if (h1) {
      // Walk up from h1 looking for a semantic section boundary.
      // Stop if we reach main/body — don't grab the whole page as hero.
      let el = h1.parentElement;
      while (el && el !== document.body) {
        const tag = el.tagName.toLowerCase();
        // Hard semantic boundary
        if (tag === 'section' || tag === 'article') return el;
        // main itself is NOT the hero — it's the container we walk
        if (tag === 'main' || el.getAttribute('role') === 'main') return h1.parentElement;
        // A div that is a direct child of main or body with multiple kids is a candidate,
        // but only if its bounding height is ≤ 120% of viewport (not the full page).
        if (tag === 'div' && el.children.length >= 2) {
          const parent = el.parentElement;
          const pTag = parent ? parent.tagName.toLowerCase() : '';
          if (pTag === 'main' || pTag === 'body' || parent === document.body) {
            const rect = el.getBoundingClientRect();
            if (rect.height < window.innerHeight * 2.5) return el;
            // Too tall — keep walking up to find a smaller candidate
          }
        }
        el = el.parentElement;
      }
      return h1.parentElement;
    }
    return document.querySelector('main > *:first-child') || document.querySelector('section') || null;
  }

  function findCard() {
    for (const sel of ['[class*="card"]', 'article', '[data-slot="card"]']) { const cards = document.querySelectorAll(sel); for (const card of cards) { if (card.children.length >= 2) return card; } if (cards.length > 0) return cards[0]; }
    return null;
  }

  function findCTA() {
    const buttons = document.querySelectorAll('button, a[class*="btn"], a[class*="button"]');
    for (const btn of buttons) { if (PRIMARY_HINT.test(btn.className.toString())) return btn; }
    for (const btn of buttons) { const r = btn.getBoundingClientRect(); if (r.width > 0 && r.height > 0) return btn; }
    return buttons[0] || null;
  }

  function findFooter() { return document.querySelector('footer') || null; }

  // ─── SECTION WALKER ─────────────────────────────────────────────────────────
  // Walks the top-level children of <main> (or largest content container), emits
  // one descriptor per section between nav and footer. Classifies layout role by
  // cheap heuristics. Every section gets a skeleton HTML so recreation has the
  // shape, AND real text (truncated) so recreation has the copy.

  function shapeSignature(el, d) {
    if (!el || !el.children || !el.children.length || d <= 0) return el ? el.tagName : '';
    const childSigs = [];
    for (let i = 0; i < Math.min(el.children.length, 8); i++) {
      childSigs.push(shapeSignature(el.children[i], d - 1));
    }
    return `${el.tagName}(${childSigs.join(',')})`;
  }

  function allSameShape(kids) {
    if (kids.length < 3) return false;
    const s0 = shapeSignature(kids[0], 2);
    let matches = 0;
    for (const k of kids) if (shapeSignature(k, 2) === s0) matches++;
    return matches / kids.length >= 0.7; // at least 70% match
  }

  function inferSectionRole(el, kids) {
    const txt = (el.innerText || '').trim();
    const imgs = el.querySelectorAll('img, svg');
    const hasHeading = !!el.querySelector('h2, h3');

    if (imgs.length >= 5 && txt.length < 200) return 'logo-strip';
    if (el.querySelector('blockquote') || /["""].{30,}["""]/s.test(txt)) return 'testimonial';
    const bigNums = (txt.match(/\$?[\d,]+[KMB%+](?!\w)/g) || []).length;
    if (bigNums >= 3 && txt.length < 600) return 'stats-band';
    if (el.querySelectorAll('[class*="price"],[class*="plan"],[class*="tier"]').length >= 2) return 'pricing';
    if (el.querySelectorAll('details, [class*="faq"], [class*="accordion"]').length >= 3) return 'faq';
    // A heading + same-shape children → grid of features (cards)
    if (kids.length >= 3 && allSameShape(kids) && hasHeading) return 'feature-grid';
    if (kids.length >= 3 && allSameShape(kids)) return 'card-grid';
    // A heading + image = single feature split (very common landing-page pattern)
    if (hasHeading && imgs.length >= 1) return 'feature-section';
    // No heading but big visible button and a distinct bg → pre-footer CTA band
    if (!hasHeading && el.querySelector('button, a[class*="btn"], a[class*="cta"]')) {
      const cs = window.getComputedStyle(el);
      const bg = cs.backgroundColor;
      if (bg && bg !== 'rgba(0, 0, 0, 0)' && bg !== 'transparent') return 'cta-band';
    }
    return 'content-block';
  }

  function inferLayout(el, kids) {
    const cs = window.getComputedStyle(el);
    if (cs.display === 'grid') {
      const cols = (cs.gridTemplateColumns || '').split(/\s+/).filter(Boolean).length;
      if (cols > 0) return `grid-${cols}`;
    }
    if (cs.display === 'flex') {
      return cs.flexDirection === 'column' ? 'flex-column' : 'flex-row';
    }
    if (kids.length > 1) return 'stacked';
    return 'single';
  }

  function firstTextOf(el, selector, max = 180) {
    const hit = el.querySelector(selector);
    if (!hit) return '';
    const t = (hit.innerText || '').replace(/\s+/g, ' ').trim();
    if (t && !includeContent) return '[TEXT]';
    return t.length > max ? t.slice(0, max) + '…' : t;
  }

  function findMainContainer() {
    const main = document.querySelector('main') || document.querySelector('[role="main"]');
    if (main) return main;
    // Fallback: largest block-level sibling of header/footer
    const body = document.body;
    let best = null, bestScore = 0;
    for (const child of body.children) {
      const tag = child.tagName.toLowerCase();
      if (tag === 'header' || tag === 'footer' || tag === 'nav' || tag === 'script') continue;
      const score = (child.innerText || '').length + child.querySelectorAll('img,svg').length * 50;
      if (score > bestScore) { best = child; bestScore = score; }
    }
    return best || body;
  }

  // A candidate is "meaningful" if it has its own heading, a distinct background,
  // or fewer than 2 children. Otherwise it's a generic wrapper and we should
  // drill into its children to find the real sections.
  function isGenericWrapper(el, cs) {
    const hasOwnHeading = !!el.querySelector(':scope > h1, :scope > h2, :scope > h3, :scope > header, :scope > [class*="heading"], :scope > [class*="title"]');
    if (hasOwnHeading) return false;

    const bg = cs.backgroundColor;
    const hasDistinctBg = bg && bg !== 'rgba(0, 0, 0, 0)' && bg !== 'transparent' && bg !== 'rgb(255, 255, 255)';
    if (hasDistinctBg) return false;

    const kids = Array.from(el.children);
    if (kids.length < 2) return false;

    // Has meaningful padding / is acting like a section itself?
    const pad = cs.padding || '';
    const bigPad = /\d{2,}px/.test(pad);  // section-like padding is usually >= 48px on one axis
    if (bigPad && kids.length <= 3) return false;

    return true;
  }

  function collectSections(el, hero, footer, nav, depth, out) {
    if (depth > 3) return;             // never drill more than 3 levels
    if (out.length >= 25) return;

    for (const child of el.children) {
      if (child === nav || child === footer || child === hero) continue;
      // Only skip exact ancestor/descendant containment, not siblings
      if (hero && child.contains(hero)) continue;
      // If hero contains child, only skip if child IS the hero's first direct child
      // (avoids excluding all sections on sites where hero is the whole page)
      if (hero && hero.contains(child) && hero === child.parentElement && child === hero.children[0]) continue;

      const cs = window.getComputedStyle(child);
      if (cs.display === 'none' || cs.visibility === 'hidden') continue;
      const rect = child.getBoundingClientRect();
      if (rect.height < 80) continue;

      // If this is a pass-through wrapper, drill in instead of emitting it
      if (isGenericWrapper(child, cs) && child.children.length >= 2) {
        collectSections(child, hero, footer, nav, depth + 1, out);
        continue;
      }

      const kids = Array.from(child.children);
      const role = inferSectionRole(child, kids);
      const heading = firstTextOf(child, 'h2, h3, h1');
      const subhead = firstTextOf(child, 'h2 + p, h3 + p, h1 + p, p', 220);
      const html = captureElement(child);

      out.push({
        index: out.length + 1,
        role,
        layout: inferLayout(child, kids),
        bg: cs.backgroundColor,
        padding: cs.padding,
        gap: cs.gap,
        childCount: kids.length,
        heading,
        subhead,
        imageCount: child.querySelectorAll('img, svg').length,
        html,
      });
    }
  }

  function walkPageSections(nav, footer, hero) {
    const container = findMainContainer();
    const sections = [];
    collectSections(container, hero, footer, nav, 0, sections);
    return sections;
  }

  // ─── PAGE LAYOUT WRAPPER ────────────────────────────────────────────────────
  // Capture the <main> (or body fallback) wrapper and the most common
  // inner container pattern so AI clones know how to anchor sections.
  function detectContainerPattern(root) {
    const patterns = new Map();
    root.querySelectorAll('*').forEach(el => {
      const cls = el.className;
      if (typeof cls !== 'string') return;
      if (/\b(max-w-\w|container|mx-auto)\b/.test(cls) && /\bpx-\w/.test(cls)) {
        const key = cls.split(/\s+/).filter(c => /max-w|mx-auto|px-|container/.test(c)).join(' ');
        if (key) patterns.set(key, (patterns.get(key) || 0) + 1);
      }
    });
    return [...patterns.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 3)
      .map(([pattern, count]) => ({ pattern, count }));
  }

  function captureWrapper() {
    const mainEl = document.querySelector('main') || document.querySelector('[role="main"]') || document.body;
    const innerWrapperClass = (mainEl.children[0] && mainEl.children[0].className) || '';
    const commonContainerClasses = detectContainerPattern(mainEl);
    return {
      tag: mainEl.tagName.toLowerCase(),
      className: typeof mainEl.className === 'string' ? mainEl.className : '',
      id: captureId(mainEl.id || ''),
      innerWrapperClass,
      commonContainerClasses,
    };
  }

  const result = {};
  result.wrapper = captureWrapper();
  const nav = findNav(); if (nav) { const html = captureElement(nav); if (html) result.nav = html; }
  const hero = findHero(); if (hero) { const html = captureElement(hero); if (html) result.hero = html; }
  const card = findCard(); if (card) { const html = captureElement(card); if (html) result.card = html; }
  const cta = findCTA(); if (cta) { const html = captureElement(cta); if (html) result.cta = html; }
  const footer = findFooter(); if (footer) { const html = captureElement(footer); if (html) result.footer = html; }
  result.sections = walkPageSections(nav, footer, hero);
  return result;
}

// ─── STYLES EXTRACTION SCRIPT ────────────────────────────────────────────────
function runStylesScript(structureComponents, includeContent) {
  'use strict';

  const VISUAL_PROPS = [
    'display','position','top','right','bottom','left','z-index',
    'width','height','min-width','max-width','min-height','max-height',
    'flex','flex-direction','flex-wrap','align-items','align-self','justify-content','justify-self','gap','flex-shrink','flex-grow',
    'grid-template-columns','grid-template-rows','grid-column','grid-row',
    'padding','padding-top','padding-right','padding-bottom','padding-left',
    'margin','margin-top','margin-right','margin-bottom','margin-left',
    'border','border-top','border-right','border-bottom','border-left',
    'border-radius','border-color','border-width','border-style',
    'background','background-color','background-image','background-size','background-position',
    'color','opacity','visibility','overflow','overflow-x','overflow-y',
    'font-family','font-size','font-weight','font-style','line-height','letter-spacing','text-align','text-decoration','text-transform','white-space',
    'box-shadow','outline','cursor','pointer-events',
    'transition','animation','transform',
    'list-style','object-fit','object-position',
  ];

  function extractClassNamesFromHtml(htmlString) {
    const classNames = new Set();
    for (const match of htmlString.matchAll(/class="([^"]+)"/g)) { match[1].split(/\s+/).forEach(cls => cls && classNames.add(cls)); }
    return classNames;
  }

  const allClassNames = new Set();
  function ingestHtml(h) {
    if (typeof h === 'string' && h) extractClassNamesFromHtml(h).forEach(c => allClassNames.add(c));
  }
  for (const value of Object.values(structureComponents)) {
    if (Array.isArray(value)) {
      // sections[] — each entry has { html, ... }
      for (const item of value) if (item && typeof item === 'object') ingestHtml(item.html);
    } else {
      ingestHtml(value);
    }
  }
  if (allClassNames.size === 0) return {};

  const SKIP_VALUES = new Set(['', 'none', 'normal', 'auto', 'initial', 'unset', 'inherit', '0px', 'rgba(0, 0, 0, 0)', 'transparent']);

  function getComputedStyleBlock(el) {
    const cs = window.getComputedStyle(el);
    const decls = [];
    for (const prop of VISUAL_PROPS) { let val = cs.getPropertyValue(prop).trim(); if (!includeContent) val = val.replace(/url\((?:"[^"]*"|[^)]*)\)/g, 'url("[URL]")'); if (!val || SKIP_VALUES.has(val)) continue; decls.push(`  ${prop}: ${val};`); }
    return decls.join('\n');
  }

  const result = {};
  for (const cls of allClassNames) {
    if (cls.startsWith('w-node-') || cls === 'w-embed' || cls.length < 3) continue;
    const el = document.querySelector(`.${CSS.escape(cls)}`);
    if (!el) continue;
    const block = getComputedStyleBlock(el);
    if (!block) continue;
    result[cls] = `.${cls} {\n${block}\n}`;
  }
  return result;
}

// Runs in page context. Scrolls the page to force IntersectionObserver-based lazy rendering
// (Next.js, React, Astro sites commonly defer below-the-fold sections until they enter viewport).
// Scrolls to bottom in ~200px steps waiting for each to render, then scrolls back to top.
// Returns when done so section extraction sees the fully-rendered DOM.
async function triggerLazyLoad() {
  const originalScroll = window.scrollY;
  const totalHeight = document.documentElement.scrollHeight;
  const deadline = Date.now() + 8000; // very tall pages must not use up the popup's 30 second limit
  const viewport = window.innerHeight;
  const step = Math.floor(viewport * 0.8);

  // Scroll down in steps, giving each viewport a frame to render
  for (let y = 0; y < totalHeight && Date.now() < deadline; y += step) {
    window.scrollTo({ top: y, behavior: 'instant' });
    await new Promise(r => requestAnimationFrame(() => setTimeout(r, 60)));
  }

  // Final scroll to absolute bottom in case pages grew during scrolling
  window.scrollTo({ top: document.documentElement.scrollHeight, behavior: 'instant' });
  await new Promise(r => setTimeout(r, 200));

  // Scroll back to the original position
  window.scrollTo({ top: originalScroll, behavior: 'instant' });
  await new Promise(r => setTimeout(r, 100));

  return true;
}

// Runs in page context. Fetches images from the page's origin — less CORS-restricted
// than the extension origin. If fetch fails, falls back to drawing the already-loaded
// <img> element onto a canvas and reading the data-URL (works for cached images).
// Silent by design — failures are caught individually and returned as URL-only entries.
async function pageEmbedImages(imgUrls) {
  if (!Array.isArray(imgUrls) || imgUrls.length === 0) return [];

  const MAX_TOTAL_BYTES = 100 * 1024;
  const deadline = Date.now() + 6000; // for all images together, so one that hangs cannot fail the run
  const timeLeft = () => Math.max(0, deadline - Date.now());
  let totalBytes = 0;
  const results = [];

  const blobToBase64 = (blob) => new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = reader.result;
      const commaIdx = result.indexOf(',');
      resolve(commaIdx >= 0 ? result.slice(commaIdx + 1) : '');
    };
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });

  const canvasFallback = (url) => new Promise((resolve) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => {
      try {
        const canvas = document.createElement('canvas');
        canvas.width = img.naturalWidth;
        canvas.height = img.naturalHeight;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(img, 0, 0);
        const dataUrl = canvas.toDataURL('image/webp', 0.8);
        resolve(dataUrl);
      } catch (_e) {
        resolve(null);
      }
    };
    img.onerror = () => resolve(null);
    setTimeout(() => resolve(null), timeLeft());
    img.src = url;
  });

  for (const item of imgUrls.slice(0, 8)) {
    const entry = {
      url: item.url,
      originalUrl: item.originalUrl,
      alt: item.alt,
      width: item.width,
      height: item.height,
      embedded: false,
      dataUri: null,
    };

    if (totalBytes < MAX_TOTAL_BYTES && timeLeft() > 0) {
      try {
        const resp = await fetch(item.url, { signal: AbortSignal.timeout(Math.min(3000, timeLeft())) });
        if (resp.ok) {
          const blob = await resp.blob();
          const b64 = await blobToBase64(blob);
          const candidate = `data:${blob.type || 'image/png'};base64,${b64}`;
          if (totalBytes + b64.length <= MAX_TOTAL_BYTES) {
            entry.dataUri = candidate;
            entry.embedded = true;
            totalBytes += b64.length;
          }
        }
      } catch (_e) {
        // Try canvas fallback for CORS-blocked images
        try {
          const dataUrl = await canvasFallback(item.url);
          if (dataUrl && dataUrl.startsWith('data:')) {
            const b64 = dataUrl.split(',')[1] || '';
            if (totalBytes + b64.length <= MAX_TOTAL_BYTES) {
              entry.dataUri = dataUrl;
              entry.embedded = true;
              totalBytes += b64.length;
            }
          }
        } catch (_e2) {
          // Fall through to URL-only entry
        }
      }
    }

    results.push(entry);
  }

  return results;
}

// Runs in page context. Fetches fonts using the page's credentials — fonts are
// usually same-origin with the page (or served with Access-Control-Allow-Origin),
// so this succeeds where the extension-origin fetch would fail.
async function pageEmbedFonts(fontUrls) {
  if (!Array.isArray(fontUrls) || fontUrls.length === 0) return [];

  const MAX_TOTAL_BYTES = 400 * 1024;
  const deadline = Date.now() + 6000; // for all fonts together
  const timeLeft = () => Math.max(0, deadline - Date.now());
  let totalBytes = 0;
  const results = [];

  const blobToBase64 = (blob) => new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = reader.result;
      const commaIdx = result.indexOf(',');
      resolve(commaIdx >= 0 ? result.slice(commaIdx + 1) : '');
    };
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });

  for (const item of fontUrls) {
    const entry = {
      family: item.family,
      weight: item.weight,
      style: item.style,
      url: item.url,
      format: item.format || 'woff2',
      embedded: false,
      dataUri: null,
    };

    if (totalBytes < MAX_TOTAL_BYTES && timeLeft() > 0) {
      try {
        const resp = await fetch(item.url, { signal: AbortSignal.timeout(Math.min(5000, timeLeft())) });
        if (resp.ok) {
          const blob = await resp.blob();
          const b64 = await blobToBase64(blob);
          const mime = entry.format === 'woff2' ? 'font/woff2' : entry.format === 'woff' ? 'font/woff' : 'font/ttf';
          const candidate = `data:${mime};base64,${b64}`;
          if (totalBytes + b64.length <= MAX_TOTAL_BYTES) {
            entry.dataUri = candidate;
            entry.embedded = true;
            totalBytes += b64.length;
          }
        }
      } catch (_e) {
        // URL-only fallback
      }
    }

    results.push(entry);
  }

  return results;
}
