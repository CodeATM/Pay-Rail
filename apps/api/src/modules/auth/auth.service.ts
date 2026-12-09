import type { Env } from "@payrail/config";
import type { Db } from "@payrail/database";
import { PUBLIC_ID_INSERT_ATTEMPTS, isPublicIdConflict } from "@payrail/database";
import { SendEmailTemplate } from "@payrail/email-contracts";
import {
  businesses,
  emailVerificationTokens,
  memberships,
  passwordResetTokens,
  profiles,
  sessions,
  users,
} from "@payrail/database";
import {
  ConflictError,
  ForbiddenError,
  NotFoundError,
  UnauthorizedError,
  ValidationError,
  createAppId,
  createPublicId,
  isPublicId,
  normalizePublicId,
  nowUtc,
} from "@payrail/shared";
import { and, eq, gt, isNull } from "drizzle-orm";
import { getEmailPublisher, type EmailPublisher } from "@payrail/email-contracts";
import { hashPassword, verifyPassword } from "../identity/password";
import { createSession, revokeSessionById } from "../identity/session.service";
import { createVerificationCode, hashVerificationCode } from "../identity/tokens";

function emailOptions(env: Env, subject: string) {
  return { liveMode: env.NODE_ENV === "production", subject };
}

export async function registerUser(
  db: Db,
  env: Env,
  input: {
    email: string;
    password: string;
    firstName: string;
    lastName: string;
    userAgent?: string | null;
    ipAddress?: string | null;
  },
  emailPublisher: EmailPublisher = getEmailPublisher(env.EMAIL_QUEUE_URL),
) {
  const email = input.email.trim().toLowerCase();
  const existing = await db
    .select({ id: users.id })
    .from(users)
    .where(eq(users.email, email))
    .limit(1);
  if (existing[0]) throw new ConflictError("Unable to register");

  const now = nowUtc();
  const userId = createAppId();
  const profileId = createAppId();
  const passwordHash = await hashPassword(input.password);
  const verification = createVerificationCode();
  const verifyExpires = new Date(
    now.getTime() + env.EMAIL_VERIFICATION_TTL_MINUTES * 60 * 1000,
  );

  // A failed insert aborts its PostgreSQL transaction. Retry with a fresh
  // transaction and a fresh public ID rather than reusing the aborted one.
  for (let attempt = 0; attempt < PUBLIC_ID_INSERT_ATTEMPTS; attempt += 1) {
    const publicId = createPublicId();
    try {
      await db.transaction(async (tx) => {
        await tx.insert(users).values({
          id: userId,
          publicId,
          email,
          passwordHash,
          emailVerifiedAt: null,
          isActive: true,
          isPlatformAdmin: false,
          createdAt: now,
          updatedAt: now,
        });
        await tx.insert(profiles).values({
          id: profileId,
          userId,
          firstName: input.firstName.trim(),
          lastName: input.lastName.trim(),
          createdAt: now,
          updatedAt: now,
        });
        await tx.insert(emailVerificationTokens).values({
          id: createAppId(),
          userId,
          tokenHash: verification.tokenHash,
          expiresAt: verifyExpires,
          createdAt: now,
        });
      });
      break;
    } catch (error) {
      if (!isPublicIdConflict(error, "users_public_id_uq")) throw error;
      if (attempt === PUBLIC_ID_INSERT_ATTEMPTS - 1) throw error;
    }
  }

  await emailPublisher.publish(
    SendEmailTemplate(
      "auth.email_verification",
      [{ email, firstName: input.firstName.trim() }],
      {
        verificationToken: verification.token,
        firstName: input.firstName.trim(),
      },
      emailOptions(env, "Verify your PayRail email"),
    ),
  );

  const session = await createSession(db, env, {
    userId,
    businessId: null,
    userAgent: input.userAgent ?? null,
    ipAddress: input.ipAddress ?? null,
  });

  const userRow = await db.select().from(users).where(eq(users.id, userId)).limit(1);
  return { user: userRow[0]!, session };
}

