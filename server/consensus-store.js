import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { CacheStore } from "./store.js";
import { HttpError, payloadHash } from "./validation.js";
import { normalizeIp } from "./config.js";

const REQUIRED_SOURCES = 2;

function fingerprint(payload) {
  // Prose may differ between runs. All skip-relevant boundaries and confidence
  // must agree exactly; a low-confidence vote cannot endorse a high-confidence ad.
  return payloadHash({
    duration: payload.video.duration,
    ads: payload.labels.segments.map((segment, index) => ({
      start_id: segment.start_id,
      end_id: segment.end_id,
      confidence: segment.confidence,
      start: payload.segments[index].start,
      end: payload.segments[index].end,
    })),
    sections: (payload.sections || []).map(({ start, end }) => ({ start, end })),
  });
}

function network(value) {
  const ip = normalizeIp(value.replace(/\/64$/, ""));
  if (ip.includes(":")) {
    return ip.split(":").slice(0, 4).join(":");
  }
  return ip.split(".").slice(0, 3).join(".");
}

// Only this policy store is used by the public server. CacheStore remains the
// low-level legacy storage primitive used for migrations and controlled fixtures.
export class ConsensusStore extends CacheStore {
  constructor(filename, { enabled = false } = {}) {
    super(filename);
    this.consensusEnabled = enabled;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS consensus_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS candidates (
        id TEXT PRIMARY KEY, cache_key TEXT NOT NULL, request_hash TEXT NOT NULL,
        fingerprint TEXT NOT NULL, payload TEXT NOT NULL, created_at INTEGER NOT NULL,
        UNIQUE(cache_key, fingerprint)
      );
      CREATE TABLE IF NOT EXISTS candidate_sources (
        cache_key TEXT NOT NULL, source_hash TEXT NOT NULL, fingerprint TEXT NOT NULL,
        last_seen INTEGER NOT NULL, PRIMARY KEY(cache_key, source_hash)
      );
      CREATE INDEX IF NOT EXISTS candidate_sources_votes
        ON candidate_sources(cache_key, fingerprint);
      CREATE TABLE IF NOT EXISTS error_reports (
        id TEXT PRIMARY KEY, original_id TEXT NOT NULL, candidate_id TEXT NOT NULL,
        source_hash TEXT NOT NULL, created_at INTEGER NOT NULL,
        UNIQUE(original_id, candidate_id, source_hash)
      );
      CREATE TABLE IF NOT EXISTS moderation_events (
        sequence INTEGER PRIMARY KEY, candidate_id TEXT NOT NULL,
        action TEXT NOT NULL, reason TEXT NOT NULL, previous_payload TEXT,
        created_at INTEGER NOT NULL
      );
    `);
    this.db
      .prepare("INSERT OR IGNORE INTO consensus_settings(key, value) VALUES ('salt', ?)")
      .run(randomBytes(32).toString("hex"));
    this.sourceSalt = this.db
      .prepare("SELECT value FROM consensus_settings WHERE key = 'salt'")
      .get().value;
  }

  save(cacheKey, requestHash, payload, ip, now) {
    const reported = this.db
      .prepare(
        `SELECT 1 FROM error_reports e JOIN candidates c ON c.id = e.candidate_id
      WHERE c.cache_key = ? LIMIT 1`,
      )
      .get(cacheKey);
    if (!this.consensusEnabled && !reported) {
      return super.save(cacheKey, requestHash, payload, ip, now);
    }
    return this.collect(cacheKey, requestHash, payload, ip, now);
  }

  saveReport(originalKey, cacheKey, payload, ip, now) {
    const original = this.db
      .prepare("SELECT * FROM records WHERE cache_key = ? AND active = 1")
      .get(originalKey);
    if (!original) {
      throw new HttpError(
        404,
        "REPORT_TARGET_MISSING",
        "被报告的共享标记已不存在或已更新，请刷新后重试。",
      );
    }
    if (Math.abs(JSON.parse(original.payload).video.duration - payload.video.duration) > 2) {
      throw new HttpError(400, "REPORT_VIDEO_MISMATCH", "纠错视频时长与原标记不一致。");
    }
    return this.collect(cacheKey, payloadHash(payload), payload, ip, now, original.id);
  }

  collect(cacheKey, requestHash, payload, ip, now, report = false) {
    return this.transaction(() => {
      const previous = this.db.prepare("SELECT * FROM records WHERE cache_key = ?").get(cacheKey);
      const signature = fingerprint(payload);
      if (previous) {
        if (!previous.active) {
          throw new HttpError(410, "REVOKED", "该缓存记录已由维护者撤销。");
        }
        if (!report && fingerprint(JSON.parse(previous.payload)) === signature) {
          return {
            created: false,
            receipt: {
              schema_version: 1,
              status: "accepted",
              submission_id: previous.id,
            },
          };
        }
      }
      let candidate = this.db
        .prepare("SELECT * FROM candidates WHERE cache_key = ? AND fingerprint = ?")
        .get(cacheKey, signature);
      const created = !candidate;
      if (!candidate) {
        const { count } = this.db
          .prepare("SELECT COUNT(*) AS count FROM candidates WHERE cache_key = ?")
          .get(cacheKey);
        const total = this.db.prepare("SELECT COUNT(*) AS count FROM candidates").get().count;
        if (count >= 8 || total >= 10000) {
          throw new HttpError(429, "CANDIDATE_LIMIT", "该视频待审核候选已达上限，请稍后再试。");
        }
        candidate = {
          id: randomUUID(),
          cache_key: cacheKey,
          request_hash: requestHash,
          fingerprint: signature,
          payload: JSON.stringify(payload),
          created_at: now,
        };
        this.db
          .prepare(
            "INSERT INTO candidates(id, cache_key, request_hash, fingerprint, payload, created_at) VALUES (?, ?, ?, ?, ?, ?)",
          )
          .run(candidate.id, cacheKey, requestHash, signature, candidate.payload, now);
      }
      // IP diversity is only a conservative abuse signal, not proof of distinct people.
      // Each /24 or /64 has at most one current vote for this cache identity.
      const source = createHmac("sha256", this.sourceSalt).update(network(ip)).digest("hex");
      this.db
        .prepare(
          `INSERT INTO candidate_sources(cache_key, source_hash, fingerprint, last_seen)
        VALUES (?, ?, ?, ?) ON CONFLICT(cache_key, source_hash) DO UPDATE SET
        fingerprint = excluded.fingerprint, last_seen = excluded.last_seen`,
        )
        .run(cacheKey, source, signature, now);
      const counts = this.db
        .prepare(
          "SELECT fingerprint, COUNT(*) AS votes FROM candidate_sources WHERE cache_key = ? GROUP BY fingerprint",
        )
        .all(cacheKey);
      const votes = counts.find((row) => row.fingerprint === signature)?.votes || 0;
      const others = Math.max(
        0,
        ...counts.filter((row) => row.fingerprint !== signature).map((row) => row.votes),
      );
      // Published results never change through anonymous votes. Conflicting results
      // stay queued for explicit local review rather than silently replacing a cache.
      if (report) {
        const count = this.db.prepare("SELECT COUNT(*) AS count FROM error_reports").get().count;
        const existing = this.db
          .prepare(
            "SELECT id FROM error_reports WHERE original_id = ? AND candidate_id = ? AND source_hash = ?",
          )
          .get(report, candidate.id, source);
        if (!existing && count >= 10000) {
          throw new HttpError(429, "REPORT_LIMIT", "待审核报告已达上限，请稍后再试。");
        }
        this.db
          .prepare(
            "INSERT OR IGNORE INTO error_reports(id, original_id, candidate_id, source_hash, created_at) VALUES (?, ?, ?, ?, ?)",
          )
          .run(randomUUID(), report, candidate.id, source, now);
      }
      const needsReview = this.db
        .prepare("SELECT 1 FROM error_reports WHERE candidate_id = ? LIMIT 1")
        .get(candidate.id);
      const publish =
        !needsReview && !report && !previous && votes >= REQUIRED_SOURCES && votes > others;
      if (publish) {
        this.db
          .prepare(
            "INSERT INTO records(cache_key, id, request_hash, payload, created_at) VALUES (?, ?, ?, ?, ?)",
          )
          .run(cacheKey, candidate.id, candidate.request_hash, candidate.payload, now);
        this.db
          .prepare("UPDATE ip_counts SET stored = stored + 1 WHERE ip = ? AND day = ?")
          .run(ip, Math.floor(now / 86400000));
        this.publicStatsCache = null;
      }
      return {
        created,
        receipt: {
          schema_version: 1,
          status: publish ? "accepted" : "pending",
          submission_id: candidate.id,
        },
      };
    });
  }

  prune(now) {
    const due = now >= this.nextCleanup;
    super.prune(now);
    if (!due) {
      return;
    }
    const cutoff = now - 7 * 86400000;
    this.transaction(() => {
      this.db.prepare(`DELETE FROM error_reports WHERE created_at < ?`).run(cutoff);
      this.db
        .prepare(
          `DELETE FROM candidates WHERE created_at < ?
        AND NOT EXISTS (SELECT 1 FROM records WHERE records.id = candidates.id)`,
        )
        .run(cutoff);
      this.db
        .prepare(
          `DELETE FROM candidate_sources WHERE last_seen < ? OR NOT EXISTS
        (SELECT 1 FROM candidates WHERE candidates.cache_key = candidate_sources.cache_key
         AND candidates.fingerprint = candidate_sources.fingerprint)`,
        )
        .run(cutoff);
    });
  }

  reportQueue() {
    return this.db
      .prepare(
        `SELECT e.id, e.original_id, e.candidate_id, e.created_at,
      r.payload AS original, c.payload AS candidate
      FROM error_reports e JOIN records r ON r.id = e.original_id
      JOIN candidates c ON c.id = e.candidate_id
      WHERE r.active = 1 AND NOT EXISTS (SELECT 1 FROM moderation_events m WHERE m.candidate_id = c.id)
      ORDER BY e.created_at LIMIT 100`,
      )
      .all()
      .map((row) => ({
        ...row,
        original: JSON.parse(row.original),
        candidate: JSON.parse(row.candidate),
      }));
  }

  reviewQueue() {
    return this.db
      .prepare(
        `SELECT c.*, (SELECT COUNT(*) FROM candidate_sources s
      WHERE s.cache_key = c.cache_key AND s.fingerprint = c.fingerprint) AS sources
      FROM candidates c WHERE NOT EXISTS (SELECT 1 FROM records r WHERE r.id = c.id)
      ORDER BY c.created_at, c.id LIMIT 100`,
      )
      .all()
      .map(({ payload, ...row }) => ({ ...row, payload: JSON.parse(payload) }));
  }

  // A local operator's reviewed correction outweighs anonymous agreement, but a
  // self-declared "manual" flag from an HTTP client never grants this authority.
  approve(id, reason, now = Date.now()) {
    if (typeof reason !== "string" || reason.trim().length < 3 || reason.length > 500) {
      throw new HttpError(400, "REVIEW_REASON", "审核需要填写3到500字的依据。");
    }
    return this.transaction(() => {
      const candidate = this.db.prepare("SELECT * FROM candidates WHERE id = ?").get(id);
      if (!candidate) {
        throw new HttpError(404, "CANDIDATE_MISSING", "候选记录不存在。");
      }
      const previous = this.db
        .prepare("SELECT * FROM records WHERE cache_key = ?")
        .get(candidate.cache_key);
      if (previous && !previous.active) {
        throw new HttpError(410, "REVOKED", "已撤销缓存不能通过审核重新发布。");
      }
      if (previous?.id !== candidate.id) {
        this.db
          .prepare(
            `INSERT INTO moderation_events(candidate_id, action, reason, previous_payload, created_at)
          VALUES (?, 'approve', ?, ?, ?)`,
          )
          .run(id, reason.trim(), previous?.payload || null, now);
        this.db
          .prepare(
            `INSERT INTO records(cache_key, id, request_hash, payload, created_at)
          VALUES (?, ?, ?, ?, ?) ON CONFLICT(cache_key) DO UPDATE SET
          id=excluded.id, request_hash=excluded.request_hash, payload=excluded.payload,
          created_at=excluded.created_at`,
          )
          .run(candidate.cache_key, id, candidate.request_hash, candidate.payload, now);
        this.db
          .prepare(
            `UPDATE records SET active = 0 WHERE id IN
          (SELECT original_id FROM error_reports WHERE candidate_id = ?) AND id != ?`,
          )
          .run(id, id);
        this.publicStatsCache = null;
      }
      return { schema_version: 1, status: "accepted", submission_id: id, reviewed: true };
    });
  }

  moderationHistory() {
    return this.db
      .prepare(
        `SELECT candidate_id, action, reason, created_at
      FROM moderation_events ORDER BY sequence DESC LIMIT 100`,
      )
      .all();
  }
}
