// test/helpers/dom-env.js — 行为测试用的最小浏览器环境：假 DOM、假 localStorage /
// sessionStorage、假 fetch、可控时钟，让 node 里能直接 boot public/app.js。
// 不追求 DOM 完整实现，只覆盖页面实际用到的属性/方法与事件。
import { saveProfileState } from "../../public/profiles.js";

export function createStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    map,
    get length() { return map.size; },
    key(i) { return [...map.keys()][i] ?? null; },
    getItem(k) { return map.has(k) ? map.get(k) : null; },
    setItem(k, v) { map.set(k, String(v)); },
    removeItem(k) { map.delete(k); },
    clear() { map.clear(); },
  };
}

class FakeClassList {
  constructor() { this._set = new Set(); }
  add(...names) { for (const n of names) this._set.add(n); }
  remove(...names) { for (const n of names) this._set.delete(n); }
  contains(name) { return this._set.has(name); }
  toggle(name, force) {
    const on = force === undefined ? !this._set.has(name) : Boolean(force);
    if (on) this._set.add(name); else this._set.delete(name);
    return on;
  }
}

export class FakeElement {
  constructor(tag = "div", doc = null) {
    this.tagName = String(tag).toUpperCase();
    this.ownerDocument = doc;
    this.id = "";
    this.className = "";
    this.classList = new FakeClassList();
    this.style = {};
    this.dataset = {};
    this.attributes = new Map();
    this.childNodes = [];
    this.parentNode = null;
    this.listeners = new Map();
    this.hidden = false;
    this.disabled = false;
    this.value = "";
    this.title = "";
    this.type = "";
    this.checked = false;
    this.name = "";
    this.selected = false;
    this.max = "";
    this._text = "";
  }

  get textContent() {
    if (this.childNodes.length) return this.childNodes.map((n) => n.textContent).join("");
    return this._text;
  }
  set textContent(v) {
    for (const child of this.childNodes) child.parentNode = null;
    this.childNodes.length = 0;
    this._text = String(v);
  }

  get firstChild() { return this.childNodes[0] || null; }
  get children() { return this.childNodes; }

  setAttribute(name, value) {
    this.attributes.set(name, String(value));
    if (name === "hidden") this.hidden = true;
  }
  getAttribute(name) { return this.attributes.has(name) ? this.attributes.get(name) : null; }
  removeAttribute(name) {
    this.attributes.delete(name);
    if (name === "hidden") this.hidden = false;
  }
  toggleAttribute(name, force) {
    const on = force === undefined ? !this.attributes.has(name) : Boolean(force);
    if (on) this.setAttribute(name, ""); else this.removeAttribute(name);
    return on;
  }

  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(fn);
  }
  removeEventListener(type, fn) {
    const list = this.listeners.get(type);
    if (!list) return;
    const i = list.indexOf(fn);
    if (i >= 0) list.splice(i, 1);
  }
  async dispatch(type, ev = {}) {
    const event = { type, target: this, preventDefault() {}, stopPropagation() {}, ...ev };
    const results = [];
    for (const fn of this.listeners.get(type) || []) results.push(fn(event));
    return Promise.all(results);
  }
  // 注意：click 不模拟 disabled，也不做冒泡/默认行为；「disabled 时不可点」这类语义
  // 由页面代码自己的守卫负责，测试里要直接断言守卫或按钮状态，别把 click 当浏览器。
  click() { return this.dispatch("click", { detail: 1, clientX: -1, clientY: -1 }); }

  appendChild(node) {
    // 真实 DOM 语义：挂 DocumentFragment 时移动它的全部子节点，而不是嵌套一层。
    if (node && node.isFragment) {
      for (const child of [...node.childNodes]) this.appendChild(child);
      node.childNodes.length = 0;
      return node;
    }
    node.parentNode = this;
    this.childNodes.push(node);
    if (this._text) this._text = "";
    return node;
  }
  append(...nodes) { for (const n of nodes) this.appendChild(n); }
  removeChild(node) {
    const i = this.childNodes.indexOf(node);
    if (i >= 0) this.childNodes.splice(i, 1);
    node.parentNode = null;
    return node;
  }
  remove() {
    if (this.parentNode) this.parentNode.removeChild(this);
  }

  focus() {}
  blur() {}
  showModal() {}
  close() { return this.dispatch("close", {}); }
  getBoundingClientRect() { return { left: 0, top: 0, right: 640, bottom: 200, width: 640, height: 200 }; }
  querySelector() { return null; }
  querySelectorAll() { return []; }
  set innerHTML(v) { this.textContent = v; }
}

