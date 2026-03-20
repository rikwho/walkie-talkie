const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const cors = require('cors');

const app = express();
app.use(cors());
app.use(express.json());

const server = http.createServer(app);
const io = new Server(server, { cors: { origin: '*' } });

// In-memory storage (use a database like MongoDB for production)
const users = {};        // username -> { socketId, friends, blocked, muted, pendingRequests }
const socketToUser = {}; // socketId -> username

// Helper: get user by socket
function getUserBySocket(socketId) {
  const username = socketToUser[socketId];
  return username ? users[username] : null;
}

io.on('connection', (socket) => {
  console.log('Socket connected:', socket.id);

  // ─── REGISTER USERNAME ───────────────────────────────────────────
  socket.on('register', (username, callback) => {
    username = username.trim().toLowerCase();

    if (!username || username.length < 3) {
      return callback({ success: false, error: 'Username must be at least 3 characters.' });
    }
    if (username.length > 20) {
      return callback({ success: false, error: 'Username too long (max 20 chars).' });
    }
    if (!/^[a-z0-9_]+$/.test(username)) {
      return callback({ success: false, error: 'Only letters, numbers, underscores allowed.' });
    }

    // If username exists and is already connected, reject
    if (users[username] && users[username].socketId) {
      const existingSocket = io.sockets.sockets.get(users[username].socketId);
      if (existingSocket) {
        return callback({ success: false, error: 'Username already taken.' });
      }
    }

    // Register or re-connect
    if (!users[username]) {
      users[username] = {
        socketId: socket.id,
        friends: [],
        blocked: [],
        muted: [],
        pendingRequests: [], // incoming requests
        sentRequests: []     // outgoing requests
      };
    } else {
      users[username].socketId = socket.id;
    }

    socketToUser[socket.id] = username;
    console.log(`Registered: ${username}`);

    // Notify friends that this user came online
    users[username].friends.forEach(friendName => {
      if (users[friendName] && users[friendName].socketId) {
        io.to(users[friendName].socketId).emit('friend-online', username);
      }
    });

    callback({
      success: true,
      username,
      friends: users[username].friends.map(f => ({
        username: f,
        online: !!(users[f] && users[f].socketId)
      })),
      pendingRequests: users[username].pendingRequests,
      blocked: users[username].blocked,
      muted: users[username].muted
    });
  });

  // ─── SEND FRIEND REQUEST ─────────────────────────────────────────
  socket.on('send-friend-request', (targetUsername, callback) => {
    const senderName = socketToUser[socket.id];
    if (!senderName) return callback({ success: false, error: 'Not registered.' });

    targetUsername = targetUsername.trim().toLowerCase();

    if (targetUsername === senderName) {
      return callback({ success: false, error: "You can't add yourself." });
    }
    if (!users[targetUsername]) {
      return callback({ success: false, error: 'User not found.' });
    }
    if (users[senderName].friends.includes(targetUsername)) {
      return callback({ success: false, error: 'Already friends.' });
    }
    if (users[senderName].sentRequests.includes(targetUsername)) {
      return callback({ success: false, error: 'Request already sent.' });
    }
    if (users[targetUsername].blocked.includes(senderName)) {
      return callback({ success: false, error: 'User not found.' });
    }

    // Add to pending/sent lists
    users[targetUsername].pendingRequests.push(senderName);
    users[senderName].sentRequests.push(targetUsername);

    // Notify target if online
    if (users[targetUsername].socketId) {
      io.to(users[targetUsername].socketId).emit('friend-request', senderName);
    }

    callback({ success: true });
  });

  // ─── ACCEPT FRIEND REQUEST ───────────────────────────────────────
  socket.on('accept-friend-request', (fromUsername, callback) => {
    const myName = socketToUser[socket.id];
    if (!myName) return callback({ success: false, error: 'Not registered.' });

    fromUsername = fromUsername.trim().toLowerCase();

    if (!users[myName].pendingRequests.includes(fromUsername)) {
      return callback({ success: false, error: 'No request from this user.' });
    }

    // Add each other as friends
    users[myName].friends.push(fromUsername);
    users[fromUsername].friends.push(myName);

    // Clean up request lists
    users[myName].pendingRequests = users[myName].pendingRequests.filter(u => u !== fromUsername);
    users[fromUsername].sentRequests = users[fromUsername].sentRequests.filter(u => u !== myName);

    // Notify the requester
    if (users[fromUsername].socketId) {
      io.to(users[fromUsername].socketId).emit('friend-accepted', myName);
    }

    callback({
      success: true,
      friend: {
        username: fromUsername,
        online: !!(users[fromUsername] && users[fromUsername].socketId)
      }
    });
  });

  // ─── DECLINE FRIEND REQUEST ──────────────────────────────────────
  socket.on('decline-friend-request', (fromUsername, callback) => {
    const myName = socketToUser[socket.id];
    if (!myName) return callback({ success: false });

    fromUsername = fromUsername.trim().toLowerCase();
    users[myName].pendingRequests = users[myName].pendingRequests.filter(u => u !== fromUsername);
    if (users[fromUsername]) {
      users[fromUsername].sentRequests = users[fromUsername].sentRequests.filter(u => u !== myName);
    }

    callback({ success: true });
  });

  // ─── SEND VOICE MESSAGE TO FRIEND ───────────────────────────────
  socket.on('voice-message', ({ toUsername, chunk }) => {
    const senderName = socketToUser[socket.id];
    if (!senderName) return;

    toUsername = toUsername.trim().toLowerCase();

    // Security checks
    if (!users[senderName].friends.includes(toUsername)) return;
    if (!users[toUsername]) return;
    if (users[toUsername].blocked.includes(senderName)) return;

    if (users[toUsername].socketId) {
      io.to(users[toUsername].socketId).emit('voice-message', {
        from: senderName,
        chunk
      });
    }
  });

  // ─── PTT STATUS ──────────────────────────────────────────────────
  socket.on('ptt-start', (toUsername) => {
    const senderName = socketToUser[socket.id];
    if (!senderName || !users[toUsername]) return;
    if (!users[senderName].friends.includes(toUsername)) return;

    if (users[toUsername].socketId) {
      io.to(users[toUsername].socketId).emit('friend-talking', senderName);
    }
  });

  socket.on('ptt-stop', (toUsername) => {
    const senderName = socketToUser[socket.id];
    if (!senderName || !users[toUsername]) return;

    if (users[toUsername] && users[toUsername].socketId) {
      io.to(users[toUsername].socketId).emit('friend-stopped', senderName);
    }
  });

  // ─── MUTE / UNMUTE ───────────────────────────────────────────────
  socket.on('mute-user', (targetUsername, callback) => {
    const myName = socketToUser[socket.id];
    if (!myName) return;

    if (!users[myName].muted.includes(targetUsername)) {
      users[myName].muted.push(targetUsername);
    }
    callback({ success: true, muted: users[myName].muted });
  });

  socket.on('unmute-user', (targetUsername, callback) => {
    const myName = socketToUser[socket.id];
    if (!myName) return;

    users[myName].muted = users[myName].muted.filter(u => u !== targetUsername);
    callback({ success: true, muted: users[myName].muted });
  });

  // ─── BLOCK / UNBLOCK ─────────────────────────────────────────────
  socket.on('block-user', (targetUsername, callback) => {
    const myName = socketToUser[socket.id];
    if (!myName) return;

    if (!users[myName].blocked.includes(targetUsername)) {
      users[myName].blocked.push(targetUsername);
    }
    // Also remove from friends
    users[myName].friends = users[myName].friends.filter(u => u !== targetUsername);
    if (users[targetUsername]) {
      users[targetUsername].friends = users[targetUsername].friends.filter(u => u !== myName);
    }

    callback({ success: true, blocked: users[myName].blocked });
  });

  socket.on('unblock-user', (targetUsername, callback) => {
    const myName = socketToUser[socket.id];
    if (!myName) return;

    users[myName].blocked = users[myName].blocked.filter(u => u !== targetUsername);
    callback({ success: true, blocked: users[myName].blocked });
  });

  // ─── REMOVE FRIEND ───────────────────────────────────────────────
  socket.on('remove-friend', (targetUsername, callback) => {
    const myName = socketToUser[socket.id];
    if (!myName) return;

    users[myName].friends = users[myName].friends.filter(u => u !== targetUsername);
    if (users[targetUsername]) {
      users[targetUsername].friends = users[targetUsername].friends.filter(u => u !== myName);
      if (users[targetUsername].socketId) {
        io.to(users[targetUsername].socketId).emit('friend-removed', myName);
      }
    }
    callback({ success: true });
  });

  // ─── DISCONNECT ──────────────────────────────────────────────────
  socket.on('disconnect', () => {
    const username = socketToUser[socket.id];
    if (username && users[username]) {
      users[username].socketId = null;

      // Notify friends this user went offline
      users[username].friends.forEach(friendName => {
        if (users[friendName] && users[friendName].socketId) {
          io.to(users[friendName].socketId).emit('friend-offline', username);
        }
      });
    }
    delete socketToUser[socket.id];
    console.log('Disconnected:', socket.id);
  });
});

server.listen(3000, () => console.log('🚀 Server running on http://localhost:3000'));
