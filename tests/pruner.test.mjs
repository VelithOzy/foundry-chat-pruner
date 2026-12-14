import { test, beforeEach, mock } from "node:test";
import assert from "node:assert/strict";

/* ------------------------------------------------------------------ */
/*  Minimal Foundry stand-in                                           */
/*  ChatLog#deleteMessage below mirrors Foundry v14's code (14.371):    */
/*  a serial render queue, #lastId bookkeeping, measure + animate.      */
/* ------------------------------------------------------------------ */

const stats = { forcedLayouts: 0, animations: 0, serverCalls: [], serverErrors: 0 };
let dirty = false;

class FakeRow {
  constructor(log, id) { this.log = log; this.dataset = { messageId: id }; this.classList = { add: () => { dirty = true; } }; }
  get nextElementSibling() { const i = this.log.children.indexOf(this); return i < 0 ? null : (this.log.children[i + 1] ?? null); }
  getBoundingClientRect() { if (dirty) { stats.forcedLayouts++; dirty = false; } return { height: 40 }; }
  animate() { stats.animations++; return { finished: new Promise(r => setTimeout(r, 100)) }; }
  remove() { const i = this.log.children.indexOf(this); if (i >= 0) { this.log.children.splice(i, 1); dirty = true; } }
}

class FakeLog {
  children = [];
  querySelector(sel) { const id = /data-message-id="([^"]+)"/.exec(sel)?.[1]; return this.children.find(r => r.dataset.messageId === id) ?? null; }
  get scrollHeight() { if (dirty) { stats.forcedLayouts++; dirty = false; } return 1000; }
}