export async function loginUser(
  db: Db,
  env: Env,
  input: {
    email: string;
    password: string;
    businessPublicId?: string | null;
    userAgent?: string | null;
    ipAddress?: string | null;
  },
) {
  const email = input.email.trim().toLowerCase();
  const rows = await db.select().from(users).where(eq(users.email, email)).limit(1);
  const user = rows[0];
  if (!user || !user.isActive) throw new UnauthorizedError("Invalid credentials");
  const ok = await verifyPassword(user.passwordHash, input.password);
  if (!ok) throw new UnauthorizedError("Invalid credentials");

  const requestedPublicId = input.businessPublicId
    ? normalizePublicId(input.businessPublicId)
    : null;
  if (requestedPublicId && !isPublicId(requestedPublicId)) {
    throw new NotFoundError("Business not found");
  }

  const memberRows = await db
    .select({ businessId: memberships.businessId, businessPublicId: businesses.publicId })
    .from(memberships)
    .innerJoin(businesses, eq(businesses.id, memberships.businessId))
    .where(and(eq(memberships.userId, user.id), eq(memberships.status, "active")));

  let businessId: string | null = null;
  if (requestedPublicId) {
    const selected = memberRows.find((row) => row.businessPublicId === requestedPublicId);
    if (!selected) throw new ForbiddenError("Business membership not found");
    businessId = selected.businessId;
  } else if (memberRows.length === 1) {
    // A single membership is unambiguous. Multiple memberships require an
    // explicit choice instead of silently picking the first row returned.
    businessId = memberRows[0]!.businessId;
  } else if (memberRows.length > 1) {
    throw new ValidationError("businessPublicId is required when you belong to multiple businesses");
  }

  const session = await createSession(db, env, {
    userId: user.id,
    businessId,
    userAgent: input.userAgent ?? null,
    ipAddress: input.ipAddress ?? null,
  });

  return { user, session };
}

export async function logoutSession(db: Db, sessionId: string) {
  await revokeSessionById(db, sessionId);
}

export async function requestEmailVerification(
  db: Db,
  env: Env,
  userId: string,
  emailPublisher: EmailPublisher = getEmailPublisher(env.EMAIL_QUEUE_URL),
) {
  const userRows = await db.select().from(users).where(eq(users.id, userId)).limit(1);
  const user = userRows[0];
  if (!user) throw new NotFoundError("User not found");
  if (user.emailVerifiedAt) return { already_verified: true };

  const profileRows = await db
    .select({ firstName: profiles.firstName })
    .from(profiles)
    .where(eq(profiles.userId, userId))
    .limit(1);

  const now = nowUtc();
  const token = createVerificationCode();
  const expiresAt = new Date(now.getTime() + env.EMAIL_VERIFICATION_TTL_MINUTES * 60 * 1000);

  await db.transaction(async (tx) => {
    await tx.insert(emailVerificationTokens).values({
      id: createAppId(),
      userId,
      tokenHash: token.tokenHash,
      expiresAt,
      createdAt: now,
    });
  });

  await emailPublisher.publish(
    SendEmailTemplate(
      "auth.email_verification",
      [{ email: user.email, firstName: profileRows[0]?.firstName ?? null }],
      {
        verificationToken: token.token,
        firstName: profileRows[0]?.firstName ?? null,
      },
      emailOptions(env, "Verify your PayRail email"),
    ),
  );

  return { already_verified: false };
}