// 可控时钟：接管 setTimeout/clearTimeout，只影响 boot 之后挂上的定时器；测试用
// advance(ms) 手动推进（看门狗 30 秒等），用真实 setImmediate 冲微任务队列。
// 只接管定时器、不接管 Date.now：页面用 Date.now 算时间戳/新鲜度，测试里走真实时间，
// 假时钟推进 30 秒不会让 Date.now 跟着走（断言时间戳时别按推进后的钟算）。
// advance 是同步的：同一批到期的回调在一个宏任务里依次执行，期间的 Promise 微任务
// 不会插队——需要「定时器触发但请求还没结算」的中间态时正靠这个性质。
export function installClock() {
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  let now = 0;
  let seq = 0;
  const timers = new Map();
  globalThis.setTimeout = (fn, ms = 0, ...args) => {
    const id = ++seq;
    timers.set(id, { at: now + Math.max(0, Number(ms) || 0), fn, args });
    return id;
  };
  globalThis.clearTimeout = (id) => { timers.delete(id); };
  return {
    advance(ms) {
      now += Math.max(0, Number(ms) || 0);
      const due = [...timers.entries()].filter(([, t]) => t.at <= now).sort((a, b) => a[1].at - b[1].at);
      for (const [id, t] of due) {
        if (!timers.has(id)) continue; // 回调里可能又 clear 了别的定时器
        timers.delete(id);
        t.fn(...t.args);
      }
    },
    pending() { return timers.size; },
    // 各在途定时器的剩余毫秒（排序后）：用来断言「看门狗只有一只」「断开后计时器清干净」。
    pendingDelays() {
      return [...timers.values()].map((t) => Math.max(0, t.at - now)).sort((a, b) => a - b);
    },
    clear() { timers.clear(); },
    restore() {
      timers.clear(); // 假定时器随环境一起丢弃，别让它们留在已恢复的全局上
      globalThis.setTimeout = realSetTimeout;
      globalThis.clearTimeout = realClearTimeout;
    },
  };
}

export function jsonResponse(body, { status = 200 } = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => null },
    json: async () => body,
  };
}

export const flush = () => new Promise((resolve) => setImmediate(resolve));

export async function waitFor(cond, { tries = 400, label = "条件" } = {}) {
  for (let i = 0; i < tries; i++) {
    if (cond()) return;
    await flush();
  }
  throw new Error(`等待超时：${label}`);
}

