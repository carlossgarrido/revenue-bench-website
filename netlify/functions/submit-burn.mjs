// "What's your burn?" calculator lead capture for revenuebench.io.
//
// Saves the lead (with inputs and computed results) to Neon, notifies the
// founders via Resend, and emails the prospect their own breakdown. The
// front-end reveals the results on the page whatever this returns, so the
// visitor is never held hostage to an email failure.
//
// Security note: every figure in the outbound emails is recomputed here from
// validated numeric inputs. Client-sent strings never reach email HTML except
// name/company, which are escaped.
//
// Env: RESEND_API_KEY, LEADS_DATABASE_URL, LEAD_NOTIFY_TO, LEAD_FROM
// (same contract as submit-lead.mjs; see its header for the LEADS_DATABASE_URL
// history. Edit env values in the Netlify dashboard UI, never the CLI.)
// LEAD_NOTIFY_TO (2027-01-01) replaced LEAD_NOTIFY_EMAIL so notifications reach
// all three founders via the hello@ Workspace group by default (Carlos's call).
import { neon } from '@neondatabase/serverless';
import { escapeHtml } from './_lib/escape.mjs';

const NOTIFY_EMAIL = process.env.LEAD_NOTIFY_TO || 'hello@revenuebench.io';
const LEAD_FROM = process.env.LEAD_FROM || 'Revenue Bench <hello@revenuebench.io>';

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function num(v, { min = 0, max = Infinity, fallback = NaN } = {}) {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function money(n) {
  return '$' + Math.round(n).toLocaleString('en-US');
}

// Mirrors the arithmetic on deploy/whats-your-burn.html. Keep the two in step.
function computeBurn(i) {
  const hires = num(i.hires, { min: 1, max: 100000 });
  const miss = Math.min(num(i.miss, { min: 0, max: 100000 }), hires);
  const base = num(i.base, { min: 1, max: 100000000 });
  const quota = num(i.quota, { min: 0, max: 1000000000 });
  const held = num(i.held, { min: 0, max: 24, fallback: 8 });
  const fill = num(i.fill, { min: 0, max: 24, fallback: 3 });
  const load = num(i.load, { min: 0, max: 1, fallback: 0.25 });
  const deliver = num(i.deliver, { min: 0, max: 1, fallback: 0.2 });
  const recruit = num(i.recruit, { min: 0, max: 100000000, fallback: base * 0.25 });
  if (![hires, miss, base, quota].every(Number.isFinite)) return null;

  const comp = base * (1 + load) * (held / 12) * miss;
  const rec = recruit * miss;
  const shortRev = quota * (held / 12) * (1 - deliver) * miss;
  const empty = quota * (fill / 12) * miss;
  const cash = comp + rec;
  const rev = shortRev + empty;
  const total = cash + rev;
  const perMiss = miss > 0
    ? total / miss
    : base * (1 + load) * (held / 12) + recruit + quota * (held / 12) * (1 - deliver) + quota * (fill / 12);
  const burnAt5 = perMiss * (hires * 0.05);
  const gap = Math.max(0, total - burnAt5);
  return { hires, miss, base, quota, held, fill, load, deliver, recruit, comp, rec, shortRev, empty, cash, rev, total, perMiss, burnAt5, gap };
}

function summaryText(lead, r) {
  return [
    "What's your burn, submission",
    `Name: ${lead.name}`,
    lead.company ? `Company: ${lead.company}` : null,
    `Email: ${lead.email}`,
    '',
    `Hires last 12 months: ${r.hires}`,
    `Did not work out: ${r.miss}`,
    `Average base: ${money(r.base)}`,
    `Average quota: ${money(r.quota)}`,
    `Months a mis-hire stayed: ${r.held}`,
    `Months to refill: ${r.fill}`,
    `Assumptions: load ${Math.round(r.load * 100)}%, delivered ${Math.round(r.deliver * 100)}% of quota, recruiting cost ${money(r.recruit)} per hire`,
    '',
    `Cash out the door: ${money(r.cash)}`,
    `Revenue that never arrived: ${money(r.rev)}`,
    `Total twelve-month burn: ${money(r.total)}`,
    `Burn at a rate under 5%: ${money(r.burnAt5)}`,
    `The gap: ${money(r.gap)}`,
  ].filter((l) => l !== null).join('\n');
}

function resultRowsHtml(r) {
  const row = (label, value, bold) =>
    `<tr><td style="padding:9px 16px 9px 0;color:${bold ? '#0B1A2E' : '#5B6576'};${bold ? 'font-weight:700;' : ''}border-bottom:1px solid #E9EDF3;">${label}</td><td style="padding:9px 0;color:#0B1A2E;font-weight:${bold ? '700' : '600'};text-align:right;border-bottom:1px solid #E9EDF3;white-space:nowrap;">${value}</td></tr>`;
  return [
    row("Pay and benefits to hires who didn't work out", money(r.comp)),
    row('Recruiting and onboarding spent on them', money(r.rec)),
    row('Quota the seat missed while they held it', money(r.shortRev)),
    row('Coverage lost while the seat sat empty', money(r.empty)),
    row('Your twelve-month burn', money(r.total), true),
    row('The same year at a mis-hire rate under 5%', money(r.burnAt5)),
    row('The gap', money(r.gap), true),
  ].join('');
}

async function sendEmail(apiKey, payload) {
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    let detail = '';
    try { detail = JSON.stringify(await res.json()); } catch { /* ignore */ }
    console.error(`submit-burn: email failed (${res.status}): ${detail}`);
    return false;
  }
  return true;
}

