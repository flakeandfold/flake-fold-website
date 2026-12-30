require('dotenv').config();
const express = require('express');
const path = require('path');
const Stripe = require('stripe');
const { createClient } = require('@supabase/supabase-js');

const app = express();
const PORT = process.env.PORT || 4242;
const stripe = new Stripe(process.env.STRIPE_SECRET_KEY || '');
const supabase = createClient(process.env.SUPABASE_URL || '', process.env.SUPABASE_SERVICE_ROLE_KEY || '', {
  auth: { persistSession: false }
});
const SITE_URL = (process.env.PUBLIC_SITE_URL || `http://localhost:${PORT}`).replace(/\/$/, '');
const PICKUP_DATE = '2027-02-13';
const MAX_PER_SLOT = 2;
const HOLD_MINUTES = 30;
const ALLOWED_PASTRIES = new Set([
  'Red Velvet Laminated Roll',
  'White Chocolate Raspberry Roll',
  'Chocolate Strawberry Croissant',
  'Almond Croissant',
  'Traditional Croissant'
]);

function configured() {
  return !!(process.env.STRIPE_SECRET_KEY && process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY);
}
function timeLabel(time) {
  const [h,m] = time.split(':').map(Number);
  const d = new Date(2000,0,1,h,m);
  return d.toLocaleTimeString('en-US',{hour:'numeric',minute:'2-digit'});
}

// Stripe must receive the unmodified request body for signature verification.
app.post('/stripe-webhook', express.raw({type:'application/json'}), async (req,res) => {
  let event;
  try {
    event = stripe.webhooks.constructEvent(req.body, req.headers['stripe-signature'], process.env.STRIPE_WEBHOOK_SECRET);
  } catch (err) {
    console.error('Webhook signature verification failed:', err.message);
    return res.status(400).send(`Webhook Error: ${err.message}`);
  }
  if (event.type === 'checkout.session.completed') {
    const session = event.data.object;
    if (session.payment_status === 'paid' && session.metadata && session.metadata.reservation_id) {
      const reservationId = session.metadata.reservation_id;
      const { data: reservation, error } = await supabase.rpc('mark_reservation_paid', {
        p_reservation_id: reservationId,
        p_stripe_session_id: session.id,
        p_customer_email: session.customer_details?.email || session.customer_email || null
      });
      if (error) {
        console.error('Could not mark reservation paid:', error.message);
        return res.status(500).send('Reservation update failed');
      }
      const {data:shouldSend,error:claimError} = await supabase.rpc('claim_confirmation_email', {
        p_reservation_id:reservationId
      });
      if (claimError) {
        console.error('Could not claim confirmation email:', claimError.message);
        return res.status(500).send('Email claim failed');
      }
      if (shouldSend && reservation && reservation.email && process.env.RESEND_API_KEY) {
        const selections = Array.isArray(reservation.selections) ? reservation.selections : [];
        const pickup = timeLabel(reservation.pickup_time);
        const message = `Thank you so much for ordering from Flake & Fold! I'm so excited for you to enjoy your pastries.

Your Layers of Love box:
${selections.map((s,i) => `${i+1}. ${s}`).join('\n')}

Pickup: Saturday, February 13, 2027 · ${pickup}

Pickup Address:
985 Cameron Crossing Drive
Westerville, OH 43081

A little note about pickup:
To help keep pickup running smoothly for everyone, please plan to arrive during the pickup time you selected when placing your order.

Your order will be placed outside for convenient porch pickup whenever possible. If you arrive and don't see your order outside, simply ring the doorbell and let me know the name used when placing your order. I'll be happy to help!

Thank you for supporting my small business and allowing me to share a little love in every layer with you. I truly appreciate you!

With love,
Flake & Fold`;
        const emailResponse = await fetch('https://api.resend.com/emails', {
          method:'POST',
          headers:{'Authorization':`Bearer ${process.env.RESEND_API_KEY}`,'Content-Type':'application/json'},
          body:JSON.stringify({
            from:process.env.EMAIL_FROM,
            to:[reservation.email],
            subject:'Your Flake & Fold pickup details',
            text:message
          })
        });
        if (!emailResponse.ok) {
          console.error('Resend email failed:', await emailResponse.text());
          return res.status(500).send('Confirmation email failed');
        }
      }
    }
  }
  res.json({received:true});
});

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));
app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'index.html')));
app.get('/success.html', (req, res) => res.sendFile(path.join(__dirname, 'success.html')));

