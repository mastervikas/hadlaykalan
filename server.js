require('dotenv').config();
const express = require('express');
const mongoose = require('mongoose');
const cors = require('cors');
const http = require('http');
const { WebSocketServer } = require('ws');
const cloudinary = require('cloudinary').v2;

const app = express();

// Cloudinary config
cloudinary.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
  api_key: process.env.CLOUDINARY_API_KEY,
  api_secret: process.env.CLOUDINARY_API_SECRET
});

// Middleware
// CORS configuration for deployment
const corsOptions = {
  origin: process.env.FRONTEND_URL || '*',
  credentials: true,
  optionsSuccessStatus: 200
};
app.use(cors(corsOptions));
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));

// Note: Frontend is deployed separately, no static files served from backend

// ── Core routes ──────────────────────────────────────────────
app.use('/api/auth',         require('./routes/auth'));
app.use('/api/sliders',      require('./routes/sliders'));
app.use('/api/notices',      require('./routes/notices'));
app.use('/api/contacts',     require('./routes/contacts'));
app.use('/api/farmer',       require('./routes/farmer'));
app.use('/api/app-editor',   require('./routes/appEditor'));
app.use('/api/admin-overview', require('./routes/adminOverview'));
app.use('/api/weather',      require('./routes/weather'));
app.use('/api/village-info', require('./routes/villageInfo'));
app.use('/api/contest',      require('./routes/contest'));
app.use('/api/posts',        require('./routes/posts'));
app.use('/api/stories',      require('./routes/stories'));
app.use('/api/home-media',   require('./routes/homeMedia'));
app.use('/api/settings',     require('./routes/settings'));
app.use('/api/visitors',     require('./routes/visitors'));
app.use('/api/worker',       require('./routes/worker'));
app.use('/api/market',       require('./routes/market'));
app.use('/api/uptime',       require('./routes/uptime'));
app.use('/api/schemes',      require('./routes/schemes'));
app.use('/api/android',        require('./routes/androidDevices'));
app.use('/api/cricket',        require('./routes/cricket'));
app.use('/api/user-location',  require('./routes/userLocation'));
app.use('/api/popups',         require('./routes/popups'));
app.use('/api/radio',          require('./routes/radio'));
app.use('/api/notifications',  require('./routes/notifications'));

// ── Service routes ───────────────────────────────────────────
app.use('/api/mcs',          require('./routes/mcs'));
app.use('/api/shop',         require('./routes/shop'));
app.use('/api/inventory',    require('./routes/inventory'));
app.use('/api/restaurant',   require('./routes/restaurant'));
app.use('/api/saloon',       require('./routes/saloon'));

// Health check endpoint for deployment monitoring
app.get('/api/health', (req, res) => {
  res.json({ 
    status: 'OK', 
    message: 'Hadlay Kalan API is running',
    timestamp: new Date().toISOString(),
    environment: process.env.NODE_ENV || 'development'
  });
});

// Root endpoint - API information
app.get('/', (req, res) => {
  res.json({ 
    message: 'Hadlay Kalan API Server',
    version: '1.0.0',
    endpoints: {
      health: '/api/health',
      auth: '/api/auth',
      notices: '/api/notices',
      contacts: '/api/contacts',
      farmer: '/api/farmer',
      weather: '/api/weather',
      sliders: '/api/sliders',
      villageInfo: '/api/village-info',
      contest: '/api/contest',
      posts: '/api/posts',
      settings: '/api/settings',
      mcs: '/api/mcs',
      inventory: '/api/inventory'
    },
    note: 'Frontend is deployed separately'
  });
});