export default async (req) => {
  if (req.method !== 'POST') return json({ error: 'Method not allowed' }, 405);

  let payload;
  try { payload = await req.json(); } catch { payload = {}; }

  // Honeypot: real users never fill this hidden field.
  if (payload.company_website) return json({ success: true, copied: true });

  const lead = {
    name: String(payload.name || '').trim().slice(0, 200),
    company: String(payload.company || '').trim().slice(0, 200) || null,
    email: String(payload.email || '').trim().slice(0, 320),
    source_page: String(payload.source_page || '/whats-your-burn').slice(0, 300),
    user_agent: req.headers.get('user-agent') || null,
  };
  if (!lead.email || !lead.email.includes('@')) return json({ error: 'Email is required' }, 400);

  const results = computeBurn(payload.inputs || {});
  if (!results) return json({ error: 'Inputs could not be read' }, 400);

  const summary = summaryText(lead, results);

  let dbOK = false;
  const dbUrl = process.env.LEADS_DATABASE_URL;
  if (dbUrl) {
    try {
      const sql = neon(dbUrl);
      await sql`
        CREATE TABLE IF NOT EXISTS revenue_bench_leads (
          id SERIAL PRIMARY KEY,
          intent TEXT,
          name TEXT,
          company TEXT,
          email TEXT NOT NULL,
          message TEXT,
          source_page TEXT,
          user_agent TEXT,
          created_at TIMESTAMPTZ DEFAULT now()
        )
      `;
      await sql`ALTER TABLE revenue_bench_leads ADD COLUMN IF NOT EXISTS linkedin TEXT`;
      await sql`
        INSERT INTO revenue_bench_leads (intent, name, company, email, message, source_page, user_agent)
        VALUES ('whats-your-burn', ${lead.name}, ${lead.company}, ${lead.email}, ${summary}, ${lead.source_page}, ${lead.user_agent})
      `;
      dbOK = true;
    } catch (err) {
      console.error('submit-burn: DB insert failed:', err);
    }
  } else {
    console.warn('submit-burn: LEADS_DATABASE_URL not set, lead not stored');
  }

  let notifyOK = false;
  let copyOK = false;
  const apiKey = process.env.RESEND_API_KEY;
  if (apiKey) {
    const safeName = escapeHtml(lead.name);
    const safeCompany = escapeHtml(lead.company || '');
    const rows = resultRowsHtml(results);
    const tableOpen = '<table style="width:100%;max-width:560px;font-family:-apple-system,BlinkMacSystemFont,\'Segoe UI\',sans-serif;font-size:14px;border-collapse:collapse;">';

    try {
      notifyOK = await sendEmail(apiKey, {
        from: LEAD_FROM,
        to: [NOTIFY_EMAIL],
        reply_to: lead.email,
        subject: `Burn calculator lead: ${lead.name}${lead.company ? ` (${lead.company})` : ''} ${money(results.total)}`,
        html: `
          <p>A sales leader just ran the burn calculator on revenuebench.io.</p>
          <p><b>${safeName}</b>${safeCompany ? `, ${safeCompany}` : ''} &middot; ${escapeHtml(lead.email)}</p>
          ${tableOpen}${rows}</table>
          <p style="margin-top:16px;color:#5B6576;font-size:13px;">Inputs: ${results.hires} hires, ${results.miss} did not work out, base ${money(results.base)}, quota ${money(results.quota)}, held ${results.held} months, refill ${results.fill} months.</p>
          <p style="margin-top:8px;color:#5B6576;font-size:13px;">Reply directly to this email to reach them.</p>
        `,
      });
    } catch (err) {
      console.error('submit-burn: notify threw:', err);
    }

    try {
      copyOK = await sendEmail(apiKey, {
        from: LEAD_FROM,
        to: [lead.email],
        reply_to: NOTIFY_EMAIL,
        subject: `Your recruitment burn: ${money(results.total)}`,
        html: `
          <div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;max-width:600px;margin:0 auto;">
            <div style="background:#0B1A2E;border-radius:14px 14px 0 0;padding:26px 28px;">
              <span style="font-size:17px;font-weight:800;letter-spacing:.01em;color:#FFFFFF;">REVENUE BENCH<span style="color:#E2AA3C;">.</span></span>
            </div>
            <div style="border:1px solid #E9EDF3;border-top:0;border-radius:0 0 14px 14px;padding:28px;">
              <p style="font-size:15px;color:#0E1726;">Hi ${escapeHtml(lead.name.split(' ')[0] || 'there')},</p>
              <p style="font-size:15px;color:#0E1726;line-height:1.6;">Here is the figure you ran at revenuebench.io, built entirely from the inputs and assumptions you set.</p>
              <p style="margin:22px 0 6px;font-size:12px;letter-spacing:.1em;text-transform:uppercase;color:#946510;font-weight:700;">Your twelve-month burn</p>
              <p style="margin:0 0 20px;font-size:40px;font-weight:800;letter-spacing:-.02em;color:#0B1A2E;">${money(results.total)}</p>
              ${tableOpen}${rows}</table>
              <p style="margin-top:18px;font-size:13.5px;color:#5B6576;line-height:1.6;">Inputs you gave: ${results.hires} hires in the last 12 months, ${results.miss} that did not work out, average base ${money(results.base)}, average quota ${money(results.quota)}, ${results.held} months held, ${results.fill} months to refill. Assumptions: ${Math.round(results.load * 100)}% employer-cost load, ${Math.round(results.deliver * 100)}% of quota delivered, ${money(results.recruit)} to recruit and onboard one hire.</p>
              <p style="font-size:15px;color:#0E1726;line-height:1.6;">Hired the usual way, 33% of sales hires fail in their first year. Assessed before the offer, trained on arrival, and coached through the first 90 days, the rate drops under 5%. Closing that gap is what we do, and every placement carries a replacement guarantee.</p>
              <p style="margin:24px 0;"><a href="https://revenuebench.io/contact" style="display:inline-block;background:#E2AA3C;color:#0B1A2E;font-weight:700;font-size:15px;padding:13px 24px;border-radius:999px;text-decoration:none;">Talk it through with a founder</a></p>
              <p style="font-size:12.5px;color:#5B6576;line-height:1.6;">You asked for this figure at revenuebench.io/whats-your-burn. Revenue Bench, 15601 SW 82nd Avenue, Palmetto Bay, FL 33157. Reply to this email and a founder answers.</p>
            </div>
          </div>
        `,
      });
    } catch (err) {
      console.error('submit-burn: prospect copy threw:', err);
    }
  } else {
    console.warn('submit-burn: RESEND_API_KEY not set, no emails sent');
  }

  if (dbOK || notifyOK || copyOK) return json({ success: true, stored: dbOK, notified: notifyOK, copied: copyOK });
  return json({ error: 'Lead could not be processed' }, 500);
};
