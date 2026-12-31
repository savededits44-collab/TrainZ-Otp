import { buildOtpEmailTemplate } from './email-template.js';

const BREVO_ENDPOINT = 'https://api.brevo.com/v3/smtp/email';
const DEFAULT_TIMEOUT_MS = 10000;

function getTimeoutMs() {
  const parsed = Number.parseInt(String(process.env.BREVO_TIMEOUT_MS || ''), 10);
  if (!Number.isFinite(parsed)) return DEFAULT_TIMEOUT_MS;
  return Math.min(15000, Math.max(2000, parsed));
}

/**
 * Sends a 6-digit OTP email through the Brevo Transactional Email REST API.
 * Uses Node.js native fetch — zero extra dependencies.
 * Never logs OTPs, emails, API keys, or raw provider payloads.
 */
export async function sendOtpEmailViaBrevo({
  toEmail,
  otp,
  purpose = 'auto',
  recipientName = '',
  fetchImpl = globalThis.fetch,
}) {
  const apiKey = process.env.BREVO_API_KEY?.trim();
  const senderEmail = process.env.BREVO_SENDER_EMAIL?.trim();
  const senderName = process.env.BREVO_SENDER_NAME?.trim() || 'TRAIN Z';

  if (!apiKey) {
    throw new Error('Missing required environment variable: BREVO_API_KEY');
  }
  if (!senderEmail) {
    throw new Error('Missing required environment variable: BREVO_SENDER_EMAIL');
  }

  const { subject, html, text } = buildOtpEmailTemplate({
    otp,
    purpose,
    recipientName,
  });

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), getTimeoutMs());

  try {
    const response = await fetchImpl(BREVO_ENDPOINT, {
      method: 'POST',
      headers: {
        accept: 'application/json',
        'content-type': 'application/json',
        'api-key': apiKey,
      },
      body: JSON.stringify({
        sender: {
          name: senderName,
          email: senderEmail,
        },
        to: [
          {
            email: toEmail,
            ...(recipientName ? { name: recipientName.trim() } : {}),
          },
        ],
        subject,
        htmlContent: html,
        textContent: text,
      }),
      signal: controller.signal,
    });

    if (!response.ok) {
      const err = new Error(`Brevo API error (${response.status})`);
      err.statusCode = response.status;
      throw err;
    }

    return await response.json().catch(() => ({ ok: true }));
  } finally {
    clearTimeout(timeoutId);
  }
}
