import "express";

export type AuthMethod = "session" | "api_key";
export type BusinessRole = "owner" | "admin" | "member";

export interface AuthSession {
  /** Internal session or API-key key. Never serialized to API responses. */
  id: string;
  /** Internal user key for session requests; creator key fallback for API keys. */
  userId: string;
  userPublicId: string;
  email: string;
  emailVerifiedAt: Date | null;
  /** Internal business key used for authorization and relationships. */
  businessId: string | null;
  businessPublicId: string | null;
  authMethod: AuthMethod;
  /** Platform-wide privilege; never derived from a business membership role. */
  isPlatformAdmin: boolean;
  /** Set by API-key authentication, which is business-scoped without a membership role. */
  apiKeyId?: string | null;
  apiKeyPublicId?: string | null;
}

declare global {
  namespace Express {
    interface Request {
      requestId: string;
      /** Exact request bytes, preserved for provider signature verification. */
      rawBody?: Buffer;
      auth?: AuthSession;
    }
  }
}
