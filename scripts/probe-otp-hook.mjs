// Signs a fake Supabase hook request and calls the deployed endpoint.
import { createHmac } from 'node:crypto';

const SECRET = process.env.HOOK_SECRET ?? '';
const raw = createHmac('sha256', Buffer.from(SECRET, 'base64'));
const body = JSON.stringify({
  // A non-Iranian number: the endpoint verifies the signature and payload,
  // then returns without sending an SMS (no real message, no cost).
  user: { id: '11111111-1111-4111-8111-111111111111', phone: '+15551234567' },
  sms: { otp: '123456' },
});
const id = 'msg_e2e_1';
const timestamp = String(Math.floor(Date.now() / 1000));
const signature = `v1,${raw.update(`${id}.${timestamp}.${body}`).digest('base64')}`;

const started = Date.now();
const response = await fetch('https://tld-api.vercel.app/api/auth/otp-hook', {
  method: 'POST',
  headers: {
    'Content-Type': 'application/json',
    'webhook-id': id,
    'webhook-timestamp': timestamp,
    'webhook-signature': signature,
  },
  body,
});
console.log('status', response.status, 'in', Date.now() - started, 'ms');
console.log((await response.text()).slice(0, 400));
