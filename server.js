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
const INVENTORY_ADMIN_PASSWORD = process.env.INVENTORY_ADMIN_PASSWORD || '';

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
  const [h, m] = time.split(':').map(Number);
  const d = new Date(2000, 0, 1, h, m);
  return d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
}

app.post('/stripe-webhook', express.raw({ type: 'application/json' }), async (req, res) => {
  let event;
  try {
    event = stripe.webhooks.constructEvent(
      req.body,
      req.headers['stripe-signature'],
      process.env.STRIPE_WEBHOOK_SECRET
    );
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

      const { data: shouldSend, error: claimError } = await supabase.rpc('claim_confirmation_email', {
        p_reservation_id: reservationId
      });

      if (claimError) {
        console.error('Could not claim confirmation email:', claimError.message);
        return res.status(500).send('Email claim failed');
      }

      if (shouldSend && reservation && reservation.email && process.env.RESEND_API_KEY) {
        const saved = Array.isArray(reservation.selections) ? reservation.selections : [];
        const boxes = saved.length && Array.isArray(saved[0]) ? saved : [saved];
        const selections = boxes.flat();
        const pickup = timeLabel(reservation.pickup_time);

        const message = `Thank you so much for ordering from Flake & Fold! I'm so excited for you to enjoy your pastries.

Your Layers of Love box:
${selections.map((s, i) => `${i + 1}. ${s}`).join('\n')}

Pickup: Saturday, February 13, 2027 · ${pickup}

Pickup Address:
${process.env.PICKUP_ADDRESS || 'Your pickup address will be provided separately.'}

A little note about pickup:
To help keep pickup running smoothly for everyone, please plan to arrive during the pickup time you selected when placing your order.

Your order will be placed outside for convenient porch pickup whenever possible. If you arrive and don't see your order outside, simply ring the doorbell and let me know the name used when placing your order. I'll be happy to help!

Thank you for supporting my small business and allowing me to share a little love in every layer with you. I truly appreciate you!

With love,
Flake & Fold`;

        const emailResponse = await fetch('https://api.resend.com/emails', {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${process.env.RESEND_API_KEY}`,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({
            from: process.env.EMAIL_FROM,
            to: [reservation.email],
            subject: 'Your Flake & Fold pickup details',
            text: message
          })
        });

        if (!emailResponse.ok) {
          console.error('Resend email failed:', await emailResponse.text());
          return res.status(500).send('Confirmation email failed');
        }
      }
    }
  }

  res.json({ received: true });
});

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'index.html')));
app.get('/success.html', (req, res) => res.sendFile(path.join(__dirname, 'success.html')));

function requireInventoryAdmin(req, res, next) {
  const supplied = req.headers['x-inventory-password'];

  if (!INVENTORY_ADMIN_PASSWORD || supplied !== INVENTORY_ADMIN_PASSWORD) {
    return res.status(401).json({ error: 'Inventory dashboard password is incorrect or not configured.' });
  }

  next();
}

app.get('/api/inventory', async (req, res) => {
  if (!configured()) return res.status(503).json({ error: 'Inventory is not connected.' });

  const { data, error } = await supabase.rpc('get_public_inventory');

  if (error) {
    console.error('Inventory lookup failed:', error.message);
    return res.status(500).json({ error: 'Inventory could not be loaded.' });
  }

  const inventory = Object.fromEntries((data || []).map(row => [
    row.pastry_name,
    Number(row.available)
  ]));

  res.json({ inventory });
});

app.get('/admin/inventory', (req, res) => {
  res.type('html').send(`<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Flake & Fold Inventory</title>
<style>
body{font:16px Arial,sans-serif;background:#fbf5ef;color:#50352d;max-width:680px;margin:40px auto;padding:20px}
h1{font-family:Georgia,serif}
label{display:block;margin:14px 0 5px}
input{padding:10px;border:1px solid #cbb8aa;border-radius:5px;width:100%;box-sizing:border-box}
button{margin-top:18px;padding:12px 18px;background:#50352d;color:white;border:0;border-radius:5px;cursor:pointer}
.item{display:grid;grid-template-columns:1fr 100px;gap:12px;align-items:center;border-bottom:1px solid #e5d8ce;padding:12px 0}
.muted{color:#80695e;font-size:13px}
</style>
<h1>Flake & Fold Inventory</h1>
<p class="muted">Update the number available for each pastry. Changes apply to customer ordering immediately.</p>
<label>Dashboard password</label>
<input id="password" type="password" autocomplete="current-password">
<div id="items"></div>
<button id="save">Save inventory</button>
<p id="status" role="status"></p>
<script>
const names=${JSON.stringify([
  'Red Velvet Laminated Roll',
  'White Chocolate Raspberry Roll',
  'Chocolate Strawberry Croissant',
  'Almond Croissant',
  'Traditional Croissant'
])};

const headers=()=>({
  'x-inventory-password':document.getElementById('password').value,
  'Content-Type':'application/json'
});

async function load(){
  let r=await fetch('/api/admin/inventory',{headers:headers()});
  let d=await r.json();
  if(!r.ok)throw Error(d.error);

  document.getElementById('items').innerHTML=names.map((n,i)=>
    '<div class="item"><span>'+n+'</span><input type="number" min="0" step="1" id="qty'+i+'" value="'+(d.inventory[n]??20)+'"></div>'
  ).join('');
}

document.getElementById('password').addEventListener('change',()=>{
  load().catch(e=>document.getElementById('status').textContent=e.message);
});

document.getElementById('save').addEventListener('click',async()=>{
  let inventory=Object.fromEntries(names.map((n,i)=>[
    n,
    Number(document.getElementById('qty'+i).value)
  ]));

  let r=await fetch('/api/admin/inventory',{
    method:'PUT',
    headers:headers(),
    body:JSON.stringify({inventory})
  });

  let d=await r.json();
  document.getElementById('status').textContent=r.ok?'Inventory saved.':d.error;
});
</script>
</html>`);
});

app.get('/api/admin/inventory', requireInventoryAdmin, async (req, res) => {
  const { data, error } = await supabase.rpc('get_admin_inventory');

  if (error) return res.status(500).json({ error: 'Inventory could not be loaded.' });

  res.json({
    inventory: Object.fromEntries((data || []).map(r => [
      r.pastry_name,
      Number(r.available)
    ]))
  });
});

app.put('/api/admin/inventory', requireInventoryAdmin, async (req, res) => {
  const inventory = req.body?.inventory;

  if (!inventory || typeof inventory !== 'object') {
    return res.status(400).json({ error: 'Inventory values are required.' });
  }

  for (const name of ALLOWED_PASTRIES) {
    const n = Number(inventory[name]);

    if (!Number.isInteger(n) || n < 0 || n > 10000) {
      return res.status(400).json({ error: 'Enter whole-number quantities from 0 to 10000.' });
    }
  }

  const { error } = await supabase.rpc('set_admin_inventory', {
    p_inventory: inventory
  });

  if (error) {
    console.error('Inventory update failed:', error.message);
    return res.status(500).json({ error: 'Inventory could not be saved.' });
  }

  res.json({ saved: true });
});

app.get('/api/pickup-slots', async (req, res) => {
  if (!configured()) {
    return res.status(503).json({ error: 'Pickup scheduling is not connected yet.' });
  }

  if (req.query.date !== PICKUP_DATE) {
    return res.status(400).json({ error: 'That pickup date is not available.' });
  }

  const { data, error } = await supabase.rpc('get_pickup_slot_availability', {
    p_pickup_date: PICKUP_DATE,
    p_max_per_slot: MAX_PER_SLOT
  });

  if (error) {
    console.error('Slot lookup failed:', error.message);
    return res.status(500).json({ error: 'Pickup times could not be loaded.' });
  }

  const slots = (data || [])
    .filter(s => Number(s.remaining) > 0)
    .map(s => ({
      time: s.pickup_time,
      label: timeLabel(s.pickup_time),
      remaining: Number(s.remaining)
    }));

  res.json({ slots });
});

app.post('/create-checkout-session', async (req, res) => {
  if (!configured()) {
    return res.status(503).json({
      error: 'Secure checkout and pickup scheduling are not fully connected yet.'
    });
  }

  let reservationId;

  try {
    const { selections, pickupDate, pickupTime } = req.body || {};
    const boxes = Array.isArray(req.body?.boxes)
      ? req.body.boxes
      : (Array.isArray(selections) ? [selections] : []);

    if (
      !boxes.length ||
      boxes.length > 10 ||
      boxes.some(box =>
        !Array.isArray(box) ||
        box.length !== 4 ||
        box.some(item => typeof item !== 'string' || !ALLOWED_PASTRIES.has(item))
      )
    ) {
      return res.status(400).json({
        error: 'Choose four pastries in each box. You may order up to ten boxes.'
      });
    }

    const allSelections = boxes.flat();
    const counts = Object.fromEntries(
      [...ALLOWED_PASTRIES].map(name => [
        name,
        allSelections.filter(x => x === name).length
      ])
    );

    const { data: inventoryRows, error: inventoryError } =
      await supabase.rpc('get_public_inventory');

    if (inventoryError) throw inventoryError;

    const available = Object.fromEntries(
      (inventoryRows || []).map(row => [
        row.pastry_name,
        Number(row.available)
      ])
    );

    for (const [name, qty] of Object.entries(counts)) {
      if (qty > (available[name] ?? 0)) {
        return res.status(409).json({
          error: name + ' does not have enough inventory remaining. Please update your box.'
        });
      }
    }

    const normalizedPickupTime =
      typeof pickupTime === 'string' ? pickupTime.slice(0, 5) : '';

    if (
      pickupDate !== PICKUP_DATE ||
      !/^([01]\d|2[0-3]):[0-5]\d$/.test(normalizedPickupTime)
    ) {
      return res.status(400).json({
        error: 'Please choose an available pickup time.'
      });
    }

    const { data: reserved, error: reserveError } = await supabase.rpc(
      'reserve_pickup_slot',
      {
        p_pickup_date: PICKUP_DATE,
        p_pickup_time: normalizedPickupTime,
        p_selections: boxes,
        p_max_per_slot: MAX_PER_SLOT,
        p_hold_minutes: HOLD_MINUTES
      }
    );

    if (reserveError) throw reserveError;

    if (!reserved || !reserved.reservation_id) {
      return res.status(409).json({
        error: 'That pickup time was just taken. Please choose another time.'
      });
    }

    reservationId = reserved.reservation_id;

    const summary = boxes.map((box, i) =>
      `Box ${i + 1}:\n${box.map((name, index) => `${index + 1}. ${name}`).join('\n')}`
    ).join('\n\n');

    const session = await stripe.checkout.sessions.create({
      mode: 'payment',
      expires_at: Math.floor(Date.now() / 1000) + HOLD_MINUTES * 60,
      customer_creation: 'always',
      line_items: [{
        price_data: {
          currency: 'usd',
          unit_amount: 3000,
          product_data: {
            name: 'Flake & Fold — Layers of Love Box',
            description: summary
          }
        },
        quantity: boxes.length
      }],
      metadata: {
        collection: 'Layers of Love',
        reservation_id: reservationId,
        pickup_date: PICKUP_DATE,
        pickup_time: pickupTime,
        pastry_selections: allSelections.join(' | '),
        box_count: String(boxes.length)
      },
      payment_intent_data: {
        metadata: { reservation_id: reservationId }
      },
      success_url: `${SITE_URL}/success.html?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${SITE_URL}/?checkout=cancelled`
    });

    const { error: updateError } = await supabase.rpc('attach_checkout_session', {
      p_reservation_id: reservationId,
      p_stripe_session_id: session.id
    });

    if (updateError) throw updateError;

    res.json({ url: session.url });

  } catch (error) {
    console.error('Checkout error:', error.message);

    if (reservationId) {
      await supabase.rpc('release_reservation', {
        p_reservation_id: reservationId
      });
    }

    res.status(500).json({
      error: 'Checkout could not be started. Please try again.'
    });
  }
});

app.get('/api/checkout-confirmation', async (req, res) => {
  if (!req.query.session_id) {
    return res.status(400).json({ error: 'Missing checkout session.' });
  }

  try {
    const session = await stripe.checkout.sessions.retrieve(
      String(req.query.session_id)
    );

    if (session.payment_status !== 'paid') {
      return res.status(402).json({ error: 'Payment has not been confirmed.' });
    }

    const { data, error } = await supabase.rpc(
      'get_public_order_confirmation',
      { p_stripe_session_id: session.id }
    );

    if (error || !data) {
      return res.status(404).json({ error: 'Order confirmation not found.' });
    }

    res.json({
      paid: true,
      selections: data.selections,
      pickupDate: data.pickup_date,
      pickupTime: timeLabel(data.pickup_time)
    });

  } catch (e) {
    res.status(400).json({ error: 'Unable to verify this checkout.' });
  }
});

app.post('/api/subscribe', async (req, res) => {
  try {
    const firstName = typeof req.body?.firstName === 'string'
      ? req.body.firstName.trim().slice(0, 80)
      : '';

    const email = typeof req.body?.email === 'string'
      ? req.body.email.trim().toLowerCase().slice(0, 254)
      : '';

    const phone = typeof req.body?.phone === 'string'
      ? req.body.phone.replace(/[^0-9+]/g, '').slice(0, 20)
      : '';

    const emailOptIn = req.body?.emailOptIn === true;
    const smsOptIn = req.body?.smsOptIn === true;

    if ((!email && !phone) || (!emailOptIn && !smsOptIn)) {
      return res.status(400).json({
        error: 'Enter an email or mobile number and select at least one update type.'
      });
    }

    if (emailOptIn && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({
        error: 'Please enter a valid email address for email updates.'
      });
    }

    if (smsOptIn && phone.replace(/\D/g, '').length < 10) {
      return res.status(400).json({
        error: 'Please enter a valid mobile number for text updates.'
      });
    }

    const { error } = await supabase
      .from('flake_fold_subscribers')
      .upsert({
        first_name: firstName || null,
        email: email || null,
        phone: phone || null,
        email_opt_in: emailOptIn,
        sms_opt_in: smsOptIn,
        updated_at: new Date().toISOString()
      }, { onConflict: 'subscriber_key' });

    if (error) {
      console.error('Subscriber signup failed:', error.message);
      return res.status(500).json({
        error: 'Your signup could not be saved right now. Please try again.'
      });
    }

    res.json({ saved: true });

  } catch (error) {
    console.error('Subscriber signup error:', error.message);
    res.status(500).json({
      error: 'Your signup could not be saved right now. Please try again.'
    });
  }
});

app.listen(PORT, () => {
  console.log(`Flake & Fold checkout running on port ${PORT}`);
});
