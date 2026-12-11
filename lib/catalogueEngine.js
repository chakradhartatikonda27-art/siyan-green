'use strict';

/**
 * Shared Catalogue, Pricing, Inventory Status & Smart Search Engine for GREENOS.
 * Single source of truth used across Plant Catalog, Inventory, Billing & POS, and Quotations.
 */

const SYNONYMS = {
  mandara: 'hibiscus', mandaram: 'hibiscus', gudhal: 'hibiscus',
  malle: 'jasmine', mogra: 'jasmine', chameli: 'jasmine',
  gulabi: 'rose', gulab: 'rose',
  banthi: 'marigold', banti: 'marigold', genda: 'marigold',
  mamidi: 'mango', aam: 'mango',
  jama: 'guava', amrood: 'guava',
  vepa: 'neem',
  kalabanda: 'aloe vera', aloevera: 'aloe vera',
  thulasi: 'tulsi', basil: 'tulsi',
  veduru: 'bamboo',
  nirmal: 'nimma', nimma: 'lemon', nimbu: 'lemon',
  kobbari: 'coconut', nariyal: 'coconut',
  tamara: 'lotus', kamal: 'lotus',
  arati: 'banana', kela: 'banana',
  pothos: 'money plant',
  mother: 'snake plant', sansevieria: 'snake plant',
  dypsis: 'areca palm', palm: 'areca palm'
};

/**
 * Normalize bag size strings like "15 by 15", "15 × 15", "15*15", "15 X 15 in" -> "15x15".
 */
function normalizeBagSize(raw) {
  if (!raw) return '';
  const s = String(raw).toLowerCase().trim();
  const m = /(\d{1,2})\s*(?:x|×|\*|by)\s*(\d{1,2})/.exec(s);
  if (m) return `${m[1]}x${m[2]}`;
  if (/packet|5\s*g|10\s*g/.test(s)) return 'Packet';
  const num = /(\d{1,2})\s*(?:in|inch|kg|l|ltr)?\b/.exec(s);
  if (num && /(in|kg|l|pot|bag)/.test(s)) return s.replace(/\s+/g, ' ').trim();
  return raw.toString().trim();
}

/**
 * Display friendly bag size label ("15x15" -> "15×15").
 */
function formatBagSize(bagSize) {
  const b = String(bagSize || '');
  return /^\d+x\d+$/i.test(b) ? b.replace(/x/i, '×') : b;
}

/**
 * Extract structured voice/text search cues: bag size, pot cue, and clean plant query.
 */
function parseSearchQuery(rawQuery) {
  const original = String(rawQuery || '').trim();
  let working = original.toLowerCase();

  // Extract bag size ("15 by 15 bag size", "15×15", "15x15")
  let bagSize = '';
  const bagRe = /(\d{1,2})\s*(?:x|×|\*|by)\s*(\d{1,2})(?:\s*(?:bag\s*size|bag|size|inch|in))?/i;
  const bagMatch = bagRe.exec(working);
  if (bagMatch) {
    bagSize = `${bagMatch[1]}x${bagMatch[2]}`;
    working = working.replace(bagMatch[0], ' ');
  }

  const withPot = /\b(?:with\s+pot|decorative\s+pot|ceramic\s+pot|planter|pot)\b/i.test(working);
  working = working
    .replace(/\b(?:bag\s*size|size|search|find|show|give\s*me|plants?|with\s+pot)\b/gi, ' ')
    .replace(/[,.;!?()\[\]\-–:|/\\]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  // Apply common synonym expansion without erasing original word
  const tokens = working.split(' ').filter(t => t && /[a-z0-9]/i.test(t));
  const mappedTokens = tokens.map(t => SYNONYMS[t] || t);
  const normalizedQuery = mappedTokens.join(' ').trim();

  return {
    original,
    cleanQuery: working,
    normalizedQuery,
    bagSize,
    withPot
  };
}

/**
 * Simple Levenshtein edit distance for fuzzy spelling correction (e.g. "arika" -> "areca").
 */
function levenshtein(a, b) {
  const m = a.length;
  const n = b.length;
  if (!m) return n;
  if (!n) return m;
  const dp = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0));
  for (let i = 0; i <= m; i++) dp[i][0] = i;
  for (let j = 0; j <= n; j++) dp[0][j] = j;
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + cost);
    }
  }
  return dp[m][n];
}

/**
 * Score how well a query matches a plant record (supports exact, substring, synonym, and fuzzy spelling).
 */
