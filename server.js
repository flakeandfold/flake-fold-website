require('dotenv').config();
const express = require('express');
const path = require('path');
const Stripe = require('stripe');
const { createClient } = require('@supabase/supabase-js');

const app = express();
const PORT = process.env.PORT || 4242;
const stripe = new Stripe(process.env.STRIPE_SECRET_KEY || '');

const supabase = createClient(
  process.env.SUPABASE_URL || '',
  process.env.SUPABASE_SERVICE_ROLE_KEY || '',
  { auth: { persistSession: false, autoRefreshToken: false } }
);

const authClient = createClient(
  process.env.SUPABASE_URL || '',
  process.env.SUPABASE_ANON_KEY || '',
  { auth: { persistSession: false, autoRefreshToken: false } }
);

const SITE_URL = (process.env.PUBLIC_SITE_URL || `http://localhost:${PORT}`).replace(/\/$/, '');
const PICKUP_DATE = '2027-02-13';
const MAX_PER_SLOT = 2;
const HOLD_MINUTES = 30;

// Active products in the admin catalog are the single source of truth.
async function getActiveProducts() {
  const { data, error } = await supabase
    .from('bakery_products')
    .select('id,name,price_cents,inventory_qty,inventory_tracking,active,sort_order')
    .eq('active', true)
    .order('sort_order')
    .order('name');

  if (error) throw error;
  return data || [];
}

function configured() {
  return !!(
    process.env.STRIPE_SECRET_KEY &&
    process.env.SUPABASE_URL &&
    process.env.SUPABASE_SERVICE_ROLE_KEY
  );
}

function timeLabel(time) {
  const [h, m] = time.split(':').map(Number);
  return new Date(2000, 0, 1, h, m)
    .toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
}

function adminOrderShape(o) {
  const selections = Array.isArray(o.selections) ? o.selections : [];
  const boxes = selections.length && Array.isArray(selections[0])
    ? selections : [selections];

  const quantities = {};
  boxes.flat().forEach(name => {
    quantities[name] = (quantities[name] || 0) + 1;
  });

  return {
    id: o.id,
    orderNumber: o.order_number || String(o.id).slice(0, 8).toUpperCase(),
    status: o.order_status || 'new',
    paymentStatus: o.status,
    customerName: o.customer_name || 'Customer',
    email: o.customer_email || '',
    phone: o.customer_phone || '',
    pickupDate: o.pickup_date,
    pickupTime: o.pickup_time,
    totalCents: Number(o.total_amount_cents || 0),
    createdAt: o.created_at,
    selections: o.selections,
    boxes,
    quantities
  };
}

