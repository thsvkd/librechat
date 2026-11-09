import type { RequestHandler } from 'express';

/** The voice router owns body ingestion after starting its request deadline. */
export function excludeVoiceBodyParser(parser: RequestHandler): RequestHandler {
  return (req, res, next) => {
    const path = req.path.toLowerCase();
    if (path === '/api/voice' || path.startsWith('/api/voice/')) {
      next();
      return;
    }
    parser(req, res, next);
  };
}