// Connect to MongoDB and start server
mongoose.connect(process.env.MONGODB_URI)
  .then(async () => {
    console.log('MongoDB Connected');
    // Start uptime monitor scheduler
    const { startMonitorScheduler } = require('./services/monitorService');
    startMonitorScheduler();
    // Start weather push notification cron
    const { startWeatherCron } = require('./services/weatherNotificationCron');
    startWeatherCron();
    // Start 24h status/story expiry cleanup cron
    const { startStoryExpiryCron } = require('./services/storyExpiryCron');
    startStoryExpiryCron();
    // Daily Agmarknet mandi rates (needs DATA_GOV_IN_KEY)
    const { startMandiCron } = require('./services/mandiAgmarknetCron');
    startMandiCron();
    // Seed admin user
    const Admin = require('./models/Admin');
    const existing = await Admin.findOne({ email: process.env.ADMIN_EMAIL });
    if (!existing) {
      await Admin.create({
        email: process.env.ADMIN_EMAIL,
        password: process.env.ADMIN_PASSWORD,
        name: 'Admin',
        role: 'admin'
      });
      console.log('Default admin created');
    } else if (!existing.role) {
      existing.role = 'admin';
      await existing.save();
      console.log('Updated existing admin with role');
    }
    // Seed sarpanch user if configured
    if (process.env.SARPANCH_EMAIL) {
      const sarpanchExists = await Admin.findOne({ email: process.env.SARPANCH_EMAIL });
      if (!sarpanchExists) {
        await Admin.create({
          email: process.env.SARPANCH_EMAIL,
          password: process.env.SARPANCH_PASSWORD || 'sarpanch123',
          name: 'Sarpanch',
          role: 'sarpanch'
        });
        console.log('Default sarpanch created');
      }
    }
    // Seed market rate admin (set MARKET_RATE_EMAIL and MARKET_RATE_PASSWORD in .env)
    if (process.env.MARKET_RATE_EMAIL && process.env.MARKET_RATE_PASSWORD) {
      const marketRateExists = await Admin.findOne({ email: process.env.MARKET_RATE_EMAIL });
      if (!marketRateExists) {
        await Admin.create({
          email: process.env.MARKET_RATE_EMAIL,
          password: process.env.MARKET_RATE_PASSWORD,
          name: 'Market Rate Manager',
          role: 'market_rate'
        });
        console.log('Market rate admin created');
      }
    }
    // Seed contest admin user
    const contestAdminEmail = 'contest.admin@hadlaykalan.com';
    const contestAdminExists = await Admin.findOne({ email: contestAdminEmail });
    if (!contestAdminExists && process.env.CONTEST_ADMIN_PASSWORD) {
      await Admin.create({
        email: contestAdminEmail,
        password: process.env.CONTEST_ADMIN_PASSWORD,
        name: 'Contest Admin',
        role: 'contest_admin'
      });
      console.log('Default contest admin created');
    }
    const server = http.createServer(app);

    // ── WebSocket server for real-time shop notifications ──
    const wss = new WebSocketServer({ server, path: '/ws/shop' });
    app.set('wss', wss);

    const jwt = require('jsonwebtoken');
    const ShopSeller = require('./models/ShopSeller');

    wss.on('connection', async (ws, req) => {
      // Authenticate seller from query token
      try {
        const url = new URL(req.url, `http://localhost`);
        const token = url.searchParams.get('token');
        if (token) {
          const { sellerId } = jwt.verify(token, require('./helpers/jwtSecret'));
          const seller = await ShopSeller.findById(sellerId);
          if (seller && seller.token === token) {
            ws.sellerId = String(sellerId);
            ws.send(JSON.stringify({ type: 'CONNECTED', message: 'रियल-टाइम नोटिफिकेशन चालू है' }));
          }
        }
      } catch { /* unauthenticated, still allow connection */ }

      ws.on('close', () => { ws.sellerId = null; });
      ws.on('error', () => {});
    });

    server.listen(process.env.PORT || 5000, () => {
      console.log(`Server running on port ${process.env.PORT || 5000}`);
    });
  })
  .catch(err => {
    console.error('MongoDB connection error:', err);
    process.exit(1);
  });
