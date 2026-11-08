import { z } from 'zod';

/** Fixed bounds of one question; the record length limit is `systemOne.maxStateChars`. */
export const SYSTEM_ONE_MAX_OPTIONS = 12;
export const SYSTEM_ONE_MAX_TEXT_LENGTH = 500;

const text = z.string().trim().min(1).max(SYSTEM_ONE_MAX_TEXT_LENGTH);

const choiceQuestionSchema = z.object({
  type: z.literal('choice'),
  instructions: text,
  criteria: z.record(z.string().trim().min(1).max(100), text).refine((criteria) => {
    const size = Object.keys(criteria).length;
    return size >= 2 && size <= SYSTEM_ONE_MAX_OPTIONS;
  }),
});

const yesNoQuestionSchema = z.object({
  type: z.literal('noul'),
  instructions: text,
  criteria: z.object({ true: text.optional(), false: text.optional() }).optional(),
});

const scoreQuestionSchema = z.object({
  type: z.literal('score'),
  instructions: text,
  criteria: z.array(text).min(2).max(SYSTEM_ONE_MAX_OPTIONS),
});

export const systemOneQuestionSchema = z.discriminatedUnion('type', [
  choiceQuestionSchema,
  yesNoQuestionSchema,
  scoreQuestionSchema,
]);

export const systemOneRequestSchema = z.object({
  state: z.string().trim().min(1),
  question: systemOneQuestionSchema,
  attention_mode: z.enum(['one-way', 'two-way']).optional(),
});

/** Only these fields reach the client, whatever else the decision service returns. */
export const systemOneResponseSchema = z.object({
  type: z.enum(['choice', 'noul', 'score']),
  confidence: z.number(),
  probabilities: z.record(z.string(), z.number()),
  choice: z.string().optional(),
  noul: z.number().optional(),
  score: z.number().optional(),
  legend: z.record(z.string(), z.string()).nullish(),
  attention_mode: z.string().nullish(),
  input_tokens: z.number().optional(),
  latency_ms: z.number().optional(),
});

export type TSystemOneQuestion = z.infer<typeof systemOneQuestionSchema>;
export type TSystemOneRequest = z.infer<typeof systemOneRequestSchema>;
export type TSystemOneResponse = z.infer<typeof systemOneResponseSchema>;

/** Stable codes of a failed decision, so the UI maps each to localized copy. */
export type TSystemOneErrorCode =
  | 'invalid_request'
  | 'too_long'
  | 'disabled'
  | 'busy'
  | 'timeout'
  | 'unavailable';
