import express, { Request, Response, Router } from 'express';
import { StrictPgPool } from '../db/postgres';
import { GatewayConfig } from '../config/env';
import { ingestRazorpayPaymentWebhook } from '../services/orderPayments';

/**
 * Raw-Body Razorpay Order Payment Webhook Receiver.
 *
 * CRITICAL SECURITY REQUIREMENT:
 * Mounted BEFORE `express.json()` so `X-Razorpay-Signature` HMAC-SHA256 verification
 * always validates the original untouched HTTP request bytes (`Buffer`).
 *
 * Uses a dedicated `RAZORPAY_PAYMENT_WEBHOOK_SECRET` and a separate durable inbox
 * (`order_payment_webhook_events`); subscription webhook state is never shared.
 */
export function createRazorpayPaymentWebhookRouter(
  pool: StrictPgPool,
  config: GatewayConfig
): Router {
  const router = Router();

  router.post(
    '/',
    express.raw({ type: 'application/json', limit: '256kb' }),
    async (req: Request, res: Response) => {
      const rawBody = Buffer.isBuffer(req.body)
        ? req.body
        : typeof req.body === 'string'
          ? Buffer.from(req.body, 'utf8')
          : Buffer.alloc(0);

      const outcome = await ingestRazorpayPaymentWebhook(pool, config, {
        rawBody,
        signatureHeader: req.headers['x-razorpay-signature'],
        eventIdHeader: req.headers['x-razorpay-event-id']
      });

      if (!outcome.ok) {
        return res.status(outcome.status).json({
          success: false,
          code: outcome.code,
          error: outcome.error
        });
      }

      return res.status(200).json({
        success: true,
        code: outcome.code,
        duplicate: Boolean(outcome.duplicate)
      });
    }
  );

  return router;
}