function scorePlantMatch(plant, parsed) {
  const q = parsed.normalizedQuery || parsed.cleanQuery;
  if (!q) return parsed.bagSize ? 0.6 : 1;

  const nameL = (plant.n || plant.name || '').toLowerCase();
  const sciL = (plant.sci || '').toLowerCase();
  const catL = (plant.cat || '').toLowerCase();
  const codeL = (plant.code || '').toLowerCase();
  const teL = (plant.te || '').toLowerCase();
  const variants = plant.variants || [];

  // Exact SKU / code match
  if (codeL === q || variants.some(v => (v.sku || '').toLowerCase() === q)) return 1.0;
  if (variants.some(v => (v.sku || '').toLowerCase().includes(q))) return 0.94;
  if (nameL === q) return 0.99;
  if (nameL.startsWith(q)) return 0.95;
  if (nameL.includes(q) || sciL.includes(q) || teL.includes(q)) return 0.88;
  if (catL.includes(q)) return 0.72;

  // Token-level similarity & fuzzy spelling tolerance
  const qWords = q.split(/\s+/).filter(Boolean);
  const pWords = `${nameL} ${sciL} ${catL}`.split(/\s+/).filter(Boolean);
  let totalSim = 0;
  for (const qw of qWords) {
    let best = 0;
    for (const pw of pWords) {
      if (pw === qw) { best = 1; break; }
      if (pw.startsWith(qw) || pw.includes(qw)) { best = Math.max(best, 0.85); continue; }
      if (qw.length >= 3 && pw.length >= 3) {
        const dist = levenshtein(qw, pw);
        const maxLen = Math.max(qw.length, pw.length);
        const sim = 1 - dist / maxLen;
        if (sim >= 0.58) best = Math.max(best, sim * 0.85);
      }
    }
    totalSim += best;
  }
  const avg = qWords.length ? totalSim / qWords.length : 0;
  return avg >= 0.48 ? Number(avg.toFixed(3)) : 0;
}

/**
 * Derive customer-facing and internal stock availability status + replenishment ETA.
 */
function getStockStatus(avail, minStock, replenishmentDays = 7) {
  const a = Number(avail || 0);
  const m = Math.max(1, Number(minStock || 20));
  if (a <= 0) {
    const dt = new Date(Date.now() + Math.max(1, Number(replenishmentDays || 7)) * 86400000);
    return {
      status: 'Out of Stock',
      pill: 'bad',
      expectedRestockDate: dt.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' })
    };
  }
  if (a <= m) {
    const dt = new Date(Date.now() + Math.max(1, Number(replenishmentDays || 7)) * 86400000);
    return {
      status: 'Low Stock',
      pill: 'warn',
      expectedRestockDate: dt.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' })
    };
  }
  if (a <= Math.round(m * 1.5)) {
    return { status: 'Limited Stock', pill: 'warn', expectedRestockDate: null };
  }
  return { status: 'In Stock', pill: 'ok', expectedRestockDate: null };
}

/**
 * Shared line pricing calculator for Plant + Variant + Optional Pot + Loading Charge.
 */
function calculateLinePricing({ plant, variant, pot, qty = 1, customRate = null, customLoading = null }) {
  const q = Math.max(1, Math.round(Number(qty || 1)));
  const plantRate = customRate != null && Number.isFinite(Number(customRate))
    ? Number(customRate)
    : Number(variant ? variant.price : (plant ? plant.price : 0));
  const potPrice = pot ? Number(pot.price || 0) : 0;
  const loadingCharge = customLoading != null && Number.isFinite(Number(customLoading))
    ? Number(customLoading)
    : Number(variant ? variant.loading_charge : 0);

  const unitTotal = plantRate + potPrice + loadingCharge;
  return {
    qty: q,
    plantRate,
    potPrice,
    loadingCharge,
    unitTotal,
    plantSubtotal: plantRate * q,
    potSubtotal: potPrice * q,
    loadingSubtotal: loadingCharge * q,
    lineTotal: unitTotal * q
  };
}

/**
 * Unified catalogue search across plants, botanical names, categories, SKUs, and bag sizes.
 */
function searchCatalogue(plants, rawQuery, opts = {}) {
  const parsed = parseSearchQuery(rawQuery);
  const catFilter = opts.cat && opts.cat !== 'All' ? opts.cat : null;
  const results = [];

  for (const plant of plants) {
    if (catFilter && plant.cat !== catFilter) continue;
    const baseScore = scorePlantMatch(plant, parsed);
    const activeVariants = (plant.variants || []).filter(v => v.active !== 0 && v.active !== false);

    // Check if SKU directly matched a specific variant
    let matchedVariant = null;
    if (parsed.cleanQuery) {
      matchedVariant = activeVariants.find(v => (v.sku || '').toLowerCase() === parsed.cleanQuery)
        || activeVariants.find(v => (v.sku || '').toLowerCase().includes(parsed.cleanQuery));
    }

    // Match explicit bag size cue
    let bagMatched = false;
    if (parsed.bagSize) {
      const byBag = activeVariants.find(v => normalizeBagSize(v.bag_size) === parsed.bagSize);
      if (byBag) {
        matchedVariant = byBag;
        bagMatched = true;
      }
    }

    if (!matchedVariant && activeVariants.length) {
      matchedVariant = activeVariants[0];
    }

    let finalScore = baseScore;
    if (parsed.bagSize && parsed.cleanQuery && baseScore > 0 && !bagMatched) {
      finalScore = baseScore * 0.7; // plant matched, requested bag size missing
    } else if (parsed.bagSize && bagMatched && baseScore > 0) {
      finalScore = Math.min(1, baseScore + 0.12);
    }

    if (finalScore <= 0 && (parsed.cleanQuery || parsed.bagSize)) {
      if (parsed.bagSize && !parsed.cleanQuery && bagMatched) {
        finalScore = 0.85;
      } else {
        continue;
      }
    }

    const avail = matchedVariant
      ? Math.max(0, (matchedVariant.stock || 0) - (matchedVariant.res || 0))
      : Math.max(0, (plant.stock || 0) - (plant.res || 0));
    const st = getStockStatus(avail, matchedVariant ? matchedVariant.min_stock : plant.min, matchedVariant ? matchedVariant.replenishment_days : 7);

    if (opts.inStockOnly && avail <= 0) continue;

    results.push({
      plantId: plant.id,
      name: plant.n,
      sci: plant.sci,
      cat: plant.cat,
      score: Number(finalScore.toFixed(3)),
      matchedVariant: matchedVariant || null,
      bagMatched: parsed.bagSize ? bagMatched : true,
      available: avail,
      stockStatus: st.status,
      expectedRestockDate: st.expectedRestockDate
    });
  }

  results.sort((a, b) => b.score - a.score || a.plantId - b.plantId);
  return { query: rawQuery, parsed, results };
}

