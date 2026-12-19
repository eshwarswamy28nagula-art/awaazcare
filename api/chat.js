// Optional AI fallback for Vercel. Without AI_API_KEY the app still works:
// the browser falls back to the built-in rules.

import { handleChatRequest } from './chat-handler.js';

export default async function handler(req, res) {
  await handleChatRequest(req, res, {
    readBody: async () => {
      if (typeof req.body === 'string') return req.body;
      return req.body ?? '{}';
    },
    isSecure: () => {
      const forwardedProto = String(req.headers?.['x-forwarded-proto'] || '')
        .split(',')[0]
        .trim();
      return forwardedProto
        ? forwardedProto === 'https'
        : Boolean(req.secure);
    },
  });
}
