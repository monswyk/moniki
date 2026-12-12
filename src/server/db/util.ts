import { v7 as uuidv7 } from 'uuid';

/** New entity id: UUIDv7, stored as varchar(36) (docs/spec/02-data-model.md). */
export function newId(): string {
  return uuidv7();
}

/** Current time as epoch milliseconds, stored as bigint (docs/spec/02-data-model.md). */
export function nowMs(): number {
  return Date.now();
}
