// Housing search: fetches rentals from Craigslist and Redfin (whose rental feed carries
// Zillow, HotPads, Zumper, AppFolio, Buildium and MLS listings) for a map area, applies
// the filters each source supports, and returns one normalized, de-duplicated list.
const crypto = require('crypto');

const CACHE_TTL = 15 * 60; // seconds
const FETCH_MS = 9000;
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36';

// Searches are limited to the greater Bay Area so this can't be used as a general proxy.
const LIMITS = { south: 36.8, north: 38.9, west: -123.3, east: -121.2 };
const MAX_SPAN = 1.2; // degrees

// Home types: Craigslist housing_type codes and Redfin uipt codes for each.
// Redfin has no in-law/cottage type, so that one only searches Craigslist.
const TYPES = {
    house: { cl: [6], rf: [1] },
    apartment: { cl: [1, 4, 5, 8], rf: [4] },   // apartment, duplex, flat, loft
    condo: { cl: [2], rf: [2] },
    townhouse: { cl: [9], rf: [3] },
    inlaw: { cl: [3, 7], rf: [] }               // cottage/cabin, in-law
};
// Redfin's propertyType on each result.
const RF_TYPE = { 6: 'house', 3: 'condo', 13: 'townhouse', 4: 'apartment', 5: 'apartment' };

// ---------- cache (Upstash Redis REST; skipped when not configured) ----------
const rUrl = process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL;
const rToken = process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN;

async function redis(cmd) {
    if (!rUrl || !rToken) return null;
    try {
        const r = await fetch(rUrl, { method: 'POST', headers: { Authorization: 'Bearer ' + rToken }, body: JSON.stringify(cmd) });
        return (await r.json()).result;
    } catch (e) {
        return null;
    }
}

// ---------- input ----------
const num = (v, lo, hi) => {
    if (v === undefined || v === null || v === '') return null;
    const n = Number(v);
    return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : null;
};
const flag = v => v === '1' || v === 'true';
const r3 = n => Math.round(n * 1000) / 1000;

function parseQuery(q) {
    const b = {
        south: num(q.south, LIMITS.south, LIMITS.north),
        north: num(q.north, LIMITS.south, LIMITS.north),
        west: num(q.west, LIMITS.west, LIMITS.east),
        east: num(q.east, LIMITS.west, LIMITS.east)
    };
    if (Object.values(b).some(v => v === null) || b.south >= b.north || b.west >= b.east) {
        throw Object.assign(new Error('Pick an area in the Bay Area to search.'), { status: 400 });
    }
    if (b.north - b.south > MAX_SPAN || b.east - b.west > MAX_SPAN) {
        throw Object.assign(new Error('That area is too large. Zoom in a little.'), { status: 400 });
    }
    Object.keys(b).forEach(k => { b[k] = r3(b[k]); });
    const f = {
        minPrice: num(q.minPrice, 0, 100000),
        maxPrice: num(q.maxPrice, 0, 100000),
        beds: num(q.beds, 0, 8),
        maxBeds: num(q.maxBeds, 0, 8),
        baths: num(q.baths, 0, 6),
        laundry: ['unit', 'building'].includes(q.laundry) ? q.laundry : '',
        cats: flag(q.cats),
        dogs: flag(q.dogs),
        parking: flag(q.parking),
        dishwasher: flag(q.dishwasher),
        furnished: flag(q.furnished),
        types: String(q.types || '').split(',').filter(t => TYPES[t]).sort(),
        q: String(q.q || '').replace(/[\u0000-\u001f]/g, '').trim().slice(0, 60)
    };
    return { b, f };
}

// ---------- helpers ----------
// Sources occasionally reject a request (400/429/5xx) and accept the same one a moment later.
async function getJson(url) {
    try {
        return await getJsonOnce(url);
    } catch (e) {
        if (!/^HTTP (400|429|5\d\d)$/.test(e.message)) throw e;
        await new Promise(r => setTimeout(r, 700));
        return getJsonOnce(url);
    }
}

