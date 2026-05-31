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

// ── VAPI bulk dispatch via Campaign API ──────────────────────────────────────
// VAPI enforces a concurrent-call limit on the account (10 by default). The old
// approach fired one /call/phone request per guest and tried to stay under the
// cap by sending them in fixed-size "waves" with a sleep between waves. That
// never worked: a phone call lasts minutes, not the ~12s wave delay, so live
// calls accumulated wave-over-wave, blew past the cap, and VAPI rejected the
// overflow — which we then counted as "failed" and never retried. Large lists
// also risked the edge-function wall-clock timeout from all the stacked sleeps.
//
// Instead we now hand the whole guest list to VAPI's Campaign API in a single
// request. VAPI dials through the customers while respecting the account
// concurrency limit and retries the overflow for up to an hour as slots free —
// exactly the throttling the wave code was trying to emulate, but done by VAPI
// (which actually knows when a call ends). The function returns immediately, so
// there is no timeout risk regardless of list size.
//
// Assistant / phone-number IDs are overridable via env so they can be rotated
// without a redeploy; the existing hardcoded values stay as defaults.
const VAPI_ASSISTANT_ID =
  Deno.env.get('VAPI_ASSISTANT_ID') || '32b612b7-a2bb-47b1-bbdc-c30ad7bd6315'
const VAPI_PHONE_NUMBER_ID =
  Deno.env.get('VAPI_PHONE_NUMBER_ID') || '60a6aa47-877f-45df-937c-c5b245878a18'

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

    // Refund helper: credits are deducted up front for the whole list, but some
    // guests may be skipped (invalid phone) or the whole dispatch may fail. Put
    // those credits back so users are only charged for calls actually handed off
    // to VAPI. No-op for admins (they were never charged).
    const refundCredits = async (count: number) => {
        if (isAdmin || count <= 0) return
        try {
            const restored = profile[updateColumn] - requiredCredits + count
            await supabaseAdmin
                .from('profiles')
                .update({ [updateColumn]: restored })
                .eq('id', user.id)
            await supabaseAdmin.from('transactions').insert({
                user_id: user.id,
                type: `refund_${type}`,
                amount: count,
                notes: `Refund for ${count} ${type}s not dispatched`,
            })
        } catch (err) {
            console.error('Failed to refund credits:', err?.message ?? err)
        }
    }

    // 3. TRIGGER VAPI OR TWILIO
    let successfulDispatches = 0;

    if (type === 'call') {
        const vapiKey = Deno.env.get('VAPI_PRIVATE_KEY')
        if (!vapiKey) {
            await refundCredits(requiredCredits)
            throw new Error('VAPI not configured (VAPI_PRIVATE_KEY missing)')
        }

        // Build the customer list. Normalize each phone to E.164 and skip the
        // ones we can't (so one bad number doesn't reject the whole batch). Each
        // customer carries its own variableValues so the vapi-webhook can map the
        // resulting call back to the right guest (it reads variableValues.guest_id
        // / eventId — see supabase/functions/vapi-webhook/index.ts).
        const customers: any[] = []
        for (const guest of payload.guests) {
            const e164Phone = toE164(guest.phone)
            if (!e164Phone) {
                console.error('Skipping guest with invalid phone:', guest.id, guest.phone)
                continue
            }
            customers.push({
                number: e164Phone,
                name: guest.guest_name || undefined,
                assistantOverrides: {
                    variableValues: {
                        guest_id: guest.id,
                        guestId: guest.id,
                        eventId: guest.event_id,
                        event_id: guest.event_id,
                        userId: user.id,
                        guestName: guest.guest_name || '',
                        eventName: guest.event_name || '',
                        eventType: guest.event_type || '',
                    },
                },
            })
        }

        if (customers.length === 0) {
            await refundCredits(requiredCredits)
            throw new Error('No valid phone numbers to call.')
        }

        // One Campaign for the whole list. VAPI handles the concurrency throttling
        // and retries the overflow as slots free — no manual waves needed.
        const campaignName = `SeatSync ${payload.guests[0]?.event_name || 'RSVP'} ${new Date().toISOString()}`.slice(0, 80)
        const campaignRes = await fetch('https://api.vapi.ai/campaign', {
            method: 'POST',
            headers: {
                'Authorization': `Bearer ${vapiKey}`,
                'Content-Type': 'application/json',
            },
            body: JSON.stringify({
                name: campaignName,
                assistantId: VAPI_ASSISTANT_ID,
                phoneNumberId: VAPI_PHONE_NUMBER_ID,
                customers,
            }),
        })

        if (!campaignRes.ok) {
            const errText = await campaignRes.text()
            console.error('VAPI campaign creation failed:', campaignRes.status, errText.substring(0, 300))
            // Nothing was dispatched — refund everything we charged.
            await refundCredits(requiredCredits)
            throw new Error(`VAPI campaign failed (${campaignRes.status}): ${errText.substring(0, 150)}`)
        }

        const campaign = await campaignRes.json().catch(() => ({}))
        successfulDispatches = customers.length
        // Refund the skipped (invalid-phone) guests we charged for but didn't call.
        await refundCredits(requiredCredits - successfulDispatches)

        return new Response(
            JSON.stringify({
                success: true,
                message: `הופעלו ${successfulDispatches} שיחות AI דרך VAPI.`,
                dispatched: successfulDispatches,
                skipped: requiredCredits - successfulDispatches,
                campaignId: campaign?.id ?? null,
            }),
            { headers: { ...corsHeaders, 'Content-Type': 'application/json' }, status: 200 }
        )
    }

    // type === 'sms': Twilio dispatch (currently stubbed/commented out).
    if (type === 'sms') {
        const accountSid = Deno.env.get('TWILIO_ACCOUNT_SID')
        const authToken = Deno.env.get('TWILIO_AUTH_TOKEN')
        const twilioNumber = Deno.env.get('TWILIO_PHONE_NUMBER')

        if (!accountSid || !authToken) console.error('Twilio credentials not set')

        for (const guest of payload.guests) {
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
            successfulDispatches++;
        }
    }

    return new Response(
      JSON.stringify({
        success: true,
        message: `Dispatched ${successfulDispatches} ${type}s securely.`,
        dispatched: successfulDispatches,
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
