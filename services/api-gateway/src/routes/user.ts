import { Router, Response } from 'express';
import { StrictPgPool } from '../db/postgres';
import { AuthenticatedRequest, JwtAuthConfig, requireBuyerJwt } from '../middleware/authJwt';
import { EmailService, generateOtp } from '../services/email';
import {
  classifyHttpError,
  InfrastructureUnavailableError,
  isRedisUnavailableError,
  sanitizeErrorForLog
} from '../utils/infraErrors';
import { GeocodeFetcher } from '../services/geocoding';
import {
  createBuyerAddress,
  deleteBuyerAddress,
  listBuyerAddresses,
  updateBuyerAddress
} from '../services/buyerAddresses';
import { DiscoveryEventPublisher, NOOP_DISCOVERY_PUBLISHER } from '../realtime/discoverySocket';

export interface UserRouterOptions {
  geocodeFetcher?: GeocodeFetcher;
  discoveryPublisher?: DiscoveryEventPublisher;
}

export function createUserRouter(
  customerPool: StrictPgPool,
  jwtConfig: JwtAuthConfig,
  emailService: EmailService,
  options: UserRouterOptions = {}
): Router {
  const discoveryPublisher = options.discoveryPublisher ?? NOOP_DISCOVERY_PUBLISHER;
  const router = Router();

  const isValidEmail = (email: string): boolean => {
    return /^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/.test(email.trim());
  };

  const bestEffortCleanup = async (fn: () => Promise<void>, label: string): Promise<void> => {
    try {
      await fn();
    } catch (cleanupErr) {
      console.warn(`[User API Cleanup - ${label}]: ${sanitizeErrorForLog(cleanupErr)}`);
    }
  };

  const handleUserRouteError = (res: Response, context: string, err: any) => {
    if (err?.code === '23505') {
      return res.status(409).json({ error: 'Email address is already in use.' });
    }
    if (err instanceof InfrastructureUnavailableError || isRedisUnavailableError(err)) {
      const mapped = classifyHttpError(err);
      return res.status(mapped.status).json({ error: mapped.message });
    }
    console.error(`[User API] ${context} Error: ${sanitizeErrorForLog(err)}`);
    return res.status(500).json({ error: 'Internal server error.' });
  };

  // Require verified Buyer JWT on all user settings endpoints; never trust body userId
  router.use(requireBuyerJwt(jwtConfig));

  /**
   * Request Email Change
   * Generates a 6-digit OTP bound to (authenticated userId, normalized newEmail).
   */
  router.post('/request-email-change', async (req: AuthenticatedRequest, res: Response) => {
    try {
      const userId = req.auth?.sub;
      const { newEmail } = req.body;

      if (!userId) {
        return res.status(401).json({ error: 'Authentication required.' });
      }

      if (typeof newEmail !== 'string' || !newEmail.trim()) {
        return res.status(400).json({ error: 'Missing newEmail.' });
      }

      const normalizedNewEmail = newEmail.trim().toLowerCase();
      if (!isValidEmail(normalizedNewEmail)) {
        return res.status(400).json({ error: 'Invalid email address format.' });
      }

      // Verify the authenticated user exists and disallow changing to current email
      const currentUserRes = await customerPool.query('SELECT id, email FROM users WHERE id = $1', [userId]);
      if (currentUserRes.rows.length === 0) {
        return res.status(404).json({ error: 'Authenticated user account not found.' });
      }

      const currentEmail = String(currentUserRes.rows[0].email || '').trim().toLowerCase();
      if (currentEmail === normalizedNewEmail) {
        return res.status(400).json({ error: 'New email address must differ from your current email address.' });
      }

      // Case-insensitive uniqueness check
      const emailCheck = await customerPool.query(
        'SELECT id FROM users WHERE LOWER(email) = $1 AND id <> $2',
        [normalizedNewEmail, userId]
      );
      if (emailCheck.rows.length > 0) {
        return res.status(409).json({ error: 'Email address is already in use.' });
      }

      // 45-second server-side cooldown per authenticated user
      const cooldown = await emailService.acquireResendCooldown('email-change', userId);
      if (!cooldown.allowed) {
        return res.status(429).json({
          error: `Please wait ${cooldown.retryAfterSeconds} seconds before requesting another verification code.`,
          retryAfterSeconds: cooldown.retryAfterSeconds
        });
      }

      const cooldownToken = cooldown.token || '';
      const bindingKey = `${userId}:${normalizedNewEmail}`;
      const otp = generateOtp();
      let otpToken = '';
      try {
        otpToken = await emailService.storeOtp('email-change', bindingKey, otp);
      } catch (storeErr) {
        await bestEffortCleanup(
          () => emailService.clearResendCooldown('email-change', userId, cooldownToken),
          'email-change-store'
        );
        throw storeErr;
      }

      const emailResult = await emailService.sendOtpEmail(normalizedNewEmail, otp, 'Email Change');
      if (!emailResult.sent) {
        await bestEffortCleanup(
          () => emailService.invalidateOtpIfOwned('email-change', bindingKey, otpToken),
          'email-change-invalidate'
        );
        await bestEffortCleanup(
          () => emailService.clearResendCooldown('email-change', userId, cooldownToken),
          'email-change-cooldown'
        );
        return res.status(502).json({
          error: 'Failed to send verification code to the new email address. Please try again later.'
        });
      }

      return res.status(200).json({ message: 'OTP sent to new email address.' });
    } catch (err) {
      return handleUserRouteError(res, 'Request Email Change', err);
    }
  });

  /**
   * Verify Email Change
   * Atomically verifies OTP bound to (authenticated userId, normalized newEmail)
   * and updates only existing columns on users.
   */
  router.post('/verify-email-change', async (req: AuthenticatedRequest, res: Response) => {
    try {
      const userId = req.auth?.sub;
      const { newEmail, otp } = req.body;

      if (!userId) {
        return res.status(401).json({ error: 'Authentication required.' });
      }

      if (typeof newEmail !== 'string' || !newEmail.trim() || typeof otp !== 'string' || !otp.trim()) {
        return res.status(400).json({ error: 'Missing newEmail or otp.' });
      }

      const normalizedNewEmail = newEmail.trim().toLowerCase();
      if (!isValidEmail(normalizedNewEmail)) {
        return res.status(400).json({ error: 'Invalid email address format.' });
      }

      const bindingKey = `${userId}:${normalizedNewEmail}`;
      const verification = await emailService.verifyOtp('email-change', bindingKey, otp);
      if (!verification.valid) {
        return res.status(400).json({ error: verification.reason || 'Invalid or expired OTP.' });
      }

      const updateResult = await customerPool.query(
        'UPDATE users SET email = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2 RETURNING id, full_name, email, phone, home_address, is_verified',
        [normalizedNewEmail, userId]
      );

      if (updateResult.rows.length === 0) {
        return res.status(404).json({ error: 'User not found.' });
      }

      const updatedUser = updateResult.rows[0];

      return res.status(200).json({
        message: 'Email updated successfully.',
        user: {
          id: updatedUser.id,
          fullName: updatedUser.full_name,
          email: updatedUser.email,
          phone: updatedUser.phone,
          address: updatedUser.home_address,
          role: req.auth!.role
        }
      });
    } catch (err: any) {
      return handleUserRouteError(res, 'Verify Email Change', err);
    }
  });

  /**
   * Update Buyer Home Address
   * Stores user's primary address in Customer DB `users.home_address` cleanly.
   */
  router.patch('/address', async (req: AuthenticatedRequest, res: Response) => {
    try {
      const userId = req.auth?.sub;
      if (!userId) {
        return res.status(401).json({ error: 'Authentication required.' });
      }
      const rawAddress = (req.body as { address?: unknown })?.address;
      if (typeof rawAddress !== 'string' || rawAddress.trim().length < 3 || rawAddress.trim().length > 500) {
        return res.status(400).json({ error: 'Address must be between 3 and 500 characters.' });
      }
      const cleanAddress = rawAddress.trim();
      const updateResult = await customerPool.query(
        'UPDATE users SET home_address = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2 RETURNING id, full_name, email, phone, home_address',
        [cleanAddress, userId]
      );
      if (updateResult.rows.length === 0) {
        return res.status(404).json({ error: 'User not found.' });
      }
      const u = updateResult.rows[0];
      return res.status(200).json({
        success: true,
        user: {
          id: u.id,
          fullName: u.full_name,
          email: u.email,
          phone: u.phone,
          address: u.home_address
        }
      });
    } catch (err: any) {
      return handleUserRouteError(res, 'Update Address', err);
    }
  });

  // GET /api/user/addresses
  router.get('/addresses', async (req: AuthenticatedRequest, res: Response) => {
    try {
      const userId = req.auth?.sub;
      if (!userId) return res.status(401).json({ error: 'Authentication required.' });
      const result = await listBuyerAddresses(customerPool, userId);
      if (!result.ok) {
        return res.status(result.status).json({ success: false, code: result.code, error: result.error });
      }
      return res.status(200).json({ success: true, ...result.data });
    } catch (err: any) {
      return handleUserRouteError(res, 'List Buyer Addresses', err);
    }
  });

  // POST /api/user/addresses
  router.post('/addresses', async (req: AuthenticatedRequest, res: Response) => {
    try {
      const userId = req.auth?.sub;
      if (!userId) return res.status(401).json({ error: 'Authentication required.' });
      const body = (req.body ?? {}) as Record<string, unknown>;
      const result = await createBuyerAddress(customerPool, userId, body, options.geocodeFetcher);
      if (!result.ok) {
        return res.status(result.status).json({ success: false, code: result.code, error: result.error });
      }
      discoveryPublisher.emitBuyerAddressChanged(userId, {
        addressId: result.data.address.id,
        isDefault: result.data.address.isDefault,
        hasCoordinates: result.data.address.latitude !== null && result.data.address.longitude !== null,
        action: 'CREATED'
      });
      return res.status(201).json({ success: true, address: result.data.address });
    } catch (err: any) {
      return handleUserRouteError(res, 'Create Buyer Address', err);
    }
  });

  // PATCH /api/user/addresses/:addressId
  router.patch('/addresses/:addressId', async (req: AuthenticatedRequest, res: Response) => {
    try {
      const userId = req.auth?.sub;
      if (!userId) return res.status(401).json({ error: 'Authentication required.' });
      const body = (req.body ?? {}) as Record<string, unknown>;
      const result = await updateBuyerAddress(
        customerPool,
        userId,
        req.params.addressId,
        body,
        options.geocodeFetcher
      );
      if (!result.ok) {
        return res.status(result.status).json({ success: false, code: result.code, error: result.error });
      }
      discoveryPublisher.emitBuyerAddressChanged(userId, {
        addressId: result.data.address.id,
        isDefault: result.data.address.isDefault,
        hasCoordinates: result.data.address.latitude !== null && result.data.address.longitude !== null,
        action: body.isDefault === true ? 'SELECTED' : 'UPDATED'
      });
      return res.status(200).json({ success: true, address: result.data.address });
    } catch (err: any) {
      return handleUserRouteError(res, 'Update Buyer Address', err);
    }
  });

  // DELETE /api/user/addresses/:addressId
  router.delete('/addresses/:addressId', async (req: AuthenticatedRequest, res: Response) => {
    try {
      const userId = req.auth?.sub;
      if (!userId) return res.status(401).json({ error: 'Authentication required.' });
      const result = await deleteBuyerAddress(customerPool, userId, req.params.addressId);
      if (!result.ok) {
        return res.status(result.status).json({ success: false, code: result.code, error: result.error });
      }
      const promoted = result.data.promotedDefaultAddress;
      discoveryPublisher.emitBuyerAddressChanged(userId, {
        addressId: promoted ? promoted.id : result.data.deletedId,
        isDefault: Boolean(promoted),
        hasCoordinates: Boolean(promoted && promoted.latitude !== null && promoted.longitude !== null),
        action: 'DELETED'
      });
      return res.status(200).json({
        success: true,
        deletedId: result.data.deletedId,
        promotedDefaultAddress: promoted
      });
    } catch (err: any) {
      return handleUserRouteError(res, 'Delete Buyer Address', err);
    }
  });

  return router;
}
