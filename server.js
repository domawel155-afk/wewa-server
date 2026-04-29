const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const cors = require('cors');
const dotenv = require('dotenv');
const fs = require('fs');
const path = require('path');
const { Expo } = require('expo-server-sdk');

dotenv.config();

const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: '*' } });
const expo = new Expo();

app.use(cors());
app.use(express.json());

// ─── DB ──────────────────────────────────────────────
const DB_FILE = path.join(__dirname, 'db.json');
const defaultDB = { users: [], sos: [], chatMessages: [] };
if (!fs.existsSync(DB_FILE)) fs.writeFileSync(DB_FILE, JSON.stringify(defaultDB, null, 2));

const readDB = () => {
  const data = JSON.parse(fs.readFileSync(DB_FILE));
  if (!data.sos) data.sos = [];
  if (!data.chatMessages) data.chatMessages = [];
  return data;
};
const writeDB = (data) => fs.writeFileSync(DB_FILE, JSON.stringify(data, null, 2));

console.log('✅ Local DB ready');

// ─── AUTH MIDDLEWARE ──────────────────────────────────
const auth = (req, res, next) => {
  const token = req.header('Authorization')?.replace('Bearer ', '');
  if (!token) return res.status(401).json({ message: 'No token' });
  try {
    req.user = require('jsonwebtoken').verify(token, process.env.JWT_SECRET);
    next();
  } catch {
    res.status(401).json({ message: 'Token invalid' });
  }
};

// ─── ONLINE USERS TRACKING ───────────────────────────
const onlineUsers = new Map(); // socketId -> { userId, userName }

// ─── SOCKET.IO ───────────────────────────────────────
io.on('connection', (socket) => {
  console.log('Socket connected:', socket.id);

  // User joins
  socket.on('join', ({ userId, userName }) => {
    onlineUsers.set(socket.id, { userId, userName });
    socket.join('community_live');

    // Send last 50 messages to the new user
    const db = readDB();
    const recent = (db.chatMessages || []).slice(-50);
    socket.emit('message_history', recent);

    // Broadcast updated online count
    io.to('community_live').emit('online_count', onlineUsers.size);
    console.log(`${userName} joined. Online: ${onlineUsers.size}`);
  });

  // Send message
  socket.on('send_message', ({ userId, userName, message }) => {
    if (!message || !message.trim()) return;

    const msg = {
      _id: Date.now().toString(),
      userId,
      userName,
      message: message.trim(),
      timestamp: new Date().toISOString(),
    };

    // Persist to DB
    const db = readDB();
    db.chatMessages.push(msg);
    // Keep only last 500 messages
    if (db.chatMessages.length > 500) db.chatMessages = db.chatMessages.slice(-500);
    writeDB(db);

    // Broadcast to all in room
    io.to('community_live').emit('receive_message', msg);
  });

  // Typing indicator
  socket.on('typing', ({ userId, userName }) => {
    socket.to('community_live').emit('typing', { userId, userName });
  });

  socket.on('stop_typing', ({ userId }) => {
    socket.to('community_live').emit('stop_typing', { userId });
  });

  // Delete message
  socket.on('delete_message', ({ messageId, userId }) => {
    const db = readDB();
    const idx = db.chatMessages.findIndex(m => m._id === messageId && m.userId === userId);
    if (idx === -1) return; // not found or not owner
    db.chatMessages.splice(idx, 1);
    writeDB(db);
    io.to('community_live').emit('message_deleted', { messageId });
  });

  // Disconnect
  socket.on('disconnect', () => {
    const user = onlineUsers.get(socket.id);
    onlineUsers.delete(socket.id);
    io.to('community_live').emit('online_count', onlineUsers.size);
    if (user) console.log(`${user.userName} disconnected. Online: ${onlineUsers.size}`);
  });
});

// ─── ONLINE COUNT (REST endpoint for HomeScreen) ─────
app.get('/users/online-count', auth, (req, res) => {
  res.json({ count: onlineUsers.size });
});

// ─── AUTH ─────────────────────────────────────────────
app.post('/auth/register', async (req, res) => {
  try {
    const { name, email, password } = req.body;
    if (!name || !email || !password)
      return res.status(400).json({ message: 'All fields required' });
    const db = readDB();
    if (db.users.find(u => u.email === email))
      return res.status(400).json({ message: 'User already exists' });
    const hashed = await require('bcryptjs').hash(password, 10);
    const user = {
      id: Date.now().toString(), name, email,
      password: hashed, phone: '', bio: '',
      contacts: [], sosSentCount: 0, helpedCount: 0,
    };
    db.users.push(user);
    writeDB(db);
    const token = require('jsonwebtoken').sign({ userId: user.id }, process.env.JWT_SECRET, { expiresIn: '7d' });
    const { password: _, ...safe } = user;
    res.json({ token, user: safe });
  } catch (e) {
    res.status(500).json({ message: 'Server error' });
  }
});

