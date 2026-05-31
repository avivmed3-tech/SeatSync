import { serve } from 'https://deno.land/std@0.177.0/http/server.ts'
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
}

// VAPI (and Twilio) require phone numbers in E.164 format, e.g. +972501234567.
// Guest phones are typically stored in Israeli local format (0501234567), so we
// normalize here before dispatching. Returns null when the number can't be
// turned into a plausible E.164 string so the caller can skip it gracefully.
function toE164(raw: string | null | undefined): string | null {
  if (!raw) return null
  // Keep a leading +, drop everything else that isn't a digit.
  const hasPlus = String(raw).trim().startsWith('+')
  let digits = String(raw).replace(/\D/g, '')
  if (!digits) return null

  if (hasPlus) {
    // Already international (e.g. +972...). Trust the country code as given.
    return '+' + digits
  }
  if (digits.startsWith('972')) {
    return '+' + digits
  }
  if (digits.startsWith('0')) {
    // Israeli local format: 0501234567 -> +972501234567
    return '+972' + digits.slice(1)
  }
  // Bare subscriber number (e.g. 501234567) -> assume Israel.
  if (digits.length === 9) {
    return '+972' + digits
  }
  // Anything else: best effort, prefix with + so VAPI at least gets E.164 shape.
  return '+' + digits
}

// ── Wave batching ───────────────────────────────────────────────────────────
// VAPI enforces a concurrent-call limit on the account. Firing all calls for a
// large guest list at once (e.g. 45 guests) blows past that limit and VAPI
// rejects the overflow. To stay under the cap we dispatch calls in "waves":
// CONCURRENCY_LIMIT calls go out together, then we pause for WAVE_DELAY_MS to
// let earlier calls progress/complete before sending the next wave.
//
// Both values are overridable via env so they can be tuned without a redeploy.
const CONCURRENCY_LIMIT = Math.max(
  1,
  parseInt(Deno.env.get('VAPI_CONCURRENCY_LIMIT') ?? '', 10) || 10,
)
const WAVE_DELAY_MS = Math.max(
  0,
  parseInt(Deno.env.get('VAPI_WAVE_DELAY_MS') ?? '', 10) || 12000,
)

// Split an array into fixed-size chunks (waves).
function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = []
  for (let i = 0; i < items.length; i += size) {
    out.push(items.slice(i, i + size))
  }
  return out
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