export async function confirmEmailVerification(
  db: Db,
  input: { email: string; token: string },
) {
  const email = input.email.trim().toLowerCase();
  const tokenHash = hashVerificationCode(input.token);
  const now = nowUtc();

  const userRows = await db
    .select({ id: users.id })
    .from(users)
    .where(eq(users.email, email))
    .limit(1);
  const user = userRows[0];
  if (!user) throw new ValidationError("Invalid or expired verification code");

  const rows = await db
    .select()
    .from(emailVerificationTokens)
    .where(
      and(
        eq(emailVerificationTokens.tokenHash, tokenHash),
        eq(emailVerificationTokens.userId, user.id),
        isNull(emailVerificationTokens.usedAt),
        gt(emailVerificationTokens.expiresAt, now),
      ),
    )
    .limit(1);

  const row = rows[0];
  if (!row || row.userId !== user.id) throw new ValidationError("Invalid or expired verification code");

  await db.transaction(async (tx) => {
    await tx
      .update(emailVerificationTokens)
      .set({ usedAt: now })
      .where(and(eq(emailVerificationTokens.id, row.id), isNull(emailVerificationTokens.usedAt)));
    await tx
      .update(users)
      .set({ emailVerifiedAt: now, updatedAt: now })
      .where(eq(users.id, user.id));
  });

  return { verified: true };
}

export async function requestPasswordReset(
  db: Db,
  env: Env,
  input: { email: string },
  emailPublisher: EmailPublisher = getEmailPublisher(env.EMAIL_QUEUE_URL),
): Promise<{ accepted: true }> {
  const email = input.email.trim().toLowerCase();
  const userRows = await db.select().from(users).where(eq(users.email, email)).limit(1);
  const user = userRows[0];
  if (!user?.isActive) return { accepted: true };

  const profileRows = await db
    .select({ firstName: profiles.firstName })
    .from(profiles)
    .where(eq(profiles.userId, user.id))
    .limit(1);

  const now = nowUtc();
  const reset = createVerificationCode();
  const expiresAt = new Date(now.getTime() + env.PASSWORD_RESET_TTL_MINUTES * 60 * 1000);

  await db.transaction(async (tx) => {
    await tx
      .update(passwordResetTokens)
      .set({ usedAt: now })
      .where(
        and(
          eq(passwordResetTokens.userId, user.id),
          isNull(passwordResetTokens.usedAt),
          gt(passwordResetTokens.expiresAt, now),
        ),
      );

    await tx.insert(passwordResetTokens).values({
      id: createAppId(),
      userId: user.id,
      tokenHash: reset.tokenHash,
      expiresAt,
      createdAt: now,
    });
  });

  await emailPublisher.publish(
    SendEmailTemplate(
      "auth.password_reset",
      [{ email: user.email, firstName: profileRows[0]?.firstName ?? null }],
      {
        resetToken: reset.token,
        firstName: profileRows[0]?.firstName ?? null,
      },
      emailOptions(env, "Reset your PayRail password"),
    ),
  );

  return { accepted: true };
}

export async function confirmPasswordReset(
  db: Db,
  input: { token: string; password: string },
): Promise<{ reset: true }> {
  const tokenHash = hashVerificationCode(input.token);
  const now = nowUtc();
  const rows = await db
    .select()
    .from(passwordResetTokens)
    .where(
      and(
        eq(passwordResetTokens.tokenHash, tokenHash),
        isNull(passwordResetTokens.usedAt),
        gt(passwordResetTokens.expiresAt, now),
      ),
    )
    .limit(1);
  const resetToken = rows[0];
  if (!resetToken) throw new ValidationError("Invalid or expired reset token");

  const userRows = await db.select().from(users).where(eq(users.id, resetToken.userId)).limit(1);
  const user = userRows[0];
  if (!user?.isActive) throw new ValidationError("Invalid or expired reset token");

  const passwordHash = await hashPassword(input.password);

  await db.transaction(async (tx) => {
    const consumed = await tx
      .update(passwordResetTokens)
      .set({ usedAt: now })
      .where(
        and(
          eq(passwordResetTokens.id, resetToken.id),
          isNull(passwordResetTokens.usedAt),
          gt(passwordResetTokens.expiresAt, now),
        ),
      )
      .returning({ id: passwordResetTokens.id });
    if (!consumed[0]) throw new ValidationError("Invalid or expired reset token");

    await tx
      .update(users)
      .set({ passwordHash, updatedAt: now })
      .where(eq(users.id, user.id));

    await tx
      .update(sessions)
      .set({ revokedAt: now })
      .where(and(eq(sessions.userId, user.id), isNull(sessions.revokedAt)));
  });

  return { reset: true };
}