app.post('/auth/login', async (req, res) => {
  try {
    const { email, password } = req.body;
    const db = readDB();
    const user = db.users.find(u => u.email === email);
    if (!user) return res.status(400).json({ message: 'Invalid credentials' });
    const ok = await require('bcryptjs').compare(password, user.password);
    if (!ok) return res.status(400).json({ message: 'Invalid credentials' });
    const token = require('jsonwebtoken').sign({ userId: user.id }, process.env.JWT_SECRET, { expiresIn: '7d' });
    const { password: _, ...safe } = user;
    res.json({ token, user: safe });
  } catch (e) {
    res.status(500).json({ message: 'Server error' });
  }
});

app.get('/auth/me', auth, (req, res) => {
  const db = readDB();
  const user = db.users.find(u => u.id === req.user.userId);
  if (!user) return res.status(401).json({ message: 'Session expired. Please login again.' });
  const { password, ...safe } = user;
  res.json(safe);
});

app.put('/auth/profile', auth, (req, res) => {
  try {
    const { name, phone, bio } = req.body;
    const db = readDB();
    const idx = db.users.findIndex(u => u.id === req.user.userId);
    if (idx === -1) return res.status(401).json({ message: 'Session expired. Please login again.' });
    if (name) db.users[idx].name = name;
    if (phone !== undefined) db.users[idx].phone = phone;
    if (bio !== undefined) db.users[idx].bio = bio;
    writeDB(db);
    const { password, ...safe } = db.users[idx];
    res.json({ user: safe });
  } catch (e) {
    res.status(500).json({ message: 'Server error' });
  }
});

// ─── USER STATS ───────────────────────────────────────
app.get('/user/stats', auth, (req, res) => {
  const db = readDB();
  const user = db.users.find(u => u.id === req.user.userId);
  if (!user) return res.status(401).json({ message: 'Session expired. Please login again.' });
  res.json({
    sosSentCount: user.sosSentCount || 0,
    helpedCount: user.helpedCount || 0,
    contactsCount: (user.contacts || []).length,
  });
});

// ─── CONTACTS ─────────────────────────────────────────
app.get('/contacts', auth, (req, res) => {
  const db = readDB();
  const user = db.users.find(u => u.id === req.user.userId);
  res.json({ contacts: user?.contacts || [] });
});

app.post('/contacts', auth, (req, res) => {
  try {
    const { name, phone } = req.body;
    if (!name || !phone) return res.status(400).json({ message: 'Name and phone are required' });
    const db = readDB();
    const idx = db.users.findIndex(u => u.id === req.user.userId);
    if (idx === -1) return res.status(401).json({ message: 'Session expired. Please login again.' });
    if (!db.users[idx].contacts) db.users[idx].contacts = [];
    const contact = { id: Date.now().toString(), name: name.trim(), phone: phone.trim() };
    db.users[idx].contacts.push(contact);
    writeDB(db);
    res.json({ contact });
  } catch (e) {
    res.status(500).json({ message: 'Server error' });
  }
});

app.delete('/contacts/:id', auth, (req, res) => {
  try {
    const db = readDB();
    const idx = db.users.findIndex(u => u.id === req.user.userId);
    if (idx === -1) return res.status(401).json({ message: 'Session expired. Please login again.' });
    db.users[idx].contacts = (db.users[idx].contacts || []).filter(c => c.id !== req.params.id);
    writeDB(db);
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ message: 'Server error' });
  }
});

// ─── PUSH NOTIFICATIONS ───────────────────────────────
app.post('/notifications/register', auth, (req, res) => {
  try {
    const { pushToken } = req.body;
    if (!pushToken) return res.status(400).json({ message: 'Push token required' });
    const db = readDB();
    const idx = db.users.findIndex(u => u.id === req.user.userId);
    if (idx === -1) return res.status(401).json({ message: 'Session expired. Please login again.' });
    db.users[idx].pushToken = pushToken;
    writeDB(db);
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ message: 'Server error' });
  }
});

async function sendPushToAll(title, body, data = {}, excludeUserId = null) {
  try {
    const db = readDB();
    const messages = [];
    for (const user of db.users) {
      if (!user.pushToken) continue;
      if (excludeUserId && user.id === excludeUserId) continue;
      if (!Expo.isExpoPushToken(user.pushToken)) continue;
      messages.push({
        to: user.pushToken,
        sound: 'default',
        title,
        body,
        data,
        priority: 'high',
        channelId: 'sos-alerts',
      });
    }
    if (messages.length === 0) return;
    const chunks = expo.chunkPushNotifications(messages);
    for (const chunk of chunks) {
      try { await expo.sendPushNotificationsAsync(chunk); } catch (e) {}
    }
    console.log(`✅ Push sent to ${messages.length} devices`);
  } catch (e) {
    console.error('sendPushToAll error:', e);
  }
}

