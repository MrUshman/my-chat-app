'use strict';

const fs = require('fs');
const express = require('express');
const jwt = require('jsonwebtoken');
const rateLimit = require('express-rate-limit');
const User = require('../models/User');
const { requireAuth } = require('../middleware/auth');
const { upload } = require('../middleware/upload');
const { saveFile, isCloudinary } = require('../services/storageService');

const router = express.Router();

// Rate limit: max failed login attempts per 15 minutes per IP
const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: process.env.NODE_ENV === 'production' ? 15 : 500,
  skipSuccessfulRequests: true,
  message: { error: 'Too many login attempts. Please try again in 15 minutes.' },
  standardHeaders: true,
  legacyHeaders: false,
});

// Helper to set JWT cookie
function setAuthCookie(res, userId) {
  const token = jwt.sign({ userId }, process.env.JWT_SECRET, {
    expiresIn: process.env.JWT_EXPIRES_IN || '15d',
  });

  const isProduction = process.env.NODE_ENV === 'production';

  res.cookie('chatToken', token, {
    path: '/',                 // Ensure cookie is sent for all routes including /socket.io/
    httpOnly: true,           // JS cannot access this cookie
    secure: isProduction,     // HTTPS only in production
    sameSite: 'lax',          // Allow cookie on same-site navigations & socket connections
    maxAge: 15 * 24 * 60 * 60 * 1000, // 15 days in ms
  });

  return token;
}

// POST /api/auth/login
router.post('/login', loginLimiter, async (req, res) => {
  try {
    const { username, password } = req.body;

    // Validate presence
    if (!username || !password) {
      return res.status(400).json({ error: 'Username and password are required.' });
    }

    // Find user - explicitly select passwordHash (excluded by default)
    const user = await User.findOne({ username: username.toLowerCase().trim() }).select('+passwordHash');

    // Generic error - do not reveal if username exists
    if (!user) {
      return res.status(401).json({ error: 'Invalid username or password.' });
    }

    const isMatch = await user.comparePassword(password);
    if (!isMatch) {
      return res.status(401).json({ error: 'Invalid username or password.' });
    }

    const token = setAuthCookie(res, user._id);

    res.json({
      success: true,
      token,
      user: user.toSafeObject(),
    });
  } catch (err) {
    console.error('Login error:', err.message);
    res.status(500).json({ error: 'Server error. Please try again.' });
  }
});

// Helper to find deterministic partner in private 2-person chat
async function getPartnerForUser(user) {
  if (!user) return null;
  const username = user.username ? user.username.toLowerCase().trim() : '';
  if (username === 'usman') {
    const p = await User.findOne({ username: 'rehnuma' }).select('username displayName profileImage lastSeen createdAt').lean();
    if (p) return p;
  } else if (username === 'rehnuma') {
    const p = await User.findOne({ username: 'usman' }).select('username displayName profileImage lastSeen createdAt').lean();
    if (p) return p;
  }
  return User.findOne({ _id: { $ne: user._id } }).select('username displayName profileImage lastSeen createdAt').lean();
}

// POST /api/auth/register
router.post('/register', loginLimiter, async (req, res) => {
  try {
    const { username, password, displayName } = req.body;

    if (!username || !password || !displayName) {
      return res.status(400).json({ error: 'Display Name, Username, and Password are required.' });
    }

    // Strict 2-user maximum limit for private chat
    const userCount = await User.countDocuments();
    if (userCount >= 2) {
      return res.status(403).json({ error: 'This is a private chat app. Maximum number of users (2) already registered.' });
    }

    const cleanUsername = username.toLowerCase().trim();
    if (cleanUsername.length < 3) {
      return res.status(400).json({ error: 'Username must be at least 3 characters long.' });
    }

    if (password.length < 6) {
      return res.status(400).json({ error: 'Password must be at least 6 characters long.' });
    }

    const existingUser = await User.findOne({ username: cleanUsername });
    if (existingUser) {
      return res.status(400).json({ error: 'Username is already taken.' });
    }

    const user = new User({
      username: cleanUsername,
      displayName: displayName.trim(),
      passwordHash: 'placeholder',
    });

    await user.setPassword(password);
    await user.save();
    const token = setAuthCookie(res, user._id);

    res.json({
      success: true,
      token,
      user: user.toSafeObject(),
    });
  } catch (err) {
    console.error('Registration error:', err.message);
    res.status(500).json({ error: 'Server error during registration.' });
  }
});