async function getJsonOnce(url) {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), FETCH_MS);
    try {
        const r = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'application/json' }, signal: ctl.signal });
        if (!r.ok) throw new Error('HTTP ' + r.status);
        const text = await r.text();
        return JSON.parse(text.replace(/^\{\}&&/, ''));
    } catch (e) {
        throw new Error(e.name === 'AbortError' ? 'timed out' : e.message);
    } finally {
        clearTimeout(t);
    }
}

const inBounds = (l, b) => l.lat == null || (l.lat >= b.south && l.lat <= b.north && l.lon >= b.west && l.lon <= b.east);

function milesBetween(lat1, lon1, lat2, lon2) {
    const R = 3958.8, rad = Math.PI / 180;
    const a = Math.sin((lat2 - lat1) * rad / 2) ** 2 + Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin((lon2 - lon1) * rad / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(a));
}

// Pull features out of free text (titles, descriptions) where a source doesn't tag them.
function textFeatures(text) {
    const t = (text || '').toLowerCase();
    const out = {};
    if (/in[- ]unit (laundry|washer|w\/d)|(w\/d|washer.{0,12}dryer|laundry) in[- ](unit|home|apartment)|in[- ]home laundry/.test(t)) out.laundry = 'unit';
    if (/dishwasher/.test(t)) out.dishwasher = true;
    if (/parking|garage|carport/.test(t)) out.parking = true;
    if (/furnished/.test(t) && !/unfurnished/.test(t)) out.furnished = true;
    return out;
}

// ---------- Craigslist ----------
const CL_LAUNDRY = { unit: [1], building: [1, 2, 3] };
const CL_PARKING = [1, 2, 3, 4]; // carport, attached garage, detached garage, off-street

async function craigslist(b, f) {
    if (f.dishwasher) return { skipped: "Craigslist can't filter by dishwasher." };
    const lat = (b.south + b.north) / 2, lon = (b.west + b.east) / 2;
    const radius = Math.max(1, Math.ceil(milesBetween(lat, lon, b.north, b.east)));
    const p = new URLSearchParams({ batch: '1-0-360-0-0', cc: 'US', lang: 'en', searchPath: 'apa', areaId: '1', lat: lat.toFixed(4), lon: lon.toFixed(4), search_distance: String(radius) });
    if (f.minPrice != null) p.set('min_price', f.minPrice);
    if (f.maxPrice != null) p.set('max_price', f.maxPrice);
    if (f.beds != null) p.set('min_bedrooms', f.beds);
    if (f.maxBeds != null) p.set('max_bedrooms', f.maxBeds);
    if (f.baths != null) p.set('min_bathrooms', f.baths);
    if (f.laundry) CL_LAUNDRY[f.laundry].forEach(v => p.append('laundry', v));
    if (f.parking) CL_PARKING.forEach(v => p.append('parking', v));
    if (f.cats) p.set('pets_cat', 1);
    if (f.dogs) p.set('pets_dog', 1);
    if (f.furnished) p.set('is_furnished', 1);
    if (f.q) p.set('query', f.q);
    f.types.forEach(t => TYPES[t].cl.forEach(v => p.append('housing_type', v)));
    // Craigslist results don't say their type; when only one type was asked for, we know it.
    const knownType = f.types.length === 1 ? f.types[0] : null;

    const d = (await getJson('https://sapi.craigslist.org/web/v8/postings/search/full?' + p)).data;
    const dec = d.decode || {};
    const known = {};
    if (f.laundry === 'unit') known.laundry = 'unit';
    if (f.laundry === 'building') known.laundry = 'building';
    if (f.cats) known.cats = true;
    if (f.dogs) known.dogs = true;
    if (f.parking) known.parking = true;
    if (f.furnished) known.furnished = true;

    const listings = (d.items || []).map(it => {
        const loc = String(it[4] || '').split('~');
        const idx = (loc[0] || '').split(':').map(Number);
        const area = (dec.locations || [])[idx[0]] || [];
        const hood = (dec.locationDescriptions || [])[idx[2]] || (dec.neighborhoods || [])[idx[1]] || '';
        let slug = '', photo = null, beds = null, sqft = null, title = '';
        it.slice(5).forEach(x => {
            if (Array.isArray(x)) {
                if (x[0] === 6) slug = x[1];
                else if (x[0] === 4 && x[1]) photo = 'https://images.craigslist.org/' + String(x[1]).replace(/^\d+:/, '') + '_300x300.jpg';
                else if (x[0] === 5) { beds = x[1]; sqft = x[2] || null; }
            } else if (typeof x === 'string') title = x;
        });
        const id = dec.minPostingId + it[0];
        const sub = area[2] || 'sfc';
        const tf = textFeatures(title);
        return {
            id: 'cl-' + id,
            source: 'craigslist',
            via: 'Craigslist',
            type: knownType,
            title,
            address: '',
            hood: hood && typeof hood === 'string' ? hood : '',
            lat: loc[1] ? +loc[1] : null,
            lon: loc[2] ? +loc[2] : null,
            price: it[3] > 0 ? it[3] : null,
            priceMax: null,
            beds, bedsMax: null,
            baths: null, bathsMax: null,
            sqft,
            units: null,
            photo,
            url: `https://sfbay.craigslist.org/${sub}/apa/d/${slug || 'listing'}/${id}.html`,
            alt: null,
            posted: (dec.minPostedDate + it[1]) * 1000,
            available: null,
            features: Object.assign(tf, known),
            desc: ''
        };
    }).filter(l => inBounds(l, b));
    return { listings, total: d.totalResultCount };
}

