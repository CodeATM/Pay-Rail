import type { Request, Response } from "express";

export interface SuccessResponse<T = unknown> {
  success: true;
  data?: T;
  message?: string;
  request_id: string;
}

export function sendSuccess<T>(
  req: Request,
  res: Response,
  options: { status?: number; data?: T; message?: string } = {},
): Response<SuccessResponse<T>> {
  const { status = 200, data, message } = options;
  const body: SuccessResponse<T> = {
    success: true,
    request_id: req.requestId,
  };

  if (data !== undefined) body.data = data;
  if (message !== undefined) body.message = message;

  return res.status(status).json(body);
}

export function sendNoContent(_req: Request, res: Response): Response {
  return res.status(204).end();
}
