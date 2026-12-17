import { z } from 'zod';
import { parseEnabledEpics } from '@psebc/shared';

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  // Which deployment this is. Separate from NODE_ENV: the dev server on Render also runs with NODE_ENV=production.
  // Each database is stamped with the APP_ENV that first used it, and the API refuses to start against a
  // database stamped for another environment (src/db/environment.ts). Required when NODE_ENV=production.
  APP_ENV: z.enum(['development', 'production']).optional(),
  PORT: z.coerce.number().default(4000),
  DATABASE_URL: z.string().min(1, 'DATABASE_URL is required (Neon connection string)'),
  JWT_SECRET: z.string().min(24, 'JWT_SECRET must be at least 24 characters'),
  DATA_ENCRYPTION_KEY: z
    .string()
    .refine((v) => Buffer.from(v, 'base64').length === 32, 'DATA_ENCRYPTION_KEY must be 32 bytes, base64-encoded'),
  WEB_ORIGIN: z.string().default('http://localhost:3000'),
  RUN_SCHEDULER: z
    .string()
    .default('true')
    .transform((v) => v === 'true'),
  JOBS_SECRET: z.string().optional().default(''),
  NOTIFY_EMAIL_DRIVER: z.enum(['resend', 'smtp', 'console', 'webhook', 'none']).default('console'),
  NOTIFY_SMS_DRIVER: z.enum(['console', 'webhook', 'none']).default('console'),
  NOTIFY_WEBHOOK_URL: z.string().optional().default(''),
  // Email through Resend's API (NOTIFY_EMAIL_DRIVER=resend). Create a sending-access key at resend.com/api-keys.
  RESEND_API_KEY: z.string().optional().default(''),
  // Email over SMTP (NOTIFY_EMAIL_DRIVER=smtp). Every notification and alert is emailed to the people it concerns.
  SMTP_HOST: z.string().optional().default(''),
  SMTP_PORT: z.coerce.number().int().positive().default(587),
  SMTP_SECURE: z
    .string()
    .default('false')
    .transform((v) => v === 'true'),
  SMTP_USER: z.string().optional().default(''),
  SMTP_PASS: z.string().optional().default(''),
  EMAIL_FROM: z.string().optional().default('PSEBC Lifts <no-reply@example.org>'),
  EMAIL_REPLY_TO: z.string().optional().default(''),
  // Development only: send every email here instead of to the real recipient (the subject says who it was for).
  EMAIL_REDIRECT_TO: z.string().optional().default(''),
  // Web Push (phone/desktop alerts with sound when the app is closed). Generate with `npx web-push generate-vapid-keys`.
  VAPID_PUBLIC_KEY: z.string().optional().default(''),
  VAPID_PRIVATE_KEY: z.string().optional().default(''),
  VAPID_SUBJECT: z.string().optional().default('mailto:office@example.org'),
  // Which PRD epics are live, e.g. "1-3" for the Epics 1–3 demo, or "all". See packages/shared/src/release.ts.
  ENABLED_EPICS: z
    .string()
    .optional()
    .default('all')
    .transform((v, ctx) => {
      try {
        return parseEnabledEpics(v);
      } catch (e) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: (e as Error).message });
        return z.NEVER;
      }
    }),
  REPORTS_SHOW_MEMBER_NAMES: z
    .string()
    .default('false')
    .transform((v) => v === 'true'),
}).superRefine((e, ctx) => {
  if (e.NODE_ENV === 'production' && !e.APP_ENV)
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['APP_ENV'], message: 'Set APP_ENV to "production" or "development" on every deployed server' });
  const appEnv = e.APP_ENV ?? 'development';
  if (appEnv === 'development' && ['resend', 'smtp', 'webhook'].includes(e.NOTIFY_EMAIL_DRIVER) && !e.EMAIL_REDIRECT_TO)
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['EMAIL_REDIRECT_TO'], message: 'In development, real email must go to a test inbox: set EMAIL_REDIRECT_TO (or use NOTIFY_EMAIL_DRIVER=console)' });
  if (appEnv === 'development' && e.NOTIFY_SMS_DRIVER === 'webhook')
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['NOTIFY_SMS_DRIVER'], message: 'Real texts are not sent from development: use NOTIFY_SMS_DRIVER=console' });
  if (e.NOTIFY_EMAIL_DRIVER === 'resend' && !e.RESEND_API_KEY) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['RESEND_API_KEY'], message: 'RESEND_API_KEY is required when NOTIFY_EMAIL_DRIVER=resend' });
  if ((e.NOTIFY_EMAIL_DRIVER === 'resend' || e.NOTIFY_EMAIL_DRIVER === 'smtp') && /@example\.org>?$/.test(e.EMAIL_FROM))
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['EMAIL_FROM'], message: 'Set EMAIL_FROM to an address on your verified sending domain' });
  if (e.NOTIFY_EMAIL_DRIVER === 'smtp' && !e.SMTP_HOST) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['SMTP_HOST'], message: 'SMTP_HOST is required when NOTIFY_EMAIL_DRIVER=smtp' });
  if ((e.NOTIFY_EMAIL_DRIVER === 'webhook' || e.NOTIFY_SMS_DRIVER === 'webhook') && !e.NOTIFY_WEBHOOK_URL)
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['NOTIFY_WEBHOOK_URL'], message: 'NOTIFY_WEBHOOK_URL is required when a notify driver is "webhook"' });
}).transform((e) => ({ ...e, APP_ENV: e.APP_ENV ?? ('development' as const) }));

export type Env = z.infer<typeof schema>;
export type AppEnv = Env['APP_ENV'];

let cached: Env | null = null;

export function env(): Env {
  if (cached) return cached;
  const parsed = schema.safeParse(process.env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`).join('\n');
    throw new Error(`Invalid environment configuration:\n${issues}`);
  }
  cached = parsed.data;
  return cached;
}

/** Test helper: re-read process.env after it is changed. */
export const pushEnabled = () => !!(env().VAPID_PUBLIC_KEY && env().VAPID_PRIVATE_KEY);

export function resetEnvCache(): void {
  cached = null;
}
