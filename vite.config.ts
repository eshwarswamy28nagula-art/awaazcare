import { defineConfig, type Connect, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import type { IncomingMessage } from 'node:http';
import { handleChatRequest } from './api/chat-handler.js';

const TTS_LANGS = new Set(['en', 'te', 'hi', 'ta']);

/**
 * Google's TTS endpoint does not allow direct cross-origin audio requests from
 * the browser. This same-origin route fetches the audio on the server and
 * streams it back, so local speech packs are not required for Indian languages.
 */
const ttsHandler: Connect.NextHandleFunction = async (req, res, next) => {
  const url = new URL(req.url ?? '', 'http://localhost');
  if (url.pathname !== '/api/tts') {
    next();
    return;
  }

  const text = (url.searchParams.get('q') ?? '').slice(0, 500);
  const requestedLang = url.searchParams.get('tl') ?? 'en';
  const lang = TTS_LANGS.has(requestedLang) ? requestedLang : 'en';

  if (!text) {
    res.statusCode = 400;
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.end('Missing text');
    return;
  }

  const upstream = `https://translate.google.com/translate_tts?ie=UTF-8&client=tw-ob&tl=${lang}&q=${encodeURIComponent(text)}`;

  try {
    const upstreamResponse = await fetch(upstream, {
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
      },
    });

    if (!upstreamResponse.ok) {
      res.statusCode = 502;
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      res.end(`Text-to-speech service returned ${upstreamResponse.status}`);
      return;
    }

    const audio = new Uint8Array(await upstreamResponse.arrayBuffer());
    res.statusCode = 200;
    res.setHeader('Content-Type', upstreamResponse.headers.get('content-type') ?? 'audio/mpeg');
    res.setHeader('Cache-Control', 'public, max-age=86400');
    res.end(audio);
  } catch {
    res.statusCode = 502;
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.end('Text-to-speech service is unavailable');
  }
};

const readBody = (req: IncomingMessage): Promise<string> =>
  new Promise((resolve, reject) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
      if (body.length > 16000) {
        reject(new Error('Request too large'));
        req.destroy();
      }
    });
    req.on('end', () => resolve(body));
    req.on('error', reject);
  });

/**
 * Optional ChatGPT-style fallback. The API key stays on the server so it is
 * never exposed to the browser. Uses any OpenAI-compatible chat endpoint.
 */
const chatHandler: Connect.NextHandleFunction = async (req, res, next) => {
  const url = new URL(req.url ?? '', 'http://localhost');
  if (url.pathname !== '/api/chat') {
    next();
    return;
  }
  await handleChatRequest(req, res, {
    readBody: () => readBody(req),
    isSecure: () => {
      const secureSocket = req.socket as typeof req.socket & {
        encrypted?: boolean;
      };
      return secureSocket.encrypted === true;
    },
  });
};

function apiPlugin(): Plugin {
  return {
    name: 'awaazcare-api',
    configureServer(server) {
      server.middlewares.use(ttsHandler);
      server.middlewares.use(chatHandler);
    },
    configurePreviewServer(server) {
      server.middlewares.use(ttsHandler);
      server.middlewares.use(chatHandler);
    },
  };
}

export default defineConfig({
  plugins: [react(), apiPlugin()],
  server: {
    host: true,
    port: 5173,
  },
  preview: {
    host: true,
    port: 4173,
  },
});
