import express, { Request, Response, Router } from 'express';
import { StrictPgPool } from '../db/postgres';
import { GatewayConfig } from '../config/env';
import { classifyHttpError } from '../utils/infraErrors';
import {
  ingestRazorpayRouteWebhook,
  SettlementDomainError
} from '../services/marketplaceSettlement';

/**
 * Razorpay Route Webhook Endpoint (`/api/v1/webhooks/razorpay/route`).
 *
 * CRITICAL: Must be mounted BEFORE global `express.json()` so HMAC-SHA256
 * validates the untouched raw HTTP payload bytes via `RAZORPAY_ROUTE_WEBHOOK_SECRET`.
 */
export function createRazorpayRouteWebhookRouter(
  pool: StrictPgPool,
  config: GatewayConfig
): Router {
  const router = Router();

  router.post(
    '/',
    express.raw({ type: '*/*', limit: '512kb' }),
    async (req: Request, res: Response) => {
      try {
        const rawBody = Buffer.isBuffer(req.body)
          ? req.body
          : Buffer.from(typeof req.body === 'string' ? req.body : '', 'utf8');

        const result = await ingestRazorpayRouteWebhook(pool, config, {
          rawBody,
          signatureHeader: req.headers['x-razorpay-signature'],
          eventIdHeader: req.headers['x-razorpay-event-id']
        });

        return res.status(200).json({
          success: true,
          accepted: result.accepted,
          deduplicated: result.deduplicated,
          event: result.eventName
        });
      } catch (err) {
        if (err instanceof SettlementDomainError) {
          return res.status(err.status).json({ error: err.message, code: err.code });
        }
        const mapped = classifyHttpError(err, { treatInvalidInputAs400: true });
        return res.status(mapped.status).json({ error: mapped.message, code: mapped.code });
      }
    }
  );

  return router;
}