// Stripe webhook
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

    if (session.payment_status === 'paid' && session.metadata?.reservation_id) {
      const reservationId = session.metadata.reservation_id;

      const { data: reservation, error } = await supabase.rpc('mark_reservation_paid', {
        p_reservation_id: reservationId,
        p_stripe_session_id: session.id,
        p_customer_email: session.customer_details?.email || session.customer_email || null,
        p_customer_name: session.customer_details?.name || null,
        p_customer_phone: session.customer_details?.phone || null,
        p_total_amount_cents: session.amount_total || 0
      });

      if (error) {
        console.error('Could not mark reservation paid:', error.message);
        return res.status(500).send('Reservation update failed');
      }

      const { data: shouldSend, error: claimError } = await supabase.rpc(
        'claim_confirmation_email',
        { p_reservation_id: reservationId }
      );

      if (claimError) {
        console.error('Could not claim confirmation email:', claimError.message);
        return res.status(500).send('Email claim failed');
      }

      if (shouldSend && reservation) {
        const saved = Array.isArray(reservation.selections) ? reservation.selections : [];
        const boxes = saved.length && Array.isArray(saved[0]) ? saved : [saved];
        const selections = boxes.flat();

        // Deduct sold quantities from the Products catalog.
        const quantities = {};
        for (const name of selections) {
          quantities[name] = (quantities[name] || 0) + 1;
        }

        for (const [name, quantity] of Object.entries(quantities)) {
          const { data: product, error: productReadError } = await supabase
            .from('bakery_products')
            .select('id,inventory_qty,inventory_tracking')
            .eq('name', name)
            .eq('active', true)
            .maybeSingle();

          if (productReadError) {
            console.error('Could not read product inventory:', productReadError.message);
            return res.status(500).send('Product inventory update failed');
          }

          if (product?.inventory_tracking) {
            const nextQuantity = Math.max(
              0,
              Number(product.inventory_qty || 0) - quantity
            );

            const { error: productUpdateError } = await supabase
              .from('bakery_products')
              .update({
                inventory_qty: nextQuantity,
                updated_at: new Date().toISOString()
              })
              .eq('id', product.id);

            if (productUpdateError) {
              console.error('Could not deduct product inventory:', productUpdateError.message);
              return res.status(500).send('Product inventory update failed');
            }
          }
        }

        if (reservation.email && process.env.RESEND_API_KEY) {
          const message = `Thank you so much for ordering from Flake & Fold!

Your Layers of Love box:
${selections.map((s, i) => `${i + 1}. ${s}`).join('\n')}

Pickup: Saturday, February 13, 2027 · ${timeLabel(reservation.pickup_time)}

Pickup Address:
${process.env.PICKUP_ADDRESS || 'Your pickup address will be provided separately.'}

Please plan to arrive during your selected pickup time.

Thank you for supporting my small business!

With love,
Flake & Fold`;

          const emailResponse = await fetch('https://api.resend.com/emails', {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${process.env.RESEND_API_KEY}`,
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
  }

  res.json({ received: true });
});

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'index.html')));
app.get('/success.html', (req, res) => res.sendFile(path.join(__dirname, 'success.html')));
app.get('/admin', (req, res) => res.sendFile(path.join(__dirname, 'admin.html')));
app.get('/admin/', (req, res) => res.sendFile(path.join(__dirname, 'admin.html')));

// Public legal pages linked from the website footer.
app.get('/privacy-policy', (req, res) => res.sendFile(path.join(__dirname, 'privacy-policy.html')));
app.get('/terms-of-service', (req, res) => res.sendFile(path.join(__dirname, 'terms-of-service.html')));

// Admin authentication
async function requireAdmin(req, res, next) {
  try {
    const header = req.headers.authorization || '';
    const token = header.startsWith('Bearer ') ? header.slice(7) : '';

    if (!token) {
      return res.status(401).json({ error: 'Please sign in to continue.' });
    }

    const { data, error } = await supabase.auth.getUser(token);
    const user = data?.user;

    if (
      error ||
      !user ||
      !process.env.ADMIN_EMAIL ||
      user.email?.toLowerCase() !== process.env.ADMIN_EMAIL.toLowerCase()
    ) {
      return res.status(401).json({ error: 'Your admin session is invalid or not authorized.' });
    }

    req.adminUser = user;
    next();
  } catch (error) {
    console.error('Admin authentication failed:', error.message);
    res.status(401).json({ error: 'Please sign in again.' });
  }
}

app.post('/api/admin/login', async (req, res) => {
  const email = String(req.body?.email || '').trim().toLowerCase();
  const password = String(req.body?.password || '');

  if (!process.env.SUPABASE_ANON_KEY || !process.env.ADMIN_EMAIL) {
    return res.status(503).json({
      error: 'Admin sign-in is not configured yet. Add SUPABASE_ANON_KEY and ADMIN_EMAIL to Render.'
    });
  }

  if (email !== process.env.ADMIN_EMAIL.toLowerCase()) {
    return res.status(401).json({ error: 'Email or password is incorrect.' });
  }

  const { data, error } = await authClient.auth.signInWithPassword({ email, password });

  if (error || !data?.session) {
    return res.status(401).json({ error: 'Email or password is incorrect.' });
  }

  res.json({
    accessToken: data.session.access_token,
    expiresAt: data.session.expires_at,
    user: { email: data.user.email }
  });
});

// Public inventory — reads directly from the admin Products catalog.
app.get('/api/inventory', async (req, res) => {
  if (!configured()) {
    return res.status(503).json({ error: 'Inventory is not connected.' });
  }

  try {
    const products = await getActiveProducts();
    const inventory = Object.fromEntries(
      products
        .filter(product => product.inventory_tracking)
        .map(product => [product.name, Number(product.inventory_qty || 0)])
    );

    res.json({ inventory });
  } catch (error) {
    console.error('Inventory lookup failed:', error.message);
    res.status(500).json({ error: 'Inventory could not be loaded.' });
  }
});

// Dashboard overview
app.get('/api/admin/overview', requireAdmin, async (req, res) => {
  const { data: orders, error } = await supabase
    .from('pickup_reservations')
    .select('id,status,order_status,total_amount_cents,created_at,pickup_date,pickup_time,selections,customer_email,customer_name,customer_phone,order_number')
    .order('created_at', { ascending: false })
    .limit(1000);

  if (error) {
    console.error('Admin overview failed:', error.message);
    return res.status(500).json({ error: 'Dashboard data could not be loaded.' });
  }

  const paid = (orders || []).filter(o => o.status === 'paid');
  const today = new Date().toISOString().slice(0, 10);

  res.json({
    counts: {
      total: paid.length,
      new: paid.filter(o => !o.order_status || o.order_status === 'new').length,
      preparing: paid.filter(o => o.order_status === 'preparing').length,
      ready: paid.filter(o => o.order_status === 'ready').length,
      pickedUp: paid.filter(o => o.order_status === 'picked_up').length,
      today: paid.filter(o => o.pickup_date === today).length
    },
    revenueCents: paid.reduce((sum, o) => sum + Number(o.total_amount_cents || 0), 0),
    recentOrders: paid.slice(0, 8).map(adminOrderShape)
  });
});

// Orders
app.get('/api/admin/orders', requireAdmin, async (req, res) => {
  let query = supabase
    .from('pickup_reservations')
    .select('*')
    .order('created_at', { ascending: false })
    .limit(1000);

  if (req.query.status && req.query.status !== 'all') {
    query = query.eq('order_status', req.query.status);
  }

  if (req.query.search) {
    const term = String(req.query.search).replace(/[,%()]/g, ' ').trim();
    if (term) {
      query = query.or(
        `customer_email.ilike.%${term}%,customer_name.ilike.%${term}%,order_number.ilike.%${term}%`
      );
    }
  }

  const { data, error } = await query;

  if (error) {
    console.error('Orders load failed:', error.message);
    return res.status(500).json({ error: 'Orders could not be loaded.' });
  }

  res.json({ orders: (data || []).filter(o => o.status === 'paid').map(adminOrderShape) });
});

app.patch('/api/admin/orders/:id', requireAdmin, async (req, res) => {
  const allowed = new Set(['new', 'preparing', 'ready', 'picked_up', 'cancelled']);
  const status = String(req.body?.status || '');

  if (!allowed.has(status)) {
    return res.status(400).json({ error: 'Choose a valid order status.' });
  }

  const { data, error } = await supabase
    .from('pickup_reservations')
    .update({ order_status: status })
    .eq('id', req.params.id)
    .eq('status', 'paid')
    .select('*')
    .single();

  if (error) {
    console.error('Order update failed:', error.message);
    return res.status(500).json({ error: 'Order status could not be updated.' });
  }

  res.json({ order: adminOrderShape(data) });
});

// Products
app.get('/api/admin/products', requireAdmin, async (req, res) => {
  const { data, error } = await supabase
    .from('bakery_products')
    .select('*')
    .order('sort_order')
    .order('name');

  if (error) {
    console.error('Products load failed:', error.message);
    return res.status(500).json({ error: 'Products could not be loaded.' });
  }

  res.json({ products: data || [] });
});

app.post('/api/admin/products', requireAdmin, async (req, res) => {
  const body = req.body || {};
  const name = String(body.name || '').trim();
  const price = Number(body.price_cents);
  const stock = Number(body.inventory_qty ?? 0);

  if (
    !name ||
    name.length > 120 ||
    !Number.isInteger(price) ||
    price < 0 ||
    !Number.isInteger(stock) ||
    stock < 0
  ) {
    return res.status(400).json({
      error: 'Enter a product name, valid price, and whole-number inventory.'
    });
  }

  const payload = {
    name,
    description: String(body.description || '').trim(),
    price_cents: price,
    category: String(body.category || 'pastry'),
    image_url: String(body.image_url || '').trim() || null,
    active: body.active !== false,
    inventory_tracking: body.inventory_tracking !== false,
    inventory_qty: stock,
    sort_order: Number.isInteger(Number(body.sort_order)) ? Number(body.sort_order) : 0,
    updated_at: new Date().toISOString()
  };

  if (body.id) {
    const { data, error } = await supabase
      .from('bakery_products')
      .update(payload)
      .eq('id', body.id)
      .select('*')
      .single();

    if (error) {
      console.error('Product update failed:', error.message);
      return res.status(500).json({ error: 'Product could not be saved.' });
    }

    return res.json({ product: data });
  }

  const { data, error } = await supabase
    .from('bakery_products')
    .insert(payload)
    .select('*')
    .single();

  if (error) {
    console.error('Product create failed:', error.message);
    return res.status(500).json({ error: 'Product could not be created.' });
  }

  res.json({ product: data });
});

app.delete('/api/admin/products/:id', requireAdmin, async (req, res) => {
  const { error } = await supabase
    .from('bakery_products')
    .update({ active: false, updated_at: new Date().toISOString() })
    .eq('id', req.params.id);

  if (error) {
    return res.status(500).json({ error: 'Product could not be archived.' });
  }

  res.json({ archived: true });
});

// Inventory management — reads and saves the same Products records.
app.get('/api/admin/inventory', requireAdmin, async (req, res) => {
  try {
    const products = await getActiveProducts();
    const inventory = Object.fromEntries(
      products
        .filter(product => product.inventory_tracking)
        .map(product => [product.name, Number(product.inventory_qty || 0)])
    );

    res.json({ inventory });
  } catch (error) {
    console.error('Admin inventory load failed:', error.message);
    res.status(500).json({ error: 'Inventory could not be loaded.' });
  }
});

app.put('/api/admin/inventory', requireAdmin, async (req, res) => {
  const inventory = req.body?.inventory;

  if (!inventory || typeof inventory !== 'object' || Array.isArray(inventory)) {
    return res.status(400).json({ error: 'Inventory values are required.' });
  }

  for (const [name, value] of Object.entries(inventory)) {
    const quantity = Number(value);

    if (!Number.isInteger(quantity) || quantity < 0 || quantity > 10000) {
      return res.status(400).json({
        error: 'Enter whole-number quantities from 0 to 10000.'
      });
    }
  }

  try {
    const products = await getActiveProducts();

    for (const product of products.filter(p => p.inventory_tracking)) {
      if (Object.prototype.hasOwnProperty.call(inventory, product.name)) {
        const { error } = await supabase
          .from('bakery_products')
          .update({
            inventory_qty: Number(inventory[product.name]),
            updated_at: new Date().toISOString()
          })
          .eq('id', product.id);

        if (error) throw error;
      }
    }

    res.json({ saved: true });
  } catch (error) {
    console.error('Inventory update failed:', error.message);
    res.status(500).json({ error: 'Inventory could not be saved.' });
  }
});

// Customers
app.get('/api/admin/customers', requireAdmin, async (req, res) => {
  const [
    { data: orders, error: orderError },
    { data: subscribers, error: subscriberError }
  ] = await Promise.all([
    supabase.from('pickup_reservations')
      .select('customer_name,customer_email,customer_phone,total_amount_cents')
      .eq('status', 'paid'),
    supabase.from('flake_fold_subscribers')
      .select('first_name,email,phone,email_opt_in,sms_opt_in,created_at,updated_at')
  ]);

  if (orderError) {
    console.error('Customer orders failed:', orderError.message);
    return res.status(500).json({ error: 'Customer records could not be loaded.' });
  }

  if (subscriberError) {
    console.error('Subscriber list failed:', subscriberError.message);
    return res.status(500).json({
      error: 'Subscriber records could not be loaded. Check the flake_fold_subscribers table.'
    });
  }

  const byKey = new Map();

  for (const o of orders || []) {
    const email = (o.customer_email || '').toLowerCase();
    const phone = o.customer_phone || '';
    const key = email || phone;
    if (!key) continue;

    const c = byKey.get(key) || {
      name: o.customer_name || 'Customer',
      email: o.customer_email || '',
      phone,
      orders: 0,
      spentCents: 0,
      emailOptIn: false,
      smsOptIn: false
    };

    c.orders++;
    c.spentCents += Number(o.total_amount_cents || 0);
    if (o.customer_name) c.name = o.customer_name;
    byKey.set(key, c);
  }

  for (const sub of subscribers || []) {
    const email = (sub.email || '').toLowerCase();
    const phone = sub.phone || '';
    const key = email || phone;
    if (!key) continue;

    const c = byKey.get(key) || {
      name: sub.first_name || 'Subscriber',
      email: sub.email || '',
      phone,
      orders: 0,
      spentCents: 0,
      emailOptIn: false,
      smsOptIn: false
    };

    c.emailOptIn = !!sub.email_opt_in;
    c.smsOptIn = !!sub.sms_opt_in;
    if (sub.first_name) c.name = sub.first_name;
    byKey.set(key, c);
  }

  res.json({
    customers: [...byKey.values()].sort((a, b) => a.name.localeCompare(b.name))
  });
});

// Pickup schedule
app.get('/api/admin/pickup-schedule', requireAdmin, async (req, res) => {
  const { data, error } = await supabase
    .from('pickup_reservations')
    .select('id,order_number,order_status,customer_name,customer_email,customer_phone,pickup_date,pickup_time,selections,total_amount_cents')
    .eq('status', 'paid')
    .neq('order_status', 'cancelled')
    .order('pickup_date')
    .order('pickup_time');

  if (error) {
    return res.status(500).json({ error: 'Pickup schedule could not be loaded.' });
  }

  res.json({ orders: (data || []).map(adminOrderShape) });
});

// Production report
app.get('/api/admin/reports/production', requireAdmin, async (req, res) => {
  const { data, error } = await supabase
    .from('pickup_reservations')
    .select('id,selections,pickup_date,pickup_time,total_amount_cents,order_status')
    .eq('status', 'paid')
    .neq('order_status', 'cancelled');

  if (error) {
    return res.status(500).json({ error: 'Production report could not be loaded.' });
  }

  const counts = {};
  let boxCount = 0;

  for (const order of data || []) {
    const raw = Array.isArray(order.selections) ? order.selections : [];
    const boxes = raw.length && Array.isArray(raw[0]) ? raw : [raw];
    boxCount += boxes.length;

    for (const name of boxes.flat()) {
      counts[name] = (counts[name] || 0) + 1;
    }
  }

  res.json({
    counts,
    boxCount,
    orderCount: (data || []).length,
    orders: (data || []).map(o => ({
      id: o.id,
      pickupDate: o.pickup_date,
      pickupTime: o.pickup_time
    }))
  });
});

// Pickup availability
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

// Stripe checkout — preserves February box ordering.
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
      boxes.some(box => !Array.isArray(box) || box.length !== 4 ||
        box.some(item => typeof item !== 'string'))
    ) {
      return res.status(400).json({
        error: 'Choose four pastries in each box. You may order up to ten boxes.'
      });
    }

    const activeProducts = await getActiveProducts();
    const productNames = new Set(activeProducts.map(product => product.name));

    if (boxes.some(box => box.some(item => !productNames.has(item)))) {
      return res.status(400).json({
        error: 'One or more selected pastries are no longer available. Please refresh your box.'
      });
    }

    const allSelections = boxes.flat();
    const counts = Object.fromEntries(
      activeProducts.map(product => [
        product.name,
        allSelections.filter(item => item === product.name).length
      ])
    );

    const available = Object.fromEntries(
      activeProducts.map(product => [
        product.name,
        product.inventory_tracking ? Number(product.inventory_qty || 0) : 10000
      ])
    );

    for (const [name, qty] of Object.entries(counts)) {
      if (qty > (available[name] ?? 0)) {
        return res.status(409).json({
          error: name + ' does not have enough inventory remaining. Please update your box.'
        });
      }
    }

    const normalizedPickupTime = typeof pickupTime === 'string' ? pickupTime.slice(0, 5) : '';

    if (
      pickupDate !== PICKUP_DATE ||
      !/^([01]\d|2[0-3]):[0-5]\d$/.test(normalizedPickupTime)
    ) {
      return res.status(400).json({ error: 'Please choose an available pickup time.' });
    }

    const { data: reserved, error: reserveError } = await supabase.rpc('reserve_pickup_slot', {
      p_pickup_date: PICKUP_DATE,
      p_pickup_time: normalizedPickupTime,
      p_selections: boxes,
      p_max_per_slot: MAX_PER_SLOT,
      p_hold_minutes: HOLD_MINUTES
    });

    if (reserveError) throw reserveError;

    if (!reserved?.reservation_id) {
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
      name_collection: { individual: { enabled: true } },
      phone_number_collection: { enabled: true },
      line_items: [{
        price_data: {
          currency: 'usd',
          unit_amount: 100,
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
      payment_intent_data: { metadata: { reservation_id: reservationId } },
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
      await supabase.rpc('release_reservation', { p_reservation_id: reservationId });
    }

    res.status(500).json({ error: 'Checkout could not be started. Please try again.' });
  }
});

// Checkout confirmation
app.get('/api/checkout-confirmation', async (req, res) => {
  if (!req.query.session_id) {
    return res.status(400).json({ error: 'Missing checkout session.' });
  }

  try {
    const session = await stripe.checkout.sessions.retrieve(String(req.query.session_id));

    if (session.payment_status !== 'paid') {
      return res.status(402).json({ error: 'Payment has not been confirmed.' });
    }

    const { data, error } = await supabase.rpc('get_public_order_confirmation', {
      p_stripe_session_id: session.id
    });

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

// Subscriber signup
app.post('/api/subscribe', async (req, res) => {
  try {
    const firstName = typeof req.body?.firstName === 'string'
      ? req.body.firstName.trim().slice(0, 80) : '';

    const email = typeof req.body?.email === 'string'
      ? req.body.email.trim().toLowerCase().slice(0, 254) : '';

    const phone = typeof req.body?.phone === 'string'
      ? req.body.phone.replace(/[^0-9+]/g, '').slice(0, 20) : '';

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

    const { error } = await supabase.from('flake_fold_subscribers').upsert({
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