// ---------- Redfin ----------
const VIA = [
    [/^ZILLOW/, 'Zillow'], [/^HOTPADS/, 'HotPads'], [/^ZUMPER/, 'Zumper'], [/^APPFOLIO/, 'AppFolio'],
    [/^BUILDIUM/, 'Buildium'], [/^REDFIN/, 'Redfin'], [/MLS$|^BAREIS|^CRMLS/, 'MLS'], [/^SHOWMOJO/, 'ShowMojo'],
    [/^TURBOTENANT/, 'TurboTenant'], [/^RENTALBEAST/, 'RentalBeast'], [/^AVAIL/, 'Avail'], [/^APARTMENTS/, 'Apartments.com']
];
const viaName = s => { for (const [re, n] of VIA) if (re.test(s || '')) return n; return s ? s.charAt(0) + s.slice(1).toLowerCase().replace(/_.*/, '') : 'Redfin'; };

async function redfinOnce(b, f, extra) {
    const poly = [[b.west, b.north], [b.east, b.north], [b.east, b.south], [b.west, b.south], [b.west, b.north]].map(c => c.join(' ')).join(',');
    const uipt = f.types.length ? [...new Set(f.types.flatMap(t => TYPES[t].rf))].sort().join(',') : '1,2,3,4';
    const p = new URLSearchParams({ al: '1', includeKeyFacts: 'true', isRentals: 'true', num_homes: '350', ord: 'redfin-recommended-asc', page_number: '1', poly, start: '0', status: '9', uipt, v: '8' });
    if (f.minPrice != null) p.set('min_price', f.minPrice);
    if (f.maxPrice != null) p.set('max_price', f.maxPrice);
    if (f.beds != null) p.set('num_beds', f.beds);
    if (f.maxBeds != null) p.set('max_num_beds', f.maxBeds);
    if (f.baths != null) p.set('num_baths', f.baths);
    if (f.cats) p.set('cats_allowed', 'true');
    if (f.dogs) p.set('dogs_allowed', 'true');
    if (f.parking) p.set('has_parking', 'true');
    if (f.dishwasher) p.set('has_dishwasher', 'true');
    if (f.furnished) p.set('is_furnished', 'true');
    Object.entries(extra).forEach(([k, v]) => p.set(k, v));
    return getJson('https://www.redfin.com/stingray/api/v1/search/rentals?' + p);
}

