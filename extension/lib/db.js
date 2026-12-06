import { compactRecord, expandRecord } from "./core.js";

// The project was renamed three times. A browser that upgraded still holds its markers
// under an earlier database name, so the first start after a rename copies that database
// into the current one. The old copy is left in place: it is a few hundred kilobytes and
// keeping it makes the migration repeatable if it is ever interrupted.
const LEGACY_DB_NAMES = Object.freeze(["biliadskip-v1", "biliskip-v1", "skipad-v1"]);

function readAllStores(db) {
  return Promise.all(
    Array.from(db.objectStoreNames).map(
      (store) =>
        new Promise((resolve, reject) => {
          const request = db.transaction(store, "readonly").objectStore(store).getAll();
          request.onsuccess = () => resolve([store, request.result]);
          request.onerror = () => reject(request.error);
        }),
    ),
  );
}

function writeAllStores(db, dump) {
  return Promise.all(
    Object.entries(dump).map(
      ([store, rows]) =>
        new Promise((resolve, reject) => {
          const transaction = db.transaction(store, "readwrite");
          const object = transaction.objectStore(store);
          for (const row of rows) {
            object.put(store === "records" ? compactRecord(row) : row);
          }
          transaction.oncomplete = () => resolve();
          transaction.onerror = () => reject(transaction.error);
          transaction.onabort = () =>
            reject(transaction.error || new Error("数据库迁移事务已中止。"));
        }),
    ),
  );
}

