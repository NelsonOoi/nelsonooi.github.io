// Housing search UI. The server (api/housing.js) fetches and normalizes listings for an
// area and the filters the sources support; sorting, source toggles, sq ft, photos and
// saved/hidden listings are handled here.
(function () {
    var API = '/api/housing';
    var PAGE = 60;
    var PRICE_ZOOM = 15;

    // Bounding boxes [south, north, west, east] and a city slug for the outbound links.
    var AREAS = [
        { id: 'sf', label: 'San Francisco', box: [37.705, 37.812, -122.515, -122.355], slug: 'san-francisco-ca' },
        { id: 'sf-mission', label: 'SF — Mission / Noe / Bernal', box: [37.735, 37.77, -122.44, -122.405], slug: 'san-francisco-ca' },
        { id: 'sf-soma', label: 'SF — SoMa / Mission Bay / Dogpatch', box: [37.755, 37.79, -122.415, -122.383], slug: 'san-francisco-ca' },
        { id: 'sf-north', label: 'SF — Marina / Pac Heights / Nob Hill', box: [37.785, 37.808, -122.45, -122.405], slug: 'san-francisco-ca' },
        { id: 'sf-west', label: 'SF — Richmond / Sunset', box: [37.735, 37.79, -122.515, -122.455], slug: 'san-francisco-ca' },
        { id: 'sf-central', label: 'SF — Haight / Castro / NoPa', box: [37.755, 37.782, -122.455, -122.425], slug: 'san-francisco-ca' },
        { id: 'oakland', label: 'Oakland', box: [37.74, 37.855, -122.32, -122.17], slug: 'oakland-ca' },
        { id: 'berkeley', label: 'Berkeley / Albany', box: [37.845, 37.905, -122.32, -122.235], slug: 'berkeley-ca' },
        { id: 'emeryville', label: 'Emeryville / North Oakland', box: [37.825, 37.855, -122.3, -122.245], slug: 'emeryville-ca' },
        { id: 'alameda', label: 'Alameda', box: [37.75, 37.79, -122.3, -122.22], slug: 'alameda-ca' },
        { id: 'peninsula', label: 'San Mateo / Burlingame', box: [37.53, 37.6, -122.38, -122.28], slug: 'san-mateo-ca' },
        { id: 'redwood', label: 'Redwood City / Menlo Park', box: [37.44, 37.52, -122.27, -122.15], slug: 'redwood-city-ca' },
        { id: 'paloalto', label: 'Palo Alto', box: [37.39, 37.47, -122.19, -122.09], slug: 'palo-alto-ca' },
        { id: 'mtv', label: 'Mountain View', box: [37.36, 37.43, -122.12, -122.04], slug: 'mountain-view-ca' },
        { id: 'sunnyvale', label: 'Sunnyvale / Santa Clara', box: [37.33, 37.42, -122.07, -121.93], slug: 'sunnyvale-ca' },
        { id: 'sj', label: 'San Jose', box: [37.25, 37.42, -122.0, -121.78], slug: 'san-jose-ca' },
        { id: 'walnut', label: 'Walnut Creek / Lafayette', box: [37.86, 37.94, -122.15, -122.02], slug: 'walnut-creek-ca' }
    ];
    var DEFAULT_AREA = 'sf';
    var AIRPORTS = [
        { n: 'SFO airport', lat: 37.6213, lon: -122.379, r: 3 },
        { n: 'OAK airport', lat: 37.7126, lon: -122.2197, r: 3 },
        { n: 'SJC airport', lat: 37.3639, lon: -121.9289, r: 3 },
        { n: 'Palo Alto airport', lat: 37.4611, lon: -122.115, r: 1 },
        { n: 'San Carlos airport', lat: 37.5119, lon: -122.2495, r: 1 },
        { n: 'Hayward airport', lat: 37.6589, lon: -122.1217, r: 1 }
    ];
    var SERVER_KEYS = ['types', 'minPrice', 'maxPrice', 'beds', 'maxBeds', 'baths', 'laundry', 'cats', 'dogs', 'parking', 'dishwasher', 'furnished', 'q'];
    var TYPE_LABEL = { house: 'house', apartment: 'apartment', condo: 'condo', townhouse: 'townhouse', inlaw: 'in-law/cottage' };
    var CLIENT_KEYS = ['minSqft', 'photo', 'showHidden', 'sort'];
    var BOOL_KEYS = ['cats', 'dogs', 'parking', 'dishwasher', 'furnished', 'photo', 'showHidden'];

    var $ = function (id) { return document.getElementById(id); };
    var esc = function (s) {
        return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
            return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
        });
    };

    // ---------- local storage (may be unavailable) ----------
    var store = {
        get: function (k, d) { try { var v = JSON.parse(localStorage.getItem('housing-' + k)); return v == null ? d : v; } catch (e) { return d; } },
        set: function (k, v) { try { localStorage.setItem('housing-' + k, JSON.stringify(v)); } catch (e) { } }
    };
    var saved = store.get('saved', {});     // id -> listing snapshot
    var hidden = store.get('hidden', {});   // id -> 1
    var seen = store.get('seen', {});       // id -> first seen (ms)
    var seenBefore = Object.assign({}, seen);

    // ---------- state ----------
    var state = {
        area: { id: DEFAULT_AREA, box: AREAS[0].box.slice(), slug: AREAS[0].slug },
        f: {},
        c: { sort: 'newest' },
        sources: { craigslist: true, redfin: true },
        avoid: [],   // [{ n, lat, lon, r (miles) }]: hide listings inside any of these circles
        view: 'all'
    };
    var data = { listings: [], sources: {} };
    var shown = PAGE, reqId = 0, loading = false, error = '';
    var map, markers = {}, markerLayer, zoneLayer, programmaticMove = false, picking = false;

    // ---------- URL <-> state ----------
    function readUrl() {
        var p = new URLSearchParams(location.search);
        var a = p.get('area');
        var box = (p.get('box') || '').split(',').map(Number);
        var preset = AREAS.find(function (x) { return x.id === a; });
        if (box.length === 4 && box.every(isFinite)) {
            state.area = { id: preset ? preset.id : 'custom', box: box, slug: p.get('slug') || (preset ? preset.slug : 'san-francisco-ca') };
        } else if (preset) {
            state.area = { id: preset.id, box: preset.box.slice(), slug: preset.slug };
        }
        SERVER_KEYS.concat(CLIENT_KEYS).forEach(function (k) {
            var v = p.get(k);
            if (v == null || v === '') return;
            var target = SERVER_KEYS.indexOf(k) >= 0 ? state.f : state.c;
            target[k] = BOOL_KEYS.indexOf(k) >= 0 ? v === '1' : v;
        });
        var src = p.get('src');
        if (src) state.sources = { craigslist: src.indexOf('cl') >= 0, redfin: src.indexOf('rf') >= 0 };
        // avoid=name:lat:lon:miles;name:lat:lon:miles
        state.avoid = (p.get('avoid') || '').split(';').map(function (s) {
            var a = s.split(':');
            var z = { n: a[0], lat: +a[1], lon: +a[2], r: +a[3] };
            return a.length === 4 && z.n && isFinite(z.lat) && isFinite(z.lon) && z.r > 0 ? z : null;
        }).filter(Boolean);
        if (!state.c.sort) state.c.sort = 'newest';
    }

    function writeUrl() {
        var p = new URLSearchParams();
        var preset = AREAS.find(function (x) { return x.id === state.area.id; });
        if (preset && preset.box.join() === state.area.box.join()) {
            if (preset.id !== DEFAULT_AREA) p.set('area', preset.id);
        } else {
            p.set('box', state.area.box.map(function (n) { return n.toFixed(4); }).join(','));
            p.set('slug', state.area.slug);
        }
        var all = Object.assign({}, state.f, state.c);
        SERVER_KEYS.concat(CLIENT_KEYS).forEach(function (k) {
            var v = all[k];
            if (k === 'sort' && v === 'newest') return;
            if (v === true) p.set(k, '1');
            else if (v != null && v !== '' && v !== false) p.set(k, v);
        });
        if (!state.sources.craigslist || !state.sources.redfin) {
            p.set('src', [state.sources.redfin && 'rf', state.sources.craigslist && 'cl'].filter(Boolean).join(',') || 'none');
        }
        if (state.avoid.length) {
            p.set('avoid', state.avoid.map(function (z) {
                return [z.n.replace(/[:;]/g, ' '), z.lat.toFixed(4), z.lon.toFixed(4), z.r].join(':');
            }).join(';'));
        }
        var qs = p.toString();
        history.replaceState(null, '', location.pathname + (qs ? '?' + qs : ''));
    }

    // ---------- form ----------
    function buildForm() {
        var sel = $('area');
        sel.innerHTML = AREAS.map(function (a) { return '<option value="' + a.id + '">' + esc(a.label) + '</option>'; }).join('') +
            '<option value="custom" hidden>map area</option>';
        sel.addEventListener('change', function () {
            var a = AREAS.find(function (x) { return x.id === sel.value; });
            if (!a) return;
            state.area = { id: a.id, box: a.box.slice(), slug: a.slug };
            fitMap();
            changed(true);
        });

        document.querySelectorAll('.chips').forEach(function (group) {
            group.addEventListener('click', function (e) {
                var b = e.target.closest('button');
                if (!b) return;
                var key = group.dataset.key, v = b.dataset.v;
                if (group.hasAttribute('data-multi') && v) {
                    // Toggle this value in a comma list; "any" clears it.
                    var cur = (state.f[key] || '').split(',').filter(Boolean);
                    cur = cur.indexOf(v) >= 0 ? cur.filter(function (x) { return x !== v; }) : cur.concat(v);
                    state.f[key] = cur.join(',');
                } else state.f[key] = v;
                changed(true);
            });
        });

        ['minPrice', 'maxPrice', 'q'].forEach(function (k) {
            $(k).addEventListener('input', function () { state.f[k] = $(k).value.trim(); changed(true, 600); });
        });
        $('maxBeds').addEventListener('change', function () { state.f.maxBeds = $('maxBeds').value; changed(true); });
        ['cats', 'dogs', 'parking', 'dishwasher', 'furnished'].forEach(function (k) {
            $(k).addEventListener('change', function () { state.f[k] = $(k).checked; changed(true); });
        });
        $('minSqft').addEventListener('input', function () { state.c.minSqft = $('minSqft').value.trim(); changed(false); });
        ['photo', 'showHidden'].forEach(function (k) {
            $(k).addEventListener('change', function () { state.c[k] = $(k).checked; changed(false); });
        });
        ['craigslist', 'redfin'].forEach(function (s) {
            $('src-' + s).addEventListener('change', function () { state.sources[s] = $('src-' + s).checked; changed(false); });
        });
        $('sort').addEventListener('change', function () { state.c.sort = $('sort').value; changed(false); });

        $('tabs').addEventListener('click', function (e) {
            var b = e.target.closest('button');
            if (!b) return;
            state.view = b.dataset.view;
            shown = PAGE;
            render();
        });

        $('reset').addEventListener('click', function () {
            state.f = {};
            state.c = { sort: 'newest' };
            state.sources = { craigslist: true, redfin: true };
            state.avoid = [];
            changed(true);
        });

        // ---------- avoid zones ----------
        $('zonePreset').innerHTML += AIRPORTS.map(function (a, i) { return '<option value="' + i + '">' + esc(a.n) + '</option>'; }).join('');
        $('zonePreset').addEventListener('change', function () {
            var a = AIRPORTS[+$('zonePreset').value];
            $('zonePreset').value = '';
            if (!a || state.avoid.some(function (z) { return z.n === a.n; })) return;
            addZone(Object.assign({}, a));
        });
        var addPlace = function () {
            var q = $('zonePlace').value.trim();
            if (!q) return;
            $('zoneMsg').textContent = 'looking up…';
            lookup(q).then(function (hit) {
                if (!hit) { $('zoneMsg').textContent = 'No match in the Bay Area.'; return; }
                $('zonePlace').value = '';
                $('zoneMsg').textContent = '';
                addZone({ n: hit.display_name.split(',')[0], lat: +hit.lat, lon: +hit.lon, r: 1 });
            }).catch(function () { $('zoneMsg').textContent = 'Place lookup failed. Try again.'; });
        };
        $('zonePlaceGo').addEventListener('click', addPlace);
        $('zonePlace').addEventListener('keydown', function (e) { if (e.key === 'Enter') { e.preventDefault(); addPlace(); } });
        $('zonePick').addEventListener('click', function () { setPicking(!picking); });
        $('zones').addEventListener('input', function (e) {
            var i = +e.target.closest('li').dataset.i, r = parseFloat(e.target.value);
            if (!(r > 0)) return;
            state.avoid[i].r = Math.min(r, 25);
            changed(false);
        });
        $('zones').addEventListener('click', function (e) {
            var b = e.target.closest('button');
            if (!b) return;
            state.avoid.splice(+b.closest('li').dataset.i, 1);
            changed(false);
        });

        $('filtersToggle').addEventListener('click', function () {
            var open = $('filters').classList.toggle('open');
            $('filtersToggle').setAttribute('aria-expanded', open);
        });

        $('placeGo').addEventListener('click', geocode);
        $('place').addEventListener('keydown', function (e) { if (e.key === 'Enter') { e.preventDefault(); geocode(); } });
        $('form').addEventListener('submit', function (e) { e.preventDefault(); });

        $('more').addEventListener('click', function () { shown += PAGE; render(); });

        $('cards').addEventListener('click', function (e) {
            var b = e.target.closest('button[data-act]');
            if (!b) return;
            var id = b.closest('.card').dataset.id;
            var l = byId(id);
            if (b.dataset.act === 'save') {
                if (saved[id]) delete saved[id];
                else if (l) saved[id] = l;
                store.set('saved', saved);
            } else if (b.dataset.act === 'hide') {
                if (hidden[id]) delete hidden[id];
                else hidden[id] = 1;
                store.set('hidden', hidden);
            }
            render();
        });
        $('cards').addEventListener('mouseover', function (e) {
            var c = e.target.closest('.card');
            highlight(c ? c.dataset.id : null, false);
        });
        $('cards').addEventListener('mouseleave', function () { highlight(null, false); });
    }

    function syncForm() {
        $('area').value = AREAS.some(function (a) { return a.id === state.area.id; }) ? state.area.id : 'custom';
        document.querySelectorAll('.chips').forEach(function (group) {
            var v = String(state.f[group.dataset.key] || '');
            var multi = group.hasAttribute('data-multi'), vals = v.split(',');
            group.querySelectorAll('button').forEach(function (b) {
                b.classList.toggle('on', multi && b.dataset.v ? vals.indexOf(b.dataset.v) >= 0 : b.dataset.v === v);
            });
        });
        ['minPrice', 'maxPrice', 'q'].forEach(function (k) { if (document.activeElement !== $(k)) $(k).value = state.f[k] || ''; });
        $('maxBeds').value = state.f.maxBeds || '';
        ['cats', 'dogs', 'parking', 'dishwasher', 'furnished'].forEach(function (k) { $(k).checked = !!state.f[k]; });
        if (document.activeElement !== $('minSqft')) $('minSqft').value = state.c.minSqft || '';
        $('photo').checked = !!state.c.photo;
        $('showHidden').checked = !!state.c.showHidden;
        $('src-craigslist').checked = state.sources.craigslist;
        $('src-redfin').checked = state.sources.redfin;
        $('sort').value = state.c.sort || 'newest';
        document.querySelectorAll('#tabs button').forEach(function (b) { b.classList.toggle('on', b.dataset.view === state.view); });
        var n = Object.keys(saved).length;
        $('savedCount').textContent = n ? '(' + n + ')' : '';
        // Rebuild the zone list unless someone is typing a radius into it.
        if (!$('zones').contains(document.activeElement)) {
            $('zones').innerHTML = state.avoid.map(function (z, i) {
                return '<li data-i="' + i + '"><span class="zname" title="' + esc(z.n) + '">' + esc(z.n) + '</span>' +
                    '<input type="number" inputmode="decimal" min="0.1" max="25" step="0.25" value="' + z.r + '" aria-label="Miles from ' + esc(z.n) + '">' +
                    '<span class="mi">mi</span><button type="button" aria-label="Remove ' + esc(z.n) + '">×</button></li>';
            }).join('');
        }
    }

    function addZone(z) {
        state.avoid.push(z);
        changed(false);
    }

    function setPicking(on) {
        picking = on && !!map;
        $('zonePick').classList.toggle('on', picking);
        $('zonePick').textContent = picking ? 'click the map… (cancel)' : 'or click a spot on the map';
        if (map) map.getContainer().classList.toggle('picking', picking);
    }

    function inZone(l) {
        if (l.lat == null || l.lon == null) return null;
        return state.avoid.find(function (z) { return miles(l.lat, l.lon, z.lat, z.lon) < z.r; }) || null;
    }

    var debounce;
    function changed(refetch, wait) {
        shown = PAGE;
        writeUrl();
        syncForm();
        deeplinks();
        if (refetch) {
            clearTimeout(debounce);
            debounce = setTimeout(fetchListings, wait || 250);
        } else render();
    }

    // ---------- place search (OpenStreetMap Nominatim) ----------
    function lookup(q) {
        var u = 'https://nominatim.openstreetmap.org/search?format=json&addressdetails=1&limit=1&bounded=1&viewbox=-123.3,38.9,-121.2,36.8&q=' + encodeURIComponent(q);
        return fetch(u, { headers: { Accept: 'application/json' } }).then(function (r) { return r.json(); }).then(function (res) { return res && res[0]; });
    }

    function geocode() {
        var q = $('place').value.trim();
        if (!q) return;
        $('placeMsg').textContent = 'looking up…';
        lookup(q).then(function (hit) {
            if (!hit) { $('placeMsg').textContent = 'No match in the Bay Area.'; return; }
            var bb = hit.boundingbox.map(Number); // [south, north, west, east]
            var lat = +hit.lat, lon = +hit.lon;
            // Pad tiny boxes (addresses, small parks) to roughly a mile across.
            var pad = 0.008;
            var box = [Math.min(bb[0], lat - pad), Math.max(bb[1], lat + pad), Math.min(bb[2], lon - pad * 1.25), Math.max(bb[3], lon + pad * 1.25)];
            // Cap huge ones (counties) to what the API accepts.
            if (box[1] - box[0] > 1.1) { box[0] = lat - 0.55; box[1] = lat + 0.55; }
            if (box[3] - box[2] > 1.1) { box[2] = lon - 0.55; box[3] = lon + 0.55; }
            var ad = hit.address || {};
            var city = ad.city || ad.town || ad.village || ad.suburb || '';
            state.area = { id: 'custom', box: box, slug: city ? slugify(city) + '-ca' : state.area.slug };
            $('placeMsg').textContent = hit.display_name.split(',').slice(0, 3).join(',');
            fitMap();
            changed(true);
        }).catch(function () { $('placeMsg').textContent = 'Place lookup failed. Try again.'; });
    }

    function slugify(s) { return String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, ''); }

    // ---------- links to sites that block automated search ----------
    function deeplinks() {
        var b = state.area.box, f = state.f, slug = state.area.slug;
        var fs = { fr: { value: true }, fsba: { value: false }, fsbo: { value: false }, nc: { value: false }, cmsn: { value: false }, auc: { value: false }, fore: { value: false } };
        if (f.beds) fs.beds = { min: +f.beds };
        if (f.maxBeds !== undefined && f.maxBeds !== '') fs.beds = Object.assign(fs.beds || {}, { max: +f.maxBeds });
        if (f.baths) fs.baths = { min: +f.baths };
        if (f.minPrice || f.maxPrice) fs.mp = {};
        if (f.minPrice) fs.mp.min = +f.minPrice;
        if (f.maxPrice) fs.mp.max = +f.maxPrice;
        if (f.laundry === 'unit') fs.lau = { value: true };
        if (f.cats) fs.cat = { value: true };
        if (f.dogs) { fs.sdog = { value: true }; fs.ldog = { value: true }; }
        if (f.parking) fs.parka = { value: true };
        var types = (f.types || '').split(',').filter(Boolean);
        if (types.length) {
            // Zillow home types: switch off every type that wasn't picked.
            var want = { sf: 'house', tow: 'townhouse', con: 'condo', apa: 'apartment', mf: 'apartment' };
            Object.keys(want).forEach(function (k) { if (types.indexOf(want[k]) < 0) fs[k] = { value: false }; });
            if (types.indexOf('apartment') < 0 && types.indexOf('condo') < 0) fs.apco = { value: false };
            fs.manu = { value: false };
            fs.land = { value: false };
        }
        var zq = { pagination: {}, isMapVisible: true, mapBounds: { west: b[2], east: b[3], south: b[0], north: b[1] }, filterState: fs, isListVisible: true };
        var links = [
            ['Zillow', 'https://www.zillow.com/homes/for_rent/?searchQueryState=' + encodeURIComponent(JSON.stringify(zq))],
            ['HotPads', 'https://hotpads.com/' + slug + '/apartments-for-rent'],
            ['Apartments.com', 'https://www.apartments.com/' + slug + '/' + (f.beds ? 'min-' + f.beds + '-bedrooms/' : '')],
            ['Zumper', 'https://www.zumper.com/apartments-for-rent/' + slug],
            ['Craigslist', 'https://sfbay.craigslist.org/search/apa?' + clParams()]
        ];
        $('deeplinks').innerHTML = links.map(function (l) {
            return '<a href="' + esc(l[1]) + '" target="_blank" rel="noopener">' + esc(l[0]) + ' ↗</a>';
        }).join('');
    }

    function clParams() {
        var b = state.area.box, f = state.f, p = new URLSearchParams();
        p.set('lat', ((b[0] + b[1]) / 2).toFixed(4));
        p.set('lon', ((b[2] + b[3]) / 2).toFixed(4));
        p.set('search_distance', Math.max(1, Math.ceil(miles(b[0], b[2], b[1], b[3]) / 2)));
        if (f.minPrice) p.set('min_price', f.minPrice);
        if (f.maxPrice) p.set('max_price', f.maxPrice);
        if (f.beds) p.set('min_bedrooms', f.beds);
        if (f.maxBeds) p.set('max_bedrooms', f.maxBeds);
        if (f.baths) p.set('min_bathrooms', f.baths);
        if (f.laundry) (f.laundry === 'unit' ? [1] : [1, 2, 3]).forEach(function (v) { p.append('laundry', v); });
        if (f.cats) p.set('pets_cat', 1);
        if (f.dogs) p.set('pets_dog', 1);
        if (f.furnished) p.set('is_furnished', 1);
        if (f.q) p.set('query', f.q);
        var CL_TYPES = { house: [6], apartment: [1, 4, 5, 8], condo: [2], townhouse: [9], inlaw: [3, 7] };
        (f.types || '').split(',').forEach(function (t) { (CL_TYPES[t] || []).forEach(function (v) { p.append('housing_type', v); }); });
        return p.toString();
    }

    function miles(lat1, lon1, lat2, lon2) {
        var R = 3958.8, rad = Math.PI / 180;
        var a = Math.pow(Math.sin((lat2 - lat1) * rad / 2), 2) + Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.pow(Math.sin((lon2 - lon1) * rad / 2), 2);
        return 2 * R * Math.asin(Math.sqrt(a));
    }

    // ---------- fetching ----------
    function fetchListings() {
        var b = state.area.box, p = new URLSearchParams({ south: b[0], north: b[1], west: b[2], east: b[3] });
        SERVER_KEYS.forEach(function (k) {
            var v = state.f[k];
            if (v === true) p.set(k, '1');
            else if (v != null && v !== '' && v !== false) p.set(k, v);
        });
        var id = ++reqId;
        loading = true;
        error = '';
        render();
        fetch(API + '?' + p).then(function (r) {
            return r.json().catch(function () { return { error: 'Bad response from the server (' + r.status + ').' }; });
        }).then(function (j) {
            if (id !== reqId) return;
            loading = false;
            if (j.error) { error = j.error; data = { listings: [], sources: {} }; }
            else data = j;
            markSeen();
            render();
        }).catch(function () {
            if (id !== reqId) return;
            loading = false;
            error = 'Could not reach the server. Check your connection and try again.';
            render();
        });
    }

    function markSeen() {
        var now = Date.now(), dirty = false;
        data.listings.forEach(function (l) { if (!seen[l.id]) { seen[l.id] = now; dirty = true; } });
        // Forget listings not seen in 60 days so storage doesn't grow forever.
        Object.keys(seen).forEach(function (k) { if (now - seen[k] > 60 * 864e5) { delete seen[k]; dirty = true; } });
        if (dirty) store.set('seen', seen);
    }

    function byId(id) {
        return data.listings.find(function (l) { return l.id === id; }) || saved[id];
    }

    // ---------- filtering & sorting ----------
    function visible() {
        var list = state.view === 'saved' ? Object.keys(saved).map(function (k) { return data.listings.find(function (l) { return l.id === k; }) || saved[k]; }) : data.listings;
        var minSqft = +state.c.minSqft || 0;
        list = list.filter(function (l) {
            if (state.view !== 'saved') {
                if (!state.sources[l.source]) return false;
                if (hidden[l.id] && !state.c.showHidden) return false;
                if (state.avoid.length && inZone(l)) return false;
            }
            if (minSqft && !((l.sqftMax || l.sqft) >= minSqft)) return false;
            if (state.c.photo && !l.photo) return false;
            return true;
        });
        var price = function (l) { return l.price || Infinity; };
        var sorters = {
            newest: function (a, b) { return (b.posted || 0) - (a.posted || 0); },
            price: function (a, b) { return price(a) - price(b); },
            'price-desc': function (a, b) { return (b.price || 0) - (a.price || 0); },
            perbed: function (a, b) { return price(a) / Math.max(1, a.beds || 0) - price(b) / Math.max(1, b.beds || 0); },
            persqft: function (a, b) { return (a.sqft ? price(a) / a.sqft : Infinity) - (b.sqft ? price(b) / b.sqft : Infinity); },
            size: function (a, b) { return (b.sqftMax || b.sqft || 0) - (a.sqftMax || a.sqft || 0); }
        };
        return list.slice().sort(sorters[state.c.sort] || sorters.newest);
    }

    // ---------- rendering ----------
    var money = function (n) { return '$' + Math.round(n).toLocaleString('en-US'); };
    var short = function (n) { return n >= 1000 ? '$' + (n / 1000).toFixed(n >= 10000 ? 0 : 1).replace(/\.0$/, '') + 'k' : '$' + n; };

    function range(a, b, fmt) {
        if (a == null && b == null) return null;
        if (b == null || a === b) return fmt(a);
        return fmt(a) + '–' + fmt(b);
    }

    function bedsText(l) {
        var f = function (n) { return n === 0 ? 'studio' : n; };
        var r = range(l.beds, l.bedsMax, f);
        if (r == null) return null;
        return r === 'studio' ? 'studio' : r + ' bd';
    }

    function ago(ms) {
        if (!ms) return '';
        var m = Math.round((Date.now() - ms) / 60000);
        if (m < 60) return Math.max(1, m) + 'm ago';
        var h = Math.round(m / 60);
        if (h < 48) return h + 'h ago';
        return Math.round(h / 24) + 'd ago';
    }

    function tags(l) {
        var f = l.features || {}, out = [];
        if (f.laundry === 'unit') out.push(['in-unit laundry', true]);
        else if (f.laundry === 'building') out.push(['laundry in bldg', false]);
        if (f.cats && f.dogs) out.push(['pets ok', false]);
        else if (f.cats) out.push(['cats ok', false]);
        else if (f.dogs) out.push(['dogs ok', false]);
        if (f.parking) out.push(['parking', false]);
        if (f.dishwasher) out.push(['dishwasher', false]);
        if (f.ac) out.push(['A/C', false]);
        if (f.outdoor) out.push(['patio/balcony', false]);
        if (f.furnished) out.push(['furnished', false]);
        return out.map(function (t) { return '<span class="tag' + (t[1] ? ' good' : '') + '">' + esc(t[0]) + '</span>'; }).join('');
    }

    function card(l) {
        var price = l.price ? range(l.price, l.priceMax, money) : 'price n/a';
        var specs = [TYPE_LABEL[l.type], bedsText(l), range(l.baths, l.bathsMax, function (n) { return n; }) && range(l.baths, l.bathsMax, function (n) { return n; }) + ' ba',
            range(l.sqft, l.sqftMax, function (n) { return n.toLocaleString('en-US'); }) && range(l.sqft, l.sqftMax, function (n) { return n.toLocaleString('en-US'); }) + ' sq ft',
            l.units > 1 ? l.units + ' units' : null].filter(Boolean).join(' · ');
        var title = l.title || l.address || 'Listing';
        var where = [l.title && l.address ? l.address : '', l.address ? '' : l.hood].filter(Boolean).join(' ');
        var srcLabel = l.source === 'craigslist' ? 'Craigslist' : (l.via === 'Redfin' ? 'Redfin' : l.via + ' via Redfin');
        var links = [];
        if (l.alt) links.push('<a href="' + esc(l.alt.url) + '" target="_blank" rel="noopener">' + esc(l.alt.label) + ' ↗</a>');
        (l.also || []).forEach(function (a) { links.push('<a href="' + esc(a.url) + '" target="_blank" rel="noopener">also on ' + esc(a.label) + ' ↗</a>'); });
        var isNew = !seenBefore[l.id] && Object.keys(seenBefore).length > 0;
        return '<li class="card' + (hidden[l.id] ? ' hidden-item' : '') + '" data-id="' + esc(l.id) + '">' +
            '<a class="thumb" href="' + esc(l.url) + '" target="_blank" rel="noopener">' +
            (l.photo ? '<img src="' + esc(l.photo) + '" alt="" loading="lazy" referrerpolicy="no-referrer">' : '<span class="none">no photo</span>') + '</a>' +
            '<div class="body">' +
            '<div class="top"><span class="price">' + esc(price) + (l.price ? ' <small>/mo</small>' : '') + '</span>' +
            '<span class="acts">' +
            '<button type="button" data-act="save" class="' + (saved[l.id] ? 'saved' : '') + '" title="' + (saved[l.id] ? 'Unsave' : 'Save') + '" aria-label="' + (saved[l.id] ? 'Unsave' : 'Save') + '">' + (saved[l.id] ? '★' : '☆') + '</button>' +
            '<button type="button" data-act="hide" title="' + (hidden[l.id] ? 'Unhide' : 'Hide') + '" aria-label="' + (hidden[l.id] ? 'Unhide' : 'Hide') + '">' + (hidden[l.id] ? '↺' : '×') + '</button>' +
            '</span></div>' +
            (specs ? '<div class="specs">' + esc(specs) + '</div>' : '') +
            '<a class="title" href="' + esc(l.url) + '" target="_blank" rel="noopener" title="' + esc(title) + '">' + esc(title) + '</a>' +
            (where ? '<div class="where">' + esc(where) + '</div>' : '') +
            '<div class="tags">' + tags(l) + '</div>' +
            '<div class="meta"><span class="src ' + l.source + '">' + esc(srcLabel) + '</span>' +
            (l.posted ? '<span>' + (l.source === 'craigslist' ? 'posted ' : 'updated ') + ago(l.posted) + '</span>' : '') +
            (l.available ? '<span>avail. ' + esc(l.available) + '</span>' : '') +
            (isNew ? '<span class="new">new</span>' : '') +
            links.join('') + '</div>' +
            '</div></li>';
    }

    function render() {
        syncForm();
        var list = visible();
        var page = list.slice(0, shown);
        $('cards').innerHTML = page.map(card).join('');
        $('more').hidden = list.length <= shown;

        var s = data.sources || {}, notes = [];
        Object.keys(s).forEach(function (k) { if (s[k].note) notes.push(s[k].note); });
        if (s.redfin && s.redfin.ok && s.redfin.total > s.redfin.count + 5) notes.push('Redfin has ' + s.redfin.total + ' matches here; zoom in or add filters to see them all.');
        if (s.craigslist && s.craigslist.ok && s.craigslist.count >= 300) notes.push('Craigslist returns its newest 360; narrow the area for older posts.');

        var status;
        if (error) status = '<span class="err">' + esc(error) + '</span>';
        else if (loading) status = 'searching…';
        else if (state.view === 'saved') status = list.length ? list.length + ' saved' : 'Nothing saved yet. Tap ☆ on a listing to keep it here.';
        else {
            var hiddenN = data.listings.filter(function (l) { return hidden[l.id]; }).length;
            status = list.length + ' listing' + (list.length === 1 ? '' : 's');
            var counts = { craigslist: 0, redfin: 0 };
            list.forEach(function (l) { counts[l.source]++; });
            status += ' · ' + counts.redfin + ' from the Redfin feed, ' + counts.craigslist + ' from Craigslist';
            if (hiddenN && !state.c.showHidden) status += ' · ' + hiddenN + ' hidden';
            var zoned = state.avoid.length ? data.listings.filter(function (l) { return state.sources[l.source] && inZone(l); }).length : 0;
            if (zoned) status += ' · ' + zoned + ' too close to places you avoid';
            if (!list.length && data.listings.length) status += '. Loosen the sq ft, photo, or source filters.';
            else if (!list.length) status += '. Try a bigger area or fewer filters.';
        }
        if (notes.length && !loading && !error && state.view !== 'saved') status += '<br>' + esc(notes.join(' '));
        $('status').innerHTML = status;
        drawMarkers(list);
    }

    // ---------- map ----------
    function initMap() {
        if (!window.L) { $('map').innerHTML = '<p class="status">Map failed to load.</p>'; return; }
        map = L.map('map', { zoomControl: true, attributionControl: true });
        L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
            maxZoom: 19,
            className: 'dark-tiles',
            attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>'
        }).addTo(map);
        zoneLayer = L.layerGroup().addTo(map);
        markerLayer = L.layerGroup().addTo(map);
        fitMap();
        map.on('click', function (e) {
            if (!picking) return;
            setPicking(false);
            addZone({ n: 'spot ' + e.latlng.lat.toFixed(3) + ', ' + e.latlng.lng.toFixed(3), lat: e.latlng.lat, lon: e.latlng.lng, r: 0.5 });
        });
        // Price labels when zoomed in; dots when zoomed out so they don't pile up.
        var wasClose = null;
        map.on('zoomend', function () {
            var close = map.getZoom() >= PRICE_ZOOM;
            if (close !== wasClose) { wasClose = close; drawMarkers(visible()); }
        });
        map.on('moveend', function () {
            if (programmaticMove) { programmaticMove = false; return; }
            var bb = map.getBounds();
            var tooBig = bb.getNorth() - bb.getSouth() > 1.15 || bb.getEast() - bb.getWest() > 1.15;
            $('searchArea').hidden = false;
            $('searchArea').disabled = tooBig;
            $('searchArea').textContent = tooBig ? 'zoom in to search' : 'search this area';
        });
        $('searchArea').addEventListener('click', function () {
            var bb = map.getBounds();
            state.area = { id: 'custom', box: [bb.getSouth(), bb.getNorth(), bb.getWest(), bb.getEast()], slug: state.area.slug };
            $('searchArea').hidden = true;
            changed(true);
        });
    }

    function fitMap() {
        if (!map) return;
        var b = state.area.box;
        programmaticMove = true;
        map.fitBounds([[b[0], b[2]], [b[1], b[3]]], { animate: false });
        $('searchArea').hidden = true;
    }

    function drawMarkers(list) {
        if (!map) return;
        zoneLayer.clearLayers();
        state.avoid.forEach(function (z) {
            L.circle([z.lat, z.lon], {
                radius: z.r * 1609.34, interactive: false,
                color: '#e0524a', weight: 1, dashArray: '4 4', fillColor: '#e0524a', fillOpacity: 0.08
            }).addTo(zoneLayer);
        });
        markerLayer.clearLayers();
        markers = {};
        var close = map.getZoom() >= PRICE_ZOOM;
        list.forEach(function (l) {
            if (l.lat == null || l.lon == null) return;
            var label = l.price ? short(l.price) : '?';
            var m = L.marker([l.lat, l.lon], {
                icon: L.divIcon({ className: 'pin-icon', html: '<span class="pin ' + l.source + (close ? '' : ' dot') + (saved[l.id] ? ' saved' : '') + '" data-label="' + esc(label) + '">' + (close ? esc(label) : '') + '</span>' }),
                keyboard: false,
                riseOnHover: true
            });
            m.on('click', function () { highlight(l.id, true); });
            m.on('mouseover', function () { highlight(l.id, false); });
            m.addTo(markerLayer);
            markers[l.id] = m;
        });
    }

    var lit = null;
    function highlight(id, scroll) {
        if (lit === id && !scroll) return;
        if (lit) {
            var oc = document.querySelector('.card[data-id="' + cssEsc(lit) + '"]');
            if (oc) oc.classList.remove('hl');
            var om = markers[lit];
            if (om && om.getElement()) { om.getElement().querySelector('.pin').classList.remove('hl'); om.setZIndexOffset(0); }
        }
        lit = id;
        if (!id) return;
        var m = markers[id];
        if (m && m.getElement()) { m.getElement().querySelector('.pin').classList.add('hl'); m.setZIndexOffset(1000); }
        var c = document.querySelector('.card[data-id="' + cssEsc(id) + '"]');
        if (!c && scroll) {
            // Listing is past the current page: show enough cards to include it.
            var idx = visible().findIndex(function (l) { return l.id === id; });
            if (idx >= 0) { shown = Math.ceil((idx + 1) / PAGE) * PAGE; render(); lit = null; return highlight(id, true); }
        }
        if (c) {
            c.classList.add('hl');
            if (scroll) c.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }
    }

    function cssEsc(s) { return window.CSS && CSS.escape ? CSS.escape(s) : String(s).replace(/"/g, '\\"'); }

    // ---------- start ----------
    readUrl();
    buildForm();
    syncForm();
    deeplinks();
    initMap();
    fetchListings();
})();