async function redfin(b, f) {
    if (f.types.length && !f.types.some(t => TYPES[t].rf.length)) return { skipped: "Redfin doesn't list in-laws or cottages as their own type." };
    // "In unit or in building" isn't one Redfin filter, so ask for each and merge.
    const asks = f.laundry === 'unit' ? [{ has_in_unit_laundry: 'true' }]
        : f.laundry === 'building' ? [{ has_in_unit_laundry: 'true' }, { has_laundry_facility: 'true' }]
            : [{}];
    const results = await Promise.all(asks.map(a => redfinOnce(b, f, a)));
    const seen = new Set(), listings = [];
    let total = 0;
    results.forEach((d, i) => {
        total += d.numMatchedHomes || 0;
        (d.homes || []).forEach(h => {
            const hd = h.homeData || {}, rx = h.rentalExtension || {};
            if (!rx.rentalId || seen.has(rx.rentalId)) return;
            seen.add(rx.rentalId);
            const facts = (rx.keyFacts || []).map(k => k.description);
            const has = s => facts.includes(s);
            const ft = textFeatures(rx.description);
            if (has('Laundry in unit') || asks[i].has_in_unit_laundry) ft.laundry = 'unit';
            else if (has('Laundry facility') || asks[i].has_laundry_facility) ft.laundry = ft.laundry || 'building';
            if (has('Pets welcome') || has('Cats welcome') || f.cats) ft.cats = true;
            if (has('Pets welcome') || has('Dogs welcome') || f.dogs) ft.dogs = true;
            if (has('Parking') || f.parking) ft.parking = true;
            if (has('Dishwasher') || f.dishwasher) ft.dishwasher = true;
            if (has('A/C')) ft.ac = true;
            if (has('Patio/Balcony')) ft.outdoor = true;
            if (f.furnished) ft.furnished = true;
            const range = rx.photosInfo || hd.photosInfo;
            const first = range && range.photoRanges && range.photoRanges[0];
            const avail = facts.find(s => /^Available /.test(s));
            const a = hd.addressInfo || {}, c = (a.centroid && a.centroid.centroid) || {};
            const nz = v => (v ? v : null);
            const ext = rx.rentalPropertyExternalUrl || '';
            listings.push({
                id: 'rf-' + rx.rentalId,
                source: 'redfin',
                via: viaName(rx.feedSource),
                type: RF_TYPE[hd.propertyType] || null,
                title: rx.propertyName && rx.propertyName !== a.formattedStreetLine ? rx.propertyName : '',
                address: [a.formattedStreetLine, a.city].filter(Boolean).join(', '),
                hood: a.city || '',
                lat: c.latitude || null,
                lon: c.longitude || null,
                price: nz(rx.rentPriceRange && rx.rentPriceRange.min),
                priceMax: nz(rx.rentPriceRange && rx.rentPriceRange.max),
                beds: rx.bedRange ? rx.bedRange.min : null,
                bedsMax: rx.bedRange ? rx.bedRange.max : null,
                baths: nz(rx.bathRange && rx.bathRange.min),
                bathsMax: nz(rx.bathRange && rx.bathRange.max),
                sqft: nz(rx.sqftRange && rx.sqftRange.min),
                sqftMax: nz(rx.sqftRange && rx.sqftRange.max),
                units: rx.numAvailableUnits || null,
                photo: first ? `https://ssl.cdn-redfin.com/photo/rent/${rx.rentalId}/islphoto/genIsl.${first.startPos}_${first.version}.jpg` : null,
                url: 'https://www.redfin.com' + (hd.url || ''),
                alt: /zillow\.com/.test(ext) ? { label: 'Zillow', url: ext } : null,
                posted: Date.parse(rx.freshnessTimestamp || rx.lastUpdated) || null,
                available: rx.dateAvailable || (avail ? avail.slice(10) : null),
                features: ft,
                desc: (rx.description || '').slice(0, 280)
            });
        });
    });
    return { listings: listings.filter(l => inBounds(l, b)), total };
}

