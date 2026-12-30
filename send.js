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
     Часть сначала читается в память и только потом уходит в сеть: на Android отправка прямо из файла обрывалась с «Failed to fetch»,
     и нельзя было понять, файл не прочитался или сеть не пустила. У ошибки есть log: что и на каком месте не вышло. */
  async function send({ base, key }, file, say, alive = () => true, tries = 8) {
    const MIN = 1 << 16, MAX = 3 << 20, log = [];
    const ask = async (s, at, body, wait = 1) => {
      const r = await fetch(`${base}/p/${key}?s=${s}&at=${at}&w=${wait}`, { method: "POST", body, signal: AbortSignal.timeout(90000) });
      if (!r.ok) throw Object.assign(new Error("сервер ответил " + r.status + " " + (await r.text().catch(() => "")).slice(0, 80)), { status: r.status });
      return r.json();
    };
    const read = async (at, n) => {
      for (let i = 0; ; i++) try {
        const x = new Uint8Array(await file.slice(at, at + n).arrayBuffer());
        if (x.length !== Math.min(n, file.size - at)) throw new Error("прочитано " + x.length + " из " + n);
        return x;
      } catch (e) {
        log.push(`чтение ${at}+${n} ${e.name} ${e.message}`.slice(0, 120));
        if (i > 1) throw Object.assign(new Error("телефон перестал отдавать файл"), { log });
        await sleep(300);
      }
    };
    let s = 0, at = 0, step = 1 << 18, fails = 0, idle = 0;
    while (alive()) {
      const part = s ? await read(at, step) : null, t = Date.now();
      let r;
      try { r = await ask(s, at, part); fails = 0; }
      catch (e) {
        log.push(`${part ? `отправка ${at}+${part.length}` : "вопрос"} ${e.name} ${e.message} ${Date.now() - t} мс`);
        step = Math.max(MIN, step >> 1);
        if (++fails > 15 || (e.status >= 400 && e.status < 500 && e.status !== 408)) throw Object.assign(new Error(e.status ? e.message : "связь с сервером обрывается"), { log });
        await sleep(Math.min(400 * fails, 4000)); continue;
      }
      if (r.done) {
        say(1, false);
        /* Если связь оборвалась на последних байтах, Android придёт за ними ещё раз */
        (async () => { for (let i = 0; i < 9 && alive(); i++) { await sleep(10000); const x = await ask(0, 0, null, 0); if (x.s) return send({ base, key }, file, () => {}, alive, 1); } })().catch(() => {});
        return true;
      }
      if (part && r.s === s && r.at === at + part.length) {
        /* Часть такая, чтобы уходила примерно за 3 секунды */
        step = Math.max(MIN, Math.min(MAX, Math.round(part.length * Math.min(2, Math.max(.4, 3000 / (Date.now() - t + 1))))));
      } else if (part) log.push(`часть ${at}+${part.length} не принята, теперь ${r.s}:${r.at}`);
      idle = r.s ? 0 : idle + 1;
      if (idle >= tries) throw Object.assign(new Error("Telegram не скачивает файл"), { log });
      ({ s, at = 0 } = r);
      say(at / file.size, !s);
    }
    return false;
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
