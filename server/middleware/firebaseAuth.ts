import type { NextFunction, Request, Response } from 'express';
import { getApp, getApps, initializeApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import firebaseConfig from '../../firebase-applet-config.json' with { type: 'json' };
import { logger } from '../config/logger.ts';

export interface AuthenticatedUser {
  uid: string;
  email: string | null;
  emailVerified: boolean;
}

export type IdTokenVerifier = (idToken: string) => Promise<AuthenticatedUser>;

export interface AuthenticatedRequest extends Request {
  user?: AuthenticatedUser;
}

const REMIX_PLACEHOLDER_PROJECT_ID = 'remixed-project-id';

function getFirebaseAdminAuth() {
  const projectId = (firebaseConfig.projectId ?? '').trim();
  if (!projectId || projectId === REMIX_PLACEHOLDER_PROJECT_ID) {
    throw new Error(
      'Firebase projectId is not configured in firebase-applet-config.json. Complete Firebase setup before verifying ID tokens.'
    );
  }

  // Verifying ID tokens with verifyIdToken(token) only requires projectId and needs no IAM roles.
  const adminApp =
    getApps().length > 0 ? getApp() : initializeApp({ projectId });
  return getAuth(adminApp);
}

/**
 * Default server-side Firebase ID token verifier using Firebase Admin SDK.
 * Verifies cryptographic signature, issuer, audience (projectId), and expiry.
 */
export async function verifyFirebaseIdToken(idToken: string): Promise<AuthenticatedUser> {
  const adminAuth = getFirebaseAdminAuth();
  const decoded = await adminAuth.verifyIdToken(idToken);
  if (!decoded || typeof decoded.uid !== 'string' || !decoded.uid.trim()) {
    throw new Error('Firebase ID token did not contain a valid uid.');
  }
  return {
    uid: decoded.uid,
    email: typeof decoded.email === 'string' ? decoded.email : null,
    emailVerified: Boolean(decoded.email_verified),
  };
}

function extractBearerToken(authHeader: string | undefined): string | null {
  if (!authHeader || typeof authHeader !== 'string') return null;
  const match = authHeader.trim().match(/^Bearer\s+(\S+)$/i);
  return match?.[1]?.trim() || null;
}

/**
 * Express middleware that requires a valid Firebase ID token in `Authorization: Bearer <token>`.
 * Rejects unauthenticated, invalid, expired, or unverified-email requests with HTTP 401.
 */
export function createFirebaseAuthMiddleware(
  verifier: IdTokenVerifier = verifyFirebaseIdToken
): (req: AuthenticatedRequest, res: Response, next: NextFunction) => void {
  return (req: AuthenticatedRequest, res: Response, next: NextFunction): void => {
    const token = extractBearerToken(req.headers.authorization);
    if (!token) {
      res.status(401).json({
        error: 'Authentication required. Provide a valid Authorization: Bearer Firebase ID token.',
      });
      return;
    }

    verifier(token)
      .then((user) => {
        if (!user.uid) {
          res.status(401).json({ error: 'Invalid authentication token.' });
          return;
        }
        if (user.email && user.emailVerified === false) {
          res.status(403).json({
            error: 'Verified email address is required to access Devzk API endpoints.',
          });
          return;
        }
        req.user = user;
        next();
      })
      .catch((err) => {
        logger.info('Rejected invalid or expired Firebase ID token', {
          path: req.path,
          reason: err instanceof Error ? err.message : 'token_verification_failed',
        });
        res.status(401).json({
          error: 'Invalid or expired authentication token. Please sign in again.',
        });
      });
  };
}

/**
 * Returns the verified user UID from `req.user`. Throws if called on an unprotected route.
 */
export function requireVerifiedUid(req: AuthenticatedRequest): string {
  const uid = req.user?.uid?.trim();
  if (!uid) {
    throw new Error('Route handler invoked without verified Firebase user.');
  }
  return uid;
}

/**
 * Checks whether a client-supplied ownerId matches the verified Firebase UID.
 * Never trusts client-supplied ownerId: returns false whenever a non-empty ownerId differs.
 */
export function isOwnerAuthorized(
  verifiedUid: string,
  suppliedOwnerId: string | null | undefined
): boolean {
  if (!suppliedOwnerId || !suppliedOwnerId.trim()) {
    return true;
  }
  return suppliedOwnerId.trim() === verifiedUid;
}
