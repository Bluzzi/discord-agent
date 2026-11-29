import type { AnyPgColumn } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { timestamp } from "drizzle-orm/pg-core";

export const utcNow = sql`(now() at time zone 'UTC')`;
export const columns = {
  createdAt: timestamp("created_at").notNull().default(utcNow),
  updatedAt: timestamp("updated_at").notNull().default(utcNow).$onUpdate(() => new Date()),
};

/**
 * Build the `onConflictDoUpdate` set that takes the inserted values of the given columns
 * and touches `updatedAt` only when one of them changes. The row is still returned by `returning`.
 */
export const setChangedColumns = (updatedAt: AnyPgColumn, changedColumns: Record<string, AnyPgColumn>) => {
  const excluded = (column: AnyPgColumn) => sql.raw(`excluded."${column.name}"`);
  const current = sql.join(Object.values(changedColumns).map((column) => sql`${column}`), sql`, `);
  const inserted = sql.join(Object.values(changedColumns).map(excluded), sql`, `);
  return {
    ...Object.fromEntries(Object.entries(changedColumns).map(([key, column]) => [key, excluded(column)])),
    updatedAt: sql`case when (${current}) is distinct from (${inserted}) then ${utcNow} else ${updatedAt} end`,
  };
};