const pad2 = (n) => String(n).padStart(2, "0");
export function dayStrOf(d) { return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`; }
export function shiftDay(day, delta) {
  const d = new Date(`${day}T12:00:00`);
  d.setDate(d.getDate() + delta);
  return dayStrOf(d);
}
export function todayStr(now = new Date()) { return dayStrOf(now); }
// 与 app 的 trendDays 同口径：从 end 往前 days 天（含 end），旧→新。
export function dayRange(days, end) {
  const out = [];
  for (let i = days - 1; i >= 0; i--) out.push(shiftDay(end, -i));
  return out;
}

// 最小 document：getElementById 见到没见过的 id 会现场建节点。它只能证明「代码访问了
// 这个 id」，不能证明 HTML 里真有该节点——涉及「旧 HTML + 新 JS」的守卫（如提示节点
// 缺失时安全返回）要单独用空壳 document 测，不能拿自动建节点当存在性证据。
function createDocument() {
  const byId = new Map();
  const doc = {
    body: new FakeElement("body"),
    rangeButtons: [],
    byId,
    getElementById(id) {
      if (!byId.has(id)) {
        const node = new FakeElement("div", doc);
        node.id = id;
        byId.set(id, node);
      }
      return byId.get(id);
    },
    createElement(tag) { return new FakeElement(tag, doc); },
    createElementNS(ns, tag) { const node = new FakeElement(tag, doc); node.namespaceURI = ns; return node; },
    createDocumentFragment() {
      const frag = new FakeElement("#fragment", doc);
      frag.isFragment = true;
      return frag;
    },
    querySelectorAll(selector) {
      if (selector === ".range") return doc.rangeButtons;
      if (selector === 'input[name="group-choice"]') {
        const box = byId.get("group-list");
        if (!box) return [];
        const out = [];
        const walk = (node) => {
          for (const child of node.childNodes) {
            out.push(child);
            walk(child);
          }
        };
        walk(box);
        return out.filter((n) => n.tagName === "INPUT" && n.name === "group-choice");
      }
      return [];
    },
    querySelector(selector) {
      if (selector === 'input[name="group-choice"]:checked') {
        return doc.querySelectorAll('input[name="group-choice"]').find((n) => n.checked) || null;
      }
      return null;
    },
    addEventListener() {},
    removeEventListener() {},
  };
  doc.body.ownerDocument = doc;
  return doc;
}

// boot public/app.js：装好全局环境、按需预置档案/快照，返回可直接操作的句柄。
// routes 的键是 URL 前缀（如 "/api/trend"），值 (url, init) => Response-like。
const APP_URL = new URL("../../public/app.js", import.meta.url).href;
let bootSeq = 0;

export async function bootApp({ routes = {}, profiles = null, activeId = null, beforeImport = null } = {}) {
  const document = createDocument();
  for (const days of [7, 14, 30]) {
    const b = document.createElement("button");
    b.dataset.days = String(days);
    document.rangeButtons.push(b);
  }
  const storage = createStorage();
  const sessionStorage = createStorage();
  if (profiles && profiles.length) {
    const seeded = saveProfileState(profiles, activeId || profiles[0].id, storage);
    if (!seeded.profilesSaved || !seeded.activeSaved) throw new Error("预置档案写入失败");
  }
  const fetchCalls = [];
  // dispose 时取消在途请求：用一个竞速用的拒绝源把挂住的 route gate 从应用视角「掐断」，
  // 应用按网络失败结算来源，不会留下永不结束的 Promise 链。
  let disposed = false;
  const inFlightCancels = new Set();
  const bodyCancels = new Set();
  // 响应体读取也挂在 dispose 上：headers 已到、body 挂住的请求，dispose 时同样以拒绝收场。
  const guardBody = (resp) => {
    if (!resp || typeof resp.json !== "function") return resp;
    return {
      ...resp,
      json: (...args) => {
        let cancel = null;
        const disposedBody = new Promise((_, reject) => {
          cancel = () => reject(new Error("测试环境已销毁"));
          bodyCancels.add(cancel);
        });
        return Promise.race([resp.json(...args), disposedBody]).finally(() => bodyCancels.delete(cancel));
      },
    };
  };
  const fetchImpl = async (url, init = {}) => {
    if (disposed) throw new Error("测试环境已销毁");
    const u = String(url);
    fetchCalls.push({ url: u, init });
    let handler = null;
    for (const [prefix, fn] of Object.entries(routes)) {
      if (u.startsWith(prefix)) { handler = fn; break; }
    }
    if (!handler) throw new Error(`未配置的请求：${u}`);
    let cancel = null;
    const cancelled = new Promise((_, reject) => {
      cancel = () => reject(new Error("测试环境已销毁"));
      inFlightCancels.add(cancel);
    });
    // 真实 fetch 语义：signal 中止时请求立即以拒绝收场（不再只靠路由 gate 主动挂 abort）。
    // 这样「45 秒截止时间」这类用例对超时值敏感：截止一到，挂住的请求真的被掐断。
    const signal = init && init.signal;
    let onAbort = null;
    const aborted = new Promise((_, reject) => {
      if (!signal) return;
      if (signal.aborted) { reject(new Error("aborted")); return; }
      onAbort = () => reject(new Error("aborted"));
      signal.addEventListener("abort", onAbort, { once: true });
    });
    try {
      return guardBody(await Promise.race([handler(u, init, fetchCalls.length), cancelled, aborted]));
    } finally {
      inFlightCancels.delete(cancel);
      if (onAbort && signal) signal.removeEventListener("abort", onAbort);
    }
  };
  const clock = installClock();
  globalThis.document = document;
  globalThis.window = { addEventListener() {}, removeEventListener() {} };
  globalThis.localStorage = storage;
  globalThis.sessionStorage = sessionStorage;
  globalThis.fetch = fetchImpl;
  globalThis.confirm = () => true;
  try {
    if (beforeImport) beforeImport({ storage, sessionStorage, document });
    await import(`${APP_URL}?boot=${++bootSeq}`);
  } catch (e) {
    clock.restore();
    throw e;
  }
  const el = (id) => document.getElementById(id);
  return {
    document,
    storage,
    sessionStorage,
    clock,
    fetchCalls,
    el,
    rangeButton: (days) => document.rangeButtons.find((b) => b.dataset.days === String(days)),
    async submitConnect(site, sk, accessToken = "") {
      el("site-input").value = site;
      el("sk-input").value = sk;
      el("access-input").value = accessToken;
      return el("connect-form").dispatch("submit", { preventDefault() {} });
    },
    async click(id) { return el(id).click(); },
    note() { return el("snapshot-note").textContent; },
    // 异步 dispose：先取消在途请求，等应用侧把这些拒绝按失败路径结算完（继续跑在
    // 本测试的假 DOM/存储上），再清计时器、还原全局计时器——否则迟到的结算会写到
    // 下一个测试的 DOM 上。测试里要 await，且失败路径先放行 gate 再 dispose。
    async dispose() {
      if (disposed) return;
      disposed = true;
      for (const cancel of [...inFlightCancels]) cancel();
      inFlightCancels.clear();
      for (const cancel of [...bodyCancels]) cancel();
      bodyCancels.clear();
      for (let i = 0; i < 5; i++) await flush();
      clock.restore();
    },
  };
}
