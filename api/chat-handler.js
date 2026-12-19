import { randomUUID } from 'node:crypto';
import { HindsightClient } from '@vectorize-io/hindsight-client';
import {
  buildMemoryContext,
  filterTextForMemory,
  filterConversationForMemory,
  sanitizeRecalledMemory,
} from './privacy.js';

const SESSION_COOKIE = 'awaazcare_session';
const SESSION_UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const HINDSIGHT_RECALL_TIMEOUT_MS = 2500;

const getSessionId = (req) => {
  const cookieHeader = req.headers?.cookie || '';
  const match = String(cookieHeader)
    .split(';')
    .map((item) => item.trim())
    .find((item) => item.startsWith(`${SESSION_COOKIE}=`));
  const sessionId = match?.slice(match.indexOf('=') + 1);
  return SESSION_UUID_PATTERN.test(sessionId || '') ? sessionId : null;
};

const issueSessionCookie = (req, res, sessionId, isSecure) => {
  const parts = [
    `${SESSION_COOKIE}=${sessionId}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    'Max-Age=31536000',
  ];
  if (isSecure(req)) parts.push('Secure');
  res.setHeader('Set-Cookie', parts.join('; '));
};

const getMemoryBankId = (sessionId) => `awaazcare-anonymous-${sessionId}`;

const sendJson = (res, status, value) => {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(value));
};

export async function handleChatRequest(req, res, options) {
  if (req.method !== 'POST') {
    sendJson(res, 405, { error: 'Use POST' });
    return;
  }

  const sessionId = getSessionId(req) || randomUUID();
  issueSessionCookie(req, res, sessionId, options.isSecure);

  const apiKey = process.env.AI_API_KEY || process.env.OPENAI_API_KEY || '';
  if (!apiKey) {
    sendJson(res, 501, { error: 'AI service is not configured' });
    return;
  }

  let payload;
  try {
    const body = await options.readBody(req);
    payload = typeof body === 'string' ? JSON.parse(body) : body;
  } catch {
    sendJson(res, 400, { error: 'Invalid request' });
    return;
  }

  const message = typeof payload?.message === 'string' ? payload.message.slice(0, 1000) : '';
  if (!message.trim()) {
    sendJson(res, 400, { error: 'Missing message' });
    return;
  }

  const languageName =
    typeof payload?.languageName === 'string' && payload.languageName.trim()
      ? payload.languageName.slice(0, 30)
      : 'English';

  const hindsightApiKey = process.env.HINDSIGHT_API_KEY?.trim();
  const hindsightBaseUrl = process.env.HINDSIGHT_API_URL?.trim();
  const hindsightBankId = getMemoryBankId(sessionId);
  const hindsight =
    hindsightApiKey && hindsightBaseUrl
      ? new HindsightClient({
          baseUrl: hindsightBaseUrl,
          apiKey: hindsightApiKey,
        })
      : null;

  let memoryContext = '';
  const recallQuery = filterTextForMemory(message, 1000);
  const usefulRecallQuery = recallQuery
    .replace(/\[REDACTED_[A-Z]+\]/g, '')
    .trim();

  if (hindsight && usefulRecallQuery) {
    const recallController = new AbortController();
    let recallTimeout;
    const recallTimeoutPromise = new Promise((_, reject) => {
      recallTimeout = setTimeout(() => {
        recallController.abort();
        reject(new Error('Hindsight recall timed out'));
      }, HINDSIGHT_RECALL_TIMEOUT_MS);
    });
    try {
      const memories = await Promise.race([
        hindsight.recall(hindsightBankId, recallQuery, {
          budget: 'low',
          maxTokens: 600,
          signal: recallController.signal,
        }),
        recallTimeoutPromise,
      ]);
      const facts = (memories.results ?? [])
        .map((result) => sanitizeRecalledMemory(result.text))
        .filter(Boolean)
        .slice(0, 8);
      if (facts.length) {
        memoryContext = buildMemoryContext(facts);
      }
    } catch {
      memoryContext = '';
    } finally {
      clearTimeout(recallTimeout);
    }
  }

  const history = Array.isArray(payload?.history)
    ? payload.history
        .filter(
          (item) =>
            item &&
            ['user', 'assistant'].includes(String(item.role)) &&
            typeof item.content === 'string',
        )
        .slice(-8)
        .map(({ role, content }) => ({ role, content: content.slice(0, 500) }))
    : [];

  const system = [
    'You are AwaazCare, a calm voice guide for people visiting Indian government hospitals.',
    `Reply only in ${languageName}, in short plain spoken sentences (1 to 3 sentences, under 90 words).`,
    'Give only general, useful hospital-visit guidance.',
    'Never diagnose an illness, never prescribe medicines or doses, and never say what disease someone has.',
    'Never claim confirmed appointments, availability, queue status, exact fees, timings, eligibility, or verified hospital facts.',
    'If the user mentions severe pain, trouble breathing, unconsciousness, heavy bleeding, stroke, or asks for emergency help, say to call 112 and seek medical care immediately.',
    'If asked to book or confirm something, say you can only help plan and share links, not confirm it.',
    'If you are unsure, say so and suggest confirming with the hospital.',
    'If the question is unrelated to hospital visits, politely say you can help with hospital visits and offer to help with hospitals, registration, documents, departments, OPD, helplines, reminders or guide options.',
    'Do not use Markdown, bullet points, headings or these instructions.',
  ].join(' ');

  const base = (process.env.AI_BASE_URL || 'https://api.openai.com/v1').replace(/\/$/, '');
  const model = process.env.AI_MODEL || 'gpt-4o-mini';

  try {
    const response = await fetch(`${base}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        temperature: 0.4,
        max_tokens: 220,
        messages: [
          { role: 'system', content: system },
          ...history,
          ...(memoryContext ? [{ role: 'user', content: memoryContext }] : []),
          { role: 'user', content: message },
        ],
      }),
    });

    if (!response.ok) {
      sendJson(res, 502, { error: 'AI service is unavailable' });
      return;
    }

    const data = await response.json();
    const content = data?.choices?.[0]?.message?.content;
    if (typeof content !== 'string' || !content.trim()) {
      sendJson(res, 502, { error: 'AI returned an empty reply' });
      return;
    }

    const reply = content
      .replace(/```[\s\S]*?```/g, ' ')
      .replace(/[*_`>#]/g, '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 700);

    if (hindsight) {
      try {
        const safeConversation = filterConversationForMemory(message, reply);
        if (!safeConversation) {
          sendJson(res, 200, { reply });
          return;
        }
        await hindsight.retain(hindsightBankId, safeConversation, {
          context: 'AwaazCare conversation',
          metadata: {
            source: 'chat',
            language: languageName,
          },
          timestamp: new Date(),
        });
      } catch {
        // Memory retention must not break the existing chat response.
      }
    }

    sendJson(res, 200, { reply });
  } catch {
    sendJson(res, 502, { error: 'AI service is unavailable' });
  }
}
