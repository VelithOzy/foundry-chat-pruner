/**
 * Chat Pruner: keeps the chat log short so Foundry stays fast during long sessions.
 *
 * How it stays cheap:
 *  - One designated GM prunes (game.users.activeGM), so two GMs never race each other.
 *  - Pruning waits for a quiet moment (no new message for QUIET_MS, then browser idle time),
 *    so it never competes with a roll, Dice So Nice, or automation running on the same message.
 *  - It deletes in batches: the log may grow to limit + batch, then drops back to limit in a
 *    single deleteDocuments request, instead of one request per new message.
 *  - Ids are re-checked right before the request and only one prune runs at a time, so it never
 *    asks the server to delete a message that is already gone ("ChatMessage X does not exist").
 *  - On every client, pruned rows are removed without Foundry's per-row measure + height
 *    animation, which each force a full style/layout pass. A batch costs about one pass, not 2 per row.
 */

export const MODULE_ID = "velith-chat-pruner";
const OLD_MODULE_ID = "depruner-chat-message-remover";

const QUIET_MS = 1500;      // wait this long after the last new message before pruning
const MAX_WAIT_MS = 10000;  // but never postpone a needed prune longer than this
const CHUNK_SIZE = 250;     // ids per delete request (only matters for the first prune of a huge log)
const FLUSH_TIMEOUT_MS = 3000;
const LIGHT_STYLE_ID = `${MODULE_ID}-lightweight`;

const log = (...args) => console.log(`${MODULE_ID} |`, ...args);

/* -------------------------------------------- */
/*  Pruning (designated GM only)                */
/* -------------------------------------------- */

export const Pruner = {
  timer: null,
  firstRequestAt: 0,
  running: false,
  rerun: false,

  get limit() {
    return Math.max(1, Math.floor(Number(game.settings.get(MODULE_ID, "limit")) || 30));
  },

  get batch() {
    return Math.max(0, Math.floor(Number(game.settings.get(MODULE_ID, "batch")) || 0));
  },

  /** The log is pruned once it reaches limit + batch messages (limit + 1 when batch is 0). */
  get threshold() {
    return this.limit + Math.max(1, this.batch);
  },

  isPruner() {
    return !!game.user?.isGM && !!game.users?.activeGM?.isSelf;
  },

  /** Cheap enough to call on every new message: a size check, then a timer. */
  request() {
    if (!this.isPruner() || (game.messages.size < this.threshold)) return;
    const now = Date.now();
    if (this.timer === null) this.firstRequestAt = now;
    else clearTimeout(this.timer);
    const overdue = (now - this.firstRequestAt) >= MAX_WAIT_MS;
    this.timer = setTimeout(() => {
      this.timer = null;
      whenIdle(() => this.prune());
    }, overdue ? 0 : QUIET_MS);
  },

  async prune() {
    if (this.running) {
      this.rerun = true;
      return;
    }
    if (!this.isPruner()) return;
    const excess = game.messages.size - this.limit;
    if (excess <= 0) return;

    this.running = true;
    try {
      // Collection order is the chat log's display order: oldest first.
      const ids = [];
      for (const message of game.messages.values()) {
        ids.push(message.id);
        if (ids.length >= excess) break;
      }
      for (let i = 0; i < ids.length; i += CHUNK_SIZE) {
        await deleteMessages(ids.slice(i, i + CHUNK_SIZE));
      }
    } catch (err) {
      console.warn(`${MODULE_ID} | Pruning failed; it will try again after the next message.`, err);
    } finally {
      this.running = false;
      if (this.rerun) {
        this.rerun = false;
        this.request();
      }
    }
  }
};

/** Delete one chunk, skipping ids that disappeared meanwhile; retry once if the server refuses. */
async function deleteMessages(ids, retried = false) {
  const live = ids.filter(id => game.messages.has(id));
  if (!live.length) return;
  for (const id of live) pruning.add(id);
  try {
    await getDocumentClass("ChatMessage").deleteDocuments(live, {[MODULE_ID]: true});
  } catch (err) {
    for (const id of live) if (game.messages.has(id)) pruning.delete(id);
    if (retried) throw err;
    await deleteMessages(ids, true);
  }
}

function getDocumentClass(name) {
  return CONFIG[name]?.documentClass ?? globalThis[name]?.implementation ?? globalThis[name];
}

function whenIdle(fn) {
  if (typeof globalThis.requestIdleCallback === "function") globalThis.requestIdleCallback(() => fn(), {timeout: 1000});
  else setTimeout(fn, 0);
}

/* -------------------------------------------- */
/*  Fast row removal (every client)             */
/* -------------------------------------------- */

/** Ids this client knows are being pruned. Popout logs are told about a deletion without the flag. */
export const pruning = new Set();
let openBatch = null;

const ZERO_RECT = Object.freeze({x: 0, y: 0, top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0});

/**
 * Wraps ChatLog#deleteMessage. Foundry's private #deleteMessage adds a class, reads the row's size
 * (a forced style + layout pass), animates its height to 0 for 100 ms, then removes it and reads
 * the scroll position (another forced pass). For pruned rows, usually far above the visible area,
 * that work is pure cost. Foundry still runs its own bookkeeping (the oldest-rendered-message
 * pointer, the notification copy, the popout); only the measurement and animation are skipped, and
 * every row of the batch is detached at once so the batch costs about one style + layout pass.
 */
