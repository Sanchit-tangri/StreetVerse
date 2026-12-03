import { Request, Response, Router } from 'express';
import { geocodeAddressWithNominatim, GeocodeFetcher } from '../services/geocoding';

export interface LocationRouterOptions {
  geocodeFetcher?: GeocodeFetcher;
}

/**
 * Public location utility routes (geocoding without exposing paid keys or fabricating fallback coords).
 * Mounted at `/api/v1/location`.
 */
export function createLocationRouter(options: LocationRouterOptions = {}): Router {
  const router = Router();

  router.post('/geocode', async (req: Request, res: Response) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const rawAddress =
      typeof body.address === 'string'
        ? body.address
        : typeof body.addressLine === 'string'
          ? body.addressLine
          : typeof body.query === 'string'
            ? body.query
            : '';

    const landmarkArea = typeof body.landmarkArea === 'string' ? body.landmarkArea : null;
    const city = typeof body.city === 'string' ? body.city : null;
    const state = typeof body.state === 'string' ? body.state : null;
    const pincode = typeof body.pincode === 'string' ? body.pincode : null;

    const result = await geocodeAddressWithNominatim({
      addressLine: rawAddress,
      landmarkArea,
      city,
      state,
      pincode,
      geocodeFetcher: options.geocodeFetcher
    });

    if (!result.ok) {
      return res.status(result.status).json({
        success: false,
        code: result.code,
        error: result.error
      });
    }

    return res.status(200).json({
      success: true,
      best: result.best,
      candidates: result.candidates
    });
  });

  return router;
}