/**
 * Match extracted requirement lines from CSV / Excel / PDF against live DB plants & variants.
 * Never invents prices: all pricing & stock comes strictly from DB rows.
 */
function matchImportedRequirements(rows, plants) {
  return rows.map(row => {
    const rawPlant = String(row.plant || '').trim();
    const rawBag = String(row.bagSize || '').trim();
    const qty = Math.max(1, Math.round(Number(row.qty || 1)));
    const normBag = normalizeBagSize(rawBag);

    const parsed = parseSearchQuery(rawPlant);
    let bestPlant = null;
    let bestScore = 0;

    for (const p of plants) {
      const s = scorePlantMatch(p, parsed);
      if (s > bestScore) {
        bestScore = s;
        bestPlant = p;
      }
    }

    if (!bestPlant || bestScore < 0.52) {
      return {
        rawPlant,
        rawBagSize: rawBag,
        normalizedBagSize: normBag,
        qty,
        matchedPlantId: null,
        matchedPlantName: null,
        matchedVariantId: null,
        matchedBagSize: null,
        unitPrice: null,
        loadingCharge: null,
        availableStock: 0,
        confidence: Number(bestScore.toFixed(2)),
        status: 'Unmatched',
        note: 'No close catalogue match found — select plant manually.'
      };
    }

    const variants = (bestPlant.variants || []).filter(v => v.active !== 0 && v.active !== false);
    let variant = null;
    let missingBag = false;

    if (normBag) {
      variant = variants.find(v => normalizeBagSize(v.bag_size) === normBag) || null;
      if (!variant) missingBag = true;
    } else if (variants.length) {
      variant = variants[0];
    }

    if (!variant && variants.length && !missingBag) variant = variants[0];

    const avail = variant ? Math.max(0, variant.stock - variant.res) : Math.max(0, bestPlant.stock - bestPlant.res);
    const minStk = variant ? variant.min_stock : bestPlant.min;
    const st = getStockStatus(avail, minStk, variant ? variant.replenishment_days : 7);

    let status = 'Matched';
    let note = bestScore < 0.9 ? `Matched "${bestPlant.n}" (auto-corrected spelling)` : `Exact match (${bestPlant.n})`;

    if (missingBag) {
      status = 'Missing Bag Size';
      note = `Plant matched "${bestPlant.n}", but bag size "${rawBag}" is not configured — select a variant.`;
    } else if (avail <= 0) {
      status = 'Out of Stock';
      note = `${bestPlant.n} (${formatBagSize(variant.bag_size)}) is currently out of stock (restock ${st.expectedRestockDate || 'TBD'}).`;
    } else if (avail < qty || st.status === 'Low Stock') {
      status = 'Low Stock';
      note = `Requested ${qty}, only ${avail} available in ${formatBagSize(variant.bag_size)}.`;
    }

    return {
      rawPlant,
      rawBagSize: rawBag,
      normalizedBagSize: normBag,
      qty,
      matchedPlantId: bestPlant.id,
      matchedPlantName: bestPlant.n,
      matchedVariantId: variant ? variant.id : null,
      matchedBagSize: variant ? variant.bag_size : null,
      unitPrice: variant ? variant.price : bestPlant.price,
      loadingCharge: variant ? variant.loading_charge : 0,
      availableStock: avail,
      confidence: Number(bestScore.toFixed(2)),
      status,
      note
    };
  });
}

module.exports = {
  SYNONYMS,
  normalizeBagSize,
  formatBagSize,
  parseSearchQuery,
  scorePlantMatch,
  getStockStatus,
  calculateLinePricing,
  searchCatalogue,
  matchImportedRequirements
};
