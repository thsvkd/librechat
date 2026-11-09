import { z } from 'zod';

/** Fixed bounds of one question; the record length limit is `systemOne.maxStateChars`. */
export const SYSTEM_ONE_MAX_OPTIONS = 12;
export const SYSTEM_ONE_MAX_TEXT_LENGTH = 500;
export const SYSTEM_ONE_MAX_IMAGES = 4;
// Four compressed attachments plus record/question JSON fit the app's 3 MiB JSON parser.
export const SYSTEM_ONE_MAX_IMAGE_BYTES = 384 * 1024;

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
  z.object({ type: z.literal('box'), instructions: text }),
]);

const imageSchema = z
  .string()
  .max(Math.ceil(SYSTEM_ONE_MAX_IMAGE_BYTES / 3) * 4 + 64)
  .regex(/^data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/]+={0,2}$/)
  .refine((uri) => {
    const data = uri.slice(uri.indexOf(',') + 1);
    return (
      data.length % 4 === 0 &&
      (data.length * 3) / 4 - (Number(data.endsWith('=')) + Number(data.endsWith('=='))) <=
        SYSTEM_ONE_MAX_IMAGE_BYTES
    );
  });

export const systemOneRequestSchema = z
  .object({
    state: z.string().trim(),
    question: systemOneQuestionSchema,
    images: z.array(imageSchema).max(SYSTEM_ONE_MAX_IMAGES).optional(),
    device: z.enum(['cpu', 'gpu']).optional(),
    attention_mode: z.enum(['one-way', 'two-way']).optional(),
  })
  .superRefine((request, context) => {
    if (!request.state && !request.images?.length) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: 'A record or image is required' });
    }
    if (request.question.type === 'box' && request.images?.length !== 1) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: 'Box requires exactly one image' });
    }
  });

/** Only these fields reach the client, whatever else the decision service returns. */
const metadata = {
  confidence: z.number(),
  device: z.enum(['cpu', 'gpu']).optional(),
  attention_mode: z.string().nullish(),
  input_tokens: z.number().optional(),
  latency_ms: z.number().optional(),
};
const coordinate = z.number().min(0).max(1);
export const systemOneResponseSchema = z.union([
  z.object({
    ...metadata,
    type: z.enum(['choice', 'noul', 'score']),
    probabilities: z.record(z.string(), z.number()),
    choice: z.string().optional(),
    noul: z.number().optional(),
    score: z.number().optional(),
    legend: z.record(z.string(), z.string()).nullish(),
  }),
  z.object({
    ...metadata,
    type: z.literal('box'),
    box: z
      .object({ left: coordinate, top: coordinate, right: coordinate, bottom: coordinate })
      .refine((box) => box.left <= box.right && box.top <= box.bottom),
    found: z.boolean(),
    present: z.number().min(0).max(1),
  }),
]);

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
