const express = require('express');
const WebSocket = require('ws');
const cors = require('cors');
const { v4: uuidv4 } = require('uuid');
const http = require('http');
const path = require('path');

const app = express();
const server = http.createServer(app);
const wss = new WebSocket.Server({ server });

app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname)));

const PORT = process.env.PORT || 3000;

// ===== GAME SERVER MANAGEMENT =====
class GameServer {
  constructor(name, hostId, maxPlayers, difficulty) {
    this.id = uuidv4();
    this.name = name;
    this.hostId = hostId;
    this.maxPlayers = maxPlayers;
    this.difficulty = difficulty;
    this.players = [];
    this.createdAt = Date.now();
    this.expiresAt = Date.now() + 5 * 60 * 1000; // 5 minute expiry
    this.gameState = {
      wave: 1,
      zombies: [],
      isGameOver: false,
      startTime: null
    };
    this.isBot = hostId === 'bot';
  }

  addPlayer(player) {
    if (this.players.length < this.maxPlayers) {
      this.players.push(player);
      this.broadcastGameUpdate();
      return true;
    }
    return false;
  }

  removePlayer(playerId) {
    this.players = this.players.filter(p => p.id !== playerId);
    if (this.isBot && this.players.length === 0) {
      this.expiresAt = Date.now(); // Mark for deletion
    }
    this.broadcastGameUpdate();
  }

  broadcastGameUpdate() {
    const update = {
      type: 'server_state',
      server: {
        id: this.id,
        name: this.name,
        playerCount: this.players.length,
        maxPlayers: this.maxPlayers,
        difficulty: this.difficulty,
        players: this.players.map(p => ({
          id: p.id,
          name: p.name,
          position: p.position,
          rotation: p.rotation,
          health: p.health,
          kills: p.kills,
          weapon: p.weapon
        })),
        gameState: this.gameState
      }
    };
    
    this.players.forEach(player => {
      if (player.ws && player.ws.readyState === WebSocket.OPEN) {
        player.ws.send(JSON.stringify(update));
      }
    });
  }

  isExpired() {
    return Date.now() > this.expiresAt;
  }

  hasHost() {
    return this.players.some(p => p.id === this.hostId);
  }
}

// ===== PLAYER MANAGEMENT =====
class Player {
  constructor(id, name, ws) {
    this.id = id;
    this.name = name;
    this.ws = ws;
    this.position = { x: 0, y: 0, z: 0 };
    this.rotation = { x: 0, y: 0, z: 0 };
    this.health = 100;
    this.maxHealth = 100;
    this.kills = 0;
    this.weapon = 'pistol';
    this.ammo = 30;
    this.isAlive = true;
    this.joinedAt = Date.now();
  }

  updateState(data) {
    if (data.position) this.position = data.position;
    if (data.rotation) this.rotation = data.rotation;
    if (data.health !== undefined) this.health = Math.max(0, Math.min(this.maxHealth, data.health));
    if (data.kills !== undefined) this.kills = data.kills;
    if (data.weapon) this.weapon = data.weapon;
    if (data.ammo !== undefined) this.ammo = data.ammo;
    if (data.isAlive !== undefined) this.isAlive = data.isAlive;
  }
}

// ===== GAME SERVER STORAGE =====
const gameServers = new Map();
const playerToServer = new Map();
const playerConnections = new Map();

// ===== BOT SERVER CREATION =====
function createBotServer(difficulty = 'normal') {
  const botServer = new GameServer(`Bot Server - ${difficulty.toUpperCase()}`, 'bot', 4, difficulty);
  gameServers.set(botServer.id, botServer);
  
  // Add bot players
  for (let i = 0; i < 2; i++) {
    const botPlayer = new Player(`bot_${i}_${Date.now()}`, `Bot ${i + 1}`, null);
    botPlayer.health = 100;
    botPlayer.kills = Math.floor(Math.random() * 50) + 5;
    botServer.players.push(botPlayer);
  }
  
  console.log(`✓ Created bot server: ${botServer.name}`);
  return botServer;
}

// ===== INITIALIZE BOT SERVERS =====
function initializeBotServers() {
  createBotServer('normal');
  createBotServer('hard');
  createBotServer('nightmare');
}

// ===== API ENDPOINTS =====
app.get('/api/servers', (req, res) => {
  // Clean up expired servers
  for (const [id, server] of gameServers) {
    if (server.isExpired()) {
      gameServers.delete(id);
    }
  }

  const servers = Array.from(gameServers.values()).map(server => ({
    id: server.id,
    name: server.name,
    playerCount: server.players.length,
    maxPlayers: server.maxPlayers,
    difficulty: server.difficulty,
    isFull: server.players.length >= server.maxPlayers,
    isBot: server.isBot,
    players: server.players.map(p => ({
      id: p.id,
      name: p.name,
      kills: p.kills,
      health: p.health
    }))
  }));

  res.json(servers);
});

