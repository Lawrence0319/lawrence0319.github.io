/*
 * hostengine.js — authoritative game logic for the host browser (serverless mode).
 *
 * Ported from server.py. In the serverless setup the host player runs this in
 * their browser; all other players connect to the host over WebRTC (PeerJS)
 * and the host relays/validates everything.
 *
 * Pure JS, no DOM, no dependencies. Loaded as a normal <script> before the
 * game module. Global: HostEngine.
 */
(function (global) {
  "use strict";

  var MAX_HP = 100;
  var DAMAGE = 25;
  var RESPAWN_DELAY = 2.5;
  var SPAWN_INVULN = 2.0;
  var TARGET_COUNT = 6;
  var ARENA = 28;
  var STATE_RATE = 30;
  var SHOT_RATE = 15;

  function nowSec() { return Date.now() / 1000; }

  function HostEngine(opts) {
    this.opts = opts; // { sendTo(pid, msg) } — delivers to a player (peer conn or local)
    this.mode = "target";
    this.players = new Map();  // pid -> {name, color, pos, rot, moving}
    this.scores = new Map();
    this.hp = new Map();
    this.invuln = new Map();   // pid -> time when spawn protection ends
    this.targets = new Map();  // tid -> {pos, v, lastHit}
    this.lastHitT = new Map(); // shooter -> Map(target -> time)
    this.lastState = new Map();
    this.lastShot = new Map();
    this.pidSeq = 0;
    this.spawnI = 0;
    for (var i = 0; i < TARGET_COUNT; i++) this.targets.set(i, this.newTarget());
    var self = this;
    this._timer = setInterval(function () { self.tick(); }, 400);
  }

  HostEngine.prototype.rand = function (a, b) { return a + Math.random() * (b - a); };

  HostEngine.prototype.newTarget = function () {
    return {
      pos: [this.rand(-26, 26), this.rand(2, 4.5), this.rand(-26, 26)],
      v: [this.rand(-1.2, 1.2), this.rand(-0.3, 0.3), this.rand(-1.2, 1.2)],
      lastHit: 0,
    };
  };

  HostEngine.prototype.spawnPoint = function () {
    var angle = this.spawnI * 2.39996;
    var radius = 4.0 + (this.spawnI % 4) * 2.5;
    this.spawnI++;
    return [radius * Math.cos(angle), 0, radius * Math.sin(angle)];
  };

  HostEngine.prototype.addPlayer = function (name, color, pos, rot) {
    var pid = "p" + (++this.pidSeq);
    this.players.set(pid, {
      name: name || "Player",
      color: color || "#4fc3f7",
      pos: Array.isArray(pos) && pos.length === 3 ? [Math.max(+pos[0], -48), Math.max(+pos[1], 0), Math.max(+pos[2], -48)] : this.spawnPoint(),
      rot: Array.isArray(rot) && rot.length === 2 ? [+rot[0], +rot[1]] : [0, 0],
      moving: false,
    });
    this.scores.set(pid, 0);
    this.hp.set(pid, MAX_HP);
    return pid;
  };

  HostEngine.prototype.removePlayer = function (pid) {
    this.players.delete(pid);
    this.scores.delete(pid);
    this.hp.delete(pid);
    this.invuln.delete(pid);
    this.lastState.delete(pid);
    this.lastShot.delete(pid);
    this.lastHitT.delete(pid);
  };

  HostEngine.prototype.snapshot = function (excludeId) {
    var out = {};
    var self = this;
    this.players.forEach(function (p, pid) {
      if (pid === excludeId) return;
      out[pid] = { name: p.name, color: p.color, pos: p.pos, rot: p.rot };
    });
    return out;
  };

  HostEngine.prototype.scoresList = function () {
    var arr = [];
    var self = this;
    this.players.forEach(function (p, pid) {
      arr.push({ id: pid, name: p.name, score: self.scores.get(pid) || 0 });
    });
    return arr;
  };

  HostEngine.prototype.targetsList = function () {
    var arr = [];
    this.targets.forEach(function (t, tid) { arr.push({ id: tid, pos: t.pos }); });
    return arr;
  };

  HostEngine.prototype.send = function (pid, msg) { this.opts.sendTo(pid, msg); };

  // msg goes to every player except `exclude` (undefined = everyone)
  HostEngine.prototype.broadcast = function (msg, exclude) {
    var self = this;
    this.players.forEach(function (_p, pid) {
      if (pid === exclude) return;
      self.opts.sendTo(pid, msg);
    });
  };

  HostEngine.prototype.setMode = function (mode) {
    if (mode !== "target" && mode !== "duel") return;
    if (mode === this.mode) return;
    this.mode = mode;
    var self = this;
    this.hp.forEach(function (_h, pid) { self.hp.set(pid, MAX_HP); });
    this.scores.forEach(function (_s, pid) { self.scores.set(pid, 0); });
    this.broadcast({ type: "mode", mode: mode, label: mode === "target" ? "Target range" : "Duel (PvP)" });
    this.broadcast({ type: "scores", scores: this.scoresList() });
  };

  HostEngine.prototype.onPlayerHit = function (shooterId, targetId) {
    var now = nowSec();
    var sh = this.players.get(shooterId);
    var tg = this.players.get(targetId);
    if (!sh || !tg) return;
    if (this.mode !== "duel") return;
    if (now < (this.invuln.get(targetId) || 0)) return; // spawn protection
    var hm = this.lastHitT.get(shooterId) || new Map();
    var last = hm.get(targetId) || 0;
    if (now - last < 0.4) return;
    hm.set(targetId, now);
    this.lastHitT.set(shooterId, hm);

    var dx = sh.pos[0] - tg.pos[0], dz = sh.pos[2] - tg.pos[2];
    if (dx * dx + dz * dz > 11000) return;

    var cur = this.hp.get(targetId) != null ? this.hp.get(targetId) : MAX_HP;
    if (cur <= 0) return;
    this.hp.set(targetId, cur - DAMAGE);
    if (this.hp.get(targetId) <= 0) {
      this.hp.set(targetId, 0);
      this.eliminate(targetId, shooterId);
    } else {
      this.broadcast({ type: "damage", id: targetId, hp: this.hp.get(targetId), by: shooterId, name: sh.name });
    }
  };

  HostEngine.prototype.eliminate = function (victimId, killerId) {
    var victim = this.players.get(victimId);
    if (!victim) return;
    var killer = this.players.get(killerId);
    this.scores.set(killerId, (this.scores.get(killerId) || 0) + 1);
    this.broadcast({
      type: "kill",
      victim: victimId,
      victim_name: victim.name,
      killer: killerId,
      killer_name: killer ? killer.name : "?",
    });
    this.broadcast({ type: "scores", scores: this.scoresList() });
    var self = this;
    setTimeout(function () { self.delayedRespawn(victimId); }, RESPAWN_DELAY * 1000);
  };

  HostEngine.prototype.delayedRespawn = function (pid) {
    if (!this.players.has(pid)) return;
    this.hp.set(pid, MAX_HP);
    this.invuln.set(pid, nowSec() + SPAWN_INVULN);
    var pos = this.spawnPoint();
    this.players.get(pid).pos = pos;
    this.broadcast({ type: "respawn", id: pid, pos: pos, hp: MAX_HP });
  };

  HostEngine.prototype.onTargetHit = function (shooterId, tid) {
    var t = this.targets.get(tid);
    var sh = this.players.get(shooterId);
    if (!t || !sh) return;
    var now = nowSec();
    if (now - t.lastHit < 0.25) return;
    var dx = sh.pos[0] - t.pos[0], dz = sh.pos[2] - t.pos[2];
    if (dx * dx + dz * dz > 9000) return;
    t.lastHit = now;
    this.scores.set(shooterId, (this.scores.get(shooterId) || 0) + 1);
    t.pos = this.newTarget().pos;
    this.broadcast({ type: "target_hit", tid: tid, by: shooterId });
    this.broadcast({ type: "targets", targets: this.targetsList() });
    this.broadcast({ type: "scores", scores: this.scoresList() });
  };

  HostEngine.prototype.tick = function () {
    if (this.mode !== "target") return;
    var self = this;
    this.targets.forEach(function (t) {
      var p = t.pos, v = t.v;
      p[0] += v[0] * 0.4;
      p[1] += v[1] * 0.4;
      p[2] += v[2] * 0.4;
      for (var i = 0; i <= 2; i += 2) {
        if (Math.abs(p[i]) > ARENA) { v[i] = -v[i]; p[i] = Math.max(-ARENA, Math.min(ARENA, p[i])); }
      }
      p[1] = Math.max(1.6, Math.min(5.0, p[1]));
    });
    this.broadcast({ type: "targets", targets: this.targetsList() });
  };

  // Entry point for all messages coming FROM a specific player.
  HostEngine.prototype.dispatch = function (fromPid, msg) {
    if (!msg || typeof msg !== "object") return;
    var now = nowSec();
    switch (msg.type) {
      case "state": {
        var p = this.players.get(fromPid);
        if (!p) return;
        var last = this.lastState.get(fromPid) || 0;
        if (now - last < 1 / STATE_RATE) return;
        this.lastState.set(fromPid, now);
        var pos = msg.pos, rot = msg.rot;
        if (Array.isArray(pos) && pos.length === 3) {
          p.pos = [Math.max(+pos[0], -48), Math.max(+pos[1], 0), Math.max(+pos[2], -48)];
        }
        if (Array.isArray(rot) && rot.length === 2) p.rot = [+rot[0], +rot[1]];
        p.moving = !!msg.moving;
        this.broadcast({ type: "state", id: fromPid, pos: p.pos, rot: p.rot, moving: p.moving }, fromPid);
        break;
      }
      case "chat": {
        var text = String(msg.text || "").slice(0, 140).trim();
        if (!text) break;
        var sender = this.players.get(fromPid);
        this.broadcast({ type: "chat", id: fromPid, name: sender ? sender.name : "?", text: text });
        break;
      }
      case "set_mode":
        this.setMode(String(msg.mode || ""));
        break;
      case "hit":
        this.onPlayerHit(fromPid, String(msg.id || ""));
        break;
      case "target_hit":
        this.onTargetHit(fromPid, parseInt(msg.tid, 10));
        break;
      case "fire":
      case "shot": {
        var pl = this.players.get(fromPid);
        if (!pl) break;
        var ls = this.lastShot.get(fromPid) || 0;
        if (now - ls < 1 / SHOT_RATE) break;
        this.lastShot.set(fromPid, now);
        var d = msg.dir;
        if (Array.isArray(d) && d.length === 3) {
          this.broadcast({ type: "shot", id: fromPid, from: pl.pos, dir: [+d[0], +d[1], +d[2]] }, fromPid);
        }
        break;
      }
      case "list":
        this.send(fromPid, { type: "players", players: this.snapshot(fromPid) });
        break;
      case "ping":
        this.send(fromPid, { type: "pong" });
        break;
    }
  };

  HostEngine.prototype.destroy = function () { clearInterval(this._timer); };

  global.HostEngine = HostEngine;
})(typeof window !== "undefined" ? window : globalThis);
