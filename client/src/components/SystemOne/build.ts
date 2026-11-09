import { systemOneRequestSchema } from 'librechat-data-provider';
import type { TSystemOneRequest, TSystemOneQuestion } from 'librechat-data-provider';

export type Row = { id: number; name: string; description: string };

export type Form = {
  record: string;
  type: TSystemOneQuestion['type'];
  instructions: string;
  rows: Row[];
  images?: string[];
  device?: 'cpu' | 'gpu';
};

/**
 * The request the form describes, or `null` while it is incomplete. The server checks the same
 * schema, so a form this accepts is one the server accepts.
 */
export function buildRequest({
  record,
  type,
  instructions,
  rows,
  images,
  device,
}: Form): TSystemOneRequest | null {
  const levels = rows.map((row) => row.description);
  const options = rows.map((row) => [row.name, row.description || row.name] as const);
  const criteria = {
    choice: Object.fromEntries(options),
    score: levels,
    noul: undefined,
    box: undefined,
  }[type];
  const parsed = systemOneRequestSchema.safeParse({
    state: record,
    question: { type, instructions, criteria },
    ...(images?.length ? { images } : {}),
    ...(device ? { device } : {}),
  });
  return parsed.success ? parsed.data : null;
}
