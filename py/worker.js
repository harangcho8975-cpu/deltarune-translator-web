// 백엔드(Python)를 Pyodide 로 돌리는 워커. 페이지의 /api 요청을 받아 FastAPI 앱에 그대로 넘긴다.
/* global importScripts, loadPyodide */
// Pyodide 와 그 패키지는 공식 CDN 에서, 번역 툴 코드(pylib.json)는 이 페이지의 파일에서 읽는다.
const base = new URL("./", self.location.href).href;
const PYODIDE = "https://cdn.jsdelivr.net/pyodide/v0.27.7/full/";
importScripts(PYODIDE + "pyodide.js");

// 내려받은 양을 페이지에 알린다: 처음엔 20MB 가까이 받아야 해서, 단계 표시만으로는 멈춘 것처럼 보인다.
// 페이지는 이것으로 "아직 받는 중"인지도 안다.
{
  const realFetch = self.fetch.bind(self);
  let got = 0;
  let sentAt = 0;
  self.fetch = async (...args) => {
    const r = await realFetch(...args);
    if (!r.body) return r;
    const reader = r.body.getReader();
    const body = new ReadableStream({
      async pull(c) {
        const { done, value } = await reader.read();
        if (done) return c.close();
        got += value.byteLength;
        const now = Date.now();
        if (now - sentAt > 250) {
          sentAt = now;
          self.postMessage({ type: "bytes", got });
        }
        c.enqueue(value);
      },
      cancel: (why) => reader.cancel(why),
    });
    const out = new Response(body, { status: r.status, statusText: r.statusText, headers: r.headers });
    Object.defineProperty(out, "url", { value: r.url });
    return out;
  };
}

const PACKAGES = ["pydantic", "sqlalchemy", "pillow", "fonttools", "brotli", "anyio", "idna", "sniffio", "typing-extensions"];
const say = (text, step, total) => self.postMessage({ type: "progress", text, step, total });

let handle = null;
let py = null;
let persist = false;
let syncTimer = 0;

const ready = (async () => {
  const total = 5;
  say("Python 불러오는 중", 1, total);
  py = await loadPyodide({ indexURL: PYODIDE });

  say("패키지 불러오는 중 (SQLAlchemy, Pillow, fontTools …)", 2, total);
  // 패키지마다 알려서, 페이지가 "아직 움직이는 중"인지 알 수 있게 한다
  await py.loadPackage(PACKAGES, { messageCallback: () => self.postMessage({ type: "tick" }) });

  say("번역 툴 코드 불러오는 중", 3, total);
  // { "경로": "소스", ... } — 번역 툴 백엔드와 FastAPI·Starlette·python-multipart (순수 Python)
  const lib = await (await fetch(base + "pylib.json?v=947f7ddb68")).json();
  for (const [path, src] of Object.entries(lib)) {
    const full = "/app/" + path;
    py.FS.mkdirTree(full.slice(0, full.lastIndexOf("/")));
    py.FS.writeFile(full, src);
  }

  // 작업 내용은 이 브라우저의 IndexedDB 에 남긴다 (안 되면 이번 창에서만)
  say("저장 공간 준비 중", 4, total);
  py.FS.mkdirTree("/data");
  try {
    py.FS.mount(py.FS.filesystems.IDBFS, {}, "/data");
    await new Promise((res, rej) => py.FS.syncfs(true, (e) => (e ? rej(e) : res())));
    persist = true;
  } catch {
    persist = false;
  }

  say("프로젝트 여는 중", 5, total);
  py.runPython("import sys; sys.path.insert(0, '/app')");
  const boot = await (await fetch(base + "boot.py?v=947f7ddb68")).text();
  py.runPython(boot);
  handle = py.globals.get("handle");
  self.postMessage({ type: "ready", persist });
})().catch((e) => {
  self.postMessage({ type: "failed", message: String(e && e.message ? e.message : e) });
  throw e;
});

// IndexedDB 에 쓰기는 한 번에 하나만. 쓰는 동안 또 바뀌면 끝난 뒤 한 번 더 쓴다 (겹쳐 쓰면 일만 늘고 순서가 꼬일 수 있다).
let dirty = false;
let runner = null;
function flush() {
  if (!persist) return Promise.resolve();
  dirty = true;
  if (!runner) {
    runner = (async () => {
      while (dirty) {
        dirty = false;
        // 저장 공간이 모자라는 등 실패하면 알린다 (모르고 창을 닫으면 작업이 사라진다)
        const err = await new Promise((res) => py.FS.syncfs(false, (e) => res(e)));
        if (err) self.postMessage({ type: "savefail", message: String(err.message || err.name || err) });
      }
      runner = null;
    })();
  }
  return runner;
}

function scheduleSync() {
  if (!persist) return;
  clearTimeout(syncTimer);
  syncTimer = setTimeout(flush, 400);
}

self.onmessage = async (ev) => {
  const { id, method, path, query, headers, body } = ev.data;
  if (ev.data.sync) {
    // 지금까지 바뀐 것을 IndexedDB 에 다 쓸 때까지 기다린다 (큰 가져오기 뒤, 페이지를 닫기 전)
    await ready.catch(() => {});
    clearTimeout(syncTimer);
    await flush();
    self.postMessage({ type: "response", id, status: 204, headers: [], body: new ArrayBuffer(0) });
    return;
  }
  try {
    await ready;
    const r = await handle(method, path, query, py.toPy(headers), py.toPy(new Uint8Array(body || new ArrayBuffer(0))));
    const [status, outHeaders, outBody] = r.toJs({ create_proxies: false });
    r.destroy();
    const bytes = outBody instanceof Uint8Array ? outBody : new Uint8Array(outBody);
    const buf = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    self.postMessage({ type: "response", id, status, headers: outHeaders, body: buf }, [buf]);
    if (method !== "GET") scheduleSync();
  } catch (e) {
    const msg = JSON.stringify({ detail: "브라우저 안 서버 오류: " + String(e && e.message ? e.message : e).slice(-400) });
    const buf = new TextEncoder().encode(msg).buffer;
    self.postMessage({ type: "response", id, status: 500, headers: [["content-type", "application/json"]], body: buf }, [buf]);
  }
};