app.get('/api/pickup-slots', async (req,res) => {
  if (!configured()) return res.status(503).json({error:'Pickup scheduling is not connected yet.'});
  if (req.query.date !== PICKUP_DATE) return res.status(400).json({error:'That pickup date is not available.'});
  const {data, error} = await supabase.rpc('get_pickup_slot_availability', {
    p_pickup_date:PICKUP_DATE,
    p_max_per_slot:MAX_PER_SLOT
  });
  if(error) {
    console.error('Slot lookup failed:',error.message);
    return res.status(500).json({error:'Pickup times could not be loaded.'});
  }
  const slots = (data || []).filter(s => Number(s.remaining) > 0).map(s => ({
    time:s.pickup_time,
    label:timeLabel(s.pickup_time),
    remaining:Number(s.remaining)
  }));
  res.json({slots});
});

app.post('/create-checkout-session', async (req,res) => {
  if (!configured()) return res.status(503).json({error:'Secure checkout and pickup scheduling are not fully connected yet.'});
  let reservationId;
  try {
    const {selections,pickupDate,pickupTime} = req.body || {};
    if (!Array.isArray(selections) || selections.length !== 4 ||
        selections.some(item => typeof item !== 'string' || !ALLOWED_PASTRIES.has(item))) {
      return res.status(400).json({error:'Please choose exactly four pastries from this collection.'});
    }
    const normalizedPickupTime = typeof pickupTime === 'string' ? pickupTime.slice(0, 5) : '';
if (pickupDate !== PICKUP_DATE || !/^([01]\d|2[0-3]):[0-5]\d$/.test(normalizedPickupTime)) {
      return res.status(400).json({error:'Please choose an available pickup time.'});
    }
    const {data:reserved,error:reserveError} = await supabase.rpc('reserve_pickup_slot', {
      p_pickup_date:PICKUP_DATE,
      p_pickup_time:normalizedPickupTime,
      p_selections:selections,
      p_max_per_slot:MAX_PER_SLOT,
      p_hold_minutes:HOLD_MINUTES
    });
    if(reserveError) throw reserveError;
    if(!reserved || !reserved.reservation_id) return res.status(409).json({error:'That pickup time was just taken. Please choose another time.'});
    reservationId = reserved.reservation_id;

    const summary = selections.map((name,index) => `${index+1}. ${name}`).join('\\n');
    const session = await stripe.checkout.sessions.create({
      mode:'payment',
      expires_at: Math.floor(Date.now() / 1000) + HOLD_MINUTES * 60,
      customer_creation:'always',
      line_items:[{price_data:{
        currency:'usd',unit_amount:3000,
        product_data:{name:'Flake & Fold — Layers of Love Box',description:summary}
      },quantity:1}],
      metadata:{
        collection:'Layers of Love',
        reservation_id:reservationId,
        pickup_date:PICKUP_DATE,
        pickup_time:pickupTime,
        pastry_selections:selections.join(' | ')
      },
      payment_intent_data:{metadata:{reservation_id:reservationId}},
      success_url:`${SITE_URL}/success.html?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url:`${SITE_URL}/?checkout=cancelled`
    });
    const {error:updateError} = await supabase.rpc('attach_checkout_session', {
      p_reservation_id:reservationId,
      p_stripe_session_id:session.id
    });
    if(updateError) throw updateError;
    res.json({url:session.url});
  } catch(error) {
    console.error('Checkout error:',error.message);
    if(reservationId) await supabase.rpc('release_reservation',{p_reservation_id:reservationId});
    res.status(500).json({error:'Checkout could not be started. Please try again.'});
  }
});

app.get('/api/checkout-confirmation', async (req,res) => {
  if (!req.query.session_id) return res.status(400).json({error:'Missing checkout session.'});
  try {
    const session = await stripe.checkout.sessions.retrieve(String(req.query.session_id));
    if(session.payment_status !== 'paid') return res.status(402).json({error:'Payment has not been confirmed.'});
    const {data,error} = await supabase.rpc('get_public_order_confirmation',{p_stripe_session_id:session.id});
    if(error || !data) return res.status(404).json({error:'Order confirmation not found.'});
    res.json({paid:true,selections:data.selections,pickupDate:data.pickup_date,pickupTime:timeLabel(data.pickup_time)});
  } catch(e) {
    res.status(400).json({error:'Unable to verify this checkout.'});
  }
});

app.listen(PORT, () => console.log(`Flake & Fold checkout running on port ${PORT}`));