// ─── SOS ──────────────────────────────────────────────
app.post('/sos/trigger', auth, async (req, res) => {
  try {
    const { latitude, longitude, emergencyType } = req.body;
    const db = readDB();
    const sos = {
      id: Date.now().toString(),
      userId: req.user.userId,
      latitude, longitude,
      emergencyType: emergencyType || 'General',
      status: 'active',
      createdAt: new Date().toISOString(),
    };
    db.sos.push(sos);
    const idx = db.users.findIndex(u => u.id === req.user.userId);
    const userName = idx !== -1 ? db.users[idx].name : 'Someone';
    if (idx !== -1) db.users[idx].sosSentCount = (db.users[idx].sosSentCount || 0) + 1;
    writeDB(db);
    await sendPushToAll(
      '🚨 SOS Alert',
      `${userName} needs help! (${emergencyType || 'General'})`,
      { sosId: sos.id, latitude, longitude, emergencyType },
      req.user.userId
    );
    res.json({ success: true, sos });
  } catch (e) {
    res.status(500).json({ message: 'Server error' });
  }
});

app.post('/sos/cancel', auth, (req, res) => {
  try {
    const db = readDB();
    const idx = db.sos.findIndex(s => s.userId === req.user.userId && s.status === 'active');
    if (idx !== -1) db.sos[idx].status = 'cancelled';
    writeDB(db);
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ message: 'Server error' });
  }
});

app.get('/sos/nearby', auth, (req, res) => {
  const db = readDB();
  const alerts = db.sos
    .filter(s => s.status === 'active')
    .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
    .slice(0, 20)
    .map(s => {
      const user = db.users.find(u => u.id === s.userId);
      return { ...s, userName: user?.name || 'Unknown' };
    });
  res.json({ alerts });
});

// ─── AI CHAT ──────────────────────────────────────────
app.post('/ai/chat', auth, async (req, res) => {
  try {
    const { message, history = [] } = req.body;
    if (!message) return res.status(400).json({ message: 'Message required' });

    if (process.env.OPENAI_API_KEY && !process.env.OPENAI_API_KEY.includes('your-')) {
      const { OpenAI } = require('openai');
      const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
      const msgs = [
        { role: 'system', content: 'You are Wewa AI, an emergency safety assistant. Help users with emergency situations, safety tips, and guidance. Be concise, calm, and practical.' },
        ...history.slice(-6).map(h => ({ role: h.sender === 'user' ? 'user' : 'assistant', content: h.text })),
        { role: 'user', content: message },
      ];
      const completion = await openai.chat.completions.create({ model: 'gpt-3.5-turbo', messages: msgs, max_tokens: 300 });
      return res.json({ reply: completion.choices[0].message.content });
    }

    const lower = message.toLowerCase();
    let reply = 'I am here to help. Please describe your emergency.';
    if (lower.includes('car') || lower.includes('breakdown')) reply = 'Stay calm. Turn on hazard lights and move away from traffic. Press SOS to alert nearby helpers.';
    else if (lower.includes('medical') || lower.includes('hurt') || lower.includes('injured')) reply = 'Call 123 immediately. Keep the person still. Press SOS to alert nearby helpers.';
    else if (lower.includes('lost')) reply = 'Stay where you are. Use Share Location and press SOS to alert helpers.';
    else if (lower.includes('fuel') || lower.includes('gas') || lower.includes('petrol')) reply = 'Move to the roadside safely. Press SOS and select Car Breakdown — helpers can bring fuel.';
    else if (lower.includes('fire')) reply = 'Get everyone out immediately. Call fire services. Press SOS to alert your contacts.';
    else if (lower.includes('danger') || lower.includes('unsafe')) reply = 'Move to a safe public location. Press SOS immediately.';
    else if (lower.includes('tip') || lower.includes('safe')) reply = 'Safety tips:\n1. Share your location with trusted contacts\n2. Keep emergency numbers saved\n3. Stay calm\n4. Use Wewa SOS for any emergency';
    else if (lower.includes('hello') || lower.includes('hi')) reply = 'Hello! I am Wewa AI. How can I help you today?';
    res.json({ reply });
  } catch (e) {
    res.status(500).json({ reply: 'I am having trouble responding. Please press SOS for immediate help.' });
  }
});

const PORT = process.env.PORT || 5000;
server.listen(PORT, () => console.log(`🚀 Server running on port ${PORT}`));