// POST /api/auth/logout
router.post('/logout', requireAuth, async (req, res) => {
  try {
    const update = { lastSeen: new Date() };
    const fcmToken = req.body && typeof req.body.fcmToken === 'string' ? req.body.fcmToken.trim() : '';

    // Update lastSeen and optionally remove device FCM token before logging out
    if (fcmToken) {
      await User.findByIdAndUpdate(req.user._id, {
        $set: update,
        $pull: { fcmTokens: fcmToken },
      });
    } else {
      await User.findByIdAndUpdate(req.user._id, update);
    }

    res.clearCookie('chatToken', {
      path: '/',
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      sameSite: 'lax',
    });

    res.json({ success: true, message: 'Logged out successfully.' });
  } catch (err) {
    console.error('Logout error:', err.message);
    res.status(500).json({ error: 'Logout failed.' });
  }
});

// POST /api/auth/fcm-token — register native Android FCM push token for installed APK user
router.post('/fcm-token', requireAuth, async (req, res) => {
  try {
    const rawToken = req.body && typeof req.body.token === 'string' ? req.body.token.trim() : '';
    if (!rawToken || rawToken.length < 20 || rawToken.length > 512) {
      return res.status(400).json({ error: 'Valid FCM token is required.' });
    }

    const user = await User.findById(req.user._id).select('+fcmTokens');
    if (!user) {
      return res.status(404).json({ error: 'User not found.' });
    }

    const existing = Array.isArray(user.fcmTokens) ? user.fcmTokens.filter(Boolean) : [];
    const deduped = existing.filter(t => t !== rawToken);
    deduped.push(rawToken);
    // Keep at most the 5 most recent native device tokens per user
    user.fcmTokens = deduped.slice(-5);
    await user.save();

    res.json({ success: true });
  } catch (err) {
    console.error('Save FCM token error:', err.message);
    res.status(500).json({ error: 'Failed to save push token.' });
  }
});

// DELETE /api/auth/fcm-token — unregister device FCM token
router.delete('/fcm-token', requireAuth, async (req, res) => {
  try {
    const rawToken = req.body && typeof req.body.token === 'string' ? req.body.token.trim() : '';
    if (rawToken) {
      await User.findByIdAndUpdate(req.user._id, {
        $pull: { fcmTokens: rawToken },
      });
    }
    res.json({ success: true });
  } catch (err) {
    console.error('Delete FCM token error:', err.message);
    res.status(500).json({ error: 'Failed to remove push token.' });
  }
});

const { isUserOnline } = require('../sockets/chatSocket');

// GET /api/auth/me — check if currently logged in and fetch partner in single fast query
router.get('/me', requireAuth, async (req, res) => {
  try {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');

    const partner = await getPartnerForUser(req.user);

    const io = req.app.get('io');
    const partnerOnline = partner ? isUserOnline(partner._id.toString(), io) : false;

    res.json({
      user: req.user,
      partner: partner || null,
      partnerOnline,
    });
  } catch (err) {
    res.json({ user: req.user, partner: null, partnerOnline: false });
  }
});

// GET /api/auth/partner — get partner user info
router.get('/partner', requireAuth, async (req, res) => {
  try {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');

    const partner = await getPartnerForUser(req.user);
    if (!partner) {
      return res.status(404).json({ error: 'Partner not found' });
    }

    const io = req.app.get('io');
    const partnerOnline = isUserOnline(partner._id.toString(), io);

    res.json({ partner, partnerOnline });
  } catch (err) {
    console.error('Get partner error:', err.message);
    res.status(500).json({ error: 'Failed to fetch partner' });
  }
});

// PUT /api/auth/profile — update current user profile (displayName & profileImage avatar)
router.put('/profile', requireAuth, (req, res, next) => {
  upload.single('avatar')(req, res, (err) => {
    if (err) {
      if (err.code === 'LIMIT_FILE_SIZE') {
        return res.status(400).json({ error: 'Image too large. Maximum size is 10MB.' });
      }
      return res.status(400).json({ error: err.message || 'Image upload failed.' });
    }
    next();
  });
}, async (req, res) => {
  try {
    const updates = {};
    if (req.body.displayName && req.body.displayName.trim()) {
      updates.displayName = req.body.displayName.trim();
    }

    if (req.file) {
      if (isCloudinary()) {
        const { url } = await saveFile(req.file);
        updates.profileImage = url;
      } else {
        // Store as permanent Base64 Data URL in MongoDB Atlas (never lost across Render redeploys)
        const fileBuf = fs.readFileSync(req.file.path);
        const mime = req.file.mimetype || 'image/jpeg';
        updates.profileImage = `data:${mime};base64,${fileBuf.toString('base64')}`;
        try { fs.unlinkSync(req.file.path); } catch (_) {}
      }
    }

    const updatedUser = await User.findByIdAndUpdate(req.user._id, updates, { new: true });

    res.json({
      success: true,
      user: updatedUser.toSafeObject(),
    });
  } catch (err) {
    console.error('Profile update error:', err.message);
    res.status(500).json({ error: 'Failed to update profile.' });
  }
});

module.exports = router;
