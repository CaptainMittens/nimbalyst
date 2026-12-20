import { z } from 'zod';

export const RECAP_CHANNEL = 'sessions:recap';

export const reviewEntry = z.object({
  id: z.string().min(1),
  updatedAt: z.number().finite(),
  phase: z.string().default(''),
  prompt: z.boolean().default(false),
  requestKeys: z.array(z.string()).default([]),
  paused: z.boolean().default(false),
  issues: z.array(z.string()).default([]),
  accepted: z.array(z.string()).default([]),
  checks: z
    .array(
      z.object({
        key: z.string(),
        repo: z.string(),
        result: z.string(),
        at: z.string().optional(),
        summary: z.string().optional(),
      }),
    )
    .default([]),
});
export type ReviewEntry = z.infer<typeof reviewEntry>;

export const checkpoint = z.object({
  revision: z.number().int().nonnegative().default(0),
  lastReviewedAt: z.number().finite().optional(),
  entries: z.array(reviewEntry).default([]),
});
export type ReviewResponse =
  | ({ success: true } & z.infer<typeof checkpoint>)
  | { success: false; message: string };
