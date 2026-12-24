import 'dotenv/config';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import session from 'express-session';
import helmet from 'helmet';
import multer from 'multer';
import QRCode from 'qrcode';
import Stripe from 'stripe';
import { z } from 'zod';

import {
  activatePass,
  addAuditLog,
  createPass,
  getPassById,
  getPassByStripeSession,
  insertTideRecord,
  listAuditLogs,
  listPasses,
  revokePass,
} from './db/database.js';
import { createTemporaryPin, revokePin } from './services/iglooService.js';
import { getSolarStatus } from './services/solarService.js';
import { getTideInfo } from './services/tideService.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');

const app = express();
const PORT = Number.parseInt(process.env.PORT || '3000', 10);
const BASE_URL = process.env.BASE_URL || `http://localhost:${PORT}`;
const PASS_PRICE_CENTS = Number.parseInt(process.env.PASS_PRICE_CENTS || '1500', 10);

const STRIPE_MOCK = process.env.STRIPE_MOCK === 'true';
const IGLOO_MOCK = process.env.IGLOO_MOCK === 'true';
const BYPASS_SOLAR_HOURS = process.env.BYPASS_SOLAR_HOURS === 'true';

const stripe = !STRIPE_MOCK && process.env.STRIPE_SECRET_KEY
  ? new Stripe(process.env.STRIPE_SECRET_KEY)
  : null;

// Stockage multer pour imports CSV / justificatifs
const uploadDir = path.join(rootDir, 'uploads');
fs.mkdirSync(uploadDir, { recursive: true });
const upload = multer({
  dest: uploadDir,
  limits: { fileSize: 2 * 1024 * 1024 },
});

app.set('view engine', 'ejs');
app.set('views', path.join(rootDir, 'views'));

app.use(
  helmet({
    contentSecurityPolicy: false,
  })
);

// Webhook Stripe (doit être avant express.json())
app.post(
  '/webhook/stripe',
  express.raw({ type: 'application/json' }),
  async (req, res) => {
    if (STRIPE_MOCK || !stripe) {
      return res.json({ received: true, mock: true });
    }

    const sig = req.headers['stripe-signature'];
    let event;
    try {
      event = stripe.webhooks.constructEvent(
        req.body,
        sig,
        process.env.STRIPE_WEBHOOK_SECRET || ''
      );
    } catch (err) {
      return res.status(400).send(`Webhook Error: ${err.message}`);
    }

    if (event.type === 'checkout.session.completed') {
      const checkoutSession = event.data.object;
      const pass = getPassByStripeSession(checkoutSession.id);
      if (pass && pass.status !== 'active') {
        const pinResult = await createTemporaryPin({
          startDate: pass.valid_from,
          endDate: pass.valid_until,
          accessName: `Pass ${pass.customer_name}`,
        });
        activatePass(pass.id, {
          pinCode: pinResult.pinCode,
          iglooPinId: pinResult.pinId,
        });
        addAuditLog('STRIPE_WEBHOOK_ACTIVATED', { passId: pass.id });
      }
    }

    return res.json({ received: true });
  }
);

app.use(express.urlencoded({ extended: true }));
app.use(express.json());
app.use(
  session({
    secret: process.env.SESSION_SECRET || 'dev-secret-local-only',
    resave: false,
    saveUninitialized: false,
    cookie: {
      httpOnly: true,
      sameSite: 'lax',
      secure: process.env.NODE_ENV === 'production',
    },
  })
);

const TARIFFS = [
  { hours: 2, label: '2 heures — Découverte', priceCents: 1000 },
  { hours: 4, label: '4 heures — Demi-journée', priceCents: 1500 },
  { hours: 8, label: '8 heures — Grande sortie', priceCents: 2400 },
  { hours: 12, label: '12 heures — Journée complète', priceCents: 3200 },
];

const checkoutSchema = z.object({
  customerName: z.string().trim().min(2, 'Nom requis (min 2 caractères)').max(80),
  customerEmail: z.string().trim().email('Adresse e-mail invalide'),
  durationHours: z.coerce
    .number()
    .int()
    .refine((h) => TARIFFS.some((t) => t.hours === h), 'Durée tarifaire invalide')
    .default(4),
});