export function fastDeleteMessage(wrapped, messageId, options = {}) {
  const flagged = !!options?.[MODULE_ID] || pruning.has(messageId);
  if (!flagged || !this.rendered) return wrapped(messageId, options);

  pruning.add(messageId);
  const batch = openBatch ??= createBatch();
  batch.ids.push(messageId);
  const row = this.element?.querySelector(`.message[data-message-id="${messageId}"]`);
  if (row) {
    row.getBoundingClientRect = () => ZERO_RECT;
    row.animate = () => ({finished: batch.gate});
    batch.rows.push(row);
  }
  const done = wrapped(messageId, options);
  batch.pending.push(done);
  return done;
}

function createBatch() {
  let open;
  const gate = new Promise(resolve => open = resolve);
  const batch = {ids: [], rows: [], pending: [], gate, open};
  // One delete operation calls deleteMessage for all its rows synchronously, so the batch
  // is complete by the next microtask.
  queueMicrotask(() => {
    if (openBatch === batch) openBatch = null;
    flushBatch(batch);
  });
  return batch;
}

async function flushBatch(batch) {
  const settled = await Promise.race([
    Promise.allSettled(batch.pending).then(() => true),
    new Promise(resolve => setTimeout(() => resolve(false), FLUSH_TIMEOUT_MS))
  ]);
  // Detach every row in one burst, only once Foundry has finished its bookkeeping for them.
  // If the chat's render queue is stuck behind something else, leave the rows alone: Foundry
  // removes each one itself when it gets to it, with the gate already open.
  if (settled) for (const row of batch.rows) row.remove();
  batch.open();
  setTimeout(() => {
    for (const id of batch.ids) pruning.delete(id);
  }, 5000);
}

function installFastDelete() {
  const ChatLog = foundry.applications?.sidebar?.tabs?.ChatLog;
  if (typeof ChatLog?.prototype?.deleteMessage !== "function") {
    log("ChatLog#deleteMessage not found; pruned rows will be removed the normal way.");
    return;
  }
  if (globalThis.libWrapper) {
    globalThis.libWrapper.register(MODULE_ID, "foundry.applications.sidebar.tabs.ChatLog.prototype.deleteMessage",
      fastDeleteMessage, "WRAPPER");
  } else {
    const original = ChatLog.prototype.deleteMessage;
    ChatLog.prototype.deleteMessage = function(...args) {
      return fastDeleteMessage.call(this, original.bind(this), ...args);
    };
  }
}

/* -------------------------------------------- */
/*  Lightweight chat rendering (opt-in, client) */
/* -------------------------------------------- */

/**
 * Lets the browser skip style, layout and paint for chat messages that are off-screen.
 * Experimental: content-visibility also clips anything a message draws outside its own box.
 */
function setLightweight(enabled) {
  const existing = document.getElementById(LIGHT_STYLE_ID);
  if (!enabled) {
    existing?.remove();
    return;
  }
  if (existing) return;
  const style = document.createElement("style");
  style.id = LIGHT_STYLE_ID;
  style.textContent = ".chat-log > li.message { content-visibility: auto; contain-intrinsic-size: auto 120px; }";
  document.head.append(style);
}

/* -------------------------------------------- */
/*  Hooks                                       */
/* -------------------------------------------- */

Hooks.once("init", () => {
  const {NumberField, BooleanField} = foundry.data.fields;

  game.settings.register(MODULE_ID, "limit", {
    name: `${MODULE_ID}.settings.limit.name`,
    hint: `${MODULE_ID}.settings.limit.hint`,
    scope: "world",
    config: true,
    type: new NumberField({required: true, nullable: false, integer: true, min: 1, initial: 30}),
    default: 30,
    onChange: () => Pruner.request()
  });

  game.settings.register(MODULE_ID, "batch", {
    name: `${MODULE_ID}.settings.batch.name`,
    hint: `${MODULE_ID}.settings.batch.hint`,
    scope: "world",
    config: true,
    type: new NumberField({required: true, nullable: false, integer: true, min: 0, initial: 10}),
    default: 10,
    onChange: () => Pruner.request()
  });

  game.settings.register(MODULE_ID, "lightweight", {
    name: `${MODULE_ID}.settings.lightweight.name`,
    hint: `${MODULE_ID}.settings.lightweight.hint`,
    scope: "client",
    config: true,
    type: new BooleanField({initial: false}),
    default: false,
    onChange: value => setLightweight(value)
  });

  installFastDelete();
});

Hooks.once("ready", () => {
  setLightweight(game.settings.get(MODULE_ID, "lightweight"));
  if (!game.user.isGM) return;
  if (game.modules.get(OLD_MODULE_ID)?.active) {
    ui.notifications.warn(game.i18n.localize(`${MODULE_ID}.warnings.oldModule`), {permanent: true});
  }
  Hooks.on("createChatMessage", () => Pruner.request());
  Pruner.request(); // the world may already be over the limit
});
