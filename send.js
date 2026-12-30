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

  /* say(доля, ждём) вызывается по ходу. Заканчивается, когда весь файл ушёл в загрузку. */
  async function send({ base, key }, file, say, alive = () => true, tries = 8) {
    const ask = async (s, at, body, wait = 1) => {
      const r = await fetch(`${base}/p/${key}?s=${s}&at=${at}&w=${wait}`, { method: "POST", body });
      if (!r.ok) throw Object.assign(new Error("сервер ответил " + r.status), { status: r.status });
      return r.json();
    };
    let s = 0, at = 0, step = 1 << 20, fails = 0, idle = 0;
    while (alive()) {
      const part = s ? file.slice(at, at + step) : null, t = Date.now();
      let r;
      try { r = await ask(s, at, part); fails = 0; }
      catch (e) {
        step = Math.max(1 << 18, step >> 1);
        if (++fails > 15 || (e.status >= 400 && e.status < 500 && e.status !== 408)) throw e;
        await sleep(Math.min(400 * fails, 4000)); continue;
      }
      if (r.done) {
        say(1, false);
        /* Если связь оборвалась на последних байтах, Android придёт за ними ещё раз */
        (async () => { for (let i = 0; i < 9 && alive(); i++) { await sleep(10000); const x = await ask(0, 0, null, 0); if (x.s) return send({ base, key }, file, () => {}, alive, 1); } })().catch(() => {});
        return true;
      }
      if (part && r.s === s && r.at === at + part.size) {
        /* Часть такая, чтобы уходила примерно за 3 секунды */
        step = Math.max(1 << 18, Math.min(3 << 20, Math.round(part.size * Math.min(2, Math.max(.4, 3000 / (Date.now() - t + 1))))));
      }
      idle = r.s ? 0 : idle + 1;
      if (idle >= tries) return false;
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
