// 서버 없이 브라우저에서만 돌리기 위한 연결부.
// 페이지가 부르는 /api/... 를 워커 안의 Python(FastAPI 앱 그대로)으로 보낸다.
// 화면 코드는 서버판과 같고, 이 파일만 index.html 에 더 들어간다.
(() => {
  let worker = null; // 다른 탭이 쓰고 있지 않은 것을 확인한 뒤 띄운다 (아래 startWorker)
  const pending = new Map();
  let writes = 0; // 아직 끝나지 않은 고치기 요청 (GET 말고)
  let seq = 0;
  // workerReady: Python 이 뜸. appReady: 비밀번호를 풀고 테스트 파일까지 가져옴 (화면의 요청은 이것을 기다린다)
  let workerReadyResolve, appReadyResolve;
  const workerReady = new Promise((r) => (workerReadyResolve = r));
  const appReady = new Promise((r) => (appReadyResolve = r));

  // ---- 불러오는 동안 보이는 화면
  const cover = document.createElement("div");
  cover.id = "boot-cover";
  cover.innerHTML =
    '<div class="bc-box"><div class="bc-title">델타룬 번역 작업실</div>' +
    '<div class="bc-sub">브라우저 체험판 · 처음 한 번은 20MB 정도 내려받습니다</div>' +
    '<form class="bc-lock" hidden><label for="bc-pw">비밀번호</label>' +
    '<div class="bc-row"><input id="bc-pw" type="password" autocomplete="current-password" autocapitalize="none" autocorrect="off" spellcheck="false" required><button type="submit">열기</button></div>' +
    '<div class="bc-keeps"><label class="bc-keep"><input id="bc-keep" type="checkbox" checked> 이 기기에서 기억</label>' +
    '<label class="bc-keep"><input id="bc-show" type="checkbox"> 비밀번호 보기</label></div>' +
    '<div class="bc-hint">대소문자·띄어쓰기는 상관없습니다</div><div class="bc-err" role="alert"></div></form>' +
    '<div class="bc-bar"><i></i></div><div class="bc-step">시작하는 중</div>' +
    '<button class="bc-retry" type="button" hidden>다시 불러오기</button></div>';
  const css = document.createElement("style");
  css.textContent =
    "#boot-cover{position:fixed;inset:0;z-index:9999;display:grid;place-items:center;background:#fafaf9;color:#1c1917;font:15px/1.5 Pretendard,system-ui,sans-serif}" +
    "#boot-cover .bc-box{width:min(360px,86vw)}#boot-cover .bc-title{font-size:20px;font-weight:600}" +
    "#boot-cover .bc-sub{color:#78716c;font-size:13px;margin:4px 0 18px}" +
    "#boot-cover .bc-bar{height:4px;background:#e7e5e4;border-radius:2px;overflow:hidden}" +
    "#boot-cover .bc-bar i{display:block;height:100%;width:4%;background:#1c1917;transition:width .3s}" +
    "#boot-cover .bc-step{margin-top:10px;font-size:13px;color:#57534e}" +
    "#boot-cover.bc-bad .bc-step{color:#b91c1c}" +
    "#boot-cover .bc-lock{margin:0 0 22px}#boot-cover .bc-lock label{font-size:13px;color:#57534e}" +
    "#boot-cover .bc-row{display:flex;gap:8px;margin:6px 0 8px}" +
    "#boot-cover .bc-row input{flex:1;min-width:0;height:44px;padding:0 12px;font-size:16px;border:1px solid #d6d3d1;border-radius:8px;background:#fff;color:#1c1917}" +
    "#boot-cover .bc-row button{height:44px;padding:0 18px;font-size:15px;border:0;border-radius:8px;background:#1c1917;color:#fafaf9}" +
    "#boot-cover .bc-row button:disabled{opacity:.5}#boot-cover .bc-keep{display:flex;gap:6px;align-items:center}" +
    "#boot-cover .bc-keeps{display:flex;gap:16px;flex-wrap:wrap}#boot-cover .bc-hint{font-size:12px;color:#a8a29e;margin-top:4px}" +
    "#boot-cover .bc-retry{margin-top:14px;height:40px;padding:0 16px;font-size:14px;border:1px solid #d6d3d1;border-radius:8px;background:#fff;color:#1c1917}" +
    "#boot-cover .bc-err{min-height:20px;font-size:13px;color:#b91c1c;margin-top:4px}" +
    "@media (prefers-color-scheme:dark){#boot-cover{background:#1c1917;color:#fafaf9}#boot-cover .bc-bar{background:#44403c}#boot-cover .bc-bar i{background:#fafaf9}#boot-cover .bc-step{color:#d6d3d1}}" +
    "@media (prefers-reduced-motion:reduce){#boot-cover .bc-bar i{transition:none}}";
  document.head.appendChild(css);
  const mount = () => document.body.appendChild(cover);
  document.body ? mount() : document.addEventListener("DOMContentLoaded", mount);

  // ---- 휴대폰은 다른 창·앱을 보는 동안 이 페이지를 얼려 둔다. 그 사이 내려받기가 끊기면 로딩이 멈춘 채로 남으므로,
  // 돌아왔는데 한동안 아무 진전이 없거나 실패했으면 다시 불러온다 (작업 내용은 IndexedDB 에 있어 그대로다).
  let booted = false;
  let lastTick = Date.now();
  let wasHidden = document.visibilityState === "hidden";
  const retryBtn = cover.querySelector(".bc-retry");
  retryBtn.addEventListener("click", () => location.reload());
  function restart(auto) {
    if (booted) return;
    if (auto) {
      // 계속 되풀이되지 않게: 2분 안에 두 번까지만 저절로
      const now = Date.now();
      const recent = JSON.parse(sessionStorage.getItem("dt-restarts") || "[]").filter((t) => now - t < 120000);
      if (recent.length < 2) {
        sessionStorage.setItem("dt-restarts", JSON.stringify([...recent, now]));
        cover.querySelector(".bc-step").textContent = "멈춘 로딩을 다시 시작하는 중";
        location.reload();
        return;
      }
    }
    retryBtn.hidden = false;
  }
  function failed(text) {
    cover.classList.add("bc-bad");
    cover.querySelector(".bc-step").textContent = text;
    restart(wasHidden);
  }
  document.addEventListener("visibilitychange", () => {
    if (booted) return;
    if (document.visibilityState === "hidden") { wasHidden = true; return; }
    const back = Date.now();
    const waiting = () => !booted && lastTick < back && cover.querySelector(".bc-lock").hidden;
    setTimeout(() => waiting() && (retryBtn.hidden = false), 8000);
    setTimeout(() => waiting() && restart(true), 20000);
  });

  const onWorker = (ev) => {
    const m = ev.data;
    lastTick = Date.now();
    if (m.type === "bytes") {
      const mb = (m.got / 1048576).toFixed(1);
      const step = cover.querySelector(".bc-step");
      step.textContent = step.textContent.replace(/ · [\d.]+MB 받음$/, "") + ` · ${mb}MB 받음`;
    } else if (m.type === "progress") {
      cover.querySelector(".bc-step").textContent = `${m.text} (${m.step}/${m.total})`;
      cover.querySelector(".bc-bar i").style.width = `${Math.round((m.step / (m.total + 1)) * 100)}%`;
    } else if (m.type === "ready") {
      window.__dtPersist = m.persist;
      workerReadyResolve();
    } else if (m.type === "savefail") {
      toast("이 브라우저에 저장하지 못했습니다. 설정 → 작업 백업에서 파일로 받아 두세요. (" + m.message + ")", true);
    } else if (m.type === "failed") {
      failed("시작하지 못했습니다: " + m.message);
    } else if (m.type === "response") {
      const p = pending.get(m.id);
      pending.delete(m.id);
      p && p(m);
    }
  };

  // ---- 작업은 이 브라우저에 파일 하나로 저장된다. 두 탭에서 함께 열면 나중에 저장한 탭이 다른 탭의 작업을 통째로 덮으므로 한 탭에서만 연다
  function startWorker() {
    worker = new Worker(new URL("py/worker.js?v=b87b1e0396", document.baseURI));
    worker.onmessage = onWorker;
    worker.onerror = (e) => booted || failed("시작하지 못했습니다: " + (e.message || "내려받기 실패"));
  }
  const LOCK = "dt-work";
  function takeOver() {
    // 다른 탭이 이 탭에서 이어 가겠다고 했다: 더 저장하지 않게 멈춘다
    worker?.terminate();
    worker = null;
    booted = true;
    cover.classList.remove("bc-bad");
    cover.querySelector(".bc-lock").hidden = true;
    cover.querySelector(".bc-bar").hidden = true;
    cover.querySelector(".bc-sub").textContent = "다른 탭에서 이어서 작업하고 있습니다";
    cover.querySelector(".bc-step").textContent = "작업이 서로 덮이지 않도록 이 탭은 멈췄습니다.";
    retryBtn.textContent = "이 탭에서 다시 열기";
    retryBtn.hidden = false;
    document.body.appendChild(cover);
  }
  function holdLock(opt) {
    return new Promise((got) => {
      let held = false;
      navigator.locks
        .request(LOCK, opt, () => new Promise(() => ((held = true), got())))
        .catch(() => held && takeOver());
    });
  }
  // 저쪽 탭이 막 고친 것까지 저장하기를 기다린다. 얼어 있는 탭은 대답이 없으므로 1.5초만 기다린다
  function askFlush() {
    if (!("BroadcastChannel" in window)) return Promise.resolve();
    return new Promise((r) => {
      const ch = new BroadcastChannel(LOCK);
      const end = () => (ch.close(), r());
      let t = setTimeout(end, 1500);
      ch.onmessage = (e) => {
        if (e.data === "saving") clearTimeout(t), (t = setTimeout(end, 30000));
        if (e.data === "saved") clearTimeout(t), end();
      };
      ch.postMessage("flush");
    });
  }
  (async () => {
    if (!navigator.locks) return startWorker();
    const waiting = new AbortController();
    const mine = holdLock({ signal: waiting.signal });
    let have = false;
    mine.then(() => (have = true));
    await Promise.race([mine, new Promise((r) => setTimeout(r, 1200))]);
    if (!have) {
      const step = cover.querySelector(".bc-step");
      const btn = document.createElement("button");
      btn.className = "bc-retry";
      btn.type = "button";
      btn.textContent = "이 탭에서 이어서 하기";
      step.textContent = "이미 다른 탭(또는 창)에서 열려 있습니다. 그 탭을 닫으면 저절로 이어집니다.";
      step.after(btn);
      await Promise.race([mine, new Promise((r) => btn.addEventListener("click", r, { once: true }))]);
      btn.remove();
      if (!have) {
        step.textContent = "다른 탭에서 고친 것을 저장하는 중";
        await askFlush();
        if (!have) {
          waiting.abort();
          await holdLock({ steal: true });
        }
      }
    }
    startWorker();
  })();
  if ("BroadcastChannel" in window) {
    const ch = new BroadcastChannel(LOCK);
    ch.onmessage = async (e) => {
      if (e.data !== "flush" || !worker) return;
      ch.postMessage("saving");
      document.activeElement?.blur?.(); // 쓰던 글도 저장
      window.dispatchEvent(new Event("dt-flush"));
      await new Promise((r) => setTimeout(r, 700)); // 메모는 쓰고 0.6초 뒤에 저장한다
      // 앞서 보낸 고치기 요청이 모두 끝난 뒤에 디스크에 쓴다
      while (worker && writes) await new Promise((r) => setTimeout(r, 50));
      if (worker) await flush();
      ch.postMessage("saved");
    };
  }

  async function call(url, init = {}, internal = false) {
    const u = new URL(url, "http://local");
    let body = init.body;
    const headers = new Headers(init.headers || {});
    if (body instanceof FormData || body instanceof URLSearchParams || body instanceof Blob) {
      const r = new Response(body);
      if (!headers.has("content-type") && r.headers.get("content-type")) headers.set("content-type", r.headers.get("content-type"));
      body = await r.arrayBuffer();
    } else if (typeof body === "string") {
      body = new TextEncoder().encode(body).buffer;
    } else if (body instanceof ArrayBuffer) {
      body = body.slice(0);
    } else if (ArrayBuffer.isView(body)) {
      body = body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength);
    } else body = new ArrayBuffer(0);
    await (internal ? workerReady : appReady);
    const id = ++seq;
    const method = (init.method || "GET").toUpperCase();
    const res = new Promise((r) => pending.set(id, r));
    if (method !== "GET") writes++, res.then(() => writes--);
    worker.postMessage(
      { id, method, path: u.pathname, query: u.search.slice(1), headers: [...headers.entries()], body },
      [body],
    );
    const m = await res;
    return new Response(m.status === 204 || m.status === 304 ? null : m.body, { status: m.status, headers: m.headers });
  }

  const realFetch = window.fetch.bind(window);

  // ---- 비밀번호: 테스트용 게임 파일(vault.json)은 암호화돼 있고, 비밀번호로만 풀린다
  const b64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
  const KEY_STORE = "dt-vault-key";
  let vaultKey = null;
  async function openVault(vault, key) {
    const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: b64(vault.iv) }, key, b64(vault.data));
    const text = await new Response(new Blob([plain]).stream().pipeThrough(new DecompressionStream("gzip"))).text();
    const files = JSON.parse(text).files;
    vaultKey = key;
    return files;
  }
  // 따로 암호화해 둔 큰 파일 (make_vault.py 의 DT_VAULT_ASSETS). 비밀번호로 연 뒤에만, 필요할 때 받는다
  window.dtVaultAsset = async (name) => {
    if (!vaultKey) return null;
    const r = await realFetch(new URL(name, document.baseURI));
    if (!r.ok) return null;
    const buf = new Uint8Array(await r.arrayBuffer());
    return new Blob([await crypto.subtle.decrypt({ name: "AES-GCM", iv: buf.subarray(0, 12) }, vaultKey, buf.subarray(12))]);
  };
  // 휴대폰 자동 대문자·띄어쓰기·하이픈 때문에 틀리지 않게 정리한다 (make_vault.py 의 norm 과 같아야 함)
  const norm = (s) => s.normalize("NFKC").toLowerCase().replace(/[\s\-_.·]/g, "");
  async function keyFrom(password, vault) {
    const base = await crypto.subtle.importKey("raw", new TextEncoder().encode(vault.norm ? norm(password) : password), "PBKDF2", false, ["deriveKey"]);
    return crypto.subtle.deriveKey(
      { name: "PBKDF2", hash: "SHA-256", salt: b64(vault.salt), iterations: vault.iter },
      base,
      { name: "AES-GCM", length: 256 },
      true,
      ["decrypt"],
    );
  }
  async function unlock(vault) {
    try {
      const saved = JSON.parse(localStorage.getItem(KEY_STORE) || "null");
      if (saved && saved.salt === vault.salt) {
        const key = await crypto.subtle.importKey("raw", b64(saved.key), "AES-GCM", false, ["decrypt"]);
        return await openVault(vault, key);
      }
    } catch {
      try { localStorage.removeItem(KEY_STORE); } catch {}
    }
    const form = cover.querySelector(".bc-lock");
    const input = form.querySelector("#bc-pw");
    const err = form.querySelector(".bc-err");
    const btn = form.querySelector("button");
    form.hidden = false;
    form.querySelector("#bc-show").addEventListener("change", (e) => { input.type = e.target.checked ? "text" : "password"; });
    input.focus();
    return new Promise((resolve) => {
      form.addEventListener("submit", async (e) => {
        e.preventDefault();
        btn.disabled = true;
        err.textContent = "";
        try {
          const key = await keyFrom(input.value, vault);
          const files = await openVault(vault, key);
          if (form.querySelector("#bc-keep").checked) {
            const raw = new Uint8Array(await crypto.subtle.exportKey("raw", key));
            try { localStorage.setItem(KEY_STORE, JSON.stringify({ salt: vault.salt, key: btoa(String.fromCharCode(...raw)) })); } catch {}
          }
          form.hidden = true;
          resolve(files);
        } catch {
          err.textContent = "비밀번호가 맞지 않습니다.";
          input.select();
        } finally {
          btn.disabled = false;
        }
      });
    });
  }
  async function flush() {
    await workerReady;
    const id = ++seq;
    const res = new Promise((r) => pending.set(id, r));
    worker.postMessage({ id, sync: true });
    await res;
  }
  // 탭을 닫거나 다른 앱으로 갈 때 바로 저장
  document.addEventListener("visibilitychange", () => document.visibilityState === "hidden" && worker?.postMessage({ id: ++seq, sync: true }));

  // 풀린 테스트 파일을 아직 안 가져왔으면 가져온다 (장마다 한 번)
  async function importTestFiles(files) {
    const meta = await (await call("/api/meta", {}, true)).json();
    const have = new Set(meta.chapters.filter((c) => c.from_file).map((c) => c.game_chapter));
    const byChapter = new Map();
    for (const f of files) byChapter.set(f.game_chapter, [...(byChapter.get(f.game_chapter) || []), f]);
    const SPK = "dt-speakers-v4"; // 화자 정보는 장마다 한 번만 붙인다 (그 뒤로는 사람이 고친 것이 남도록)
    const spkDone = new Set(JSON.parse(localStorage.getItem(SPK) || "[]"));
    let changed = false;
    for (const [n, list] of byChapter) {
      const spk = list.find((f) => f.slot === "speakers");
      if (have.has(n)) {
        // 화자 정보가 생기기 전에 가져온 장
        if (spk && !spkDone.has(n)) {
          cover.querySelector(".bc-step").textContent = `챕터${n} 화자 지정 중`;
          for (const c of meta.chapters.filter((c) => c.from_file && c.game_chapter === n)) {
            await call("/api/speakers/auto", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ chapter_id: c.id, speakers: JSON.parse(spk.text), only_if_match: true }) }, true);
          }
          spkDone.add(n);
          changed = true;
        }
        continue;
      }
      if (!list.some((f) => f.slot === "en")) continue;
      cover.querySelector(".bc-step").textContent = `챕터${n} 게임 파일 가져오는 중`;
      const fd = new FormData();
      for (const f of list) fd.append(f.slot, new Blob([f.text], { type: "application/json" }), f.name);
      fd.append("game_chapter", String(n));
      const r = await call("/api/import/upload", { method: "POST", body: fd }, true);
      if (!r.ok) throw new Error(`챕터${n} 가져오기 실패 (${r.status})`);
      if (spk) spkDone.add(n);
      changed = true;
    }
    if (changed) {
      cover.querySelector(".bc-step").textContent = "저장하는 중";
      await flush();
    }
    localStorage.setItem(SPK, JSON.stringify([...spkDone]));
  }
  (async () => {
    let vault = null;
    try {
      const r = await realFetch(new URL("vault.json", document.baseURI), { cache: "no-store" });
      if (r.ok) vault = await r.json();
    } catch {}
    const files = vault ? await unlock(vault) : null;
    await workerReady;
    if (files) await importTestFiles(files);
    cover.querySelector(".bc-bar i").style.width = "100%";
    booted = true;
    sessionStorage.removeItem("dt-restarts");
    setTimeout(() => cover.remove(), 150);
    appReadyResolve();
  })().catch((e) => failed("시작하지 못했습니다: " + (e?.message || e)));

  const isApi = (url) => typeof url === "string" && url.startsWith("/api/");
  window.fetch = (input, init) => {
    if (isApi(input)) return call(input, init);
    if (input instanceof Request && new URL(input.url).pathname.startsWith("/api/")) return call(new URL(input.url).pathname + new URL(input.url).search, init);
    return realFetch(input, init);
  };

  // ---- 이미지·글꼴처럼 주소로 바로 읽는 것은 blob 주소로 바꾼다
  const blobs = new Map();
  const blobUrl = (url) => {
    if (!blobs.has(url)) blobs.set(url, call(url).then((r) => r.blob()).then((b) => URL.createObjectURL(b)));
    return blobs.get(url);
  };
  const fixImg = (img) => {
    const src = img.getAttribute("src");
    if (isApi(src)) {
      img.removeAttribute("src");
      blobUrl(src).then((b) => img.getAttribute("src") || img.setAttribute("src", b));
    }
  };
  const fixStyle = (el) => {
    const text = el.textContent;
    if (!text.includes("url(/api/")) return;
    const urls = [...new Set(text.match(/url\((\/api\/[^)]+)\)/g).map((m) => m.slice(4, -1)))];
    Promise.all(urls.map(blobUrl)).then((bs) => {
      let t = el.textContent;
      urls.forEach((u, i) => (t = t.split(`url(${u})`).join(`url(${bs[i]})`)));
      if (t !== el.textContent) el.textContent = t;
    });
  };
  const scan = (root) => {
    if (root.nodeType !== 1) return;
    if (root.tagName === "IMG") fixImg(root);
    if (root.tagName === "STYLE") fixStyle(root);
    root.querySelectorAll?.("img[src^='/api/']").forEach(fixImg);
    root.querySelectorAll?.("style").forEach(fixStyle);
  };
  new MutationObserver((list) => {
    for (const m of list) {
      if (m.type === "attributes") scan(m.target);
      else if (m.type === "characterData") m.target.parentElement && scan(m.target.parentElement);
      else {
        m.addedNodes.forEach(scan);
        if (m.target.tagName === "STYLE") scan(m.target);
      }
    }
  }).observe(document.documentElement, { subtree: true, childList: true, attributes: true, attributeFilter: ["src"], characterData: true });

  // ---- 내려받기 링크는 플랫폼의 저장 기능으로
  let downloads = null;
  const getDownloads = () => (downloads ??= window.claude?.use ? window.claude.use("downloads").catch(() => null) : Promise.resolve(null));
  const fileName = (res, url) => {
    const cd = res.headers.get("content-disposition") || "";
    const star = cd.match(/filename\*=UTF-8''([^;]+)/i);
    if (star) return decodeURIComponent(star[1]);
    const plain = cd.match(/filename="?([^";]+)"?/i);
    if (plain) return plain[1];
    return new URL(url, "http://local").pathname.split("/").pop() || "download";
  };
  const toast = (text, bad) => {
    const t = document.createElement("div");
    t.textContent = text;
    t.style.cssText =
      "position:fixed;left:50%;bottom:24px;transform:translateX(-50%);z-index:9999;max-width:90vw;padding:10px 14px;border-radius:8px;font:14px/1.4 system-ui,sans-serif;box-shadow:0 4px 16px rgba(0,0,0,.15);" +
      (bad ? "background:#fef2f2;color:#991b1b" : "background:#1c1917;color:#fafaf9");
    document.body.appendChild(t);
    setTimeout(() => t.remove(), 4500);
  };
  document.addEventListener(
    "click",
    async (e) => {
      const a = e.target.closest?.("a[href^='/api/']");
      if (!a) return;
      e.preventDefault();
      const href = a.getAttribute("href");
      const res = await call(href);
      if (!res.ok) {
        let msg = `내보내지 못했습니다 (${res.status})`;
        try {
          msg = (await res.json()).detail || msg;
        } catch {}
        toast(msg, true);
        return;
      }
      const blob = await res.blob();
      const name = fileName(res, href);
      const d = window.claude?.use ? await getDownloads() : null;
      if (!d) {
        // 보통 웹 호스팅(GitHub Pages 등): 브라우저 내려받기
        const link = document.createElement("a");
        link.href = URL.createObjectURL(blob);
        link.download = name;
        document.body.appendChild(link);
        link.click();
        link.remove();
        setTimeout(() => URL.revokeObjectURL(link.href), 10000);
        return;
      }
      try {
        await d.save({ filename: name, data: blob });
      } catch (err) {
        if (err?.code !== "declined") toast(`저장하지 못했습니다: ${err?.message || err?.code || err}`, true);
      }
    },
    true,
  );
})();
