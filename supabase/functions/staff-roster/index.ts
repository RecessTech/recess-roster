import { serve } from 'https://deno.land/std@0.168.0/http/server.ts';
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

// Staff-facing roster behind a personal 4-digit PIN. The Staff Hub token
// (organisations.staff_hub_public_token) says which org; the PIN
// (staff.pin, unique per org) says which person. Every call re-checks
// both, so there's no session to steal -- the client just holds the PIN
// in sessionStorage. A caller only ever gets their own shifts and their
// own availability back.
//
// Actions: 'load' (a week + next shift + upcoming time off),
// 'set-unavailable' (can't work at all), 'set-partial' (can work, but only
// inside a window -- "until 2pm", "from 2pm", "9am to 2pm"), and
// 'clear-unavailable' (undo either).
//
// When someone sets themselves unavailable / limited, managers are emailed
// straight away (one email per submission -- a holiday range is one call, so
// one email). Recipients live per organisation in
// organisations.time_off_notify_emails (its own column, not the config blob
// the desktop app rewrites wholesale); no list = no email. A
// re-submit that changes nothing doesn't email again, and a failed email
// never fails the staff member's save.

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

const LOCKOUT_WINDOW_MS = 15 * 60 * 1000;
const MAX_FAILS_PER_IP = 5;
const MAX_FAILS_PER_ORG = 40;
const MAX_DATES_PER_CALL = 62;
const MAX_NOTE_LENGTH = 200;
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const NEXT_SHIFT_LOOKAHEAD_DAYS = 28;
const TIME_OFF_LOOKAHEAD_DAYS = 365;

const json = (body: unknown) =>
  new Response(JSON.stringify(body), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });

