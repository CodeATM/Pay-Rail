import type { NextFunction, Request, Response } from "express";
import {
  acceptInvitation,
  changeMemberRole,
  inviteMember,
  listMembers,
  removeMember,
  transferOwnership,
  type MembershipDependencies,
} from "../../modules/members/membership.service";
import { authIdentity } from "../../utils/auth-identity";
import { sendSuccess } from "../../utils/response";

export function createV1MembersController(deps: MembershipDependencies) {
  return {
    async list(req: Request, res: Response, next: NextFunction): Promise<void> {
      try {
        const members = await listMembers(
          deps,
          authIdentity(req),
          req.params.businessPublicId,
        );
        sendSuccess(req, res, { data: { members } });
      } catch (error) {
        next(error);
      }
    },

    async invite(req: Request, res: Response, next: NextFunction): Promise<void> {
      try {
        const invitation = await inviteMember(deps, authIdentity(req), req.params.businessPublicId, {
          email: req.body.email,
          role: req.body.role,
          inviterEmail: req.auth?.email ?? null,
        });
        sendSuccess(req, res, {
          status: 201,
          data: { invitation },
          message: "Invitation sent.",
        });
      } catch (error) {
        next(error);
      }
    },

    async remove(req: Request, res: Response, next: NextFunction): Promise<void> {
      try {
        const member = await removeMember(
          deps,
          authIdentity(req),
          req.params.businessPublicId,
          req.params.userPublicId,
        );
        sendSuccess(req, res, { data: { member }, message: "Member removed." });
      } catch (error) {
        next(error);
      }
    },

    async changeRole(req: Request, res: Response, next: NextFunction): Promise<void> {
      try {
        const member = await changeMemberRole(
          deps,
          authIdentity(req),
          req.params.businessPublicId,
          req.params.userPublicId,
          req.body.role,
        );
        sendSuccess(req, res, { data: { member }, message: "Member role updated." });
      } catch (error) {
        next(error);
      }
    },

    async transfer(req: Request, res: Response, next: NextFunction): Promise<void> {
      try {
        const member = await transferOwnership(
          deps,
          authIdentity(req),
          req.params.businessPublicId,
          req.params.userPublicId,
        );
        sendSuccess(req, res, { data: { member }, message: "Ownership transferred." });
      } catch (error) {
        next(error);
      }
    },

    async accept(req: Request, res: Response, next: NextFunction): Promise<void> {
      try {
        const result = await acceptInvitation(deps, req.auth!.userId, req.body.token);
        sendSuccess(req, res, { data: result, message: "Invitation accepted." });
      } catch (error) {
        next(error);
      }
    },
  };
}
