/*
 * A tiny isometric block of New York at Christmas, drawn in code (no image files).
 *
 * World units are art pixels: +x runs down-right, +y runs down-left, +z is up.
 * The still parts are drawn once into a buffer that remembers each pixel's colour, position
 * and facing, so the scene can be relit for day or night and moving things (cab, bus, train,
 * skaters, snow) can pass behind and in front of the buildings.
 */
(function () {
    const canvas = document.getElementById('city');
    if (!canvas) return;

    const W = 200, H = 254, OX = 100, OY = 128, S = 96; // canvas size, origin, side of the block
    canvas.width = W; canvas.height = H;
    const ctx = canvas.getContext('2d');
    const out = ctx.createImageData(W, H);
    const px = new Uint32Array(out.data.buffer);
    const N = W * H;

    // ---- Buffers -----------------------------------------------------------
    const depth = new Float32Array(N).fill(-1e9);
    const col = new Int32Array(N).fill(-1), glow = new Uint8Array(N), face = new Uint8Array(N);
    const wx = new Float32Array(N), wy = new Float32Array(N), wz = new Float32Array(N);
    const heights = new Float32Array(S * S);     // for sun shadows
    const base = new Uint32Array(N);             // the lit still scene
    const zbuf = new Float32Array(N);            // per-frame depth
    let live = false, night = false;

    const TOP = 0, LEFT = 1, RIGHT = 2;
    // Glow kinds. They sit above the 24 colour bits.
    const G = 0x1000000, LAMP = G, WINDOW = 2 * G, TWINKLE = 3 * G, CROWN = 4 * G;

    const hash = (a, b, c) => {
        let h = (a * 374761393 + b * 668265263 + (c || 0) * 2147483647) | 0;
        h = Math.imul(h ^ (h >>> 13), 1274126177);
        return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
    };
    const BAYER = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5].map(v => (v + .5) / 16);

    // ---- Light -------------------------------------------------------------
    const LIGHTS = [ // x, y, z, reach, strength, r, g, b
        [47, 43, 8, 34, 1.6, 1, .68, .2], [46, 42, 26, 30, .9, 1, .66, .3],
        [38, 77, 13, 30, 2.7, 1, .62, .08], [92, 72, 13, 28, 2.5, 1, .62, .08], [92, 27, 13, 25, 2.2, 1, .62, .08],
        [18, 79, 7, 20, 1.6, 1, .66, .16], [34, 58, 7, 15, 1.2, 1, .64, .16],
        [68, 73, 9, 12, .9, .5, 1, .6]
    ];
    const SKY = {
        day: [[1, 1, 1], [.66, .71, .88], [1.02, .93, .86]],
        dayShade: [[.72, .79, .95], [.6, .66, .85], [.74, .75, .88]],
        night: [[.4, .47, .76], [.27, .31, .56], [.34, .37, .62]]
    };
    function inShade(x, y, z) {
        for (let i = 2; i < 90; i++) {
            const X = x + i * .8, Y = y - i * .6, Z = z + i * .85;
            if (X < 0 || Y < 0 || X >= S || Y >= S) return false;
            if (heights[(Y | 0) * S + (X | 0)] > Z) return true;
        }
        return false;
    }
    const pack = (r, g, b) => (255 << 24 | Math.min(255, b) << 16 | Math.min(255, g) << 8 | Math.min(255, r)) >>> 0;

    function shade(c, g, n, x, y, z, i, shadowed) {
        let r = c >> 16 & 255, gr = c >> 8 & 255, b = c & 255;
        if (g === 2 && !night) { // windows are cool glass by day, with a hint of the lamp inside
            r = r * .3 + 62; gr = gr * .3 + 82; b = b * .3 + 112; g = 0;
        }
        if (g) return pack(r, gr, b);
        const a = night ? SKY.night[n] : (shadowed ? SKY.dayShade : SKY.day)[n];
        let lr = a[0], lg = a[1], lb = a[2];
        if (live && night) { lr += .3; lg += .27; lb += .12; } // keep small moving things readable
        if (z >= -1) {
            const d = BAYER[((i / W | 0) & 3) * 4 + (i % W & 3)], k = night ? 1 : .22;
            for (const L of LIGHTS) {
                const dx = L[0] - x, dy = L[1] - y, dz = L[2] - z, q = Math.sqrt(dx * dx + dy * dy + dz * dz);
                if (q >= L[3]) continue;
                const facing = Math.max(0, (n === TOP ? dz : n === LEFT ? dy : dx) / (q + .01));
                const f = 1 - q / L[3];
                // Whole steps with a dithered edge, so light falls off like pixel art.
                const v = Math.floor(f * f * L[4] * (.3 + .7 * facing) * 7 + d) / 7 * k;
                lr += v * L[5]; lg += v * L[6]; lb += v * L[7];
            }
        } else if (z < -4 && y > 84 && y < 95.5) { lr += .35; lg += .3; lb += .2; } // the lit tunnel
        return pack(r * lr, gr * lg, b * lb);
    }

    // ---- Drawing -----------------------------------------------------------
    function put(sx, sy, x, y, z, n, c) {
        if (c < 0 || sx < 0 || sy < 0 || sx >= W || sy >= H) return;
        const i = sy * W + sx, d = x + y + z;
        if (live) {
            if (d < zbuf[i]) return;
            zbuf[i] = d;
            px[i] = shade(c & 0xffffff, c >> 24, n, x, y, z, i, false);
        } else {
            if (d < depth[i]) return;
            depth[i] = d; col[i] = c & 0xffffff; glow[i] = c >> 24; face[i] = n;
            wx[i] = x; wy[i] = y; wz[i] = z;
        }
    }
    const paint = t => typeof t === 'function' ? t : () => t;

    // Side faces pass the exact spot under each pixel's centre, so thin steps sort cleanly.
    // Textures get (u, v): u runs left to right on screen, v runs up from the bottom.
    function leftFace(Y, x0, x1, z0, z1, tex) {
        tex = paint(tex);
        for (let x = Math.max(0, x0); x < Math.min(S, x1); x++)
            for (let z = z0; z < z1; z++)
                put(x - Y + OX, OY + (x + Y >> 1) - z - 1, x + .5, Y, z + ((x + Y) & 1 ? z === z1 - 1 ? .9 : 1.25 : .75), LEFT, tex(x - x0, z - z0));
    }
    function rightFace(X, y0, y1, z0, z1, tex) {
        if (X > S || X <= 0) return;
        tex = paint(tex);
        for (let y = y0; y < y1; y++)
            for (let z = z0; z < z1; z++)
                put(X - y - 1 + OX, OY + (X + y >> 1) - z - 1, X, y + .5, z + ((X + y) & 1 ? z === z1 - 1 ? .9 : 1.25 : .75), RIGHT, tex(y1 - 1 - y, z - z0));
    }
    function topFace(Z, x0, x1, y0, y1, tex) {
        tex = paint(tex);
        const a0 = Math.max(0, x0), a1 = Math.min(S, x1);
        for (let s = a0 - y1; s < a1 - y0; s++)
            for (let r = (a0 + y0 >> 1) - 1; r <= (a1 + y1 >> 1); r++) {
                const x = (s + 2 * r + 1.5) / 2, y = (2 * r + .5 - s) / 2;
                if (x >= a0 && x < a1 && y >= y0 && y < y1) put(s + OX, r + OY - Math.floor(Z), x, y, Z, TOP, tex(x - x0, y - y0));
            }
    }
    function box(x, y, z, w, d, h, top, left, right) {
        if (!live) for (let j = Math.max(0, y); j < Math.min(S, y + d); j++) for (let i = Math.max(0, x); i < Math.min(S, x + w); i++) {
            const k = (j | 0) * S + (i | 0); heights[k] = Math.max(heights[k], z + h);
        }
        // Moving things slide off the edge of the block, so cut them where the block ends.
        const x1 = Math.min(S, x + w);
        topFace(z + h, x, x + w, y, y + d, top);
        leftFace(y + d, x, x + w, z, z + h, left);
        if (x1 > Math.max(0, x)) rightFace(x1, y, y + d, z, z + h, right === undefined ? left : right);
    }
    // A solid of revolution: cones, tanks, poles, domes. R is in screen pixels.
    function revolve(cx, cy, z0, h, radius, tex) {
        tex = paint(tex); radius = paint(radius);
        for (let v = 0; v < h; v += .5) {
            const R = radius(v);
            for (let dx = -Math.floor(R); dx <= R; dx++) {
                const q = Math.sqrt(Math.max(0, R * R - dx * dx));
                const x = cx + (q + dx) / 2, y = cy + (q - dx) / 2;
                put(Math.round(cx - cy + dx) + OX, Math.round((cx + cy + q) / 2 - z0 - v) + OY - 1, x, y, z0 + v, dx > 0 ? RIGHT : LEFT, tex(dx, v, R));
                if (!live && x < S && y < S) { const k = (cy + dx / 3 | 0) * S + (cx + dx / 3 | 0); heights[k] = Math.max(heights[k], z0 + v); }
            }
        }
    }
    function disc(cx, cy, z, R, tex) {
        tex = paint(tex);
        for (let r = -Math.ceil(R / 2); r <= R / 2; r++) for (let dx = -Math.floor(R); dx <= R; dx++)
            if (dx * dx + 4 * r * r <= R * R) put(Math.round(cx - cy) + dx + OX, Math.round((cx + cy) / 2) + r - z + OY - 1, cx + r + dx / 2, cy + r - dx / 2, z, TOP, tex(dx, r));
    }
    // Upright sprite standing at (x, y). Rows are strings, colours come from the key.
    function sprite(x, y, z, rows, key, flip) {
        const sx = Math.round(x - y) + OX, sy = Math.round((x + y) / 2 - z) + OY - 1, w = rows[0].length;
        rows.forEach((row, r) => {
            for (let i = 0; i < w; i++) {
                const c = key[row[flip ? w - 1 - i : i]];
                if (c !== undefined) put(sx + i - (w >> 1), sy - (rows.length - 1 - r), x + .6, y + .6, z + rows.length - 1 - r, i > w / 2 ? RIGHT : TOP, c);
            }
        });
    }

    const FONT = {
        D: ['1110', '1001', '1001', '1001', '1110'], E: ['111', '100', '110', '100', '111'], 3: ['111', '001', '011', '001', '111'], 4: ['101', '101', '111', '001', '001'],
        S: ['111', '100', '111', '001', '111'], T: ['111', '010', '010', '010', '010'], L: ['100', '100', '100', '100', '111'],
        I: ['1', '1', '1', '1', '1'], ' ': ['0', '0', '0', '0', '0']
    };
    // Is (u, v) inside the lettering? v counts up from the baseline.
    function ink(text, u, v) {
        if (v < 0 || v > 4) return false;
        for (const ch of text) {
            const g = FONT[ch];
            if (u < 0) return false;
            if (u < g[0].length) return g[4 - v][u] === '1';
            u -= g[0].length + 1;
        }
        return false;
    }

    // ---- Materials ---------------------------------------------------------
    const pick = (list, r) => list[Math.floor(r * list.length)];
    const SNOW = ['0xf4f8ff', '0xe9f0fb', '0xeef4fd', '0xe2ebf8'].map(Number);
    const snow = seed => (x, y) => pick(SNOW, hash(x / 5 | 0, y / 2 | 0, seed) * .6 + hash(x | 0, y | 0, seed) * .4);
    const LIT = [0xffd27a, 0xffc05e, 0xffe3a0, 0xf9ac55], DARKPANE = 0x46536f;
    const pane = (a, b, c, odds) => hash(a, b, c) < odds ? pick(LIT, hash(b, a, c + 9)) | WINDOW : DARKPANE;
    const BULBS = [0xff5148, 0xffcf4d, 0x58d68d, 0x6fb7ff, 0xfff3d0];
    const bulb = i => BULBS[((i % 5) + 5) % 5] | TWINKLE;
    // Snow that has slumped over a ledge: a lip with an uneven lower edge.
    const lip = (tex, h, seed) => (u, v) => v >= h - 1 - (hash(u >> 1, seed) < .4 ? 1 : 0) ? 0xe9f0fb : tex(u, v);

    // ---- The still scene ---------------------------------------------------
    function ground() {
        const earth = (u, v) => {
            if (v >= 25) return 0xe9f0fb;
            if (v >= 22 || (v === 21 && hash(u >> 1, 4) < .5)) return hash(u, v, 5) < .15 ? 0x7c8396 : 0x8b92a4;
            if (v === 21) return 0x5d5468;
            const r = hash(u >> 1, v >> 1, 6);
            return r < .07 ? 0x8d8290 : r < .28 ? 0x4c4152 : r < .5 ? 0x625267 : 0x574a5d;
        };
        box(0, 0, -27, 86, 86, 27, 0, earth);                                  // hidden core
        box(86, 0, -27, 10, 86, 27, 0, earth, (u, v) => {
            if (v === 14 && u > 3) return 0x9aa3b5; if (v === 13 && u > 3) return 0x6d7689; // water main
            if (v >= 12 && v <= 15 && u % 22 === 12) return 0xb06a4c;
            return earth(u, v);
        });
        // The subway runs in a notch along the street side, with the road as its roof.
        box(0, 86, -27, S, 10, 5, (x, y) => y > 2 && y < 8 && (y | 0) % 4 === 3 ? 0xa7aebd : (x | 0) % 4 < 2 ? 0x4a4350 : 0x3a3542, earth);
        box(0, 86, -4, S, 10, 4, 0, (u, v) => v >= 2 ? 0xdfe8f6 : v === 1 ? 0x6d7489 : 0x4a5066);
        leftFace(86, 0, S, -22, -4, (u, v) => {
            const m = u % 48;
            if (m >= 11 && m < 35 && v >= 1 && v < 8) return ink('34 ST', m - 14, v - 2) ? 0xfff7e2 : (m === 11 || m === 34 || v === 1 || v === 7) ? 0xd7a33c : 0x2f6b4f;
            if (v === 0) return u % 4 < 2 ? 0xb8322c : 0x2f6b4f;
            return (v % 3 === 0 || (u + (v / 3 | 0) * 2) % 4 === 0) ? 0xb9b6b4 : 0xd9d4cc;
        });
        for (const x of [2, 47, 92]) box(x, 94, -22, 2, 2, 18, 0, (u, v) => v % 4 === 3 ? 0x6f86a0 : 0x4e6a86);

        // Sidewalk and plaza under snow, with paths trodden through it.
        topFace(0, 0, S, 0, 80, (x, y) => {
            if (y >= 78.5) return 0xb9c4d8;
            const path = Math.abs(y - 72 - Math.sin(x / 9) * 1.2) < 2.6 && x > 6 || (x > 31 && x < 37 && y > 34);
            if (path) return hash(x | 0, y | 0, 7) < .3 ? 0xc3cfe3 : 0xd3deef;
            return snow(1)(x, y);
        });
        // 34th Street
        topFace(0, 0, S, 80, S, (x, y) => {
            if (y < 1 || y > 15) return hash(x / 4 | 0, y > 9 ? 1 : 0, 8) < .6 ? 0xdbe5f4 : 0xaab6cc;
            if (x > 38 && x < 48) return (y | 0) % 4 < 2 ? 0xe4e8f0 : 0x5c647c;
            if (y >= 7.5 && y < 8.6 && (x | 0) % 9 < 5) return 0xe3b04b;
            const tread = [3, 6, 11, 14].some(t => y >= t - 1 && y < t);
            return hash(x / 5 | 0, y / 2 | 0, 9) < (tread ? 0 : .16) ? 0x8c97b1 : tread ? 0x4d546c : 0x596079;
        });
    }

    function empireState() {
        const stone = (w, seed, odds) => (u, v) => {
            const edge = u < 2 || u >= w - 2, bay = (u - 2) % 3;
            if (edge || bay === 2) return hash(u, v >> 2, seed) < .2 ? 0xc3b5aa : 0xd2c5b6;
            return v % 4 < 2 ? pane(u, v >> 2, seed, odds) : 0x9c93a0;
        };
        const tier = (i, z, h, odds, seed) => {
            const w = 30 - i * 2;
            box(4 + i, 4 + i, z, w, w, h, snow(seed), lip(stone(w, seed, odds), h, seed), lip(stone(w, seed + 3, odds), h, seed + 1));
        };
        tier(0, 0, 20, .6, 11); tier(3, 20, 20, .5, 15); tier(5, 40, 12, .45, 19); tier(6, 52, 46, .42, 23);
        // Floodlit crown
        const flood = (u, v) => (u % 3 === 1 ? 0xbfc4b8 : 0xffffff) | CROWN;
        box(12, 12, 98, 14, 14, 7, snow(27), lip(flood, 7, 27));
        box(14, 14, 105, 10, 10, 6, snow(28), lip(flood, 6, 28));
        box(16, 16, 111, 6, 6, 5, snow(29), flood);
        box(17, 17, 116, 4, 4, 8, 0xe9f0fb, (u) => (u === 1 || u === 2 ? 0xffffff : 0xb9c0c8) | CROWN);
        box(18, 18, 124, 2, 2, 4, 0xe9f0fb, 0xaab2c4);
        box(19, 19, 128, 1, 1, 12, 0x9aa3b5, 0x9aa3b5);
        put(OX, OY + 19 - 141, 19, 19, 141, TOP, 0xff5148 | TWINKLE);
        // Entrance
        rightFace(35, 15, 24, 0, 10, (u, v) => v === 9 || u === 0 || u === 8 ? 0xd7a33c : v < 8 ? (u % 3 === 1 ? 0xffd27a : 0xffe3a0) | WINDOW : 0x8a6f4d);
    }

    function deli() {
        const X = 4, Y = 42, w = 26, d = 32, h = 48;
        const wall = (len, seed, sign) => (u, v) => {
            if (v < 13) { // shopfront
                if (v === 12 || u === 0 || u === len - 1) return 0x24483c;
                if (v < 2) return 0x1d3a31;
                if (u % 8 === 0) return 0x2f5c4c;
                if (v === 2 || v === 3) return pick([0xe0574f, 0xf0a13a, 0x7fbf5a, 0xf5d667], hash(u, v, seed)) | WINDOW; // fruit crates
                return (v % 3 === 0 && hash(u, v, seed) < .5 ? 0xd98a48 : 0xffdc93) | WINDOW;
            }
            if (v >= h - 5) return v === h - 4 ? 0x8d5a52 : 0x6b3f40;           // cornice
            const f = (v - 15) % 10, c = (u - 3) % 7;
            if (u >= 3 && u < len - 2 && f >= 0 && f < 7 && c >= 0 && c < 4 && v < h - 5) {
                if (f === 0) return 0xe9f0fb;                                   // snowy sill
                if (f === 6) return 0xb89a8c;
                if (f === 3) return 0x3b3140;
                return pane((u - 3) / 7 | 0, (v - 15) / 10 | 0, seed, .62);
            }
            const mortar = v % 3 === 0 || (u + (v / 3 | 0) % 2 * 2) % 4 === 0;
            return mortar ? 0x8a4a45 : hash(u >> 2, v / 3 | 0, seed) < .25 ? 0x9c514a : 0xa85a50;
        };
        box(X, Y, 0, w, d, h, snow(31), lip(wall(w, 33), h, 33), lip(wall(d, 35), h, 34));
        // Parapet
        box(X, Y, h, w, 1, 3, 0xf4f8ff, 0x7d4846); box(X, Y, h, 1, d, 3, 0xf4f8ff, 0x7d4846);

        // Candy-stripe awning with the sign above it
        for (let i = 0; i < 3; i++) box(X + 1, Y + d + i * 2, 12 - i, w - 2, 2, 1, x => (x / 3 | 0) % 2 ? 0xf6f1e6 : 0xc93a35, u => (u / 3 | 0) % 2 ? 0xf6f1e6 : 0xc93a35);
        leftFace(Y + d + 1, X + 4, X + 22, 14, 23, (u, v) => ink('DELI', u - 3, v - 2) ? 0xff6a5c | LAMP : (v === 0 || v === 8 || u === 0 || u === 17) ? 0xd7a33c : 0x1c2a33);

        // Fire escape, wrapped in lights
        const F = X + w;
        for (const z of [24, 34]) {
            box(F, 50, z, 4, 16, 1, 0x4a4f63, 0x2b2f40);
            const rail = (u, v) => v === 3 ? (u % 3 === 0 ? bulb(u / 3 + z) : 0x2b2f40) : u % 2 ? -1 : 0x2b2f40;
            rightFace(F + 4, 50, 66, z + 1, z + 5, rail); leftFace(66, F, F + 4, z + 1, z + 5, rail);
        }
        for (const [z, dir] of [[14, 1], [25, -1]]) rightFace(F + 3, 52, 64, z, z + 10, (u, v) => {
            const e = v - (dir > 0 ? u : 11 - u) * .85; return e >= 0 && e < 2 ? (e < 1 ? 0x2b2f40 : 0xdfe8f6) : -1;
        });

        // Water tower
        for (const [a, b] of [[11, 50], [17, 50], [11, 56], [17, 56]]) box(a, b, h, 1, 1, 7, 0x3a3340, 0x3a3340);
        const plank = (dx, v) => v === 2 || v === 8 ? 0x4b3b40 : (dx + 20) % 3 === 0 ? 0x7d5a4c : 0x9a7058;
        revolve(14.5, 53.5, h + 7, 11, 7, plank);
        revolve(14.5, 53.5, h + 18, 6, v => 7.9 - v * 1.35, (dx, v) => v < .5 ? 0xb9c8df : 0xeef4fd);
        // Chimney
        box(21, 45, h, 4, 4, 9, 0x2b2530, lip((u, v) => v % 3 === 0 ? 0x7d4846 : 0x97544c, 9, 3));
    }

    function brownstones() {
        const homes = [[42, 34, 0x9b6354, 0x83503f], [57, 39, 0xb9836a, 0x9a6a55], [72, 32, 0x7c5a62, 0x67474f]];
        homes.forEach(([x, h, body, trim], n) => {
            const w = 15, front = 20;
            const wall = (u, v) => {
                if (v >= h - 4) return v === h - 4 ? trim : u % 3 === 0 ? trim : body;
                if (u === 0 || u === w - 1) return trim;
                const f = (v - 4) % 10, c = (u - 2) % 4, k = (u - 2) / 4 | 0;
                if (v < 14 && k === 0) return -2;
                if (v > 3 && c < 3 && f < 7) {
                    if (f === 0) return 0xe9f0fb; if (f === 6) return trim;
                    // A candle or a little tree in some of the windows
                    if (f < 3 && c === 1 && hash(k, v / 10 | 0, n) < .35) return 0x3f9a68 | WINDOW;
                    return pane(k, (v - 4) / 10 | 0, 50 + n, .66);
                }
                return v % 5 === 0 ? trim : body;
            };
            const door = (u, v) => { // door with a wreath, up the stoop
                if (v < 4) return trim;
                if (u === 1 || u === 5 || v >= 12) return 0xe3d5c4;
                const r = Math.hypot(u - 3, v - 9);
                return r > .5 && r < 1.6 ? (v === 8 && u === 3 ? 0xe0574f : 0x3f9a68) : [0x2f5c7a, 0xb8322c, 0x2f6b4f][n];
            };
            const tex = (u, v) => { const c = wall(u, v); return c === -2 ? door(u, v) : c; };
            box(x, 2, 0, w, front - 2, h, snow(60 + n), lip(tex, h, 61 + n), lip((u, v) => v % 5 === 0 ? trim : body, h, 62 + n));
            box(x + 4, 6, h, 3, 3, 5, 0xf4f8ff, lip(() => trim, 5, 70 + n));
            for (let i = 0; i < 4; i++) box(x + 1, front, 0, 5, 8 - i * 2, i + 1, 0xe9f0fb, trim);
            // Lights along the cornice
            leftFace(front + 1, x, x + w, h - 6, h - 3, (u, v) => v === [2, 1, 0, 1][u % 4] ? (u % 2 ? 0x2b3a33 : bulb(u / 2 + n)) : -1);
        });
    }

    function tree() {
        const cx = 41, cy = 37, h = 42;
        box(cx - 1, cy - 1, 0, 3, 3, 3, 0x5a4034, 0x5a4034);
        revolve(cx, cy, 3, h, v => {
            const t = v / h, tier = (v % 8.5) / 8.5;
            return Math.max(.6, 15.5 * (1 - t) + 2.5 * (1 - tier) * (1 - t * .7) - 1);
        }, (dx, v, R) => {
            const tier = v % 8.5, k = hash(dx, v | 0, 71);
            // Garlands of lights wind round the tree
            const g = (v + dx * .35 + Math.sqrt(Math.max(0, R * R - dx * dx)) * .3) % 7;
            if (v % 1 === 0 && g < 1.1 && (dx + 40) % 2 === 0 && v < h - 3) return bulb((dx + v) * 3 + (k * 5 | 0));
            if (tier < 1 && k < .6) return 0x1f4a3a;
            if (tier > 6.5 && k < .4 || dx > 0 && k < .06) return 0xdfeaf6;
            dx += (k - .5) * 5; // ragged edges between the lit and shaded branches
            return dx > R * .3 ? (k < .5 ? 0x3f8a5f : 0x4a9a69) : dx < -R * .4 ? 0x225243 : (k < .5 ? 0x2f7050 : 0x377d58);
        });
        // Star
        const s = ['...o...', '...o...', '..oWo..', 'ooWWWoo', '..oWo..', '..o.o..'];
        sprite(cx + 1, cy + 1, h + 2, s, { o: 0xffcf4d | LAMP, W: 0xfff6d2 | LAMP });
        // Presents
        for (const [x, y, a, c, r] of [[47, 32, 4, 0xb8322c, 0xffe3a0], [50, 36, 3, 0x3b6ea5, 0xf4f8ff], [37, 47, 4, 0xd7a33c, 0xb8322c], [42, 48, 3, 0xf0ebe0, 0x2f6b4f]])
            box(x, y, 0, a, a, a - 1, (u, v) => (u | 0) === 1 || (v | 0) === 1 ? r : c, u => u === 1 ? r : c);
    }

    const RINK = { x: 53, y: 33, w: 36, d: 32 };
    function rink() {
        const { x, y, w, d } = RINK;
        topFace(.1, x, x + w, y, y + d, (u, v) => {
            const e = Math.hypot((u - w / 2) / (w / 2 - 4), (v - d / 2) / (d / 2 - 4));
            if (Math.abs(e - .8) < .025 || Math.abs(e - .52) < .03) return 0xe6f5fc; // skate marks
            return hash((u - v) / 4 | 0, (u + v) / 9 | 0, 81) < .22 ? 0xb9dff0 : 0xa3d0e8;
        });
        const wall = (u, v) => v === 3 ? 0xf4f8ff : v === 2 ? 0xc93a35 : u % 5 === 0 ? 0xc2ccde : 0xe3e9f3;
        box(x - 1, y - 1, 0, w + 2, 1, 4, 0xf4f8ff, wall); box(x - 1, y - 1, 0, 1, d + 2, 4, 0xf4f8ff, wall);
        box(x - 1, y + d, 0, w + 2, 1, 4, 0xf4f8ff, wall); box(x + w, y - 1, 0, 1, d + 2, 4, 0xf4f8ff, wall);
    }

    const LAMPS = [[38, 77], [92, 72], [92, 27]];
    function street() {
        for (const [x, y] of LAMPS) {
            box(x - 1, y - 1, 0, 3, 3, 2, 0x39415a, 0x2b3148);
            box(x, y, 2, 1, 1, 11, 0x39415a, 0x2b3148);
            sprite(x + .5, y + .5, 12, ['.sss.', 'sssss', '.kYk.', '.YWY.', '.YWY.', '.kYk.', '..k..'], { s: 0xf4f8ff, k: 0x2b3148, Y: 0xffc65c | LAMP, W: 0xfff3c8 | LAMP });
            sprite(x + 1.2, y + 1.2, 6, ['.g.', 'g.g', 'grg', '.r.'], { g: 0x3f9a68, r: 0xe0574f });
        }
        // Subway entrance: green rails, globes, stairs going down
        topFace(.2, 62, 75, 69, 76, (x, y) => x < 1 || y < 1 ? 0x8b92a4 : (x | 0) % 3 === 0 ? 0x6d7488 : (x | 0) > 8 ? 0x4b5165 : 0x2a2e3f);
        const rail = (u, v) => v === 4 ? 0x3d8a63 : u % 2 ? -1 : 0x2a6a4b;
        leftFace(69, 62, 75, 0, 5, rail); leftFace(76, 62, 75, 0, 5, rail); rightFace(62, 69, 76, 0, 5, rail);
        for (const y of [69, 76]) { box(75, y, 0, 1, 1, 7, 0x2a6a4b, 0x2a6a4b); sprite(75.5, y + .5, 7, ['.g.', 'gWg', '.g.'], { g: 0x58d68d | LAMP, W: 0xd8ffe6 | LAMP }); }
        // Steam stack in the road
        revolve(22, 88.5, 0, 13, 2, (dx, v) => (v / 3 | 0) % 2 ? 0xf6f1e6 : 0xf07f34);
        // Bench by the rink, and small pines
        box(43, 66, 0, 1, 2, 2, 0x39415a, 0x39415a); box(49, 66, 0, 1, 2, 2, 0x39415a, 0x39415a);
        box(43, 66, 2, 7, 2, 1, 0x9a6650, 0x7d4e3e); box(43, 66, 3, 7, 1, 3, 0xf4f8ff, (u, v) => v === 1 ? 0x7d4e3e : 0x9a6650);
        for (const [x, y, h] of [[91, 45, 13], [91, 57, 11], [36, 40, 0], [82, 74, 10]]) if (h)
            revolve(x, y, 1, h, v => (1 - v / h) * h * .42 + (1 - v % 4 / 4) * .8, (dx, v) => v % 4 > 2.6 ? 0xe9f0fb : dx > 0 ? 0x3f8a5f : 0x2a6148);
        // Paw prints leading to the cat
        for (let i = 0; i < 9; i++) {
            const x = 60 - i * 1.8, y = 77.2 + (i % 2) * .9 - i * .15;
            put(Math.round(x - y) + OX, Math.round((x + y) / 2) + OY - 1, x, y, .3, TOP, 0x8fa2c4);
        }
    }

    ground(); empireState(); deli(); brownstones(); tree(); rink(); street();

    // ---- Relighting --------------------------------------------------------
    const blinkers = [];
    for (let i = 0; i < N; i++) if (glow[i] === 3 || glow[i] === 4) blinkers.push(i);
    let shadowMap = null;
    function relight() {
        night = document.documentElement.dataset.theme === 'dark';
        if (!shadowMap) {
            shadowMap = new Uint8Array(N);
            for (let i = 0; i < N; i++) if (col[i] >= 0 && wz[i] >= 0) shadowMap[i] = inShade(wx[i], wy[i], wz[i]) ? 1 : 0;
        }
        for (let i = 0; i < N; i++) base[i] = col[i] < 0 ? 0 : shade(col[i], glow[i], face[i], wx[i], wy[i], wz[i], i, shadowMap[i]);
    }

    // ---- Moving things -----------------------------------------------------
    const FLOOD = [[255, 92, 80], [96, 220, 140], [255, 214, 130]];
    function blink(t) {
        const step = t / 5, k = Math.floor(step) % 3, f = Math.min(1, (step % 1) * 5);
        const a = FLOOD[(k + 2) % 3], b = FLOOD[k];
        for (const i of blinkers) {
            const c = col[i];
            if (glow[i] === 4) { // the crown changes colour, brightest at the foot of each tier
                const m = (c & 255) / 255 * (night ? 1 : .55) * (face[i] === LEFT ? .82 : 1), day = night ? 0 : 92;
                px[i] = pack((a[0] + (b[0] - a[0]) * f) * m + day, (a[1] + (b[1] - a[1]) * f) * m + day, (a[2] + (b[2] - a[2]) * f) * m + day);
            } else if (Math.sin(t * 2.2 + hash(i, 3) * 6.28) < -.45) {
                px[i] = pack((c >> 16 & 255) * .45, (c >> 8 & 255) * .45, (c & 255) * .45);
            }
        }
    }

    function headlights(x, y, dir) { // warm patch on the road ahead
        for (let a = 1; a < 13; a++) for (let b = -2 - a / 5; b < 3 + a / 5; b += .5) {
            const X = x + a * dir, Y = y + b;
            if (X < 0 || X >= S || Y >= S) continue;
            const i = (Math.floor((X + Y) / 2) + OY) * W + Math.floor(X - Y) + OX;
            if (face[i] !== TOP || wz[i] > .5 || zbuf[i] > X + Y + 3 || touched[i] === stamp) continue;
            if (BAYER[((i / W | 0) & 3) * 4 + (i % W & 3)] < a / 14) continue;
            touched[i] = stamp;
            const c = px[i], k = night ? 1 : .35;
            px[i] = pack((c & 255) + 85 * k, (c >> 8 & 255) + 62 * k, (c >> 16 & 255) + 18 * k);
        }
    }
    const touched = new Uint32Array(N); let stamp = 0;

    function cab(x) {
        x = Math.round(x);
        if (x > S + 14 || x < -17) return;
        const Y = 0xf5bd2f, y = 90, glass = 0x33405c;
        headlights(x + 16, y + 2.5, 1);
        for (const a of [2, 11]) box(x + a, y, 0, 3, 5, 2, 0x1d2130, 0x1d2130);
        box(x, y, 1, 16, 5, 3, Y, (u, v) => u === 15 && v === 1 ? 0xfff3c8 | LAMP : u === 0 && v === 1 ? 0xff5148 | LAMP : v === 1 && u > 3 && u < 12 ? (u % 2 ? 0x2a2a30 : Y) : Y,
            (u, v) => v === 1 && (u === 0 || u === 4) ? 0xfff3c8 | LAMP : v === 0 ? 0x4a4f63 : Y);
        box(x + 3, y, 4, 9, 5, 3, Y, (u, v) => v === 2 || u === 4 || u === 0 ? Y : glass, (u, v) => v === 2 ? Y : glass);
        // Bringing the tree home
        box(x + 1, y + 1, 7, 13, 3, 2, (u, v) => hash(u | 0, v | 0, 91) < .25 ? 0xe9f0fb : 0x377d58, (u, v) => u === 4 || u === 9 ? 0xd9b48a : hash(u, v, 92) < .4 ? 0x225243 : 0x2f7050);
    }
    function bus(x) {
        x = Math.round(x);
        if (x > S || x < -28) return;
        const y = 81;
        headlights(x - 1, y + 3, -1);
        for (const a of [4, 19]) box(x + a, y, 0, 4, 6, 2, 0x1d2130, 0x1d2130);
        box(x, y, 1, 26, 6, 10, snow(95), (u, v) => {
            if (v === 9) return 0xe9f0fb;
            if (v >= 4 && v < 8) return u % 5 === 4 || u === 0 ? 0x3a4560 : 0xffdc93 | WINDOW;
            if (v === 2) return 0xf0b73a;
            return v < 3 ? 0x2c5aa0 : 0xe6ebf3;
        }, (u, v) => v >= 4 && v < 8 && u > 0 && u < 5 ? 0x3a4560 : v === 1 && (u === 0 || u === 5) ? 0xff5148 | LAMP : v < 3 ? 0x2c5aa0 : 0xe6ebf3);
    }

    // The train pulls in, waits with its doors at the platform, and pulls out.
    const TRAIN = 92, CYCLE = 17;
    function train(t) {
        const p = t % CYCLE, stop = 2;
        let x;
        if (p < 3) x = stop - (S + 4) * Math.pow(1 - p / 3, 2);
        else if (p < 7) x = stop;
        else if (p < 10.5) x = stop + (S + 2) * Math.pow((p - 7) / 3.5, 2);
        else return p;
        x = Math.round(x);
        const doors = p > 3.4 && p < 6.6;
        for (let n = 0; n < 2; n++) box(x + n * 47, 88, -21, 45, 5, 11, 0x7c869b, (u, v) => {
            if (v < 1) return 0x23263a;
            if (v === 10) return 0x99a3b6;
            const m = u % 15;
            if (m >= 5 && m < 10 && v < 9) return doors ? (m === 5 || m === 9 ? 0x6d7689 : 0xffe9b8 | LAMP) : m === 7 ? 0x6d7689 : v > 4 ? 0xffdc93 | LAMP : 0xaab4c6;
            if (v > 4 && v < 8 && m !== 4 && m !== 10) return hash(u >> 1, n, 97) < .25 && v < 7 ? 0x5b4a55 : 0xffdc93 | LAMP;
            if (v === 3) return 0xf07f34;
            return v % 2 ? 0xc4ccd9 : 0xb2bccc;
        }, (u, v) => v < 1 ? 0x23263a : v > 4 && v < 9 && u > 0 && u < 4 ? 0x33405c : v === 2 && (u === 0 || u === 4) ? 0xfff3c8 | LAMP : 0xb2bccc);
        return p;
    }
    function rat(p) { // comes out for a slice once the train has gone
        if (p < 11) return;
        const x = 88 - (p - 11) * 17;
        if (x < 3) return;
        sprite(Math.round(x), 92, -22 + (Math.floor(p * 6) % 2 ? 0 : .5), ['yy.....', 'ryy.gg.', '.ygggggt'.slice(0, 7), '...g.g.'], { y: 0xffcf4d, r: 0xe0574f, g: 0x8d8593, t: 0xd99a9a });
    }

    const SKATERS = [[.80, .55, 0, 0xe0574f, 0x2f3b5c], [.80, .55, 2.2, 0x58d68d, 0x3a3340], [.52, -.7, 1, 0xf0c35a, 0x2f3b5c], [.52, -.7, 3.7, 0x6fb7ff, 0x3a3340], [.8, .55, 4.3, 0xf4f8ff, 0x7c3b4a], [.15, 1.6, 0, 0xb8322c, 0xb8322c]];
    function skaters(t) {
        SKATERS.forEach(([r, w, a, coat, legs], n) => {
            const q = a + t * w, x = RINK.x + RINK.w / 2 + Math.cos(q) * r * (RINK.w / 2 - 4), y = RINK.y + RINK.d / 2 + Math.sin(q) * r * (RINK.d / 2 - 4);
            const glide = Math.floor(t * 2.5 + n) % 2, right = -Math.sin(q) * w - Math.cos(q) * w > 0;
            const hat = n === 5 ? ['.rrw', '.www'] : ['.hh.'];
            sprite(x, y, .5, hat.concat(['.ff.', 'cccc', glide ? 'ccc.' : '.ccc', '.cc.', glide ? 'l..l' : '.ll.']),
                { h: [0x3b6ea5, 0xb8322c, 0x2f6b4f, 0xd7a33c, 0xb8322c][n], r: 0xe0574f, w: 0xffffff, f: 0xf0c4a0, c: coat, l: legs }, !right);
        });
    }
    function cat(t) {
        const up = t % 3 < .5, blinkEye = t % 4.3 < .2;
        sprite(43, 76.5, 0, [
            '......o.o.', '......ooo.', blinkEye ? '......ooo.' : '......kok.', up ? 'o.....oww.' : '......oww.', up ? 'o...ooow..' : 'o...ooow..', 'oo.odoow..', '.oodoooww.', '..ooooww..'
        ], { o: 0xe08a3c, d: 0xb5652a, w: 0xfff4e2, k: 0x2a2320 });
    }
    function puffs(t, x, y, z, n, rise, spread) {
        for (let i = 0; i < n; i++) {
            const a = (t * .28 + i / n) % 1, r = 1 + a * spread;
            const cx = x - y + Math.sin(a * 5 + i) * 1.5 - a * 7, cy = (x + y) / 2 - z - a * rise;
            for (let v = -Math.ceil(r); v <= r; v++) for (let u = -Math.ceil(r); u <= r; u++) {
                if (u * u + v * v > r * r) continue;
                const X = Math.round(cx + u) + OX, Yp = Math.round(cy + v) + OY;
                if (X < 0 || X >= W || Yp < 0 || Yp >= H) continue;
                const j = Yp * W + X;
                if (BAYER[(Yp & 3) * 4 + (X & 3)] < (a - .35) * 1.5 || zbuf[j] > x + y + z + a * rise + 1) continue;
                px[j] = night ? pack(134, 142, 178) : pack(205, 214, 231);
            }
        }
    }
    const flakes = Array.from({ length: 85 }, (_, i) => ({ x: hash(i, 1) * S, y: hash(i, 2) * S, z: hash(i, 3), v: 7 + hash(i, 4) * 8, s: hash(i, 5) * 6 }));
    function snowfall(t) {
        for (const f of flakes) {
            const top = 118, z = top - (f.z * top + t * f.v) % top;
            const x = f.x + Math.sin(t * .8 + f.s) * 2.5, y = f.y + Math.cos(t * .6 + f.s) * 2;
            const X = Math.round(x - y) + OX, Y = Math.round((x + y) / 2 - z) + OY;
            if (X < 0 || Y < 0 || X >= W || Y >= H) continue;
            const i = Y * W + X;
            if (zbuf[i] > x + y + z) continue;
            px[i] = night ? pack(236, 242, 255) : base[i] ? pack(255, 255, 255) : pack(158, 178, 202);
        }
    }

    function draw(t) {
        px.set(base); zbuf.set(depth); stamp++;
        blink(t);
        live = true;
        const p = train(t); if (p !== undefined) rat(p);
        bus(S + 4 - (t % 26 - 9) * 13);
        cab((t % 15) * 14 - 22);
        skaters(t); cat(t);
        live = false;
        puffs(t, 22, 88.5, 13, 6, 26, 4);
        puffs(t * .8, 23, 47, 57, 5, 20, 2.5);
        snowfall(t);
        ctx.putImageData(out, 0, 0);
    }

    // ---- Page wiring -------------------------------------------------------
    // Size the art so every art pixel covers a whole number of screen pixels.
    const wide = matchMedia('(min-width: 1080px) and (min-height: 560px)');
    function fit() {
        const dpr = window.devicePixelRatio || 1;
        const room = wide.matches ? (2) : Math.min(2, canvas.parentElement.clientWidth / W);
        const scale = Math.max(1, Math.floor(room * dpr + .01)) / dpr;
        canvas.style.width = W * scale + 'px'; canvas.style.height = H * scale + 'px';
    }

    const still = matchMedia('(prefers-reduced-motion: reduce)');
    const debug = new URLSearchParams(location.search).get('scene'); // ?scene=5 freezes the scene at 5 seconds
    let seen = true, last = 0, running = false;
    const START = 4; // open with the train at the platform and the cab in view
    let clock = START;
    function loop(now) {
        if (!seen || still.matches || debug !== null) { running = false; return; }
        requestAnimationFrame(loop);
        const dt = now - last;
        if (dt < 48) return; // about 20 frames a second is plenty for pixel art
        last = now; clock += Math.min(dt, 100) / 1000;
        draw(clock);
    }
    function start() { if (!running) { running = true; requestAnimationFrame(loop); } }

    relight(); fit();
    if (debug !== null) clock = +debug || START;
    draw(clock);
    start();
    addEventListener('resize', fit);
    still.addEventListener('change', start);
    new IntersectionObserver(e => { seen = e[e.length - 1].isIntersecting; if (seen) start(); }).observe(canvas);
    new MutationObserver(() => { relight(); draw(clock); }).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
})();