function getFlags() {
  return {
    stripeMock: STRIPE_MOCK,
    iglooMock: IGLOO_MOCK,
    bypassSolarHours: BYPASS_SOLAR_HOURS,
  };
}

function requireAdmin(req, res, next) {
  if (req.session?.isAdmin) {
    return next();
  }
  return res.redirect('/admin');
}

app.get('/favicon.ico', (_req, res) => res.status(204).end());

app.get('/health', (_req, res) => {
  res.json({
    ok: true,
    flags: getFlags(),
    solar: getSolarStatus(),
  });
});

app.get('/', (req, res) => {
  const solar = getSolarStatus();
  const tide = getTideInfo();
  res.render('index', {
    solar,
    tide,
    tariffs: TARIFFS,
    priceCents: PASS_PRICE_CENTS,
    flags: getFlags(),
    error: req.query.error || null,
  });
});

app.post('/checkout', async (req, res) => {
  const parsed = checkoutSchema.safeParse(req.body);
  if (!parsed.success) {
    const firstErr = parsed.error.issues[0]?.message || 'Données invalides';
    return res.redirect(`/?error=${encodeURIComponent(firstErr)}`);
  }

  const solar = getSolarStatus();
  if (!solar.allowed) {
    return res.redirect(
      `/?error=${encodeURIComponent('Accès fermé en dehors des heures solaires.')}`
    );
  }

  const { customerName, customerEmail, durationHours } = parsed.data;
  const tariff = TARIFFS.find((t) => t.hours === durationHours);
  const amountCents = tariff ? tariff.priceCents : PASS_PRICE_CENTS;
  const passId = crypto.randomUUID();
  const now = new Date();
  const validUntil = new Date(now.getTime() + durationHours * 60 * 60 * 1000);

  try {
    if (STRIPE_MOCK || !stripe) {
      const mockSessionId = `mock_cs_${crypto.randomBytes(6).toString('hex')}`;
      createPass({
        id: passId,
        customerName,
        customerEmail,
        stripeSessionId: mockSessionId,
        amountCents,
        status: 'pending',
        validFrom: now.toISOString(),
        validUntil: validUntil.toISOString(),
      });

      const pinResult = await createTemporaryPin({
        startDate: now.toISOString(),
        endDate: validUntil.toISOString(),
        accessName: `Pass ${customerName}`,
      });

      activatePass(passId, {
        pinCode: pinResult.pinCode,
        iglooPinId: pinResult.pinId,
      });

      addAuditLog('MOCK_CHECKOUT_SUCCESS', { passId, customerEmail, durationHours });
      return res.redirect(`/pass/${passId}`);
    }

    const checkoutSession = await stripe.checkout.sessions.create({
      mode: 'payment',
      customer_email: customerEmail,
      line_items: [
        {
          price_data: {
            currency: 'eur',
            product_data: {
              name: `Pass Accès Journalier (${durationHours}h)`,
            },
            unit_amount: amountCents,
          },
          quantity: 1,
        },
      ],
      success_url: `${BASE_URL}/checkout/success?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${BASE_URL}/?error=${encodeURIComponent('Paiement annulé')}`,
    });

    createPass({
      id: passId,
      customerName,
      customerEmail,
      stripeSessionId: checkoutSession.id,
      amountCents,
      status: 'pending',
      validFrom: now.toISOString(),
      validUntil: validUntil.toISOString(),
    });

    return res.redirect(303, checkoutSession.url);
  } catch (err) {
    addAuditLog('CHECKOUT_ERROR', { message: err.message });
    return res.redirect(`/?error=${encodeURIComponent(err.message)}`);
  }
});

app.get('/checkout/success', async (req, res) => {
  const sessionId = String(req.query.session_id || '');
  if (!sessionId) {
    return res.redirect('/');
  }

  const pass = getPassByStripeSession(sessionId);
  if (!pass) {
    return res.redirect('/?error=Pass+introuvable');
  }

  if (pass.status === 'pending' && stripe) {
    const checkoutSession = await stripe.checkout.sessions.retrieve(sessionId);
    if (checkoutSession.payment_status === 'paid') {
      const pinResult = await createTemporaryPin({
        startDate: pass.valid_from,
        endDate: pass.valid_until,
        accessName: `Pass ${pass.customer_name}`,
      });
      activatePass(pass.id, {
        pinCode: pinResult.pinCode,
        iglooPinId: pinResult.pinId,
      });
    }
  }

  return res.redirect(`/pass/${pass.id}`);
});