class Semaphore {
  #chain = Promise.resolve();
  add(fn, ...args) { const p = this.#chain.then(() => fn(...args)); this.#chain = p.catch(() => {}); return p; }
}

class ChatLog {
  rendered = true;
  isPopout = false;
  popout = null;
  #lastId = null;
  #renderingQueue = new Semaphore();
  constructor() { this.log = new FakeLog(); this.element = this.log; }
  get lastId() { return this.#lastId; }
  renderAll(ids) { this.log.children = ids.map(id => new FakeRow(this.log, id)); this.#lastId = ids[0] ?? null; }
  deleteMessage(messageId, options = {}) { return this.#renderingQueue.add(this.#deleteMessage.bind(this), messageId, options); }
  #deleteMessage(messageId, { deleteAll = false } = {}) {
    if (!this.rendered) return;
    const li = this.element.querySelector(`.message[data-message-id="${messageId}"]`);
    if (!li) return;
    if (deleteAll) this.#lastId = null;
    else if (messageId === this.#lastId) this.#lastId = li.nextElementSibling?.dataset.messageId ?? null;
    li.classList.add("deleting");
    li.animate({ height: [`${li.getBoundingClientRect().height}px`, "0"] }, { duration: 100 }).finished.then(() => {
      li.remove();
      void this.log.scrollHeight; // #onScrollLog reads the scroll position
    });
    this.popout?.deleteMessage(messageId, { deleteAll });
  }
}

class Messages extends Map {
  get contents() { return [...this.values()]; }
}

const hooks = {};
globalThis.Hooks = {
  once: (name, fn) => (hooks[name] ??= []).push(fn),
  on: (name, fn) => (hooks[name] ??= []).push(fn),
  call: name => (hooks[name] ?? []).forEach(fn => fn())
};
class Field { constructor(o) { Object.assign(this, o); } }
globalThis.foundry = { data: { fields: { NumberField: Field, BooleanField: Field } }, applications: { sidebar: { tabs: { ChatLog } } } };

const settings = new Map();
globalThis.game = {
  settings: { register: (m, k, cfg) => settings.set(`${m}.${k}`, cfg.default), get: (m, k) => settings.get(`${m}.${k}`), set: (m, k, v) => settings.set(`${m}.${k}`, v) },
  messages: new Messages(),
  user: { isGM: true },
  users: { activeGM: { isSelf: true } },
  modules: new Map(),
  i18n: { localize: k => k }
};
globalThis.ui = { chat: new ChatLog(), notifications: { warn: () => {} } };

let serverDelay = 5;
let failNext = 0;
globalThis.CONFIG = {
  ChatMessage: {
    documentClass: {
      async deleteDocuments(ids, operation) {
        stats.serverCalls.push([...ids]);
        if (serverDelay >= 0) await new Promise(r => setTimeout(r, serverDelay)); else await null;
        if (failNext > 0) { failNext--; stats.serverErrors++; throw new Error("simulated socket error"); }
        const missing = ids.find(id => !game.messages.has(id));
        if (missing) { stats.serverErrors++; throw new Error(`ChatMessage "${missing}" does not exist!`); }
        for (const id of ids) game.messages.delete(id);         // collection.delete first,
        for (const id of ids) ui.chat.deleteMessage(id, operation); // then _onDelete for each
        return ids;
      }
    }
  }
};

const { Pruner, MODULE_ID, pruning } = await import("../scripts/chat-pruner.js");
Hooks.call("init");

let nextId = 0;
function seed(n) {
  const ids = [];
  for (let i = 0; i < n; i++) { const id = `m${String(nextId++).padStart(5, "0")}`; game.messages.set(id, { id }); ids.push(id); }
  ui.chat.renderAll([...game.messages.keys()]);
  return ids;
}
const settle = (ms = 250) => new Promise(r => setTimeout(r, ms));

beforeEach(() => {
  game.messages.clear();
  ui.chat = new ChatLog();
  Object.assign(stats, { forcedLayouts: 0, animations: 0, serverCalls: [], serverErrors: 0 });
  dirty = false;
  failNext = 0;
  serverDelay = 5;
  pruning.clear();
  game.user.isGM = true;
  game.users.activeGM = { isSelf: true };
  game.settings.set(MODULE_ID, "limit", 30);
  game.settings.set(MODULE_ID, "batch", 10);
  Pruner.running = false; Pruner.rerun = false;
});

/* ------------------------------------------------------------------ */

test("deletes the oldest messages down to the limit in one request", async () => {
  const ids = seed(40);
  await Pruner.prune();
  await settle();
  assert.equal(stats.serverCalls.length, 1);
  assert.deepEqual(stats.serverCalls[0], ids.slice(0, 10));
  assert.equal(game.messages.size, 30);
  assert.deepEqual(ui.chat.log.children.map(r => r.dataset.messageId), ids.slice(10));
});

test("keeps Foundry's oldest-rendered pointer valid", async () => {
  const ids = seed(40);
  await Pruner.prune();
  await settle();
  assert.equal(ui.chat.lastId, ids[10]);
});

test("a batch of pruned rows costs about one layout pass and no animation", async () => {
  seed(40);
  await Pruner.prune();
  await settle();
  assert.equal(stats.animations, 0);
  assert.ok(stats.forcedLayouts <= 1, `forced layouts: ${stats.forcedLayouts}`);
});

test("baseline: Foundry's normal path forces about two passes per row", async () => {
  const ids = seed(40);
  for (const id of ids.slice(0, 10)) game.messages.delete(id);
  for (const id of ids.slice(0, 10)) ui.chat.deleteMessage(id, {}); // no module flag
  await settle();
  assert.equal(stats.animations, 10);
  assert.ok(stats.forcedLayouts >= 15, `forced layouts: ${stats.forcedLayouts}`);
});

test("overlapping prunes never delete the same message twice", async () => {
  seed(45);
  serverDelay = 50;
  const a = Pruner.prune();
  const b = Pruner.prune(); // arrives while the first is still waiting on the server
  await Promise.all([a, b]);
  await settle(200);
  const all = stats.serverCalls.flat();
  assert.equal(new Set(all).size, all.length);
  assert.equal(stats.serverErrors, 0);
  assert.equal(game.messages.size, 30);
});

test("skips ids deleted by someone else in the meantime", async () => {
  const ids = seed(40);
  game.messages.delete(ids[0]); // e.g. the GM deleted it by hand
  game.messages.delete(ids[1]);
  await Pruner.prune();
  await settle();
  assert.equal(stats.serverErrors, 0);
  assert.ok(!stats.serverCalls.flat().includes(ids[0]));
  assert.equal(game.messages.size, 30);
});

test("retries once after a server error, then succeeds", async () => {
  seed(40);
  failNext = 1;
  await Pruner.prune();
  await settle();
  assert.equal(stats.serverCalls.length, 2);
  assert.equal(game.messages.size, 30);
});

test("does nothing on a player or a non-designated GM", async () => {
  seed(40);
  game.users.activeGM = { isSelf: false };
  await Pruner.prune();
  game.user.isGM = false;
  await Pruner.prune();
  assert.equal(stats.serverCalls.length, 0);
});

test("request() waits for a quiet moment and coalesces a burst into one prune", async () => {
  serverDelay = -1;
  mock.timers.enable({ apis: ["setTimeout", "Date"] });
  try {
    seed(39);
    for (let i = 0; i < 5; i++) { seed(1); Pruner.request(); mock.timers.tick(200); }
    assert.equal(stats.serverCalls.length, 0, "no prune during the burst");
    mock.timers.tick(1500);
    mock.timers.tick(1);
  } finally { mock.timers.reset(); }
  await settle();
  assert.equal(stats.serverCalls.length, 1);
  assert.equal(game.messages.size, 30);
});

test("request() is a no-op below limit + batch", async () => {
  seed(39);
  Pruner.request();
  assert.equal(Pruner.timer, null);
});

test("batch 0 prunes as soon as the log goes over the limit", async () => {
  game.settings.set(MODULE_ID, "batch", 0);
  seed(31);
  await Pruner.prune();
  await settle();
  assert.equal(game.messages.size, 30);
});

test("popout logs get the fast path too", async () => {
  const ids = seed(40);
  const pop = new ChatLog(); pop.isPopout = true; pop.renderAll(ids);
  ui.chat.popout = pop;
  await Pruner.prune();
  await settle();
  assert.equal(stats.animations, 0);
  assert.equal(pop.log.children.length, 30);
});
