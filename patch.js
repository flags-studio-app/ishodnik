/* Готовит MP4/MOV к загрузке в TikTok прямо на устройстве. Повторяет способ 1 из tiktok.py байт в байт.
   Картинка не читается и не меняется: в память попадает только оглавление (moov), остальное берётся кусками из исходного файла.
   Сам приём придумали не мы: https://github.com/buwryme/tiktok-lossless-upload (MIT). */
(function (root) {
  "use strict";
  const NEST = new Set(["moov", "trak", "mdia", "minf", "stbl"]);
  const EMPTY = Uint8Array.from("a0a000400128006400000350000038".match(/../g), h => parseInt(h, 16));
  const TAIL = 4;

  class Problem extends Error {}
  const view = u => new DataView(u.buffer, u.byteOffset, u.byteLength);
  const u32 = (u, p) => view(u).getUint32(p);
  const u64 = (u, p) => u32(u, p) * 4294967296 + u32(u, p + 4);
  const name = (u, p) => String.fromCharCode(u[p], u[p + 1], u[p + 2], u[p + 3]);
  const read = async (f, a, b) => new Uint8Array(await f.slice(a, b).arrayBuffer());

  function join(parts) {
    const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
    let at = 0;
    for (const p of parts) { out.set(p, at); at += p.length; }
    return out;
  }
  function box(type, body) {
    const h = new Uint8Array(8);
    view(h).setUint32(0, body.length + 8);
    for (let i = 0; i < 4; i++) h[4 + i] = type.charCodeAt(i);
    return join([h, body]);
  }
  function ints(list) {
    const out = new Uint8Array(list.length * 4), v = view(out);
    list.forEach((x, i) => v.setUint32(i * 4, x));
    return out;
  }

  function* boxes(u, a, b) {
    while (a + 8 <= b) {
      let size = u32(u, a), head = 8;
      if (size === 1 && a + 16 <= b) { size = u64(u, a + 8); head = 16; } else if (size === 0) size = b - a;
      if (size < head || a + size > b) throw new Problem("Файл повреждён или скачан не до конца.");
      yield { type: name(u, a + 4), at: a, body: a + head, end: a + size };
      a += size;
    }
  }
  function find(u, a, b, ...path) {
    const found = [];
    for (const x of boxes(u, a, b)) if (x.type === path[0]) {
      if (path.length === 1) found.push(x); else found.push(...find(u, x.body, x.end, ...path.slice(1)));
    }
    return found;
  }

  async function top(file) {
    const list = [];
    let at = 0;
    while (at + 8 <= file.size) {
      const h = await read(file, at, at + 16);
      let size = u32(h, 0), open = false;
      if (size === 1 && h.length === 16) size = u64(h, 8); else if (size === 0) { size = file.size - at; open = true; }
      const type = name(h, 4);
      if (!list.length && !/^(ftyp|moov|mdat|free|skip|wide)$/.test(type)) throw new Problem("Нужен файл MP4 или MOV.");
      if (size < 8 || at + size > file.size) throw new Problem("Файл повреждён или скачан не до конца.");
      list.push({ type, at, end: at + size, open });
      if (list.length > 5000) throw new Problem("Пересохрани видео в любом редакторе и выбери его снова.");
      at += size;
    }
    return list;
  }

  /* Дорожка: вид, кодек и место таблиц внутри moov */
  function track(m, t) {
    const mdia = find(m, t.body, t.end, "mdia")[0], stbl = find(m, t.body, t.end, "mdia", "minf", "stbl")[0];
    if (!mdia || !stbl) return null;
    const one = type => find(m, stbl.body, stbl.end, type)[0];
    const hdlr = find(m, mdia.body, mdia.end, "hdlr")[0], mdhd = find(m, mdia.body, mdia.end, "mdhd")[0], stsd = one("stsd");
    if (!hdlr || !mdhd || !stsd) return null;
    const v1 = m[mdhd.body] === 1;
    return { trak: t, stbl, stsd, one, kind: name(m, hdlr.body + 8), codec: u32(m, stsd.body + 4) ? name(m, stsd.body + 12) : "",
      seconds: (v1 ? u64(m, mdhd.body + 24) : u32(m, mdhd.body + 16)) / u32(m, mdhd.body + (v1 ? 20 : 12)) };
  }

  /* Под именем mp4a бывает и MP3: вид звука записан внутри esds. Если его не нашли, считаем, что это AAC */
  function isAac(m, t) {
    let p = t.stsd.body;
    while (p + 4 <= t.stsd.end && name(m, p) !== "esds") p++;
    p += 8;
    const enter = tag => { if (m[p++] !== tag) return false; while (m[p++] & 128); return true; };
    if (p >= t.stsd.end || !enter(3)) return true;
    const flags = m[p + 2];
    p += 3 + (flags & 128 ? 2 : 0) + (flags & 64 ? 1 + m[p + 3 + (flags & 128 ? 2 : 0)] : 0) + (flags & 32 ? 2 : 0);
    return !enter(4) || [0x40, 0x66, 0x67, 0x68].includes(m[p]);
  }

  /* Все кусочки звука: размер, адрес, номер блока */
  function samples(m, t) {
    const z = t.one("stsz"), c = t.one("stsc"), o = t.one("stco"), w = t.one("co64");
    if (!z || !c || !(o || w)) throw new Problem("Пересохрани видео в любом редакторе и выбери его снова.");
    const same = u32(m, z.body + 4), count = u32(m, z.body + 8);
    const chunks = u32(m, (o || w).body + 4), runs = u32(m, c.body + 4);
    const offsets = [], per = [], list = [];
    let r = 0;
    for (let k = 0; k < chunks; k++) {
      let at = o ? u32(m, o.body + 8 + 4 * k) : u64(m, w.body + 8 + 8 * k);
      while (r + 1 < runs && u32(m, c.body + 8 + 12 * (r + 1)) <= k + 1) r++;
      const n = u32(m, c.body + 12 + 12 * r);
      offsets.push(at); per.push([n, u32(m, c.body + 16 + 12 * r)]);
      for (let i = 0; i < n && list.length < count; i++) {
        const size = same || u32(m, z.body + 12 + 4 * list.length);
        list.push({ at, size }); at += size;
      }
    }
    if (list.length !== count || per.reduce((n, p) => n + p[0], 0) !== count) throw new Problem("Пересохрани видео в любом редакторе и выбери его снова.");
    return { list, offsets, per, wide: !!w };
  }

  function facts(file, m, tracks) {
    const v = tracks.find(t => t.kind === "vide"), out = { size: file.size };
    if (!v) return out;
    const entry = v.stsd.body + 8, tkhd = find(m, v.trak.body, v.trak.end, "tkhd")[0];
    out.width = view(m).getUint16(entry + 32); out.height = view(m).getUint16(entry + 34);
    if (tkhd && u32(m, tkhd.body + (m[tkhd.body] === 1 ? 52 : 40)) === 0) [out.width, out.height] = [out.height, out.width];
    const z = v.one("stsz") || v.one("stz2");
    out.seconds = v.seconds; out.codec = v.codec;
    out.fps = z && v.seconds ? u32(m, z.body + 8) / v.seconds : 0;
    out.mbps = v.seconds ? file.size * 8 / v.seconds / 1e6 : 0;
    return out;
  }

  /* Возвращает { blob, info, already }. blob собран из кусков исходного файла, целиком в память он не читается. */
  async function patch(file) {
    const list = await top(file);
    if (list.some(b => b.type === "moof")) throw new Problem("Пересохрани видео в любом редакторе и выбери его снова.");
    const moov = list.find(b => b.type === "moov"), mdat = list.find(b => b.type === "mdat");
    if (!moov || !mdat) throw new Problem("Файл записан не до конца.");
    if (moov.end - moov.at > 1 << 26) throw new Problem("Оно слишком длинное.");
    const raw = await read(file, moov.at, moov.end), root = [...boxes(raw, 0, raw.length)][0], m = raw;
    const tracks = find(m, root.body, root.end, "trak").map(t => track(m, t)).filter(Boolean);
    const info = facts(file, m, tracks);
    if (!info.width) throw new Problem("В файле нет видео.");
    const sound = tracks.filter(t => t.kind === "soun" && t.codec === "mp4a" && isAac(m, t));
    if (!sound.length) throw new Problem("В нём нет подходящего звука. Добавь музыку в любом редакторе и выбери видео снова.");
    if (sound.length > 1) throw new Problem("В нём две звуковые дорожки. Пересохрани видео в любом редакторе и выбери его снова.");
    const a = sound[0], s = samples(m, a), tail = s.list.slice(-TAIL);
    if (tail.length < TAIL) throw new Problem("Звук слишком короткий.");
    for (const x of tail) if (x.at + x.size > file.size) throw new Problem("Файл повреждён или скачан не до конца.");
    const ends = await Promise.all(tail.map(x => read(file, x.at, x.at + EMPTY.length)));
    if (ends.every((e, i) => tail[i].size >= EMPTY.length && EMPTY.every((b, k) => e[k] === b))) return { blob: file, info, already: true };

    /* Тихий конец: кусочки меньше пустышки, поэтому они выносятся в новый блок в конце файла */
    const small = tail.some(x => x.size < EMPTY.length);
    if (small && list[list.length - 1].open) throw new Problem("Пересохрани видео в любом редакторе и выбери его снова.");

    /* Новое оглавление встаёт в начало, на месте старого размера остаётся пустой блок free */
    const S = moov.end - moov.at, first = list[0].type === "ftyp" ? list[0].end : 0;
    const spot = moov.at < mdat.at ? moov.at : first;

    function build(L) {
      const move = o => o < spot ? o : o < moov.at ? o + L + S : o + L;
      const end = file.size + L + (small ? 8 : 0);
      const table = (list, wide) => {
        const out = new Uint8Array(8 + list.length * (wide ? 8 : 4)), v = view(out);
        v.setUint32(4, list.length);
        list.forEach((o, i) => {
          if (wide) { v.setUint32(8 + 8 * i, Math.floor(o / 4294967296)); v.setUint32(12 + 8 * i, o % 4294967296); return; }
          if (o > 4294967295) throw new Problem("Файл больше 4 ГБ.");
          v.setUint32(8 + 4 * i, o);
        });
        return out;
      };
      let fresh = null;
      if (small) {
        const per = s.per.map(p => [...p]), offs = s.offsets.map(move), kind = per[per.length - 1][1];
        for (let left = TAIL; left;) {
          const last = per[per.length - 1], n = Math.min(last[0], left);
          last[0] -= n; left -= n;
          if (!last[0]) { per.pop(); offs.pop(); }
        }
        per.push([TAIL, kind]); offs.push(end);
        const runs = [];
        per.forEach((p, i) => { const q = runs[runs.length - 1]; if (!q || q[1] !== p[0] || q[2] !== p[1]) runs.push([i + 1, ...p]); });
        const sizes = s.list.map(x => x.size).fill(EMPTY.length, -TAIL);
        fresh = { stsz: ints([0, 0, sizes.length, ...sizes]), stsc: ints([0, runs.length, ...runs.flat()]), [s.wide ? "co64" : "stco"]: table(offs, s.wide) };
      }
      const walk = (from, to, mine) => join([...boxes(m, from, to)].map(b => {
        if (NEST.has(b.type)) return box(b.type, walk(b.body, b.end, mine || b.at === a.stbl.at));
        if (mine && fresh && fresh[b.type]) return box(b.type, fresh[b.type]);
        if (b.type === "stco" || b.type === "co64") {
          const wide = b.type === "co64", n = u32(m, b.body + 4), offs = [];
          for (let i = 0; i < n; i++) offs.push(move(wide ? u64(m, b.body + 8 + 8 * i) : u32(m, b.body + 8 + 4 * i)));
          return box(b.type, table(offs, wide));
        }
        return box(b.type, m.subarray(b.body, b.end));
      }));
      return box("moov", walk(root.body, root.end, false));
    }

    const head = build(build(0).length), parts = [];
    /* Кусок исходного файла, где последние кусочки звука заменены пустышками */
    const copy = (from, to) => {
      if (!small) for (const x of [...tail].sort((p, q) => p.at - q.at)) {
        if (x.at < from || x.at >= to) continue;
        const e = new Uint8Array(x.size); e.set(EMPTY);
        parts.push(file.slice(from, x.at), e); from = x.at + x.size;
      }
      if (from < to) parts.push(file.slice(from, to));
    };
    copy(0, spot);
    parts.push(head, box("free", new Uint8Array(S - 8)));
    if (moov.at > spot) copy(spot, moov.at);
    copy(moov.end, file.size);
    if (small) parts.push(box("mdat", join(Array(TAIL).fill(EMPTY))));
    return { blob: new Blob(parts, { type: file.type || "video/mp4" }), info, already: false };
  }

  const api = { patch, Problem };
  if (typeof module !== "undefined" && module.exports) module.exports = api; else root.Patch = api;
})(typeof self !== "undefined" ? self : this);