app.get('/pass/:id', async (req, res) => {
  const pass = getPassById(req.params.id);
  if (!pass) {
    return res.status(404).send('Pass introuvable');
  }
  const solar = getSolarStatus();
  const tide = getTideInfo();
  const passUrl = `${BASE_URL}/pass/${pass.id}`;
  const qrSvg = await QRCode.toString(passUrl, {
    type: 'svg',
    margin: 1,
    width: 164,
    color: { dark: '#0f172a', light: '#ffffff' },
  });
  return res.render('pass', {
    pass,
    solar,
    tide,
    qrSvg,
    passUrl,
    flags: getFlags(),
  });
});

app.get('/admin', (req, res) => {
  const authenticated = Boolean(req.session?.isAdmin);
  if (!authenticated) {
    return res.render('admin', {
      authenticated: false,
      error: req.query.error || null,
      notice: null,
      passes: [],
      logs: [],
      solar: getSolarStatus(),
      tide: getTideInfo(),
      flags: getFlags(),
    });
  }

  return res.render('admin', {
    authenticated: true,
    error: req.query.error || null,
    notice: req.query.notice || null,
    passes: listPasses(50),
    logs: listAuditLogs(30),
    solar: getSolarStatus(),
    tide: getTideInfo(),
    flags: getFlags(),
  });
});

app.post('/admin/login', (req, res) => {
  const expected = process.env.ADMIN_PASSWORD || 'admin123';
  if (req.body.password === expected) {
    req.session.isAdmin = true;
    addAuditLog('ADMIN_LOGIN', 'Connexion administrateur réussie');
    return res.redirect('/admin');
  }
  return res.redirect('/admin?error=Mot+de+passe+incorrect');
});

app.post('/admin/logout', (req, res) => {
  req.session.destroy(() => {
    res.redirect('/admin');
  });
});

app.post('/admin/passes/:id/revoke', requireAdmin, async (req, res) => {
  const pass = getPassById(req.params.id);
  if (!pass) {
    return res.redirect('/admin?error=Pass+introuvable');
  }
  if (pass.igloo_pin_id) {
    await revokePin(pass.igloo_pin_id);
  }
  revokePass(pass.id);
  addAuditLog('ADMIN_REVOKE_PASS', { passId: pass.id });
  return res.redirect('/admin?notice=Pass+révoqué');
});

app.post('/admin/tides/upload', requireAdmin, upload.single('tideCsv'), (req, res) => {
  if (!req.file) {
    return res.redirect('/admin?error=Aucun+fichier+CSV+fourni');
  }

  try {
    const raw = fs.readFileSync(req.file.path, 'utf8');
    const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    let imported = 0;

    for (const line of lines) {
      if (line.toLowerCase().startsWith('date,')) continue;
      const [tideDate, tideTime, tideType, heightStr, coeffStr] = line.split(',').map((s) => s.trim());
      if (!tideDate || !tideTime || !['high', 'low'].includes(tideType)) continue;
      insertTideRecord({
        tideDate,
        tideTime,
        tideType,
        heightMeters: heightStr ? Number.parseFloat(heightStr) : null,
        coefficient: coeffStr ? Number.parseInt(coeffStr, 10) : null,
        source: 'csv',
      });
      imported += 1;
    }

    fs.unlinkSync(req.file.path);
    addAuditLog('ADMIN_TIDE_CSV_UPLOAD', { imported });
    return res.redirect(`/admin?notice=${encodeURIComponent(`${imported} relevés de marée importés`)}`);
  } catch (err) {
    return res.redirect(`/admin?error=${encodeURIComponent(err.message)}`);
  }
});

app.listen(PORT, () => {
  console.log(`Serveur démarré sur ${BASE_URL}`);
  console.log(`Modes actifs -> STRIPE_MOCK=${STRIPE_MOCK}, IGLOO_MOCK=${IGLOO_MOCK}, BYPASS_SOLAR_HOURS=${BYPASS_SOLAR_HOURS}`);
});