// ── Date helpers: everything is a 'YYYY-MM-DD' key, manipulated in UTC so
// the server's own timezone never shifts a day.

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function isDateKey(s: unknown): s is string {
  if (typeof s !== 'string' || !DATE_RE.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

function addDays(dateKey: string, n: number): string {
  const d = new Date(`${dateKey}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

function mondayOf(dateKey: string): string {
  const dow = new Date(`${dateKey}T00:00:00Z`).getUTCDay();
  return addDays(dateKey, dow === 0 ? -6 : 1 - dow);
}

// "Today" in the org's own timezone -- a 11pm Sunday shouldn't already be Monday.
function todayIn(timezone: string): string {
  try {
    return new Date().toLocaleDateString('en-CA', { timeZone: timezone });
  } catch {
    return new Date().toLocaleDateString('en-CA', { timeZone: 'Australia/Sydney' });
  }
}

function dayLabel(dateKey: string): string {
  return new Date(`${dateKey}T00:00:00Z`).toLocaleDateString('en-AU', {
    weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC',
  });
}

// ── Shift helpers

function slotMinutes(slot: string): number {
  const [h, m] = slot.split(':').map(Number);
  return h * 60 + m;
}

function minutesToSlot(total: number): string {
  return `${Math.floor(total / 60).toString().padStart(2, '0')}:${(total % 60).toString().padStart(2, '0')}`;
}

type SlotRow = { time_slot: string; role_code: string | null; role_color: string | null };
type Shift = { start: string; end: string; hours: number; roleCode: string | null; roleColor: string | null };

// Group one day's 15-minute slots into contiguous shift blocks, splitting on
// a gap or a change of role. A slot marks the *start* of a 15-minute block,
// so a shift's end is its last slot + 15m.
function groupIntoShifts(rows: SlotRow[]): Shift[] {
  const sorted = [...rows].sort((a, b) => slotMinutes(a.time_slot) - slotMinutes(b.time_slot));
  const shifts: Shift[] = [];
  let current: Shift | null = null;
  let prevMins = -999;

  for (const row of sorted) {
    const mins = slotMinutes(row.time_slot);
    if (current && current.roleCode === row.role_code && mins - prevMins === 15) {
      current.end = minutesToSlot(mins + 15);
      current.hours = (mins + 15 - slotMinutes(current.start)) / 60;
    } else {
      current = {
        start: row.time_slot, end: minutesToSlot(mins + 15), hours: 0.25,
        roleCode: row.role_code, roleColor: row.role_color,
      };
      shifts.push(current);
    }
    prevMins = mins;
  }
  return shifts;
}

// Contiguous {start, end} runs from one day's 15-minute slots (end exclusive).
function shiftRunsOf(slots: string[]): { start: string; end: string }[] {
  const runs: { start: string; end: string }[] = [];
  [...slots].sort().forEach(slot => {
    const end = minutesToSlot(slotMinutes(slot) + 15);
    const last = runs[runs.length - 1];
    if (last && last.end === slot) last.end = end; else runs.push({ start: slot, end });
  });
  return runs;
}

type AvailRow = { status: string; notes: string | null; start_time: string | null; end_time: string | null };

function availabilityOf(row: AvailRow) {
  return {
    kind: row.status === 'partial' ? 'partial' : 'unavailable',
    from: row.status === 'partial' ? row.start_time : null,
    to: row.status === 'partial' ? row.end_time : null,
    note: row.notes || '',
  };
}

// ── Manager notification (Resend) ───────────────────────────────────────────

// Same deployment URL the other R-Shift emails link to.
const APP_URL = 'https://r-shift-git-main-clark-wenborns-projects.vercel.app';
const BRAND = '#3B5BDB';
const RESEND_TIMEOUT_MS = 5000;

// Staff type the reason themselves, so everything user-supplied is escaped
// before it goes into the email's HTML.
const esc = (v: unknown) => String(v ?? '').replace(/[&<>"']/g, (c) =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] as string));

function time12(hhmm: string): string {
  const [h, m] = hhmm.split(':').map(Number);
  return `${h % 12 === 0 ? 12 : h % 12}${m ? ':' + String(m).padStart(2, '0') : ''}${h >= 12 ? 'pm' : 'am'}`;
}

function windowText(from: string | null, to: string | null): string {
  if (from && to) return `${time12(from)} – ${time12(to)}`;
  if (to) return `until ${time12(to)}`;
  if (from) return `from ${time12(from)}`;
  return '';
}

// Consecutive days collapse into ranges: [{from, to, count}]
function rangesOf(sortedDates: string[]) {
  const out: { from: string; to: string; count: number }[] = [];
  for (const d of sortedDates) {
    const last = out[out.length - 1];
    if (last && addDays(last.to, 1) === d) { last.to = d; last.count++; }
    else out.push({ from: d, to: d, count: 1 });
  }
  return out;
}

const rangeText = (r: { from: string; to: string; count: number }) =>
  r.from === r.to ? dayLabel(r.from) : `${dayLabel(r.from)} – ${dayLabel(r.to)} (${r.count} days)`;

type Clash = { date: string; runs: { start: string; end: string }[] };

function buildTimeOffEmail(opts: {
  staffName: string; partial: boolean; window: string; note: string; ranges: ReturnType<typeof rangesOf>; clashes: Clash[];
}) {
  const { staffName, partial, window, note, ranges, clashes } = opts;
  const what = partial ? `Limited hours (can work ${window})` : "Can't work";
  const when = ranges.map(rangeText).join('; ');
  const subject = `${partial ? 'Limited hours' : 'Time off'}: ${staffName} — ${ranges.length === 1 ? rangeText(ranges[0]) : `${ranges.length} date ranges`}`;

  const clashLines = clashes.map(c => `${dayLabel(c.date)} (rostered ${c.runs.map(r => `${time12(r.start)} – ${time12(r.end)}`).join(', ')})`);

  const row = (label: string, value: string) => `<tr>
    <td style="padding:7px 0;font-size:11px;font-weight:700;color:#94A3B8;text-transform:uppercase;letter-spacing:0.04em;width:96px;vertical-align:top">${label}</td>
    <td style="padding:7px 0;font-size:14px;color:#1E293B;font-weight:600">${value}</td></tr>`;

  const html = `<!doctype html><html><body style="margin:0;padding:24px 12px;background:#F1F5F9;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Arial,sans-serif">
  <div style="max-width:520px;margin:0 auto;background:#fff;border-radius:14px;overflow:hidden;border:1px solid #E2E8F0">
    <div style="background:${BRAND};padding:18px 22px">
      <div style="color:rgba(255,255,255,0.7);font-size:11px;font-weight:700;letter-spacing:0.07em;text-transform:uppercase">R-Shift</div>
      <div style="color:#fff;font-size:19px;font-weight:800;margin-top:2px">${partial ? 'Limited hours' : 'Time off'} · ${esc(staffName)}</div>
    </div>
    <div style="padding:18px 22px">
      <table style="width:100%;border-collapse:collapse">
        ${row('Who', esc(staffName))}
        ${row('Dates', ranges.map(r => esc(rangeText(r))).join('<br>'))}
        ${row('Type', `<span style="display:inline-block;padding:3px 10px;border-radius:999px;font-size:12px;font-weight:700;background:${partial ? '#FEF3C7' : '#FEE2E2'};color:${partial ? '#B45309' : '#B91C1C'}">${esc(what)}</span>`)}
        ${row('Reason', note ? esc(note) : '<span style="color:#94A3B8;font-weight:500">None given</span>')}
      </table>
      ${clashes.length ? `<div style="margin-top:14px;padding:12px 14px;border-radius:10px;background:#FEF2F2;border:1px solid #FECACA">
        <div style="font-size:12px;font-weight:800;color:#B91C1C;margin-bottom:4px">⚠ Clashes with rostered shifts</div>
        ${clashLines.map(l => `<div style="font-size:13px;color:#7F1D1D">${esc(l)}</div>`).join('')}
      </div>` : ''}
      <a href="${APP_URL}" style="display:inline-block;margin-top:18px;background:${BRAND};color:#fff;text-decoration:none;font-weight:700;font-size:14px;padding:11px 20px;border-radius:10px">Open R-Shift → Roster → Time off</a>
    </div>
  </div></body></html>`;

  const text = [`${partial ? 'Limited hours' : 'Time off'}: ${staffName}`, `Dates: ${when}`, `Type: ${what}`, `Reason: ${note || 'None given'}`,
    ...(clashLines.length ? ['', 'Clashes with rostered shifts:', ...clashLines] : []), '', `Open R-Shift (Roster > Time off): ${APP_URL}`].join('\n');

  return { subject, html, text };
}

// Best-effort: never throws, and gives up after RESEND_TIMEOUT_MS, so a slow or
// broken mail provider can't hold up or fail the staff member's own save.
async function emailManagers(org: { time_off_notify_emails?: string[] | null }, email: { subject: string; html: string; text: string }) {
  const list = org.time_off_notify_emails;
  const to = Array.isArray(list) ? list.filter((e): e is string => typeof e === 'string' && /^[^@\s]+@[^@\s]+$/.test(e)) : [];
  const key = Deno.env.get('RESEND_API_KEY');
  if (to.length === 0) return;
  if (!key) { console.error('time-off email skipped: RESEND_API_KEY is not set'); return; }
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), RESEND_TIMEOUT_MS);
  try {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      signal: ctl.signal,
      headers: { 'Authorization': `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: 'R-Shift <roster@itsrecess.com.au>', to, subject: email.subject, html: email.html, text: email.text }),
    });
    if (!res.ok) console.error('Resend error:', res.status, await res.text());
  } catch (err) {
    console.error('time-off email failed:', err);
  } finally {
    clearTimeout(timer);
  }
}

