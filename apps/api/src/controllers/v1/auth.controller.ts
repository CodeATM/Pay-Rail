import type { Env } from "@payrail/config";
import type { Db } from "@payrail/database";
import type { NextFunction, Request, Response } from "express";
import {
  confirmEmailVerification,
  confirmPasswordReset,
  loginUser,
  logoutSession,
  registerUser,
  requestEmailVerification,
  requestPasswordReset,
} from "../../modules/auth/auth.service";
import { getEmailPublisher, type EmailPublisher } from "@payrail/email-contracts";
import { clearAuthCookies, getCookie, setAuthCookies } from "../../modules/identity/cookies";
import { rotateSession as refreshSession } from "../../modules/identity/session.service";
import { sendNoContent, sendSuccess } from "../../utils/response";

function toPublicUser(user: {
  publicId: string;
  email: string;
  emailVerifiedAt: Date | null;
}) {
  return {
    public_id: user.publicId,
    email: user.email,
    email_verified: Boolean(user.emailVerifiedAt),
  };
}

export function createV1AuthController(
  db: Db,
  env: Env,
  emailPublisher: EmailPublisher = getEmailPublisher(env.EMAIL_QUEUE_URL),
) {
  return {
    async register(req: Request, res: Response, next: NextFunction): Promise<void> {
      try {
        const result = await registerUser(
          db,
          env,
          {
            ...req.body,
            userAgent: req.get("user-agent") ?? null,
            ipAddress: req.ip ?? null,
          },
          emailPublisher,
        );

        setAuthCookies(res, env, {
          sessionToken: result.session.sessionToken,
          csrfToken: result.session.csrfToken,
        });

        sendSuccess(req, res, {
          status: 201,
          data: {
            user: toPublicUser(result.user),
            csrf_token: result.session.csrfToken,
          },
          message: "Registration successful. Please verify your email before creating a business.",
        });
      } catch (error) {
        next(error);
      }
    },

    async login(req: Request, res: Response, next: NextFunction): Promise<void> {
      try {
        const result = await loginUser(db, env, {
          ...req.body,
          userAgent: req.get("user-agent") ?? null,
          ipAddress: req.ip ?? null,
        });

        setAuthCookies(res, env, {
          sessionToken: result.session.sessionToken,
          csrfToken: result.session.csrfToken,
        });

        sendSuccess(req, res, {
          data: {
            user: toPublicUser(result.user),
            csrf_token: result.session.csrfToken,
          },
        });
      } catch (error) {
        next(error);
      }
    },

    async refresh(req: Request, res: Response, next: NextFunction): Promise<void> {
      try {
        const result = await refreshSession(db, env, {
          sessionToken: getCookie(req, env.SESSION_COOKIE_NAME),
          csrfHeader: req.get("x-csrf-token"),
          csrfCookie: getCookie(req, env.CSRF_COOKIE_NAME),
          userAgent: req.get("user-agent") ?? null,
          ipAddress: req.ip ?? null,
        });

        setAuthCookies(res, env, {
          sessionToken: result.sessionToken,
          csrfToken: result.csrfToken,
        });

        sendSuccess(req, res, {
          data: { authenticated: true, csrf_token: result.csrfToken },
          message: "Session refreshed.",
        });
      } catch (error) {
        next(error);
      }
    },

    async logout(req: Request, res: Response, next: NextFunction): Promise<void> {
      try {
        await logoutSession(db, req.auth!.id);
        clearAuthCookies(res, env);
        sendNoContent(req, res);
      } catch (error) {
        next(error);
      }
    },

    getSession(req: Request, res: Response): void {
      sendSuccess(req, res, {
        data: {
          authenticated: true,
          user: {
            public_id: req.auth!.userPublicId,
            email: req.auth!.email,
            email_verified: Boolean(req.auth!.emailVerifiedAt),
          },
          business_public_id: req.auth!.businessPublicId,
        },
      });
    },

    async requestEmailVerification(req: Request, res: Response, next: NextFunction): Promise<void> {
      try {
        const result = await requestEmailVerification(db, env, req.auth!.userId, emailPublisher);
        sendSuccess(req, res, {
          status: 202,
          data: result,
          message: result.already_verified
            ? "Email is already verified."
            : "Verification email requested.",
        });
      } catch (error) {
        next(error);
      }
    },

    async confirmEmailVerification(req: Request, res: Response, next: NextFunction): Promise<void> {
      try {
        const result = await confirmEmailVerification(db, req.body);
        sendSuccess(req, res, {
          data: result,
          message: "Email verified successfully.",
        });
      } catch (error) {
        next(error);
      }
    },

    async requestPasswordReset(req: Request, res: Response, next: NextFunction): Promise<void> {
      try {
        await requestPasswordReset(db, env, { email: req.body.email }, emailPublisher);
        sendSuccess(req, res, {
          status: 202,
          data: { accepted: true },
          message: "If the account exists, a password reset email has been sent.",
        });
      } catch (error) {
        next(error);
      }
    },

    async confirmPasswordReset(req: Request, res: Response, next: NextFunction): Promise<void> {
      try {
        await confirmPasswordReset(db, {
          token: req.body.token,
          password: req.body.password,
        });
        clearAuthCookies(res, env);
        sendSuccess(req, res, {
          data: { reset: true },
          message: "Password reset successfully.",
        });
      } catch (error) {
        next(error);
      }
    },
  };
}