// ---------- merge ----------
// The same building is often on both Craigslist and Redfin. Treat listings within ~60m
// with the same bedroom count and a price within 3% as one, keeping the richer record.
function dedupe(list) {
    const out = [];
    const cl = list.filter(l => l.source === 'craigslist');
    const rf = list.filter(l => l.source === 'redfin');
    rf.forEach(l => out.push(l));
    cl.forEach(c => {
        const twin = c.lat != null && c.price && rf.find(r => r.lat != null && r.price &&
            Math.abs(r.lat - c.lat) < 0.0006 && Math.abs(r.lon - c.lon) < 0.0007 &&
            (r.beds === c.beds || (c.beds >= r.beds && c.beds <= r.bedsMax)) &&
            c.price >= r.price * 0.97 && c.price <= (r.priceMax || r.price) * 1.03);
        if (twin) {
            twin.also = (twin.also || []).concat({ label: 'Craigslist', url: c.url });
            twin.type = twin.type || c.type;
            twin.features = Object.assign({}, c.features, twin.features);
        } else out.push(c);
    });
    return out;
}

async function search(b, f) {
    const sources = {};
    const run = async (name, fn) => {
        try {
            const r = await fn(b, f);
            if (r.skipped) { sources[name] = { ok: false, note: r.skipped }; return []; }
            sources[name] = { ok: true, count: r.listings.length, total: r.total };
            return r.listings;
        } catch (e) {
            console.error(name, e.message);
            sources[name] = { ok: false, note: name === 'craigslist' ? 'Craigslist did not respond (' + e.message + ').' : 'Redfin did not respond (' + e.message + ').' };
            return [];
        }
    };
    const [a, c] = await Promise.all([run('craigslist', craigslist), run('redfin', redfin)]);
    let listings = dedupe(c.concat(a));
    // Text search: Craigslist applies it itself; for the rest, match title/address/description.
    if (f.q) {
        const words = f.q.toLowerCase().split(/\s+/).filter(Boolean);
        listings = listings.filter(l => l.source === 'craigslist' || words.every(w => (l.title + ' ' + l.address + ' ' + l.desc).toLowerCase().includes(w)));
    }
    return { listings, sources, fetchedAt: Date.now() };
}

function parseUrlQuery(req) {
    if (req.query && Object.keys(req.query).length) return req.query;
    const u = new URL(req.url, 'http://x');
    return Object.fromEntries(u.searchParams);
}

module.exports = async function handler(req, res) {
    res.setHeader('Content-Type', 'application/json');
    try {
        if (req.method !== 'GET') throw Object.assign(new Error('GET only'), { status: 405 });
        const { b, f } = parseQuery(parseUrlQuery(req));
        const key = 'housing:v2:' + crypto.createHash('sha1').update(JSON.stringify([b, f])).digest('hex');
        const hit = await redis(['GET', key]);
        let out = hit ? JSON.parse(hit) : null;
        if (!out) {
            out = await search(b, f);
            // Only cache a search where every source that ran answered.
            if (Object.values(out.sources).every(s => s.ok || !/did not respond/.test(s.note || ''))) {
                await redis(['SET', key, JSON.stringify(out), 'EX', String(CACHE_TTL)]);
            }
        }
        res.setHeader('Cache-Control', 'public, max-age=300');
        res.statusCode = 200;
        res.end(JSON.stringify(out));
    } catch (e) {
        if (!e.status) console.error(e);
        res.statusCode = e.status || 500;
        res.setHeader('Cache-Control', 'no-store');
        res.end(JSON.stringify({ error: e.status ? e.message : 'Something went wrong.' }));
    }
};
