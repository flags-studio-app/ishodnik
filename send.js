/* Отдаёт готовый файл в загрузку Telegram через трубу на Cloudflare (relay/worker.js). Видео там не хранится. */
(function (root) {
  "use strict";
  const sleep = ms => new Promise(k => setTimeout(k, ms));
  const hex = b => Array.from(new Uint8Array(b), x => x.toString(16).padStart(2, "0")).join("");

  /* Одноразовая ссылка на скачивание и ключ, по которому страница кладёт в неё файл */
  async function ticket(base, file) {
    const key = hex(crypto.getRandomValues(new Uint8Array(24)).buffer);
    const id = hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key)));
    return { base, key, url: `${base}/f/${id}/${file.size}/${encodeURIComponent(file.name)}` };
  }

  /* say(доля, ждём) вызывается по ходу. Заканчивается, когда весь файл ушёл в загрузку.
     Части уходят по четыре сразу: по одной скорость упиралась в ожидание ответов. Труба сама ставит их по порядку.
     Часть сначала читается в память и только потом уходит в сеть: на Android отправка прямо из файла обрывалась с «Failed to fetch».
     Любая ошибка: всё останавливаем, спрашиваем у трубы, с какого места продолжать, и идём оттуда. У ошибки есть log: что и где не вышло. */
  async function send({ base, key }, file, say, alive = () => true, tries = 16) {
    const MIN = 1 << 17, MAX = 3 << 20, LANES = 4, log = [], doc = typeof document === "undefined" ? null : document;
    let step = MIN, fails = 0, idle = 0, late = 0, at = 0, stop, away = 0, back = false;
    const post = async (url, body, signal) => {
      const r = await fetch(url, { method: "POST", body, signal });
      if (!r.ok) throw Object.assign(new Error("сервер ответил " + r.status + " " + (await r.text().catch(() => "")).slice(0, 80)), { status: r.status });
      return r.json();
    };
    /* Отменённый запрос не всегда завершается сам, поэтому отмену ждём отдельно */
    const ask = async (s, at, body, wait) => {
      const c = stop; let halt, t;
      try {
        return await Promise.race([post(`${base}/p/${key}?s=${s}&at=${at}&w=${wait}`, body, c.signal), new Promise((_, no) => {
          halt = () => no(new Error(t ? "остановлено" : "нет ответа")); c.signal.addEventListener("abort", halt);
          t = setTimeout(() => { t = 0; c.abort(); }, body ? 40000 : 15000); if (c.signal.aborted) halt();
        })]);
      } finally { clearTimeout(t); c.signal.removeEventListener("abort", halt); }
    };
    const read = async (at, n) => {
      for (let i = 0; ; i++) try {
        const x = new Uint8Array(await file.slice(at, at + n).arrayBuffer());
        if (x.length !== n) throw new Error("прочитано " + x.length + " из " + n);
        return x;
      } catch (e) {
        log.push(`чтение ${at}+${n} ${e.name} ${e.message}`.slice(0, 120));
        if (i > 1) throw Object.assign(new Error("телефон перестал отдавать файл"), { fatal: true });
        await sleep(300);
      }
    };
    /* Отдаём файл с места from, пока всё принимается. true: труба отдала его до конца */
    const run = async (s, from) => {
      const c = stop; let next = from, end = false, again = false;
      const one = async () => {
        const a = next, n = Math.min(step, file.size - a); next = a + n;
        const part = await read(a, n), t = Date.now();
        let r;
        try { r = await ask(s, a, part, 0); }
        catch (e) { if (!c.signal.aborted) log.push(`отправка ${a}+${n} ${e.name} ${e.message} ${Date.now() - t} мс`); throw e; }
        if (r.done) { end = true; return c.abort(); }
        if (r.s !== s || r.at < a + n) { log.push(`часть ${a}+${n} не принята, теперь ${r.s}:${r.at}`); again = true; return c.abort(); }
        fails = 0; at = Math.max(at, r.at); say(at / file.size, false);
        /* Часть такая, чтобы уходила примерно за 6 секунд */
        step = Math.max(MIN, Math.min(MAX, Math.round(n * Math.min(2, Math.max(.4, 6000 / (Date.now() - t + 1))))));
      };
      const lane = async () => { while (!c.signal.aborted && next < file.size && alive()) await one(); };
      /* Первая часть идёт одна: загрузке нужно хоть что-то получить быстро */
      try { await one(); await Promise.all(Array.from({ length: LANES }, lane)); }
      catch (e) { if (e.fatal || !(end || again)) throw e; }
      finally { c.abort(); }
      return end;
    };
    /* Вернулись в окно: старые запросы могли зависнуть, начинаем сразу заново */
    const seen = () => { if (doc.hidden) away = Date.now(); else if (away && Date.now() - away > 2000) { back = true; stop.abort(); } };
    const rest = ms => new Promise(k => { const f = () => { if (ms && doc.hidden) return; doc.removeEventListener("visibilitychange", f); clearTimeout(t); k(); }, t = setTimeout(() => { ms = 0; f(); }, ms); doc.addEventListener("visibilitychange", f); });
    if (doc) doc.addEventListener("visibilitychange", seen);
    try {
      while (alive()) {
        stop = new AbortController();
        try {
          const r = await ask(0, 0, null, 1);
          if (r.s) { idle = 0; at = r.at; say(at / file.size, false); }
          else if (!r.done) {
            if (++idle >= tries) throw Object.assign(new Error("Telegram не скачивает файл"), { fatal: true });
            say(at / file.size, true); continue;
          }
          /* Всё отдано, телефон дочитывает последние байты */
          if (r.s && r.at >= file.size) { if (++late > 80) throw Object.assign(new Error("Telegram не дочитал файл"), { fatal: true }); await sleep(1500); continue; }
          if (!r.done && !await run(r.s, r.at)) continue;
          say(1, false);
          /* Если связь оборвалась на последних байтах, Android придёт за ними ещё раз */
          (async () => { for (let i = 0; i < 9 && alive(); i++) { await sleep(10000); stop = new AbortController(); if ((await ask(0, 0, null, 0)).s) return send({ base, key }, file, () => {}, alive, 1); } })().catch(() => {});
          return true;
        } catch (e) {
          if (e.fatal || (e.status >= 400 && e.status < 500 && e.status !== 408)) throw Object.assign(e, { log });
          step = Math.max(MIN, step >> 1);
          if (back) { back = false; log.push("вернулись в окно на " + at); continue; }
          if (doc && doc.hidden) { await rest(5000); continue; }
          if (!log.length) log.push(`${e.name} ${e.message}`);
          if (++fails > 15) throw Object.assign(new Error("связь с сервером обрывается"), { log });
          await sleep(Math.min(400 * fails, 4000));
        }
      }
      return false;
    } finally { if (doc) doc.removeEventListener("visibilitychange", seen); }
  }

  /* Пропускает ли сеть трубу: некоторые провайдеры обрывают Cloudflare после первых килобайт, поэтому шлём 96 КБ */
  async function probe(base) {
    const key = hex(crypto.getRandomValues(new Uint8Array(24)).buffer);
    try { return (await fetch(`${base}/p/${key}?s=0&at=0&w=0`, { method: "POST", body: new Uint8Array(96 << 10), signal: AbortSignal.timeout(12000) })).ok; }
    catch { return false; }
  }
  const api = { ticket, send, probe };
  if (typeof module !== "undefined" && module.exports) module.exports = api; else root.Relay = api;
})(typeof self !== "undefined" ? self : this);
