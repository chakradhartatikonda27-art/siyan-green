'use strict';

const fs = require('node:fs');
const path = require('node:path');

const UA = { 'User-Agent': 'GREENOS-Nursery-ERP/1.0 (https://github.com/greenos-nursery)' };

const QUERY_OVERRIDES = {
  'Pink Rose': { commons: 'pink rose flower garden' },
  'Red Rose': { commons: 'red rose flower bloom' },
  'Yellow Rose': { commons: 'yellow rose flower' },
  'White Rose': { commons: 'white rose flower' },
  'Yellow Hibiscus': { commons: 'yellow hibiscus flower' },
  'Pink Hibiscus': { commons: 'pink hibiscus flower' },
  'Yellow Marigold': { commons: 'yellow marigold tagetes flower' },
  'White Bougainvillea': { commons: 'white bougainvillea flower' },
  'Orange Bougainvillea': { commons: 'orange bougainvillea flower' },
  'White Orchid': { commons: 'white phalaenopsis orchid flower' },
  'Orchid': { wiki: 'Phalaenopsis' },
  'Jaji Jasmine': { wiki: 'Jasminum grandiflorum' },
  'Mango Banganapalli': { wiki: 'Banganapalle (mango)' },
  'Mango Totapuri': { wiki: 'Totapuri' },
  'Mango Chinna Rasalu': { wiki: 'Mangifera indica' },
  'Taiwan Pink Guava': { wiki: 'Psidium guajava' },
  'Sweet Orange': { wiki: 'Orange (fruit)' },
  'Marigold Seeds': { commons: 'marigold seeds tagetes' },
  'Sunflower Seeds': { wiki: 'Sunflower seed' },
  'Tomato Seeds': { commons: 'tomato seeds' },
  'Chilli Seeds': { commons: 'chili pepper seeds' },
  'Terracotta Pot 8 in': { commons: 'terracotta flower pot clay' },
  'Ceramic Pot Blue': { commons: 'blue ceramic plant pot' },
  'Grow Bag 12 in': { commons: 'plant grow bag nursery' },
  'Watering Can 5 L': { wiki: 'Watering can' },
  'Vermicompost 5 kg': { wiki: 'Vermicompost' },
  'Cocopeat Block 5 kg': { wiki: 'Coir' },
  'Potting Mix 10 kg': { wiki: 'Potting soil' },
  'NPK 19:19:19 1 kg': { commons: 'granulated NPK fertilizer' },
  'Neem Oil 500 ml': { wiki: 'Neem oil' },
  'Areca Palm': { wiki: 'Dypsis lutescens' },
  'Snake Plant': { wiki: 'Dracaena trifasciata' },
  'Peace Lily': { wiki: 'Spathiphyllum' },
  'Money Plant': { wiki: 'Epipremnum aureum' },
  'Boston Fern': { wiki: 'Nephrolepis exaltata' },
  'Ficus Bonsai': { wiki: 'Ficus retusa' },
  'Golden Barrel Cactus': { wiki: 'Echinocactus grusonii' },
  'Golden Bamboo': { wiki: 'Bambusa vulgaris' },
  'Tulsi': { wiki: 'Ocimum tenuiflorum' },
  'Rain Tree': { wiki: 'Samanea saman' }
};

async function fetchWithTimeout(url, timeoutMs = 6000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { headers: UA, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function wikiSummaryImage(title) {
  if (!title || title === 'Scientific name to add' || title === 'Botanical name') return null;
  try {
    const clean = title.replace(/×/g, 'x').replace(/\s+/g, '_');
    const r = await fetchWithTimeout(`https://en.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(clean)}`);
    if (!r.ok) return null;
    const j = await r.json();
    return j.thumbnail?.source || j.originalimage?.source || null;
  } catch {
    return null;
  }
}

async function commonsSearchImage(query, pickIndex = 0) {
  if (!query) return null;
  try {
    const url = `https://commons.wikimedia.org/w/api.php?action=query&generator=search&gsrnamespace=6&gsrlimit=8&gsrsearch=${encodeURIComponent(query + ' filetype:bitmap')}&prop=imageinfo&iiprop=url|mime&iiurlwidth=520&format=json`;
    const r = await fetchWithTimeout(url);
    if (!r.ok) return null;
    const j = await r.json();
    const pages = Object.values(j.query?.pages || {})
      .filter(p => {
        const ii = p.imageinfo?.[0];
        return ii && /image\/(jpeg|png|webp)/i.test(ii.mime || '');
      });
    if (!pages.length) return null;
    const chosen = pages[pickIndex % pages.length];
    const ii = chosen.imageinfo[0];
    return ii.thumburl || ii.url || null;
  } catch {
    return null;
  }
}

async function resolveImageUrl(plant, customQuery = '', pickIndex = 0) {
  if (customQuery) {
    return (await commonsSearchImage(customQuery, pickIndex)) || (await wikiSummaryImage(customQuery));
  }
  const ov = QUERY_OVERRIDES[plant.name];
  if (ov) {
    if (ov.commons) {
      const u = await commonsSearchImage(ov.commons, pickIndex);
      if (u) return u;
    }
    if (ov.wiki) {
      const u = await wikiSummaryImage(ov.wiki);
      if (u) return u;
    }
  }
  if (pickIndex > 0) {
    const u = await commonsSearchImage(plant.name + ' plant', pickIndex);
    if (u) return u;
  }
  return (
    (await wikiSummaryImage(plant.sci)) ||
    (await wikiSummaryImage(plant.name)) ||
    (await commonsSearchImage(plant.name + ' plant', pickIndex)) ||
    (await commonsSearchImage(plant.name, pickIndex))
  );
}

async function downloadAndCacheImage(imageUrl, uploadsDir, plantId) {
  if (!imageUrl) return null;
  try {
    const res = await fetchWithTimeout(imageUrl, 8000);
    if (!res.ok) return null;
    const ct = (res.headers.get('content-type') || '').toLowerCase();
    if (!ct.startsWith('image/')) return null;
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length < 400) return null;

    const ext = ct.includes('png') ? 'png' : ct.includes('webp') ? 'webp' : 'jpg';
    fs.mkdirSync(uploadsDir, { recursive: true });
    const fname = `plant-${plantId}.${ext}`;
    fs.writeFileSync(path.join(uploadsDir, fname), buf);
    return `/uploads/${fname}?v=${Date.now()}`;
  } catch {
    return null;
  }
}

async function fetchImageForPlant(plant, uploadsDir, opts = {}) {
  const url = await resolveImageUrl(plant, opts.query || '', opts.pickIndex || 0);
  if (!url) return null;
  const cachedPath = await downloadAndCacheImage(url, uploadsDir, plant.id);
  return cachedPath || url;
}

async function fetchImagesBatch(plants, uploadsDir, concurrency = 5, onSuccess) {
  let idx = 0;
  let fetched = 0;
  let failed = 0;

  async function worker() {
    while (idx < plants.length) {
      const i = idx++;
      const p = plants[i];
      try {
        const img = await fetchImageForPlant(p, uploadsDir);
        if (img) {
          fetched++;
          if (onSuccess) onSuccess(p.id, img);
        } else {
          failed++;
        }
      } catch {
        failed++;
      }
    }
  }

  const workers = Array.from({ length: Math.min(concurrency, plants.length) }, worker);
  await Promise.all(workers);
  return { total: plants.length, fetched, failed };
}

module.exports = {
  fetchImageForPlant,
  fetchImagesBatch,
  resolveImageUrl
};