app.post('/api/servers', (req, res) => {
  const { name, maxPlayers, difficulty } = req.body;
  const hostId = uuidv4();
  
  if (!name || !maxPlayers || !difficulty) {
    return res.status(400).json({ error: 'Missing required fields' });
  }

  const newServer = new GameServer(name, hostId, maxPlayers, difficulty);
  gameServers.set(newServer.id, newServer);

  res.json({
    id: newServer.id,
    name: newServer.name,
    hostId: hostId,
    shareCode: newServer.id.substring(0, 8).toUpperCase()
  });
});

app.get('/api/servers/:id', (req, res) => {
  const server = gameServers.get(req.params.id);
  if (!server) {
    return res.status(404).json({ error: 'Server not found' });
  }

  res.json({
    id: server.id,
    name: server.name,
    playerCount: server.players.length,
    maxPlayers: server.maxPlayers,
    difficulty: server.difficulty,
    players: server.players.map(p => ({
      id: p.id,
      name: p.name,
      kills: p.kills,
      health: p.health
    }))
  });
});

// ===== WEBSOCKET CONNECTION =====
wss.on('connection', (ws) => {
  const playerId = uuidv4();
  console.log(`✓ Player connected: ${playerId}`);

  let player = null;
  let currentServer = null;

  ws.on('message', (data) => {
    try {
      const message = JSON.parse(data);
      handleMessage(message, ws, playerId);
    } catch (error) {
      console.error('Error parsing message:', error);
    }
  });

  ws.on('close', () => {
    if (currentServer) {
      currentServer.removePlayer(playerId);
      if (currentServer.isBot && currentServer.players.length === 0) {
        gameServers.delete(currentServer.id);
      }
    }
    playerConnections.delete(playerId);
    console.log(`✗ Player disconnected: ${playerId}`);
  });

  function handleMessage(message, ws, pid) {
    switch (message.type) {
      case 'join_server': {
        const server = gameServers.get(message.serverId);
        if (!server) {
          ws.send(JSON.stringify({ type: 'error', message: 'Server not found' }));
          return;
        }

        player = new Player(pid, message.playerName || `Player ${pid.substring(0, 8)}`, ws);
        if (server.addPlayer(player)) {
          currentServer = server;
          playerToServer.set(pid, server.id);
          playerConnections.set(pid, { player, server, ws });

          ws.send(JSON.stringify({
            type: 'join_success',
            playerId: pid,
            serverId: server.id,
            serverName: server.name,
            difficulty: server.difficulty,
            players: server.players.map(p => ({
              id: p.id,
              name: p.name,
              position: p.position,
              health: p.health,
              kills: p.kills
            }))
          }));

          server.broadcastGameUpdate();
        } else {
          ws.send(JSON.stringify({ type: 'error', message: 'Server is full' }));
        }
        break;
      }

      case 'player_update': {
        if (player && currentServer) {
          player.updateState(message.state);
          currentServer.broadcastGameUpdate();
        }
        break;
      }

      case 'player_shot': {
        if (player && currentServer) {
          player.kills += 1;
          currentServer.broadcastGameUpdate();
        }
        break;
      }

      case 'player_hit': {
        if (player && currentServer) {
          player.health -= message.damage || 10;
          if (player.health <= 0) {
            player.isAlive = false;
          }
          currentServer.broadcastGameUpdate();
        }
        break;
      }

      case 'wave_complete': {
        if (currentServer) {
          currentServer.gameState.wave += 1;
          currentServer.broadcastGameUpdate();
        }
        break;
      }

      case 'game_over': {
        if (currentServer) {
          currentServer.gameState.isGameOver = true;
          currentServer.broadcastGameUpdate();
        }
        break;
      }
    }
  }
});

// ===== CLEANUP TASK =====
setInterval(() => {
  for (const [id, server] of gameServers) {
    if (!server.isBot && server.isExpired()) {
      gameServers.delete(id);
      console.log(`🗑️ Cleaned up expired server: ${id}`);
    }
  }
}, 60000); // Every minute

// ===== START SERVER =====
server.listen(PORT, () => {
  console.log(`
╔════════════════════════════════════════╗
║   🧟 SURVIVOR-Z MULTIPLAYER SERVER 🧟  ║
╠════════════════════════════════════════╣
║ Server running on: ws://localhost:${PORT}  ║
║ HTTP API on: http://localhost:${PORT}     ║
║                                        ║
║ Endpoints:                             ║
║   GET  /api/servers          (list)    ║
║   POST /api/servers          (create)  ║
║   GET  /api/servers/:id      (info)    ║
╚════════════════════════════════════════╝
  `);
  
  initializeBotServers();
});