export class LocalDB {
  constructor(factory = globalThis.indexedDB, name = "reelskip-v1") {
    this.factory = factory;
    this.name = name;
    this.pending = null;
    this.legacy = null;
  }
  // Copy an earlier database into `this.name` once. Returns false when there is nothing
  // to adopt, when the current database already exists, or when the browser cannot
  // enumerate databases; a failed read leaves the old database untouched for a retry.
  async adoptLegacyDatabase() {
    if (typeof this.factory?.databases !== "function") {
      return false;
    }
    let names;
    try {
      names = (await this.factory.databases()).map((row) => row?.name);
    } catch {
      return false;
    }
    if (names.includes(this.name)) {
      return false;
    }
    const legacy = LEGACY_DB_NAMES.find((name) => names.includes(name));
    if (!legacy) {
      return false;
    }
    const db = await new Promise((resolve, reject) => {
      const request = this.factory.open(legacy);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    try {
      this.legacy = Object.fromEntries(await readAllStores(db));
    } finally {
      db.close();
    }
    return true;
  }
  open() {
    if (this.pending) {
      return this.pending;
    }
    this.pending = (async () => {
      try {
        await this.adoptLegacyDatabase();
        const db = await this.connect();
        if (this.legacy) {
          await writeAllStores(db, this.legacy);
          this.legacy = null;
        }
        return db;
      } catch (error) {
        this.pending = null;
        this.legacy = null;
        throw error;
      }
    })();
    return this.pending;
  }
  connect() {
    return new Promise((resolve, reject) => {
      const request = this.factory.open(this.name, 2);
      request.onupgradeneeded = (event) => {
        const db = request.result;
        if (event.oldVersion < 1) {
          const records = db.createObjectStore("records", { keyPath: "key" });
          records.createIndex("createdAt", "createdAt");
          db.createObjectStore("contexts", { keyPath: "route" });
          db.createObjectStore("jobs", { keyPath: "route" });
          db.createObjectStore("outbox", { keyPath: "id" });
          db.createObjectStore("events", { keyPath: "id", autoIncrement: true });
        }
        if (event.oldVersion < 2) {
          db.createObjectStore("transcripts", { keyPath: "key" });
        }
      };
      request.onsuccess = () => {
        request.result.onversionchange = () => request.result.close();
        resolve(request.result);
      };
      request.onerror = () => {
        this.pending = null;
        reject(request.error);
      };
      request.onblocked = () => reject(new Error("本地数据库正在升级，请刷新扩展页面。"));
    });
  }
  async execute(store, mode, operation) {
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const transaction = db.transaction(store, mode);
      let result;
      try {
        const request = operation(transaction.objectStore(store));
        if (request) {
          request.onsuccess = () => {
            result = request.result;
          };
        }
      } catch (error) {
        transaction.abort();
        reject(error);
        return;
      }
      transaction.oncomplete = () => resolve(result);
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error || new Error("数据库事务已中止。"));
    });
  }
  // The `records` store persists the compact v2 format and expands it back to the
  // full in-memory shape on read. Every other store round-trips verbatim.
  get(store, key) {
    return this.execute(store, "readonly", (object) => object.get(key)).then((row) =>
      store === "records" ? expandRecord(row) : row,
    );
  }
  put(store, value) {
    const row = store === "records" ? compactRecord(value) : value;
    return this.execute(store, "readwrite", (object) => object.put(row));
  }
  all(store) {
    return this.execute(store, "readonly", (object) => object.getAll()).then((rows) =>
      store === "records" ? rows.map(expandRecord) : rows,
    );
  }
  // Every stored record for a BV part, matched on the compact `bp` handle only (no
  // transcript fingerprint). Used by the BV-first fast path; results are expanded to
  // the full in-memory shape. Legacy v1 rows lack `bp`, so fall back to scanning video.
  recordsByVideo(bvid, page) {
    const bp = `${bvid}:p${page}`;
    return this.execute("records", "readonly", (object) => object.getAll()).then((rows) =>
      rows
        .filter((row) =>
          row.v === 2 ? row.bp === bp : row.video?.bvid === bvid && row.video?.page === page,
        )
        .map(expandRecord),
    );
  }
  remove(store, key) {
    return this.execute(store, "readwrite", (object) => object.delete(key));
  }
  // One-off rewrite of legacy v1 records into the compact v2 layout. `put()` only
  // compacts on write, so rows saved before v2 stay bulky forever; this walks the
  // store once and rewrites them. Idempotent (v2 rows are skipped) and safe to call
  // on every startup. Rows without a usable video identity are left alone rather
  // than rewritten into a `bp` of "undefined:pundefined".
  async compactStoredRecords() {
    const rows = await this.execute("records", "readonly", (object) => object.getAll());
    const legacy = rows.filter(
      (row) =>
        row && row.v !== 2 && typeof row.key === "string" && row.video?.bvid && row.video?.page,
    );
    if (legacy.length === 0) {
      return { migrated: 0, skipped: rows.length };
    }
    await this.execute("records", "readwrite", (object) => {
      for (const row of legacy) {
        object.put(compactRecord(row));
      }
    });
    return { migrated: legacy.length, skipped: rows.length - legacy.length };
  }
  // Drop cached transcripts + stored contexts older than `days`. `contexts` and
  // `transcripts` hold the full subtitle bodies (the bulk of local storage); markers
  // in `records` are never touched. days<=0 disables cleanup. Returns {contexts,transcripts}.
  async pruneTranscripts(days, now = Date.now()) {
    if (!(Number.isFinite(days) && days > 0)) {
      return { contexts: 0, transcripts: 0 };
    }
    const cutoff = now - days * 24 * 60 * 60 * 1000;
    const prune = async (store, stamp) => {
      const rows = await this.all(store);
      const stale = rows.filter((row) => Number(row?.[stamp] ?? row?.createdAt ?? 0) < cutoff);
      await Promise.all(
        stale.map((row) => this.remove(store, row[store === "contexts" ? "route" : "key"])),
      );
      return stale.length;
    };
    const contexts = await prune("contexts", "fetchedAt");
    const transcripts = await prune("transcripts", "createdAt");
    return { contexts, transcripts };
  }
  // Drop outbox receipts that can never be delivered: a failed row written for a
  // host the user has since replaced (or for a retired public service). The sweep in
  // service.js keys "already sent" on `${origin}:${candidate.id}`, so these rows are
  // dead weight that also inflate the pending-upload count forever. Rows belonging to
  // the current origin are kept so their real failures still retry.
  async pruneOutbox(origin) {
    const rows = await this.all("outbox");
    // Without a configured host nothing is known to be stale, so nothing is dropped.
    const stale = origin
      ? rows.filter((row) => row?.status !== "sent" && row?.origin !== origin)
      : [];
    await Promise.all(stale.map((row) => this.remove("outbox", row.id)));
    return { removed: stale.length, kept: rows.length - stale.length };
  }
  async log(event) {
    await this.put("events", { ...event, time: Date.now() });
    const rows = await this.all("events");
    if (rows.length > 200) {
      await Promise.all(
        rows.slice(0, rows.length - 200).map((row) => this.remove("events", row.id)),
      );
    }
  }
  async recoverJobs() {
    for (const job of await this.all("jobs")) {
      if (job.status === "running") {
        await this.put("jobs", {
          ...job,
          status: "error",
          stage: "interrupted",
          message: "上次分析已中断，请手动重试；此前请求可能产生 API 用量。",
          updatedAt: Date.now(),
        });
      }
    }
  }
  async stats() {
    const [records, events, outbox] = await Promise.all([
      this.all("records"),
      this.all("events"),
      this.all("outbox"),
    ]);
    return {
      records: records.length,
      cacheHits: events.filter((event) => event.type === "cache-hit").length,
      apiCalls: events.filter((event) => event.type === "api-call").length,
      pendingUploads: outbox.filter((row) => row.status !== "sent").length,
    };
  }
  async clearRecords() {
    // Secrets/settings are in chrome.storage, outside this database operation.
    await Promise.all(
      ["records", "contexts", "outbox", "transcripts"].map((store) =>
        this.execute(store, "readwrite", (object) => object.clear()),
      ),
    );
  }
}