function groupSlotsByDate(rows: (SlotRow & { date_key: string })[]) {
  const byDate = new Map<string, SlotRow[]>();
  for (const r of rows) {
    if (!byDate.has(r.date_key)) byDate.set(r.date_key, []);
    byDate.get(r.date_key)!.push(r);
  }
  return byDate;
}

serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });

  try {
    const body = await req.json();
    const { token, pin, action = 'load' } = body;

    if (!token || typeof token !== 'string') return json({ error: 'Missing token' });
    if (typeof pin !== 'string' || !/^\d{4}$/.test(pin)) return json({ error: 'Enter your 4-digit PIN.', code: 'bad_pin' });

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL')!,
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!
    );

    const { data: org } = await supabase
      .from('organisations')
      .select('id, name, timezone, time_off_notify_emails')
      .eq('staff_hub_public_token', token)
      .single();

    if (!org) return json({ error: 'Invalid or expired link.', code: 'bad_link' });

    // ── Brute-force lockout. Checked *before* the PIN is compared, so a
    // locked-out caller can't keep probing. Only failures count, and they
    // age out of the window on their own.
    const ip = (req.headers.get('x-forwarded-for') || req.headers.get('cf-connecting-ip') || 'unknown')
      .split(',')[0].trim();
    const since = new Date(Date.now() - LOCKOUT_WINDOW_MS).toISOString();

    const [{ count: ipFails }, { count: orgFails }] = await Promise.all([
      supabase.from('staff_pin_attempts').select('id', { count: 'exact', head: true })
        .eq('org_id', org.id).eq('ip', ip).gte('created_at', since),
      supabase.from('staff_pin_attempts').select('id', { count: 'exact', head: true })
        .eq('org_id', org.id).gte('created_at', since),
    ]);

    if ((ipFails ?? 0) >= MAX_FAILS_PER_IP || (orgFails ?? 0) >= MAX_FAILS_PER_ORG) {
      return json({ error: 'Too many incorrect attempts. Try again in 15 minutes, or ask your manager.', code: 'locked' });
    }

    const { data: staff } = await supabase
      .from('staff')
      .select('id, name')
      .eq('org_id', org.id)
      .eq('pin', pin)
      .eq('active', true)
      .maybeSingle();

    if (!staff) {
      await supabase.from('staff_pin_attempts').insert({ org_id: org.id, ip });
      // Housekeeping: nothing older than a day is useful.
      await supabase.from('staff_pin_attempts').delete()
        .lt('created_at', new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString());
      const left = Math.max(0, MAX_FAILS_PER_IP - (ipFails ?? 0) - 1);
      return json({
        error: left > 0 ? `Incorrect PIN. ${left} ${left === 1 ? 'try' : 'tries'} left.` : 'Incorrect PIN.',
        code: 'bad_pin',
      });
    }

    const today = todayIn(org.timezone || 'Australia/Sydney');

    // ── set-unavailable / clear-unavailable
    if (action === 'set-unavailable' || action === 'set-partial' || action === 'clear-unavailable') {
      const dates: unknown = body.dates;
      if (!Array.isArray(dates) || dates.length === 0 || !dates.every(isDateKey)) {
        return json({ error: 'Pick at least one valid date.' });
      }
      const unique = [...new Set(dates as string[])];
      if (unique.length > MAX_DATES_PER_CALL) {
        return json({ error: `Pick at most ${MAX_DATES_PER_CALL} days at a time.` });
      }
      if (unique.some(d => d < today)) {
        return json({ error: "You can't change dates that have already passed." });
      }

      if (action === 'clear-unavailable') {
        // Only ever remove the rows staff create here ("unavailable" and
        // "partial") -- never a manager's own available/preferred entries.
        const { error } = await supabase.from('staff_availability').delete()
          .eq('staff_id', staff.id).in('status', ['unavailable', 'partial']).in('date', unique);
        if (error) throw error;
        return json({ ok: true });
      }

      const note = typeof body.note === 'string' ? body.note.trim().slice(0, MAX_NOTE_LENGTH) : '';

      // 'partial': the window they CAN work. Either end may be open, but not both.
      let startTime: string | null = null;
      let endTime: string | null = null;
      if (action === 'set-partial') {
        startTime = body.from || null;
        endTime = body.to || null;
        if ((startTime && !TIME_RE.test(startTime)) || (endTime && !TIME_RE.test(endTime))) {
          return json({ error: 'Pick valid times.' });
        }
        if (!startTime && !endTime) return json({ error: 'Pick a start or end time.' });
        if (startTime && endTime && startTime >= endTime) return json({ error: 'The end time has to be after the start time.' });
      }

      const status = action === 'set-partial' ? 'partial' : 'unavailable';

      // What's there now, so a re-submit that changes nothing doesn't email again
      const { data: existing } = await supabase.from('staff_availability')
        .select('date, status, start_time, end_time, notes').eq('staff_id', staff.id).in('date', unique);
      const prev = new Map((existing || []).map(r => [r.date, r]));
      const hhmm = (t: string | null | undefined) => (t ? t.slice(0, 5) : null);
      const changed = unique.filter(d => {
        const p = prev.get(d);
        return !p || p.status !== status || hhmm(p.start_time) !== startTime || hhmm(p.end_time) !== endTime || (p.notes || '') !== note;
      }).sort();

      const { error } = await supabase.from('staff_availability').upsert(
        unique.map(date => ({
          org_id: org.id, staff_id: staff.id, date,
          status,
          start_time: startTime, end_time: endTime, notes: note || null,
        })),
        { onConflict: 'staff_id,date' }
      );
      if (error) throw error;

      // Tell them if they've just blocked out a day they're already rostered
      // on -- saved anyway, but that's a conversation with their manager.
      const { data: clashes } = await supabase.from('schedules').select('date_key, time_slot')
        .eq('staff_id', staff.id).in('date_key', unique);
      const rostered = [...new Set((clashes || []).map(c => c.date_key))].sort();

      // Tell the managers. Only dates that actually changed, and only the
      // shifts that genuinely conflict (any shift if they can't work; shifts
      // outside the window if they're limited).
      if (changed.length > 0) {
        const slotsByDay = new Map<string, string[]>();
        (clashes || []).forEach(c => {
          if (!slotsByDay.has(c.date_key)) slotsByDay.set(c.date_key, []);
          slotsByDay.get(c.date_key)!.push(c.time_slot);
        });
        const clashList: Clash[] = changed.flatMap(date => {
          const runs = shiftRunsOf(slotsByDay.get(date) || []).filter(r =>
            action !== 'set-partial' || (startTime && r.start < startTime) || (endTime && r.end > endTime));
          return runs.length ? [{ date, runs }] : [];
        });
        await emailManagers(org, buildTimeOffEmail({
          staffName: staff.name, partial: action === 'set-partial', window: windowText(startTime, endTime),
          note, ranges: rangesOf(changed), clashes: clashList,
        }));
      }

      return json({ ok: true, rostered: rostered.map(d => ({ dateKey: d, label: dayLabel(d) })) });
    }

    if (action !== 'load') return json({ error: 'Unknown action.' });

    // ── load
    const weekStart = mondayOf(isDateKey(body.weekStart) ? body.weekStart : today);
    const weekKeys = Array.from({ length: 7 }, (_, i) => addDays(weekStart, i));
    const lookaheadEnd = addDays(today, NEXT_SHIFT_LOOKAHEAD_DAYS);
    const timeOffEnd = addDays(today, TIME_OFF_LOOKAHEAD_DAYS);

    const [{ data: settings }, { data: published }, { data: weekSlots }, { data: upcomingSlots }, { data: weekAvail }, { data: timeOff }] =
      await Promise.all([
        supabase.from('business_settings').select('business_name').eq('org_id', org.id).maybeSingle(),
        supabase.from('published_weeks').select('id').eq('org_id', org.id).eq('week_start', weekStart).maybeSingle(),
        supabase.from('schedules').select('date_key, time_slot, role_code, role_color')
          .eq('staff_id', staff.id).in('date_key', weekKeys),
        supabase.from('schedules').select('date_key, time_slot, role_code, role_color')
          .eq('staff_id', staff.id).gte('date_key', today).lte('date_key', lookaheadEnd),
        supabase.from('staff_availability').select('date, status, notes, start_time, end_time')
          .eq('staff_id', staff.id).in('status', ['unavailable', 'partial']).in('date', weekKeys),
        supabase.from('staff_availability').select('date, status, notes, start_time, end_time')
          .eq('staff_id', staff.id).in('status', ['unavailable', 'partial'])
          .gte('date', today).lte('date', timeOffEnd).order('date', { ascending: true }),
      ]);

    const slotsByDate = groupSlotsByDate(weekSlots || []);
    const availByDate = new Map((weekAvail || []).map(a => [a.date, a]));

    const days = weekKeys.map(dateKey => {
      const dow = new Date(`${dateKey}T00:00:00Z`).getUTCDay();
      const avail = availByDate.get(dateKey);
      return {
        dateKey,
        label: dayLabel(dateKey),
        isWeekend: dow === 0 || dow === 6,
        isToday: dateKey === today,
        isPast: dateKey < today,
        shifts: groupIntoShifts(slotsByDate.get(dateKey) || []),
        // What the staff member told us about this day: can't work at all, or
        // can only work inside a window (either end may be open).
        availability: avail ? availabilityOf(avail) : null,
        // Kept so a not-yet-updated client still shows full-day unavailability.
        unavailable: avail?.status === 'unavailable' ? { note: avail.notes || '' } : null,
      };
    });

    // Next shift still to come (a shift already finished today doesn't count).
    const nowMins = (() => {
      const parts = new Intl.DateTimeFormat('en-GB', {
        timeZone: org.timezone || 'Australia/Sydney', hour: '2-digit', minute: '2-digit', hour12: false,
      }).formatToParts(new Date());
      const h = Number(parts.find(p => p.type === 'hour')?.value ?? 0) % 24;
      const m = Number(parts.find(p => p.type === 'minute')?.value ?? 0);
      return h * 60 + m;
    })();
    const upcomingByDate = groupSlotsByDate(upcomingSlots || []);
    let nextShift: (Shift & { dateKey: string; label: string }) | null = null;
    for (const dk of [...upcomingByDate.keys()].sort()) {
      const upcoming = groupIntoShifts(upcomingByDate.get(dk)!)
        .find(s => dk > today || slotMinutes(s.end) > nowMins);
      if (upcoming) { nextShift = { ...upcoming, dateKey: dk, label: dayLabel(dk) }; break; }
    }

    return json({
      staffName: staff.name,
      businessName: settings?.business_name || org.name || 'R-Shift',
      today,
      weekStart,
      published: !!published,
      weekHours: days.reduce((sum, d) => sum + d.shifts.reduce((s, sh) => s + sh.hours, 0), 0),
      days,
      nextShift,
      timeOff: (timeOff || []).map(t => ({ dateKey: t.date, label: dayLabel(t.date), ...availabilityOf(t) })),
    });

  } catch (err) {
    console.error('staff-roster error:', err);
    return json({ error: 'Something went wrong. Please try again.' });
  }
});
