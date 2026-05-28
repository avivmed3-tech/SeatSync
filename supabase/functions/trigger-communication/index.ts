import { serve } from 'https://deno.land/std@0.177.0/http/server.ts'
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
}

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
    // payload: {
    //   guests: Array<{ id, phone, event_id, guest_name?, event_name?, event_type?, message? }>,
    //   roundId?: string   // message_rounds row to attach SMS messages to (optional)
    // }

    if (!payload || !payload.guests || !Array.isArray(payload.guests)) {
        throw new Error('Invalid payload. Expected array of guests.')
    }

    const roundId = payload.roundId ?? null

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
    const updateColumn = type === 'call' ? 'call_credits' : 'sms_credits'

    // Pre-flight balance check: must be able to cover every guest we attempt.
    // Actual deduction happens AFTER dispatch, based on how many actually succeeded.
    if (!isAdmin) {
      if (profile[updateColumn] < requiredCredits) {
        throw new Error(type === 'call' ? 'Not enough Call Credits.' : 'Not enough SMS Credits.')
      }
    }

    // We use the service_role key to update credits + write message rows securely.
    const supabaseAdmin = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? ''
    )

    // 2. TRIGGER VAPI OR TWILIO
    // We collect per-guest results so a single failure doesn't abort the whole
    // batch (important for one-click bulk RSVP sends).
    let successfulDispatches = 0
    const sentGuestIds: string[] = []
    const failedGuestIds: string[] = []

    for (const guest of payload.guests) {
        if (type === 'call') {
            // Trigger VAPI
            const vapiKey = Deno.env.get('VAPI_PRIVATE_KEY')
            if (!vapiKey) console.error('VAPI_PRIVATE_KEY not set')

            const vapiRes = await fetch('https://api.vapi.ai/call/phone', {
                method: 'POST',
                headers: {
                    'Authorization': `Bearer ${vapiKey}`,
                    'Content-Type': 'application/json'
                },
                body: JSON.stringify({
                    assistantId: '32b612b7-a2bb-47b1-bbdc-c30ad7bd6315',
                    customer: { number: guest.phone },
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
            })
            if (!vapiRes.ok) {
                const errText = await vapiRes.text()
                throw new Error(`VAPI השלילי: ${errText.substring(0, 100)}`)
            }
            successfulDispatches++
            sentGuestIds.push(guest.id)
        } else if (type === 'sms') {
            // Trigger Twilio SMS
            const accountSid = Deno.env.get('TWILIO_ACCOUNT_SID')
            const authToken = Deno.env.get('TWILIO_AUTH_TOKEN')
            const twilioNumber = Deno.env.get('TWILIO_PHONE_NUMBER')

            if (!accountSid || !authToken || !twilioNumber) {
                throw new Error('Twilio is not configured. Set TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN and TWILIO_PHONE_NUMBER.')
            }

            const twilioUrl = `https://api.twilio.com/2010-04-01/Accounts/${accountSid}/Messages.json`
            const body = new URLSearchParams()
            body.append('To', guest.phone)
            body.append('From', twilioNumber)
            body.append('Body', guest.message || `שלום ${guest.guest_name || ''}, נא לאשר הגעה.`)

            let ok = false
            let errDetail = ''
            try {
                const twRes = await fetch(twilioUrl, {
                    method: 'POST',
                    headers: {
                        'Authorization': 'Basic ' + btoa(`${accountSid}:${authToken}`),
                        'Content-Type': 'application/x-www-form-urlencoded'
                    },
                    body
                })
                ok = twRes.ok
                if (!ok) {
                    const txt = await twRes.text()
                    errDetail = txt.substring(0, 200)
                    console.error('Twilio send failed', guest.phone, errDetail)
                }
            } catch (e) {
                errDetail = String(e).substring(0, 200)
                console.error('Twilio fetch error', guest.phone, errDetail)
            }

            // Record the individual message so the app's send progress / history
            // reflects exactly what was dispatched (using service_role bypasses RLS).
            if (guest.id && guest.event_id) {
                await supabaseAdmin.from('messages').insert({
                    event_id: guest.event_id,
                    guest_id: guest.id,
                    round_id: roundId,
                    channel: 'sms',
                    message_text: guest.message || null,
                    status: ok ? 'sent' : 'failed',
                })
            }

            if (ok) {
                successfulDispatches++
                sentGuestIds.push(guest.id)
            } else {
                failedGuestIds.push(guest.id)
            }
        }
    }

    // 3. Deduct credits for what actually went out (skip for admin) + log it.
    if (!isAdmin && successfulDispatches > 0) {
      const newCreditBalance = profile[updateColumn] - successfulDispatches
      const { error: updateError } = await supabaseAdmin
        .from('profiles')
        .update({ [updateColumn]: newCreditBalance })
        .eq('id', user.id)
      if (updateError) throw new Error('Failed to deduct credits')
    }

    if (successfulDispatches > 0) {
      await supabaseAdmin.from('transactions').insert({
          user_id: user.id,
          type: `usage_${type}`,
          amount: successfulDispatches,
          notes: `Triggered ${successfulDispatches} ${type}s`
      })
    }

    // Keep the round's total_sent in sync for SMS bulk sends.
    if (type === 'sms' && roundId && sentGuestIds.length > 0) {
      const { data: roundRow } = await supabaseAdmin
        .from('message_rounds')
        .select('total_sent')
        .eq('id', roundId)
        .single()
      if (roundRow) {
        await supabaseAdmin
          .from('message_rounds')
          .update({ total_sent: (roundRow.total_sent || 0) + sentGuestIds.length })
          .eq('id', roundId)
      }
    }

    const failedNote = failedGuestIds.length > 0 ? ` (${failedGuestIds.length} נכשלו)` : ''
    return new Response(
      JSON.stringify({
        success: true,
        sent: successfulDispatches,
        failed: failedGuestIds.length,
        sentGuestIds,
        failedGuestIds,
        message: `נשלחו ${successfulDispatches} ${type === 'sms' ? 'הודעות SMS' : 'שיחות'}${failedNote}.`,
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
