import { prisma } from "@/lib/prisma";

/**
 * Atomic fixed-window counters backed by the "SendCounter" table.
 *
 * Each reservation is a single INSERT ... ON CONFLICT DO UPDATE ... WHERE
 * statement, so Postgres serialises concurrent requests on the row lock and
 * the cap cannot be exceeded by parallel requests (unlike read-modify-write
 * on a JSON column). RETURNING yields a row only when the slot was granted.
 *
 * NOTE: intentionally self-contained; can be unified with other DB-backed
 * limiters later.
 *
 * Positional contract of the $queryRaw values: [key, windowSeconds, windowSeconds, windowSeconds, limit]
 * (the unit test fake relies on it).
 */
export interface LimitSpec {
  key: string;
  limit: number;
  windowSeconds: number;
}

async function reserveOne({ key, limit, windowSeconds }: LimitSpec): Promise<boolean> {
  const rows = await prisma.$queryRaw<{ count: number }[]>`
    INSERT INTO "SendCounter" ("key", "count", "windowStart")
    VALUES (${key}, 1, (NOW() AT TIME ZONE 'UTC'))
    ON CONFLICT ("key") DO UPDATE SET
      "count" = CASE
        WHEN "SendCounter"."windowStart" <= (NOW() AT TIME ZONE 'UTC') - make_interval(secs => ${windowSeconds}::double precision)
        THEN 1 ELSE "SendCounter"."count" + 1 END,
      "windowStart" = CASE
        WHEN "SendCounter"."windowStart" <= (NOW() AT TIME ZONE 'UTC') - make_interval(secs => ${windowSeconds}::double precision)
        THEN (NOW() AT TIME ZONE 'UTC') ELSE "SendCounter"."windowStart" END
    WHERE "SendCounter"."windowStart" <= (NOW() AT TIME ZONE 'UTC') - make_interval(secs => ${windowSeconds}::double precision)
       OR "SendCounter"."count" < ${limit}
    RETURNING "count"`;
  return rows.length > 0;
}

export async function releaseOne(key: string): Promise<void> {
  await prisma.$executeRaw`
    UPDATE "SendCounter" SET "count" = GREATEST("count" - 1, 0) WHERE "key" = ${key}`;
}

export type ReserveResult =
  | { ok: true; keys: string[] }
  | { ok: false; blockedKey: string };

/** Reserve one slot on every spec, or none (rolls back partial grants). */
export async function reserveAll(specs: LimitSpec[]): Promise<ReserveResult> {
  const granted: string[] = [];
  for (const spec of specs) {
    let ok = false;
    try {
      ok = await reserveOne(spec);
    } catch (err) {
      await releaseAll(granted);
      throw err;
    }
    if (!ok) {
      await releaseAll(granted);
      return { ok: false, blockedKey: spec.key };
    }
    granted.push(spec.key);
  }
  return { ok: true, keys: granted };
}

export async function releaseAll(keys: string[]): Promise<void> {
  await Promise.all(keys.map((k) => releaseOne(k).catch(() => undefined)));
}