serve(async (req) => {
  // Handle CORS preflight
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders })
  }

  try {
    // Extract the JWT from the Authorization header and pass it explicitly to
    // getUser() so the auth server validates it server-side. This avoids the
    // "UNSUPPORTED JWT ALGORITHM ES256" error that occurs when the edge runtime
    // tries to verify an ES256-signed JWT locally (verify_jwt=false in config.toml
    // disables runtime verification; we validate here instead).
    const authHeader = req.headers.get('Authorization') ?? ''
    const token = authHeader.replace('Bearer ', '')
    if (!token) throw new Error('Unauthorized')

    const supabaseClient = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_ANON_KEY') ?? '',
      {
        auth: { persistSession: false },
        global: { headers: { Authorization: authHeader } },
      }
    )

    // Get the User making the request — validates the JWT on Supabase's auth server
    const {
      data: { user },
      error: userError,
    } = await supabaseClient.auth.getUser(token)

    if (userError || !user) throw new Error('Unauthorized')

    const { type, payload } = await req.json()
    // type: 'call' | 'sms'
    // payload: { phone: string, guestId: string, eventId: string, message?: string }

    if (!payload || !payload.guests || !Array.isArray(payload.guests)) {
        throw new Error('Invalid payload. Expected array of guests.')
    }

    // 1. Check user credits and permissions
    // Get profiles to check credits + admin flag
    const { data: profile, error: profileError } = await supabaseClient
      .from('profiles')
      .select('call_credits, sms_credits, is_admin')
      .eq('id', user.id)
      .single()

    if (profileError || !profile) throw new Error('Could not fetch user credits')

    // Admin (avivmed3@gmail.com) bypasses all credit checks and deductions.
    // Security: is_admin flag is set only via service_role (REVOKE UPDATE prevents self-grant).
    const isAdmin = user.email === 'avivmed3@gmail.com' && profile.is_admin === true

    const requiredCredits = payload.guests.length

    if (!isAdmin) {
      if (type === 'call' && profile.call_credits < requiredCredits) {
        throw new Error('Not enough Call Credits.')
      }
      if (type === 'sms' && profile.sms_credits < requiredCredits) {
        throw new Error('Not enough SMS Credits.')
      }
    }

    // 2. We use the service_role key to update credits securely
    const supabaseAdmin = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? ''
    )

    // Deduct credits (skip for admin)
    const updateColumn = type === 'call' ? 'call_credits' : 'sms_credits'

    if (!isAdmin) {
      const newCreditBalance = profile[updateColumn] - requiredCredits
      const { error: updateError } = await supabaseAdmin
        .from('profiles')
        .update({ [updateColumn]: newCreditBalance })
        .eq('id', user.id)
      if (updateError) throw new Error('Failed to deduct credits')
    }
    
    // Log transaction
    await supabaseAdmin.from('transactions').insert({
        user_id: user.id,
        type: `usage_${type}`,
        amount: requiredCredits,
        notes: `Triggered ${requiredCredits} ${type}s`
    })

    // 3. TRIGGER VAPI OR TWILIO
    let successfulDispatches = 0;
    let failedDispatches = 0;

    // Dispatch a single guest. Resolves to true on success, false on a
    // skip/failure. Never throws — a single bad number or VAPI rejection must
    // not abort the rest of the batch (credits were already deducted above).
    const dispatchGuest = async (guest: any): Promise<boolean> => {
        if (type === 'call') {
            // Trigger VAPI
            const vapiKey = Deno.env.get('VAPI_PRIVATE_KEY')
            if (!vapiKey) console.error('VAPI_PRIVATE_KEY not set')

            // VAPI requires E.164 format (+972...). Skip numbers we can't normalize
            // instead of failing the whole batch with a 400.
            const e164Phone = toE164(guest.phone)
            if (!e164Phone) {
                console.error('Skipping guest with invalid phone:', guest.id, guest.phone)
                return false
            }

            try {
                // Example vapi payload
                const vapiRes = await fetch('https://api.vapi.ai/call/phone', {
                    method: 'POST',
                    headers: {
                        'Authorization': `Bearer ${vapiKey}`,
                        'Content-Type': 'application/json'
                    },
                    body: JSON.stringify({
                        assistantId: '32b612b7-a2bb-47b1-bbdc-c30ad7bd6315',
                        customer: { number: e164Phone },
                        phoneNumberId: '60a6aa47-877f-45df-937c-c5b245878a18',
                        metadata: {
                            guestId: guest.id,
                            eventId: guest.event_id,
                            userId: user.id,
                        },
                        assistantOverrides: {
                            variableValues: {
                                guest_id: guest.id,
                                eventId: guest.event_id,
                                guestName: guest.guest_name || '',
                                eventName: guest.event_name || '',
                                eventType: guest.event_type || ''
                            }
                        }
                    })
                });
                if (!vapiRes.ok) {
                    const errText = await vapiRes.text();
                    console.error('VAPI dispatch failed for guest', guest.id, errText.substring(0, 200));
                    return false
                }
                return true
            } catch (err) {
                console.error('VAPI dispatch threw for guest', guest.id, err?.message ?? err);
                return false
            }
        } else if (type === 'sms') {
            // Trigger Twilio
            const accountSid = Deno.env.get('TWILIO_ACCOUNT_SID')
            const authToken = Deno.env.get('TWILIO_AUTH_TOKEN')
            const twilioNumber = Deno.env.get('TWILIO_PHONE_NUMBER')

            if (!accountSid || !authToken) console.error('Twilio credentials not set')

            /*
            const twilioUrl = `https://api.twilio.com/2010-04-01/Accounts/${accountSid}/Messages.json`
            const data = new URLSearchParams()
            data.append('To', guest.phone)
            data.append('From', twilioNumber)
            data.append('Body', payload.message || `Hi ${guest.name}, Please RSVP!`)

            await fetch(twilioUrl, {
                method: 'POST',
                headers: {
                    'Authorization': 'Basic ' + btoa(`${accountSid}:${authToken}`),
                    'Content-Type': 'application/x-www-form-urlencoded'
                },
                body: data
            })
            */
            return true
        }
        return false
    }

    // Send in waves of CONCURRENCY_LIMIT to stay under VAPI's concurrent-call
    // cap. Each wave fires in parallel; we pause WAVE_DELAY_MS between waves so
    // earlier calls have time to progress before the next batch goes out.
    const waves = chunk(payload.guests, CONCURRENCY_LIMIT)
    for (let w = 0; w < waves.length; w++) {
        const results = await Promise.allSettled(waves[w].map(dispatchGuest))
        for (const r of results) {
            if (r.status === 'fulfilled' && r.value) successfulDispatches++;
            else failedDispatches++;
        }
        // Delay before the next wave (skip after the final wave).
        if (w < waves.length - 1 && WAVE_DELAY_MS > 0) {
            await sleep(WAVE_DELAY_MS)
        }
    }

    return new Response(
      JSON.stringify({
        success: true,
        message: `Dispatched ${successfulDispatches} ${type}s securely.`,
        dispatched: successfulDispatches,
        failed: failedDispatches,
        waves: waves.length,
        concurrencyLimit: CONCURRENCY_LIMIT,
      }),
      { headers: { ...corsHeaders, 'Content-Type': 'application/json' }, status: 200 }
    )
  } catch (error) {
    return new Response(JSON.stringify({ error: error.message }), {
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      status: 400,
    })
  }
})
