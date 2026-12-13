const express = require('express');
const { Extension, RingGroup, Trunk, InboundRoute, OutboundRoute, CDR, User } = require('../models');
const bcrypt = require('bcryptjs');
const logger = require('../utils/logger');
const { safeResolve } = require('../utils/safe-path');

function createApiRouter(registrar, callHandler, trunkManager, transferHandler, holdHandler, parkHandler, voicemailHandler, ivrHandler, monitorHandler, timeConditionService, presenceHandler, queueHandler, appointmentHandler, dialerEngine, securityTracker) {
  const router = express.Router();

  // ============================================================
  // Extensions CRUD (same as v1)
  // ============================================================
  router.get('/extensions', async (req, res) => {
    try {
      const extensions = await Extension.find({}, '-password').sort('extension');

      // Build a map of extensions currently in active calls for fallback
      const activeCallMap = {};
      if (callHandler && callHandler.activeCalls) {
        for (const [id, call] of callHandler.activeCalls) {
          const holdState = callHandler.holdHandler ? callHandler.holdHandler.holdState.get(id) : null;
          const isHeld = holdState && holdState.held;
          const fromExt = call.fromExt || (call.cdr && call.cdr.from);
          const toExt = call.toExt || (call.cdr && call.cdr.to);
          if (fromExt) activeCallMap[fromExt] = { state: isHeld ? 'held' : 'confirmed', remoteParty: toExt, callId: id };
          if (toExt) activeCallMap[toExt] = { state: isHeld ? 'held' : 'confirmed', remoteParty: fromExt, callId: id };
        }
      }

      const result = extensions.map(ext => {
        // Get presence from handler first, then fallback to active calls map
        let presence = presenceHandler ? presenceHandler.getState(ext.extension) : { state: 'idle' };
        let pState = presence.state || 'idle';
        let pRemote = presence.remoteParty || null;

        // Fallback: if presence says idle but activeCalls shows this ext in a call
        if (pState === 'idle' && activeCallMap[ext.extension]) {
          pState = activeCallMap[ext.extension].state;
          pRemote = activeCallMap[ext.extension].remoteParty;
        }

        return {
          extension: ext.extension, name: ext.name, email: ext.email,
          enabled: ext.enabled, registered: ext.isRegistered(),
          allowExternalCalls: ext.allowExternalCalls || false,
          contacts: ext.getActiveContacts().map(c => ({ ip: c.ip, port: c.port, userAgent: c.userAgent, expires: c.expires, transport: c.transport, webrtc: !!c.webrtc })),
          presence: pState,
          presenceRemote: pRemote,
          presenceSince: presence.since || null,
          createdAt: ext.createdAt
        };
      });

      // Web access: which extensions are attached to a login account, and to whom.
      const linkedUsers = await User.find({ extension: { $ne: '' } }, 'username role extension name').lean();
      const byExt = {};
      for (const u of linkedUsers) if (u.extension) byExt[u.extension] = { username: u.username, role: u.role, userName: u.name || '' };
      for (const r of result) {
        const link = byExt[r.extension];
        r.webAccess = !!link;
        r.webUser = link || null;
      }
      res.json({ success: true, extensions: result });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
  });

  router.get('/extensions/:ext', async (req, res) => {
    try {
      const ext = await Extension.findOne({ extension: req.params.ext }, '-password');
      if (!ext) return res.status(404).json({ success: false, error: 'Not found' });
      res.json({ success: true, extension: ext });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
  });

  // Web-access status for one extension: is it attached to a login account?
  router.get('/extensions/:ext/web-access', async (req, res) => {
    try {
      const ext = await Extension.findOne({ extension: req.params.ext });
      if (!ext) return res.status(404).json({ success: false, error: 'Not found' });
      const user = await User.findOne({ extension: req.params.ext }, 'username role name enabled').lean();
      res.json({
        success: true,
        extension: ext.extension,
        attached: !!user,
        // A login created by this panel uses the extension number as the
        // username and is an agent. Anything else (an admin/supervisor whose
        // extension field points here, or a manually-made account) must be
        // detached from Settings -> Users first, not silently overwritten.
        managedHere: !!user && user.username === ext.extension && user.role === 'agent',
        user: user ? { username: user.username, role: user.role, name: user.name || '', enabled: user.enabled !== false } : null
      });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
  });

  // Enable web access, or reset the web login password. The web login has its
  // OWN password — independent of the SIP secret — so a database leak of the
  // (plaintext) SIP password does not also hand over the web-UI login. The
  // caller must supply a password (or ask the client to generate one); we do
  // not reuse the SIP password.
  router.post('/extensions/:ext/web-access', async (req, res) => {
    try {
      const ext = await Extension.findOne({ extension: req.params.ext });
      if (!ext) return res.status(404).json({ success: false, error: 'Extension not found' });

      const webPassword = (req.body && req.body.password ? String(req.body.password) : '').trim();
      if (webPassword.length < 8) {
        return res.status(400).json({ success: false, error: 'A web password of at least 8 characters is required' });
      }

      const existing = await User.findOne({ extension: req.params.ext });
      if (existing && !(existing.username === ext.extension && existing.role === 'agent')) {
        // Attached to a different / privileged account — refuse to touch it.
        return res.status(409).json({
          success: false, conflict: true,
          error: `Extension is already linked to user "${existing.username}" (${existing.role}). Detach it from Settings → Users first.`,
          user: { username: existing.username, role: existing.role }
        });
      }

      // Username = extension number; someone else must not already own it.
      const nameClash = await User.findOne({ username: ext.extension });
      if (nameClash && nameClash.extension !== ext.extension) {
        return res.status(409).json({ success: false, conflict: true, error: `A user named "${ext.extension}" already exists. Choose a different account or detach it in Settings → Users.` });
      }

      const hash = await bcrypt.hash(webPassword, 10);
      if (existing) {
        existing.password = hash;
        existing.name = ext.name;
        existing.enabled = true;
        existing.securityStamp = require('crypto').randomBytes(16).toString('hex');  // invalidate active sessions
        await existing.save();
        logger.info(`Web login password reset for extension ${ext.extension} (user ${existing.username})`);
        return res.json({ success: true, attached: true, reset: true, user: { username: existing.username, role: 'agent' } });
      }
      const user = await User.create({
        username: ext.extension, password: hash, role: 'agent',
        name: ext.name, extension: ext.extension, enabled: true
      });
      logger.info(`Web access enabled for extension ${ext.extension} (agent login "${user.username}")`);
      res.status(201).json({ success: true, attached: true, user: { username: user.username, role: 'agent', name: user.name } });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
  });

  // Disable web access: remove the agent login this panel created. Refuses to
  // delete a privileged or externally-managed account.
  router.delete('/extensions/:ext/web-access', async (req, res) => {
    try {
      const ext = await Extension.findOne({ extension: req.params.ext });
      if (!ext) return res.status(404).json({ success: false, error: 'Extension not found' });
      const user = await User.findOne({ extension: req.params.ext });
      if (!user) return res.json({ success: true, attached: false });
      if (!(user.username === ext.extension && user.role === 'agent')) {
        return res.status(409).json({
          success: false, conflict: true,
          error: `This extension is linked to "${user.username}" (${user.role}), which was not created here. Manage it in Settings → Users.`
        });
      }
      await User.deleteOne({ _id: user._id });
      logger.info(`Web access disabled for extension ${ext.extension} (removed agent login "${user.username}")`);
      res.json({ success: true, attached: false });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
  });

  router.post('/extensions', async (req, res) => {
    try {
      const { extension, name, password, email } = req.body;
      if (!extension || !name || !password) return res.status(400).json({ success: false, error: 'extension, name, password required' });
      if (await Extension.findOne({ extension })) return res.status(409).json({ success: false, error: 'Already exists' });
      await Extension.create({ extension, name, password, email });
      logger.info(`Extension ${extension} (${name}) created`);
      res.status(201).json({ success: true, extension: { extension, name, email } });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
  });

  router.put('/extensions/:ext', async (req, res) => {
    try {
      const updates = {};
      ['name', 'password', 'email', 'enabled', 'allowExternalCalls'].forEach(k => { if (req.body[k] !== undefined) updates[k] = req.body[k]; });
      updates.updatedAt = new Date();
      const ext = await Extension.findOneAndUpdate({ extension: req.params.ext }, updates, { new: true, select: '-password' });
      if (!ext) return res.status(404).json({ success: false, error: 'Not found' });

      // Keep only the display NAME in sync with a linked agent login. The web
      // password is independent of the SIP password and is never changed here —
      // reset it explicitly via POST /extensions/:ext/web-access.
      if (req.body.name !== undefined) {
        const agent = await User.findOne({ extension: req.params.ext, username: req.params.ext, role: 'agent' });
        if (agent && agent.name !== req.body.name) {
          agent.name = req.body.name;
          await agent.save();
        }
      }
      res.json({ success: true, extension: ext });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
  });

  router.delete('/extensions/:ext', async (req, res) => {
    try {
      const ext = await Extension.findOneAndDelete({ extension: req.params.ext });
      if (!ext) return res.status(404).json({ success: false, error: 'Not found' });
      res.json({ success: true, message: `Extension ${req.params.ext} deleted` });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
  });

  router.post('/extensions/bulk', async (req, res) => {
    try {
      const { extensions } = req.body;
      if (!Array.isArray(extensions)) return res.status(400).json({ success: false, error: 'extensions array required' });
      const results = [];
      for (const ext of extensions) {
        try {
          if (await Extension.findOne({ extension: ext.extension })) { results.push({ extension: ext.extension, status: 'exists' }); continue; }
          await Extension.create(ext);
          results.push({ extension: ext.extension, status: 'created' });
        } catch (err) { results.push({ extension: ext.extension, status: 'error', error: err.message }); }
      }
      res.json({ success: true, results });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
  });

  // Regenerate password for a single extension
  router.post('/extensions/:ext/regenerate-password', async (req, res) => {
    try {
      const ext = await Extension.findOne({ extension: req.params.ext });
      if (!ext) return res.status(404).json({ success: false, error: 'Not found' });
      const crypto = require('crypto');
      const newPassword = crypto.randomBytes(12).toString('base64url').substring(0, 16);
      ext.password = newPassword;
      ext.updatedAt = new Date();
      await ext.save();
      logger.info(`Extension ${ext.extension}: SIP password regenerated (web login unaffected)`);
      res.json({ success: true, extension: ext.extension, name: ext.name, password: newPassword });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
  });

  // Regenerate passwords for ALL extensions
  router.post('/extensions/regenerate-all', async (req, res) => {
    try {
      const crypto = require('crypto');
      const extensions = await Extension.find({}).sort('extension');
      const results = [];
      for (const ext of extensions) {
        const newPassword = crypto.randomBytes(12).toString('base64url').substring(0, 16);
        ext.password = newPassword;
        ext.updatedAt = new Date();
        await ext.save();
        results.push({ extension: ext.extension, name: ext.name, password: newPassword });
      }
      logger.info(`Regenerated passwords for ${results.length} extension(s)`);
      res.json({ success: true, extensions: results });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
  });

  // ============================================================
  // Ring Groups
  // ============================================================
  router.get('/ringgroups', async (req, res) => {
    try {
      const groups = await RingGroup.find({}).sort('number');
      res.json({ success: true, ringgroups: groups });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
  });

  router.post('/ringgroups', async (req, res) => {
    try {
      const { number, name, strategy, members, ringTime } = req.body;
      if (!number || !name || !members) return res.status(400).json({ success: false, error: 'number, name, members required' });
      if (await RingGroup.findOne({ number })) return res.status(409).json({ success: false, error: 'Ring group number exists' });
      const rg = await RingGroup.create({ number, name, strategy: strategy || 'ringall', members, ringTime: ringTime || 30 });
      logger.info(`Ring group ${number} (${name}) created: ${members.join(',')}`);
      res.status(201).json({ success: true, ringgroup: rg });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
  });

  router.put('/ringgroups/:number', async (req, res) => {
    try {
      const rg = await RingGroup.findOneAndUpdate({ number: req.params.number }, req.body, { new: true });
      if (!rg) return res.status(404).json({ success: false, error: 'Not found' });
      res.json({ success: true, ringgroup: rg });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
  });

  router.delete('/ringgroups/:number', async (req, res) => {
    try {
      const rg = await RingGroup.findOneAndDelete({ number: req.params.number });
      if (!rg) return res.status(404).json({ success: false, error: 'Not found' });
      res.json({ success: true, message: `Ring group ${req.params.number} deleted` });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
  });

  // ============================================================
  // Trunks
  // ============================================================
  router.get('/trunks', async (req, res) => {
    try {
      const trunks = await Trunk.find({}, '-password');
      res.json({ success: true, trunks });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
  });

  router.post('/trunks', async (req, res) => {
    try {
      const { name, provider, host, username, password, port, register, transport, trustedIps } = req.body;
      if (!name || !host || !username || !password) return res.status(400).json({ success: false, error: 'name, host, username, password required' });
      const ips = Array.isArray(trustedIps) ? trustedIps.map(s => String(s).trim()).filter(Boolean)
        : (typeof trustedIps === 'string' ? trustedIps.split(/[\s,]+/).map(s => s.trim()).filter(Boolean) : []);
      const trunk = await Trunk.create({ name, provider, host, username, password, port, register: register !== false, transport: transport || 'udp', trustedIps: ips });
      logger.info(`Trunk ${name} created: ${host}${ips.length ? ` (trusted IPs: ${ips.join(', ')})` : ''}`);

      // Register immediately
      if (trunkManager) await trunkManager.registerTrunk(trunk);

      res.status(201).json({ success: true, trunk: { name, provider, host, registered: trunk.registered } });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
  });

  // Update an existing trunk (used mainly to add provider source IPs/CIDRs to
  // trustedIps — e.g. Twilio's origination gateways, which don't match the
  // Termination FQDN's DNS). Re-registers and refreshes the trusted-IP map live.
  router.patch('/trunks/:id', async (req, res) => {
    try {
      const b = req.body || {};
      const upd = {};
      for (const f of ['name', 'provider', 'host', 'username', 'password', 'port', 'register', 'transport']) {
        if (b[f] !== undefined) upd[f] = b[f];
      }
      if (b.trustedIps !== undefined) {
        upd.trustedIps = Array.isArray(b.trustedIps) ? b.trustedIps.map(s => String(s).trim()).filter(Boolean)
          : String(b.trustedIps).split(/[\s,]+/).map(s => s.trim()).filter(Boolean);
      }
      const trunk = await Trunk.findByIdAndUpdate(req.params.id, upd, { new: true });
      if (!trunk) return res.status(404).json({ success: false, error: 'trunk not found' });
      if (trunkManager) {
        try { await trunkManager.registerTrunk(trunk); } catch (e) {}
        if (trunkManager._resolveTrustedIps) await trunkManager._resolveTrustedIps().catch(() => {});
      }
      logger.info(`Trunk ${trunk.name} updated${upd.trustedIps ? ` (trusted IPs: ${upd.trustedIps.join(', ') || 'none'})` : ''}`);
      res.json({ success: true, trunk: { _id: trunk._id, name: trunk.name, host: trunk.host, trustedIps: trunk.trustedIps || [] } });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
  });

  router.delete('/trunks/:id', async (req, res) => {
    try {
      const identifier = req.params.id;

      // Find the trunk first (by name or _id)
      let trunk = await Trunk.findOne({ name: identifier });
      if (!trunk && identifier.match(/^[0-9a-f]{24}$/i)) {
        trunk = await Trunk.findById(identifier);
      }
      if (!trunk) return res.status(404).json({ success: false, error: 'Trunk not found' });

      // Check if any inbound or outbound route uses this trunk
      const inboundUsing = await InboundRoute.find({ trunk: trunk.name });
      const outboundUsing = await OutboundRoute.find({ trunk: trunk.name });
      const routes = [];
      inboundUsing.forEach(r => routes.push(`Inbound: ${r.name}`));
      outboundUsing.forEach(r => routes.push(`Outbound: ${r.name}`));

      if (routes.length > 0) {
        return res.status(409).json({
          success: false,
          error: `Cannot delete trunk "${trunk.name}" — used by ${routes.length} route(s): ${routes.join(', ')}. Remove the route assignments first.`
        });
      }

      await Trunk.findByIdAndDelete(trunk._id);
      logger.info(`Trunk deleted: ${trunk.name}`);
      res.json({ success: true, message: `Trunk ${trunk.name} deleted` });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
  });

  // ============================================================
  // Inbound Routes
  // ============================================================
  router.get('/inbound-routes', async (req, res) => {
    try {
      const routes = await InboundRoute.find({});
      res.json({ success: true, routes });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
  });

  router.post('/inbound-routes', async (req, res) => {
    try {
      const { did, name, destination } = req.body;
      if (!name || !destination) return res.status(400).json({ success: false, error: 'name, destination required' });
      const route = await InboundRoute.create({ did: did || '', name, destination });
      logger.info(`Inbound route: DID=${did || 'catch-all'} -> ${destination.type}:${destination.target}`);
      res.status(201).json({ success: true, route });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
  });

  router.put('/inbound-routes/:id', async (req, res) => {
    try {
      const route = await InboundRoute.findByIdAndUpdate(req.params.id, req.body, { new: true });
      if (!route) return res.status(404).json({ success: false, error: 'Not found' });
      res.json({ success: true, route });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
  });

  router.delete('/inbound-routes/:id', async (req, res) => {
    try {
      await InboundRoute.findByIdAndDelete(req.params.id);
      res.json({ success: true, message: 'Route deleted' });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
  });

  // ============================================================
  // Outbound Routes
  // ============================================================
  router.get('/outbound-routes', async (req, res) => {
    try {
      const routes = await OutboundRoute.find({}).sort('priority');
      res.json({ success: true, routes });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
  });

  router.post('/outbound-routes', async (req, res) => {
    try {
      const { name, patterns, trunk, prepend, strip, callerIdNumber, priority, allowedExtensions, allowDialer } = req.body;
      if (!name || !patterns || !trunk) return res.status(400).json({ success: false, error: 'name, patterns, trunk required' });
      const route = await OutboundRoute.create({ name, patterns, trunk, prepend, strip, callerIdNumber, priority, allowedExtensions: allowedExtensions || [], allowDialer: allowDialer || false });
      logger.info(`Outbound route: ${name} patterns=${patterns.join(',')} -> trunk:${trunk} dialer=${allowDialer || false}`);
      res.status(201).json({ success: true, route });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
  });

  router.put('/outbound-routes/:id', async (req, res) => {
    try {
      const route = await OutboundRoute.findByIdAndUpdate(req.params.id, req.body, { new: true });
      if (!route) return res.status(404).json({ success: false, error: 'Not found' });
      res.json({ success: true, route });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
  });

  router.delete('/outbound-routes/:id', async (req, res) => {
    try {
      await OutboundRoute.findByIdAndDelete(req.params.id);
      res.json({ success: true, message: 'Route deleted' });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
  });

  // Outbound routes enabled for dialer campaigns
  router.get('/outbound-routes/dialer', async (req, res) => {
    try {
      const routes = await OutboundRoute.find({ enabled: true, allowDialer: true }).sort('priority');
      res.json({ success: true, routes });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
  });

  // ============================================================
  // IVR / Auto Attendant
  // ============================================================
  const { IVR } = require('../models');
  const multer = require('multer');
  const audioDir = process.env.MOH_DIR || '/opt/shadowpbx/audio';

  // Audio file upload (WAV only, max 10MB)
  const audioUpload = multer({
    storage: multer.diskStorage({
      destination: function(req, file, cb) {
        const fs = require('fs');
        if (!fs.existsSync(audioDir)) fs.mkdirSync(audioDir, { recursive: true });
        cb(null, audioDir);
      },
      filename: function(req, file, cb) {
        const safeName = file.originalname.replace(/[^a-zA-Z0-9._-]/g, '_');
        cb(null, Date.now() + '-' + safeName);
      }
    }),
    limits: { fileSize: 10 * 1024 * 1024 },
    fileFilter: function(req, file, cb) {
      if (file.mimetype === 'audio/wav' || file.mimetype === 'audio/x-wav' || file.mimetype === 'audio/wave' ||
          file.mimetype === 'audio/mpeg' || file.originalname.match(/\.(wav|mp3)$/i)) {
        cb(null, true);
      } else {
        cb(new Error('Only WAV and MP3 files are allowed'));
      }
    }
  });

  router.post('/audio/upload', audioUpload.single('file'), async (req, res) => {
    if (!req.file) return res.status(400).json({ success: false, error: 'No file uploaded' });
    const fs = require('fs');
    const path = require('path');
    const { execSync } = require('child_process');
    const uploadedPath = req.file.path;
    const baseName = path.basename(uploadedPath, path.extname(uploadedPath));
    const convertedPath = path.join(audioDir, baseName + '.wav');

    try {
      // Convert to 8kHz mono 16-bit PCM WAV (RTPEngine standard)
      // Use a temp file because ffmpeg can't read and write the same file
      const tmpPath = uploadedPath + '.tmp.wav';
      execSync(`ffmpeg -y -i "${uploadedPath}" -ar 8000 -ac 1 -sample_fmt s16 -acodec pcm_s16le "${tmpPath}" 2>/dev/null`);

      // Replace original with converted
      if (fs.existsSync(uploadedPath)) fs.unlinkSync(uploadedPath);
      fs.renameSync(tmpPath, convertedPath);

      const stat = fs.statSync(convertedPath);
      logger.info(`Audio uploaded + converted: ${req.file.originalname} -> ${convertedPath} (8kHz mono PCM, ${Math.round(stat.size / 1024)}KB)`);
      res.json({ success: true, path: convertedPath, filename: baseName + '.wav', originalName: req.file.originalname, size: stat.size });
    } catch (convErr) {
      // ffmpeg not available or conversion failed — keep original
      logger.warn(`Audio conversion failed (${convErr.message}), keeping original: ${uploadedPath}`);
      res.json({ success: true, path: uploadedPath, filename: req.file.filename, originalName: req.file.originalname, size: req.file.size, warning: 'Conversion failed — file may not play correctly. Install ffmpeg for auto-conversion.' });
    }
  });

  router.get('/audio/list', (req, res) => {
    try {
      const fs = require('fs');
      if (!fs.existsSync(audioDir)) return res.json({ success: true, files: [] });
      const files = fs.readdirSync(audioDir)
        .filter(f => f.match(/\.(wav|mp3)$/i))
        .map(f => {
          const fp = require('path').join(audioDir, f);
          const stat = fs.statSync(fp);
          return { name: f, path: fp, size: stat.size, modified: stat.mtime };
        })
        .sort((a, b) => new Date(b.modified) - new Date(a.modified));
      res.json({ success: true, files });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
  });

  // Serve audio file for playback
  router.get('/audio/play/:filename', (req, res) => {
    try {
      const fs = require('fs');
      const filePath = safeResolve(audioDir, req.params.filename);
      if (!fs.existsSync(filePath)) return res.status(404).json({ success: false, error: 'File not found' });
      const ext = req.params.filename.split('.').pop().toLowerCase();
      res.setHeader('Content-Type', ext === 'mp3' ? 'audio/mpeg' : 'audio/wav');
      res.setHeader('Content-Disposition', `inline; filename="${req.params.filename}"`);
      fs.createReadStream(filePath).pipe(res);
    } catch (err) { res.status(err.status || 500).json({ success: false, error: err.message }); }
  });

  // Rename audio file
  router.post('/audio/rename', (req, res) => {
    try {
      const fs = require('fs');
      const path = require('path');
      const { oldName, newName } = req.body;
      if (!oldName || !newName) return res.status(400).json({ success: false, error: 'oldName and newName required' });
      const safeName = newName.replace(/[^a-zA-Z0-9._-]/g, '_');
      const ext = path.extname(oldName) || '.wav';
      const finalName = safeName.endsWith(ext) ? safeName : safeName + ext;
      const oldPath = safeResolve(audioDir, oldName);
      const newPath = safeResolve(audioDir, finalName);
      if (!fs.existsSync(oldPath)) return res.status(404).json({ success: false, error: 'File not found' });
      if (fs.existsSync(newPath) && oldPath !== newPath) return res.status(409).json({ success: false, error: 'A file with that name already exists' });
      fs.renameSync(oldPath, newPath);
      logger.info(`Audio renamed: ${oldName} -> ${finalName}`);
      res.json({ success: true, oldName, newName: finalName, path: newPath });
    } catch (err) { res.status(err.status || 500).json({ success: false, error: err.message }); }
  });

  // Delete audio file
  router.delete('/audio/:filename', (req, res) => {
    try {
      const fs = require('fs');
      const filePath = safeResolve(audioDir, req.params.filename);
      if (!fs.existsSync(filePath)) return res.status(404).json({ success: false, error: 'File not found' });
      fs.unlinkSync(filePath);
      logger.info(`Audio deleted: ${req.params.filename}`);
      res.json({ success: true, message: `${req.params.filename} deleted` });
    } catch (err) { res.status(err.status || 500).json({ success: false, error: err.message }); }
  });

  router.get('/ivr', async (req, res) => {
    try {
      const ivrs = await IVR.find({}).sort('number');
      res.json({ success: true, ivrs });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
  });

  router.get('/ivr/:number', async (req, res) => {
    try {
      const ivr = await IVR.findOne({ number: req.params.number });
      if (!ivr) return res.status(404).json({ success: false, error: 'IVR not found' });
      res.json({ success: true, ivr });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
  });

  router.post('/ivr', async (req, res) => {
    try {
      const { number, name, greeting, options, timeout, maxRetries, timeoutDest } = req.body;
      if (!number || !name || !options) return res.status(400).json({ success: false, error: 'number, name, options required' });
      if (await IVR.findOne({ number })) return res.status(409).json({ success: false, error: 'IVR number already exists' });
      const ivr = await IVR.create({ number, name, greeting, options, timeout, maxRetries, timeoutDest });
      logger.info(`IVR created: ${number} (${name}) with ${options.length} option(s)`);
      res.status(201).json({ success: true, ivr });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
  });

  router.put('/ivr/:number', async (req, res) => {
    try {
      const ivr = await IVR.findOneAndUpdate({ number: req.params.number }, req.body, { new: true });
      if (!ivr) return res.status(404).json({ success: false, error: 'IVR not found' });
      res.json({ success: true, ivr });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
  });

  router.delete('/ivr/:number', async (req, res) => {
    try {
      const ivr = await IVR.findOneAndDelete({ number: req.params.number });
      if (!ivr) return res.status(404).json({ success: false, error: 'IVR not found' });
      res.json({ success: true, message: `IVR ${req.params.number} deleted` });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
  });

  // ============================================================
  // Time Conditions
  // ============================================================
  const { TimeCondition } = require('../models');

  router.get('/time-conditions', async (req, res) => {
    try {
      const conditions = await TimeCondition.find({}).sort('number');
      // Attach live match status to each condition
      const result = conditions.map(tc => {
        const obj = tc.toObject();
        if (timeConditionService) {
          obj.currentlyMatched = timeConditionService._isMatch(tc);
        }
        return obj;
      });
      res.json({ success: true, conditions: result });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
  });

  router.get('/time-conditions/:number', async (req, res) => {
    try {
      const tc = await TimeCondition.findOne({ number: req.params.number });
      if (!tc) return res.status(404).json({ success: false, error: 'Time condition not found' });
      const obj = tc.toObject();
      if (timeConditionService) obj.currentlyMatched = timeConditionService._isMatch(tc);
      res.json({ success: true, condition: obj });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
  });

  router.post('/time-conditions', async (req, res) => {
    try {
      const { number, name, timezone, schedule, holidays, matchDest, noMatchDest } = req.body;
      if (!number || !name || !schedule || !matchDest || !noMatchDest) {
        return res.status(400).json({ success: false, error: 'number, name, schedule, matchDest, noMatchDest required' });
      }
      if (await TimeCondition.findOne({ number })) {
        return res.status(409).json({ success: false, error: 'Time condition number already exists' });
      }
      const tc = await TimeCondition.create({ number, name, timezone, schedule, holidays, matchDest, noMatchDest });
      logger.info(`Time condition created: ${number} (${name})`);
      res.status(201).json({ success: true, condition: tc });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
  });

  router.put('/time-conditions/:number', async (req, res) => {
    try {
      const tc = await TimeCondition.findOneAndUpdate({ number: req.params.number }, req.body, { new: true });
      if (!tc) return res.status(404).json({ success: false, error: 'Time condition not found' });
      res.json({ success: true, condition: tc });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
  });

  router.delete('/time-conditions/:number', async (req, res) => {
    try {
      const tc = await TimeCondition.findOneAndDelete({ number: req.params.number });
      if (!tc) return res.status(404).json({ success: false, error: 'Time condition not found' });
      res.json({ success: true, message: `Time condition ${req.params.number} deleted` });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
  });

  // ============================================================
  // Call Queues / ACD
  // ============================================================
  const { Queue } = require('../models');

  router.get('/queues', async (req, res) => {
    try {
      const queues = await Queue.find({}).sort('number');
      const result = queues.map(q => {
        const obj = q.toObject();
        if (queueHandler) obj.stats = queueHandler.getStats(q.number);
        return obj;
      });
      res.json({ success: true, queues: result });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
  });

  router.get('/queues/:number', async (req, res) => {
    try {
      const q = await Queue.findOne({ number: req.params.number });
      if (!q) return res.status(404).json({ success: false, error: 'Queue not found' });
      const obj = q.toObject();
      if (queueHandler) obj.stats = queueHandler.getStats(q.number);
      res.json({ success: true, queue: obj });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
  });

  router.post('/queues', async (req, res) => {
    try {
      const { number, name, strategy, agents, maxWait, wrapUpTime, ringTimeout, retryDelay, maxCallers, moh, announceFrequency, overflowDest, joinMessage } = req.body;
      if (!number || !name) return res.status(400).json({ success: false, error: 'number, name required' });
      if (await Queue.findOne({ number })) return res.status(409).json({ success: false, error: 'Queue number already exists' });
      const q = await Queue.create({ number, name, strategy, agents: agents || [], maxWait, wrapUpTime, ringTimeout, retryDelay, maxCallers, moh, announceFrequency, overflowDest, joinMessage });
      // Initialize agent states
      if (queueHandler) {
        const stateMap = new Map();
        for (const a of (agents || [])) stateMap.set(a.extension, { state: 'logged-out', since: Date.now(), callCount: 0, lastCallEnd: 0 });
        queueHandler.agentStates.set(number, stateMap);
      }
      logger.info(`Queue created: ${number} (${name})`);
      res.status(201).json({ success: true, queue: q });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
  });

  router.put('/queues/:number', async (req, res) => {
    try {
      const q = await Queue.findOneAndUpdate({ number: req.params.number }, req.body, { new: true });
      if (!q) return res.status(404).json({ success: false, error: 'Queue not found' });
      res.json({ success: true, queue: q });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
  });

  router.delete('/queues/:number', async (req, res) => {
    try {
      const q = await Queue.findOneAndDelete({ number: req.params.number });
      if (!q) return res.status(404).json({ success: false, error: 'Queue not found' });
      if (queueHandler) queueHandler.agentStates.delete(req.params.number);
      res.json({ success: true, message: `Queue ${req.params.number} deleted` });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
  });

  // Agent login/logout
  // ── Object-level authorization for live calls ──
  //
  // Route RBAC answers "can this role use this endpoint". For call control it
  // must also answer "is this specific call theirs". Admins/supervisors and
  // machine callers keep broad authority; an agent may only act on a call they
  // are a participant in. /calls/active exposes call ids, so without this an
  // agent could hold/transfer/park another agent's live call.
  function callerRole(req) { return (req.apiCaller && req.apiCaller.role) || (req.session && req.session.role) || null; }
  function callerExtension(req) { return (req.session && req.session.extension) || (req.apiCaller && req.apiCaller.extension) || ''; }

  function agentMayControlCall(req, callId) {
    const role = callerRole(req);
    if (role === 'service' || role === 'admin' || role === 'supervisor') return true;
    return callHandler.isCallParticipant(callId, callerExtension(req));
  }

  // For agents, the acting extension is ALWAYS the session's own — never a value
  // from the request body. Admins/supervisors/service may target another.
  function effectiveExtension(req, requested) {
    const role = callerRole(req);
    if (role === 'agent') return callerExtension(req);
    return requested || callerExtension(req);
  }

  router.post('/queues/:number/agents/login', async (req, res) => {
    try {
      if (!queueHandler) return res.status(503).json({ success: false, error: 'Queue handler not available' });
      const extension = effectiveExtension(req, req.body.extension);
      if (!extension) return res.status(400).json({ success: false, error: 'extension required' });
      queueHandler.agentLogin(req.params.number, extension);
      res.json({ success: true, message: `Agent ${extension} logged into queue ${req.params.number}` });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
  });

  router.post('/queues/:number/agents/logout', async (req, res) => {
    try {
      if (!queueHandler) return res.status(503).json({ success: false, error: 'Queue handler not available' });
      const extension = effectiveExtension(req, req.body.extension);
      if (!extension) return res.status(400).json({ success: false, error: 'extension required' });
      queueHandler.agentLogout(req.params.number, extension);
      res.json({ success: true, message: `Agent ${extension} logged out of queue ${req.params.number}` });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
  });

  // Queue stats
  router.get('/queues/:number/stats', async (req, res) => {
    try {
      if (!queueHandler) return res.json({ success: true, stats: {} });
      res.json({ success: true, stats: queueHandler.getStats(req.params.number) });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
  });

  // ============================================================
  // Active Calls + Transfer
  // ============================================================
  router.get('/calls/active', async (req, res) => {
    try {
      let calls = callHandler.getActiveCalls();
      // Agents see only calls they are on — they must not be able to enumerate
      // other agents' live call ids (which would let them target those calls).
      if (callerRole(req) === 'agent') {
        const ext = String(callerExtension(req) || '');
        calls = calls.filter(c => String(c.from) === ext || String(c.to) === ext || String(c.heldBy || '') === ext);
      }
      res.json({ success: true, calls });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
  });

  router.post('/calls/:callId/transfer', async (req, res) => {
    try {
      const { target, type } = req.body;
      if (!target) return res.status(400).json({ success: false, error: 'target required' });
      if (!transferHandler) return res.status(503).json({ success: false, error: 'Transfer handler not available' });
      if (!agentMayControlCall(req, req.params.callId)) return res.status(403).json({ success: false, error: 'Not your call' });

      const result = await transferHandler.apiTransfer(req.params.callId, target, type || 'blind');
      res.json(result);
    } catch (err) {
      res.status(err.message.includes('not found') ? 404 : 500).json({ success: false, error: err.message });
    }
  });

  router.post('/calls/:callId/hold', async (req, res) => {
    try {
      if (!holdHandler) return res.status(503).json({ success: false, error: 'Hold handler not available' });
      if (!agentMayControlCall(req, req.params.callId)) return res.status(403).json({ success: false, error: 'Not your call' });
      const result = await holdHandler.apiHold(req.params.callId);
      res.json(result);
    } catch (err) {
      res.status(err.message.includes('not found') ? 404 : 500).json({ success: false, error: err.message });
    }
  });

  router.post('/calls/:callId/resume', async (req, res) => {
    try {
      if (!holdHandler) return res.status(503).json({ success: false, error: 'Hold handler not available' });
      if (!agentMayControlCall(req, req.params.callId)) return res.status(403).json({ success: false, error: 'Not your call' });
      const result = await holdHandler.apiResume(req.params.callId);
      res.json(result);
    } catch (err) {
      res.status(err.message.includes('not found') ? 404 : 500).json({ success: false, error: err.message });
    }
  });

  // ============================================================
  // Call Park / Pickup
  // ============================================================
  router.get('/calls/parked', async (req, res) => {
    try {
      if (!parkHandler) return res.status(503).json({ success: false, error: 'Park handler not available' });
      const calls = parkHandler.getParkedCalls();
      res.json({ success: true, parked: calls });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
  });

  router.post('/calls/:callId/park', async (req, res) => {
    try {
      if (!parkHandler) return res.status(503).json({ success: false, error: 'Park handler not available' });
      if (!agentMayControlCall(req, req.params.callId)) return res.status(403).json({ success: false, error: 'Not your call' });
      const result = await parkHandler.apiPark(req.params.callId, req.body.slot);
      res.json(result);
    } catch (err) {
      res.status(err.message.includes('not found') ? 404 : 500).json({ success: false, error: err.message });
    }
  });

  router.post('/calls/pickup/:slot', async (req, res) => {
    try {
      if (!parkHandler) return res.status(503).json({ success: false, error: 'Park handler not available' });
      const extension = effectiveExtension(req, req.body.extension);
      if (!extension) return res.status(400).json({ success: false, error: 'extension required' });
      const result = await parkHandler.apiPickup(req.params.slot, extension);
      res.json(result);
    } catch (err) {
      res.status(err.message.includes('empty') ? 404 : 500).json({ success: false, error: err.message });
    }
  });

  // ============================================================
  // Voicemail
  // ============================================================
  router.get('/voicemail/:ext', async (req, res) => {
    try {
      if (!voicemailHandler) return res.status(503).json({ success: false, error: 'Voicemail not available' });
      const options = {
        limit: parseInt(req.query.limit) || 50,
        page: parseInt(req.query.page) || 1,
        unreadOnly: req.query.unread === 'true'
      };
      const result = await voicemailHandler.getMessages(req.params.ext, options);
      res.json({ success: true, ...result });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
  });

  router.get('/voicemail/:ext/summary', async (req, res) => {
    try {
      if (!voicemailHandler) return res.status(503).json({ success: false, error: 'Voicemail not available' });
      const summary = await voicemailHandler.getSummary(req.params.ext);
      res.json({ success: true, ...summary });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
  });

  router.post('/voicemail/:ext/:messageId/read', async (req, res) => {
    try {
      if (!voicemailHandler) return res.status(503).json({ success: false, error: 'Voicemail not available' });
      const msg = await voicemailHandler.markRead(req.params.ext, req.params.messageId);
      res.json({ success: true, message: msg });
    } catch (err) {
      res.status(err.message.includes('not found') ? 404 : 500).json({ success: false, error: err.message });
    }
  });

  router.delete('/voicemail/:ext/:messageId', async (req, res) => {
    try {
      if (!voicemailHandler) return res.status(503).json({ success: false, error: 'Voicemail not available' });
      await voicemailHandler.deleteMessage(req.params.ext, req.params.messageId);
      res.json({ success: true, message: 'Voicemail deleted' });
    } catch (err) {
      res.status(err.message.includes('not found') ? 404 : 500).json({ success: false, error: err.message });
    }
  });

  router.get('/voicemail/:ext/:messageId/audio', async (req, res) => {
    try {
      if (!voicemailHandler) return res.status(503).json({ success: false, error: 'Voicemail not available' });
      const audioPath = await voicemailHandler.getAudioPathAsync(req.params.ext, req.params.messageId);
      res.setHeader('Content-Type', 'audio/wav');
      res.setHeader('Content-Disposition', `inline; filename="${require('path').basename(audioPath)}"`);
      require('fs').createReadStream(audioPath).pipe(res);
    } catch (err) {
      res.status(err.message.includes('not found') ? 404 : 500).json({ success: false, error: err.message });
    }
  });

  // ============================================================
  // Supervisor Monitoring (Listen / Whisper / Barge)
  // ============================================================
  router.post('/calls/:callId/monitor', async (req, res) => {
    try {
      if (!monitorHandler) return res.status(503).json({ success: false, error: 'Monitor not available' });
      const { supervisorExt, mode } = req.body;
      if (!supervisorExt) return res.status(400).json({ success: false, error: 'supervisorExt required' });
      const result = await monitorHandler.startMonitor(req.params.callId, supervisorExt, mode || 'listen');
      res.json({ success: true, ...result });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
  });

  router.post('/monitors/:monitorId/mode', async (req, res) => {
    try {
      if (!monitorHandler) return res.status(503).json({ success: false, error: 'Monitor not available' });
      const { mode } = req.body;
      if (!mode) return res.status(400).json({ success: false, error: 'mode required' });
      const result = await monitorHandler.changeMode(req.params.monitorId, mode);
      res.json({ success: true, ...result });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
  });

  router.delete('/monitors/:monitorId', async (req, res) => {
    try {
      if (!monitorHandler) return res.status(503).json({ success: false, error: 'Monitor not available' });
      await monitorHandler.stopMonitor(req.params.monitorId);
      res.json({ success: true, message: 'Monitor session ended' });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
  });

  router.get('/monitors', async (req, res) => {
    try {
      if (!monitorHandler) return res.json({ success: true, monitors: [] });
      res.json({ success: true, monitors: monitorHandler.getActiveMonitors() });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
  });

  // ============================================================
  // BLF / Presence
  // ============================================================
  router.get('/presence', async (req, res) => {
    try {
      if (!presenceHandler) return res.json({ success: true, states: {}, totalSubscriptions: 0, monitoredExtensions: 0 });
      const stats = presenceHandler.getStats();
      res.json({ success: true, ...stats });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
  });

  router.get('/presence/:ext', async (req, res) => {
    try {
      if (!presenceHandler) return res.json({ success: true, state: 'idle' });
      const state = presenceHandler.getState(req.params.ext);
      res.json({ success: true, extension: req.params.ext, ...state });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
  });

  // ============================================================
  // CDR + Stats
  // ============================================================
  // Build a Mongo filter that CONFINES CDR access by role, regardless of any
  // client-supplied filter:
  //   agent      -> only calls involving their own extension
  //   supervisor -> only calls involving their assigned extensions
  //   admin/svc   -> everything (returns null = no restriction)
  // The extension may appear as `from`, `to`, or in the dialer's "phone -> ext"
  // form in `to`, so we match all three.
  async function cdrScopeFilter(req) {
    const role = (req.apiCaller && req.apiCaller.role) || (req.session && req.session.role);
    if (role === 'service' || role === 'admin') return null;

    let exts = [];
    if (role === 'supervisor') {
      const me = await User.findOne({ username: req.session.user }, 'assignedExtensions extension').lean();
      exts = (me && me.assignedExtensions) || [];
      if (me && me.extension) exts.push(me.extension);
    } else { // agent
      const ext = (req.session && req.session.extension) || '';
      if (ext) exts = [ext];
    }
    exts = [...new Set(exts.filter(Boolean).map(String))];

    // A supervisor with nothing assigned supervises everything — that is how
    // this worked before assignedExtensions existed, and the users UI has no
    // way to assign extensions, so every supervisor would otherwise see an
    // empty CDR. Assign extensions to a supervisor and they get scoped to
    // exactly those.
    if (role === 'supervisor' && exts.length === 0) return null;

    // An agent with no extension still sees nothing (filter matches nothing).
    if (exts.length === 0) return { _id: null };

    const clauses = [];
    for (const e of exts) {
      const esc = e.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      clauses.push({ from: e }, { to: e },
        { to: { $regex: '(-> ?|> | )' + esc + '$' } });
    }
    return { $or: clauses };
  }

  // Can this caller read/modify a specific CDR? Same scope as the list.
  async function mayAccessCdr(req, cdr) {
    const scope = await cdrScopeFilter(req);
    if (scope === null) return true;                 // admin/service
    if (!cdr) return false;
    const exts = [];
    // Re-derive the allowed extensions cheaply from the scope's clauses.
    (scope.$or || []).forEach(c => { if (c.from) exts.push(String(c.from)); });
    const inField = (v) => exts.some(e => String(v) === e || new RegExp('(-> ?|> | )' + e.replace(/[.*+?^${}()|[\]\\]/g,'\\$&') + '$').test(String(v || '')));
    return inField(cdr.from) || inField(cdr.to);
  }

  router.get('/cdr', async (req, res) => {
    try {
      const limit = parseInt(req.query.limit) || 50;
      const page = parseInt(req.query.page) || 1;
      const filter = {};
      if (req.query.search) {
        const s = req.query.search;
        filter.$or = [
          { from: { $regex: s, $options: 'i' } },
          { to: { $regex: s, $options: 'i' } },
          { didNumber: { $regex: s, $options: 'i' } }
        ];
      }
      if (req.query.extension) {
        const ext = req.query.extension;
        // Match exact from/to OR dialer format "phone -> ext"
        filter.$or = [
          { from: ext },
          { to: ext },
          { to: { $regex: '-> ' + ext + '$|> ' + ext + '$| ' + ext + '$', $options: '' } }
        ];
      }
      if (req.query.status) filter.status = req.query.status;
      if (req.query.direction) filter.direction = req.query.direction;

      // Filter by inbound route (DID). CDRs store the DID as extractDID()
      // normalized it (leading 1 stripped for NANP numbers), while an inbound
      // route may be configured in the 11-digit form. Match every equivalent
      // spelling so the filter can never silently return nothing.
      if (req.query.did) {
        const dRaw = String(req.query.did).replace(/\D/g, '');
        if (dRaw) {
          const variants = [...new Set([dRaw, '1' + dRaw, dRaw.replace(/^1/, '')])];
          filter.didNumber = { $in: variants };
        }
      }
      if (req.query.from) filter.startTime = { $gte: new Date(req.query.from) };
      if (req.query.to) { filter.startTime = filter.startTime || {}; filter.startTime.$lte = new Date(req.query.to); }

      // Confine by role. $and combines the caller's own filters with the scope,
      // so a client query can narrow the result but never reach calls outside
      // the extensions they are allowed to see.
      const scope = await cdrScopeFilter(req);
      const finalFilter = scope ? { $and: [filter, scope] } : filter;

      const [records, total] = await Promise.all([
        CDR.find(finalFilter).sort({ startTime: -1 }).skip((page - 1) * limit).limit(limit),
        CDR.countDocuments(finalFilter)
      ]);
      res.json({ success: true, cdrs: records, pagination: { total, page, limit, pages: Math.ceil(total / limit) } });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
  });

  router.get('/stats', async (req, res) => {
    try {
      const today = new Date(); today.setHours(0, 0, 0, 0);
      const [totalCalls, todayCalls, totalExtensions, rgCount, trunkStatus] = await Promise.all([
        CDR.countDocuments(),
        CDR.countDocuments({ startTime: { $gte: today } }),
        Extension.countDocuments(),
        RingGroup.countDocuments(),
        trunkManager ? trunkManager.getStatus() : []
      ]);
      res.json({
        success: true,
        stats: {
          totalCalls, todayCalls,
          activeCalls: callHandler.getActiveCalls(),
          totalExtensions, ringGroups: rgCount,
          trunks: trunkStatus
        }
      });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
  });

  router.get('/health', (req, res) => {
    res.json({ success: true, service: 'ShadowPBX', version: '3.0.0', uptime: process.uptime() });
  });

  // ============================================================
  // Users (RBAC)
  // ============================================================

  // Extensions not yet attached to any login account — for the "add user"
  // extension dropdown, so agents already linked don't show up.
  router.get('/extensions-available', async (req, res) => {
    try {
      const [exts, users] = await Promise.all([
        Extension.find({ enabled: true }, 'extension name').sort('extension').lean(),
        User.find({ extension: { $ne: '' } }, 'extension').lean()
      ]);
      const taken = new Set(users.map(u => u.extension).filter(Boolean));
      const available = exts.filter(e => !taken.has(e.extension))
        .map(e => ({ extension: e.extension, name: e.name || '' }));
      res.json({ success: true, extensions: available });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
  });

  router.get('/users', async (req, res) => {
    try {
      const users = await User.find({}, '-password').sort('username');
      res.json({ success: true, users });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
  });

  router.get('/users/:id', async (req, res) => {
    try {
      const user = await User.findById(req.params.id, '-password');
      if (!user) return res.status(404).json({ success: false, error: 'User not found' });
      res.json({ success: true, user });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
  });

  // Validate a user's linked extension: it must exist, and must not already be
  // taken by a different user. Empty is allowed (no linked extension).
  // Returns an error string, or null if OK.
  async function validateUserExtension(extension, excludeUsername) {
    if (extension === undefined || extension === null || extension === '') return null;
    const ext = String(extension).trim();
    const exists = await Extension.findOne({ extension: ext });
    if (!exists) return `Extension ${ext} does not exist`;
    const owner = await User.findOne({ extension: ext });
    if (owner && owner.username !== excludeUsername) {
      return `Extension ${ext} is already linked to user "${owner.username}". Detach it there first.`;
    }
    return null;
  }

  router.post('/users', async (req, res) => {
    try {
      const { username, password, role, name, email, extension, assignedExtensions, assignedRingGroups, assignedQueues, assignedIVRs } = req.body;
      if (!username || !password || !role) return res.status(400).json({ success: false, error: 'username, password, role required' });
      if (!['admin', 'supervisor', 'agent'].includes(role)) return res.status(400).json({ success: false, error: 'role must be admin, supervisor, or agent' });
      if (await User.findOne({ username })) return res.status(409).json({ success: false, error: 'Username already exists' });
      const extErr = await validateUserExtension(extension, null);
      if (extErr) return res.status(409).json({ success: false, error: extErr });
      const hash = await bcrypt.hash(password, 10);
      const user = await User.create({
        username, password: hash, role, name, email, extension,
        assignedExtensions: assignedExtensions || [],
        assignedRingGroups: assignedRingGroups || [],
        assignedQueues: assignedQueues || [],
        assignedIVRs: assignedIVRs || []
      });
      logger.info(`User created: ${username} (${role})`);
      res.status(201).json({ success: true, user: { _id: user._id, username, role, name, email, extension } });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
  });

  router.put('/users/:id', async (req, res) => {
    try {
      const identifier = req.params.id;

      // Look the user up first so we can apply role-aware rules.
      let target = await User.findOne({ username: identifier });
      if (!target && identifier.match(/^[0-9a-f]{24}$/i)) target = await User.findById(identifier);
      if (!target) return res.status(404).json({ success: false, error: 'User not found' });

      const updates = {};
      ['name', 'email', 'role', 'extension', 'enabled', 'assignedExtensions', 'assignedRingGroups', 'assignedQueues', 'assignedIVRs'].forEach(k => {
        if (req.body[k] !== undefined) updates[k] = req.body[k];
      });
      if (req.body.password) {
        updates.password = await bcrypt.hash(req.body.password, 10);
      }

      // Protect admin from being disabled or role-changed
      if (identifier === 'admin' && (updates.enabled === false || (updates.role && updates.role !== 'admin'))) {
        return res.status(403).json({ success: false, error: 'Cannot disable or change role of the admin account' });
      }

      // An agent's linked extension is fixed — it is the identity of the login
      // created for that extension. Reassigning it would silently break the
      // extension<->login pairing. Manage agent web access from the Extensions
      // page instead. (Only password and enabled/disabled may change here.)
      const isAgent = (updates.role || target.role) === 'agent';
      if (isAgent && updates.extension !== undefined && String(updates.extension) !== String(target.extension || '')) {
        return res.status(403).json({ success: false, error: "An agent's extension can't be changed here. Manage it from the extension's settings on the Extensions page." });
      }

      // Validate any extension change (exists + not taken by someone else)
      if (updates.extension !== undefined) {
        const extErr = await validateUserExtension(updates.extension, target.username);
        if (extErr) return res.status(409).json({ success: false, error: extErr });
      }

      // If a security-relevant field changed, roll the securityStamp so any
      // sessions already issued for this user stop working (a demoted agent
      // must not keep admin rights until their session expires).
      const securityFieldChanged =
        (updates.role !== undefined && updates.role !== target.role) ||
        (updates.extension !== undefined && String(updates.extension) !== String(target.extension || '')) ||
        (updates.enabled === false) ||
        (updates.password !== undefined);
      if (securityFieldChanged) {
        updates.securityStamp = require('crypto').randomBytes(16).toString('hex');
      }

      // Try by username first, then by _id
      let user = await User.findOneAndUpdate({ username: identifier }, updates, { new: true, select: '-password' });
      if (!user && identifier.match(/^[0-9a-f]{24}$/i)) {
        user = await User.findByIdAndUpdate(identifier, updates, { new: true, select: '-password' });
      }
      if (!user) return res.status(404).json({ success: false, error: 'User not found' });
      res.json({ success: true, user });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
  });

  router.delete('/users/:id', async (req, res) => {
    try {
      const identifier = req.params.id;
      // Protect the default admin account
      if (identifier === 'admin') {
        return res.status(403).json({ success: false, error: 'Cannot delete the admin account' });
      }
      // Try by username first, then by _id
      let user = await User.findOneAndDelete({ username: identifier });
      if (!user && identifier.match(/^[0-9a-f]{24}$/i)) {
        user = await User.findByIdAndDelete(identifier);
      }
      if (!user) return res.status(404).json({ success: false, error: 'User not found' });
      res.json({ success: true, message: `User ${user.username} deleted` });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
  });

  // ============================================================
  // Call Notes + Disposition
  // ============================================================

  // Add note to a call
  router.post('/cdr/:callId/notes', async (req, res) => {
    try {
      const { text } = req.body;
      if (!text) return res.status(400).json({ success: false, error: 'text required' });
      const cdr = await CDR.findOne({ callId: req.params.callId });
      if (!cdr) return res.status(404).json({ success: false, error: 'Call not found' });
      if (!(await mayAccessCdr(req, cdr))) return res.status(403).json({ success: false, error: 'Not your call' });
      // Author identity comes from the session, not the body (no spoofing).
      const author = (req.session && req.session.user) || (req.apiCaller && req.apiCaller.user) || 'api';
      const authorRole = (req.session && req.session.role) || (req.apiCaller && req.apiCaller.role) || '';
      cdr.notes.push({ text, author, authorRole, createdAt: new Date() });
      await cdr.save();
      res.json({ success: true, notes: cdr.notes });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
  });

  // Get notes for a call
  router.get('/cdr/:callId/notes', async (req, res) => {
    try {
      const cdr = await CDR.findOne({ callId: req.params.callId });
      if (!cdr) return res.status(404).json({ success: false, error: 'Call not found' });
      if (!(await mayAccessCdr(req, cdr))) return res.status(403).json({ success: false, error: 'Not your call' });
      res.json({ success: true, notes: cdr.notes || [], disposition: cdr.disposition || '' });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
  });

  // Set call disposition
  router.post('/cdr/:callId/disposition', async (req, res) => {
    try {
      const { disposition } = req.body;
      const cdr = await CDR.findOne({ callId: req.params.callId });
      if (!cdr) return res.status(404).json({ success: false, error: 'Call not found' });
      if (!(await mayAccessCdr(req, cdr))) return res.status(403).json({ success: false, error: 'Not your call' });
      cdr.disposition = disposition || '';
      await cdr.save();

      // Sync disposition to CRM adapters
      if (callHandler.dispositionSync && disposition) {
        callHandler.dispositionSync.syncDisposition(
          req.params.callId, disposition, req.body.extra || {}
        ).catch(err => logger.debug(`CRM disposition sync error: ${err.message}`));
      }

      res.json({ success: true, disposition: cdr.disposition });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
  });

  // ============================================================
  // Chat
  // ============================================================
  const { ChatMessage } = require('../models');

  // Get conversations list (unique chat partners with last message + unread count)
  router.get('/chat/conversations/:username', async (req, res) => {
    try {
      const me = req.params.username;
      const msgs = await ChatMessage.aggregate([
        { $match: { $or: [{ from: me }, { to: me }] } },
        { $sort: { createdAt: -1 } },
        { $group: {
          _id: { $cond: [{ $eq: ['$from', me] }, '$to', '$from'] },
          lastMessage: { $first: '$text' },
          lastTime: { $first: '$createdAt' },
          unread: { $sum: { $cond: [{ $and: [{ $eq: ['$to', me] }, { $eq: ['$read', false] }] }, 1, 0] } }
        }},
        { $sort: { lastTime: -1 } }
      ]);
      // Enrich with user info
      const usernames = msgs.map(m => m._id);
      const users = await User.find({ username: { $in: usernames } }, 'username name role').lean();
      const userMap = {};
      users.forEach(u => { userMap[u.username] = u; });
      const conversations = msgs.map(m => ({
        username: m._id,
        name: userMap[m._id] ? userMap[m._id].name : m._id,
        role: userMap[m._id] ? userMap[m._id].role : '',
        lastMessage: m.lastMessage,
        lastTime: m.lastTime,
        unread: m.unread
      }));
      res.json({ success: true, conversations });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
  });

  // Get messages between two users
  router.get('/chat/messages/:user1/:user2', async (req, res) => {
    try {
      const limit = parseInt(req.query.limit) || 50;
      const before = req.query.before ? new Date(req.query.before) : new Date();
      const msgs = await ChatMessage.find({
        $or: [
          { from: req.params.user1, to: req.params.user2 },
          { from: req.params.user2, to: req.params.user1 }
        ],
        createdAt: { $lt: before }
      }).sort({ createdAt: -1 }).limit(limit).lean();
      res.json({ success: true, messages: msgs.reverse() });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
  });

  // Send a message (also used by Socket.IO fallback)
  router.post('/chat/send', async (req, res) => {
    try {
      const { to, text } = req.body;
      if (!to || !text) return res.status(400).json({ success: false, error: 'to, text required' });

      // Sender identity comes from the SESSION, never the request body — the
      // Socket.IO path already does this, and the two must match. A client that
      // supplies req.body.from/fromRole is ignored: you can only send AS yourself.
      // (Machine/API-key callers may still name a sender, for integrations.)
      let from, fromRole;
      if (req.apiCaller && req.apiCaller.kind === 'service') {
        from = req.body.from;
        fromRole = req.body.fromRole || '';
        if (!from) return res.status(400).json({ success: false, error: 'from required for API callers' });
      } else {
        from = req.session.user;
        fromRole = req.session.role || '';
      }

      const msg = await ChatMessage.create({ from, to, text, fromRole, read: false });
      res.json({ success: true, message: msg });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
  });

  // Mark messages as read
  router.post('/chat/read/:from/:to', async (req, res) => {
    try {
      // You can only mark messages read that were sent TO you. Admins/supervisors
      // and service callers may act for anyone; an agent is held to their own
      // username as the recipient.
      const role = (req.apiCaller && req.apiCaller.role) || (req.session && req.session.role);
      if (role === 'agent' && String(req.params.to) !== String(req.session.user)) {
        return res.status(403).json({ success: false, error: 'You can only mark your own messages read' });
      }
      await ChatMessage.updateMany(
        { from: req.params.from, to: req.params.to, read: false },
        { $set: { read: true, readAt: new Date() } }
      );
      res.json({ success: true });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
  });

  // Get total unread count for a user
  router.get('/chat/unread/:username', async (req, res) => {
    try {
      const count = await ChatMessage.countDocuments({ to: req.params.username, read: false });
      res.json({ success: true, unread: count });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
  });

  // Get contacts (users this person can chat with based on RBAC)
  router.get('/chat/contacts/:username', async (req, res) => {
    try {
      const me = await User.findOne({ username: req.params.username });
      if (!me) return res.json({ success: true, contacts: [] });
      let contacts;
      if (me.role === 'admin') {
        contacts = await User.find({ username: { $ne: me.username }, enabled: true }, 'username name role extension').lean();
      } else if (me.role === 'supervisor') {
        // Supervisor can chat with admins + agents in their assigned extensions
        const adminUsers = await User.find({ role: 'admin', enabled: true }, 'username name role extension').lean();
        // No assigned extensions -> supervises everyone (same rule as the CDR
        // scope), otherwise an unassigned supervisor sees no agents at all.
        const assigned = me.assignedExtensions || [];
        const agentQuery = assigned.length
          ? { role: 'agent', enabled: true, extension: { $in: assigned } }
          : { role: 'agent', enabled: true };
        const agentUsers = await User.find(agentQuery, 'username name role extension').lean();
        const otherSupers = await User.find({ role: 'supervisor', username: { $ne: me.username }, enabled: true }, 'username name role extension').lean();
        contacts = [...adminUsers, ...otherSupers, ...agentUsers];
      } else {
        // Agent can chat with supervisors who manage their extension + admins
        // Supervisors who manage this agent's extension, plus supervisors with
        // no assignments at all (they supervise everyone — mirrors the rule
        // used above and in the CDR scope).
        const supervisors = await User.find({
          role: 'supervisor', enabled: true,
          $or: [
            { assignedExtensions: me.extension },
            { assignedExtensions: { $size: 0 } },
            { assignedExtensions: { $exists: false } }
          ]
        }, 'username name role extension').lean();
        const adminUsers = await User.find({ role: 'admin', enabled: true }, 'username name role extension').lean();
        contacts = [...adminUsers, ...supervisors];
      }
      res.json({ success: true, contacts });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
  });

  // ============================================================
  // Allowed SIP Domains (external caller whitelist)
  // ============================================================
  const { SIPDomain } = require('../models');

  router.get('/sip-domains', async (req, res) => {
    try {
      const domains = await SIPDomain.find({}).sort('domain');
      res.json({ success: true, domains });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
  });

  router.post('/sip-domains', async (req, res) => {
    try {
      const { domain, name, description } = req.body;
      if (!domain) return res.status(400).json({ success: false, error: 'domain or IP required' });
      const clean = domain.toLowerCase().trim();
      if (await SIPDomain.findOne({ domain: clean })) return res.status(409).json({ success: false, error: 'Entry already exists' });
      // Auto-detect type: if it looks like an IP address, mark as 'ip'
      const isIp = /^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(clean);
      const entryType = isIp ? 'ip' : 'domain';
      const d = await SIPDomain.create({ domain: clean, entryType, name: name || clean, description: description || '', enabled: true });
      logger.info(`SIP whitelist added: ${clean} (type=${entryType})`);
      res.status(201).json({ success: true, domain: d });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
  });

  router.put('/sip-domains/:domain', async (req, res) => {
    try {
      const updates = {};
      ['name', 'description', 'enabled'].forEach(k => { if (req.body[k] !== undefined) updates[k] = req.body[k]; });
      const d = await SIPDomain.findOneAndUpdate({ domain: req.params.domain }, updates, { new: true });
      if (!d) return res.status(404).json({ success: false, error: 'Not found' });
      res.json({ success: true, domain: d });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
  });

  router.delete('/sip-domains/:domain', async (req, res) => {
    try {
      const d = await SIPDomain.findOneAndDelete({ domain: req.params.domain });
      if (!d) return res.status(404).json({ success: false, error: 'Not found' });
      logger.info(`SIP Domain removed: ${req.params.domain}`);
      res.json({ success: true, message: `Domain ${req.params.domain} removed` });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
  });

  // ============================================================
  // Appointments
  // ============================================================
  const { Appointment, AppointmentMessage } = require('../models');

  router.get('/appointments', async (req, res) => {
    try {
      const appointments = await Appointment.find({}).sort('number');
      res.json({ success: true, appointments });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
  });

  router.post('/appointments', async (req, res) => {
    try {
      const { number, name, greeting, destination, maxRecordingLength, enabled } = req.body;
      if (!number || !name || !destination || !destination.type || !destination.target) {
        return res.status(400).json({ success: false, error: 'number, name, destination (type+target) required' });
      }
      if (await Appointment.findOne({ number })) {
        return res.status(409).json({ success: false, error: 'Appointment number already exists' });
      }
      const appt = await Appointment.create({
        number, name, greeting: greeting || '',
        destination, maxRecordingLength: maxRecordingLength || 120,
        enabled: enabled !== false
      });
      logger.info(`Appointment ${number} (${name}) created -> ${destination.type}:${destination.target}`);
      res.status(201).json({ success: true, appointment: appt });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
  });

  router.put('/appointments/:number', async (req, res) => {
    try {
      const updates = {};
      ['name', 'greeting', 'destination', 'maxRecordingLength', 'enabled'].forEach(k => {
        if (req.body[k] !== undefined) updates[k] = req.body[k];
      });
      const appt = await Appointment.findOneAndUpdate(
        { number: req.params.number }, updates, { new: true }
      );
      if (!appt) return res.status(404).json({ success: false, error: 'Not found' });
      logger.info(`Appointment ${req.params.number} updated`);
      res.json({ success: true, appointment: appt });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
  });

  router.delete('/appointments/:number', async (req, res) => {
    try {
      const appt = await Appointment.findOneAndDelete({ number: req.params.number });
      if (!appt) return res.status(404).json({ success: false, error: 'Not found' });
      logger.info(`Appointment ${req.params.number} deleted`);
      res.json({ success: true, message: `Appointment ${req.params.number} deleted` });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
  });

  // Appointment messages (for viewing recorded messages + queue status)
  router.get('/appointments/:number/messages', async (req, res) => {
    try {
      const msgs = await AppointmentMessage.find({ appointmentNumber: req.params.number })
        .sort({ createdAt: -1 }).limit(50);
      res.json({ success: true, messages: msgs });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
  });

  router.get('/appointments/queue/status', async (req, res) => {
    try {
      const status = appointmentHandler ? appointmentHandler.getQueueStatus() : { total: 0 };
      res.json({ success: true, queue: status });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
  });

  // Play appointment message audio
  router.get('/appointments/messages/:messageId/audio', async (req, res) => {
    try {
      const msg = await AppointmentMessage.findOne({ messageId: req.params.messageId });
      if (!msg || !msg.recordingPath) return res.status(404).json({ success: false, error: 'Message not found' });
      const fs = require('fs');
      if (!fs.existsSync(msg.recordingPath)) return res.status(404).json({ success: false, error: 'Audio file missing' });
      res.setHeader('Content-Type', 'audio/wav');
      res.setHeader('Content-Disposition', `inline; filename="${require('path').basename(msg.recordingPath)}"`);
      fs.createReadStream(msg.recordingPath).pipe(res);
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
  });

  // ============================================================
  // Blocklist
  // ============================================================
  const { BlockedNumber } = require('../models');

  router.get('/blocklist', async (req, res) => {
    try {
      const numbers = await BlockedNumber.find({}).sort({ createdAt: -1 });
      res.json({ success: true, blocked: numbers });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
  });

  router.post('/blocklist', async (req, res) => {
    try {
      const { number, reason, blockedBy } = req.body;
      if (!number) return res.status(400).json({ success: false, error: 'number required' });
      const clean = number.replace(/[^0-9+]/g, '');
      if (await BlockedNumber.findOne({ number: clean })) return res.status(409).json({ success: false, error: 'Number already blocked' });
      const blocked = await BlockedNumber.create({ number: clean, reason: reason || '', blockedBy: blockedBy || '' });
      logger.info(`Blocklist: ${clean} blocked (by ${blockedBy || 'admin'}, reason: ${reason || 'none'})`);
      res.status(201).json({ success: true, blocked });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
  });

  router.delete('/blocklist/:number', async (req, res) => {
    try {
      const result = await BlockedNumber.findOneAndDelete({ number: req.params.number });
      if (!result) return res.status(404).json({ success: false, error: 'Not found' });
      logger.info(`Blocklist: ${req.params.number} unblocked`);
      res.json({ success: true, message: `${req.params.number} unblocked` });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
  });

  // Check if a number is blocked
  router.get('/blocklist/check/:number', async (req, res) => {
    try {
      const blocked = await BlockedNumber.findOne({ number: req.params.number });
      res.json({ success: true, blocked: !!blocked, details: blocked || null });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
  });

  // ============================================================
  // CDR Recording playback
  // ============================================================
  router.get('/cdr/:callId/recording', async (req, res) => {
    try {
      const cdr = await CDR.findOne({ callId: req.params.callId });
      if (!cdr || !cdr.recordingPath) return res.status(404).json({ success: false, error: 'Recording not found' });
      const fs = require('fs');
      if (!fs.existsSync(cdr.recordingPath)) return res.status(404).json({ success: false, error: 'Recording file missing' });
      res.setHeader('Content-Type', 'audio/wav');
      res.setHeader('Content-Disposition', `inline; filename="${require('path').basename(cdr.recordingPath)}"`);
      fs.createReadStream(cdr.recordingPath).pipe(res);
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
  });

  // ============================================================
  // Campaigns (Dialer)
  // ============================================================
  const { Campaign, Lead, DNC } = require('../models');
  const csvUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 50 * 1024 * 1024 } });

  // Campaign CRUD
  router.get('/campaigns', async (req, res) => {
    try {
      const campaigns = await Campaign.find({}).sort({ createdAt: -1 });
      res.json({ success: true, campaigns });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
  });

  router.get('/campaigns/:id', async (req, res) => {
    try {
      const c = await Campaign.findById(req.params.id);
      if (!c) return res.status(404).json({ success: false, error: 'Not found' });
      const liveStatus = dialerEngine ? dialerEngine.getCampaignStatus(req.params.id) : {};
      res.json({ success: true, campaign: c, live: liveStatus });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
  });

  router.post('/campaigns', async (req, res) => {
    try {
      const { name, strategy, outboundRoute, trunk, callerId, carrier, agents, maxConcurrent, ringTimeout,
              wrapUpTime, retryAttempts, retryDelay, amd, amdAction, amdMessageAudio, schedule,
              dialRatio, maxAbandoned, linesPerAgent, dncEnabled, recordCalls, preConnect } = req.body;
      if (!name || !callerId) {
        return res.status(400).json({ success: false, error: 'name and callerId required' });
      }
      if (!outboundRoute && !trunk) {
        return res.status(400).json({ success: false, error: 'outbound route required' });
      }
      const c = await Campaign.create({
        name, strategy: strategy || 'auto',
        outboundRoute: outboundRoute || '', trunk: trunk || '',
        callerId, carrier: carrier || '',
        agents: agents || [], maxConcurrent: maxConcurrent || 10,
        ringTimeout: ringTimeout || 30, wrapUpTime: wrapUpTime || 10,
        retryAttempts: retryAttempts || 3, retryDelay: retryDelay || 30,
        amd: amd || false, amdAction: amdAction || 'hangup', amdMessageAudio: amdMessageAudio || '',
        schedule: schedule || {}, dialRatio: dialRatio || 1.2,
        maxAbandoned: maxAbandoned || 3, linesPerAgent: linesPerAgent || 1,
        dncEnabled: dncEnabled !== false, recordCalls: recordCalls !== false,
        preConnect: preConnect || {}
      });
      logger.info(`Campaign created: ${name} (${c._id})`);
      res.status(201).json({ success: true, campaign: c });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
  });

  router.put('/campaigns/:id', async (req, res) => {
    try {
      const updates = {};
      ['name', 'strategy', 'outboundRoute', 'trunk', 'callerId', 'carrier', 'agents', 'maxConcurrent', 'ringTimeout',
       'wrapUpTime', 'retryAttempts', 'retryDelay', 'amd', 'amdAction', 'amdMessageAudio', 'schedule',
       'dialRatio', 'maxAbandoned', 'linesPerAgent', 'dncEnabled', 'recordCalls', 'enabled', 'preConnect'].forEach(k => {
        if (req.body[k] !== undefined) updates[k] = req.body[k];
      });
      const c = await Campaign.findByIdAndUpdate(req.params.id, updates, { new: true });
      if (!c) return res.status(404).json({ success: false, error: 'Not found' });
      res.json({ success: true, campaign: c });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
  });

  router.delete('/campaigns/:id', async (req, res) => {
    try {
      const c = await Campaign.findById(req.params.id);
      if (!c) return res.status(404).json({ success: false, error: 'Not found' });
      if (c.status === 'running') return res.status(400).json({ success: false, error: 'Stop campaign before deleting' });
      await Lead.deleteMany({ campaignId: c._id });
      await Campaign.findByIdAndDelete(req.params.id);
      logger.info(`Campaign deleted: ${c.name} (${c._id})`);
      res.json({ success: true, message: 'Campaign and leads deleted' });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
  });

  // Campaign controls
  router.post('/campaigns/:id/start', async (req, res) => {
    try {
      const c = await dialerEngine.startCampaign(req.params.id);
      res.json({ success: true, campaign: c });
    } catch (err) { res.status(400).json({ success: false, error: err.message }); }
  });

  router.post('/campaigns/:id/pause', async (req, res) => {
    try {
      const c = await dialerEngine.pauseCampaign(req.params.id);
      res.json({ success: true, campaign: c });
    } catch (err) { res.status(400).json({ success: false, error: err.message }); }
  });

  router.post('/campaigns/:id/stop', async (req, res) => {
    try {
      const c = await dialerEngine.stopCampaign(req.params.id);
      res.json({ success: true, campaign: c });
    } catch (err) { res.status(400).json({ success: false, error: err.message }); }
  });

  // Campaign live status
  router.get('/campaigns/:id/live', async (req, res) => {
    try {
      const status = dialerEngine ? dialerEngine.getCampaignStatus(req.params.id) : {};
      res.json({ success: true, live: status });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
  });

  // Agent controls
  router.post('/campaigns/:id/agents/:ext/login', async (req, res) => {
    try { dialerEngine.agentLogin(req.params.id, req.params.ext); res.json({ success: true }); }
    catch (err) { res.status(400).json({ success: false, error: err.message }); }
  });
  router.post('/campaigns/:id/agents/:ext/logout', async (req, res) => {
    try { dialerEngine.agentLogout(req.params.id, req.params.ext); res.json({ success: true }); }
    catch (err) { res.status(400).json({ success: false, error: err.message }); }
  });
  router.post('/campaigns/:id/agents/:ext/pause', async (req, res) => {
    try { dialerEngine.agentPause(req.params.id, req.params.ext); res.json({ success: true }); }
    catch (err) { res.status(400).json({ success: false, error: err.message }); }
  });
  router.post('/campaigns/:id/agents/:ext/unpause', async (req, res) => {
    try { dialerEngine.agentUnpause(req.params.id, req.params.ext); res.json({ success: true }); }
    catch (err) { res.status(400).json({ success: false, error: err.message }); }
  });

  // CSV Import
  router.post('/campaigns/:id/import', csvUpload.single('file'), async (req, res) => {
    try {
      if (!req.file) return res.status(400).json({ success: false, error: 'CSV file required' });
      const csvContent = req.file.buffer.toString('utf-8');
      const mapping = req.body.mapping ? JSON.parse(req.body.mapping) : null;
      const result = await dialerEngine.importCSV(req.params.id, csvContent, mapping);
      res.json({ success: true, import: result });
    } catch (err) { res.status(400).json({ success: false, error: err.message }); }
  });

  // Leads
  router.get('/campaigns/:id/leads', async (req, res) => {
    try {
      const page = parseInt(req.query.page) || 1;
      const limit = Math.min(parseInt(req.query.limit) || 50, 200);
      const status = req.query.status || '';
      const filter = { campaignId: req.params.id };
      if (status) filter.status = status;

      const [leads, total] = await Promise.all([
        Lead.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
        Lead.countDocuments(filter)
      ]);

      // Status summary
      const statusCounts = await Lead.aggregate([
        { $match: { campaignId: require('mongoose').Types.ObjectId.createFromHexString(req.params.id) } },
        { $group: { _id: '$status', count: { $sum: 1 } } }
      ]);
      const summary = {};
      statusCounts.forEach(s => { summary[s._id] = s.count; });

      res.json({ success: true, leads, total, page, limit, summary });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
  });

  // Update lead disposition
  router.put('/campaigns/:campaignId/leads/:leadId', async (req, res) => {
    try {
      const updates = {};
      ['disposition', 'callbackTime', 'status'].forEach(k => {
        if (req.body[k] !== undefined) updates[k] = req.body[k];
      });
      if (req.body.disposition === 'callback' && req.body.callbackTime) {
        updates.status = 'scheduled';
        updates.nextAttempt = new Date(req.body.callbackTime);
      }
      if (req.body.disposition === 'dnc') {
        updates.status = 'dnc';
        // Also add to DNC list
        const lead = await Lead.findById(req.params.leadId);
        if (lead) {
          await DNC.findOneAndUpdate(
            { phone: lead.phone },
            { phone: lead.phone, reason: 'Agent marked DNC', source: 'agent', addedBy: req.body.agent || '' },
            { upsert: true }
          );
        }
      }
      const lead = await Lead.findByIdAndUpdate(req.params.leadId, updates, { new: true });
      if (!lead) return res.status(404).json({ success: false, error: 'Lead not found' });
      res.json({ success: true, lead });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
  });

  // Running campaigns summary
  router.get('/dialer/running', async (req, res) => {
    try {
      const running = dialerEngine ? dialerEngine.getRunningCampaigns() : [];
      res.json({ success: true, campaigns: running });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
  });

  // ============================================================
  // DNC (Do Not Call) List
  // ============================================================
  router.get('/dnc', async (req, res) => {
    try {
      const page = parseInt(req.query.page) || 1;
      const limit = Math.min(parseInt(req.query.limit) || 50, 200);
      const [items, total] = await Promise.all([
        DNC.find({}).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit),
        DNC.countDocuments()
      ]);
      res.json({ success: true, dnc: items, total, page, limit });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
  });

  router.post('/dnc', async (req, res) => {
    try {
      const { phone, reason, source, addedBy } = req.body;
      if (!phone) return res.status(400).json({ success: false, error: 'phone required' });
      const clean = phone.replace(/[^\d]/g, '');
      if (await DNC.findOne({ phone: clean })) return res.status(409).json({ success: false, error: 'Already on DNC list' });
      const d = await DNC.create({ phone: clean, reason: reason || '', source: source || 'admin', addedBy: addedBy || '' });
      logger.info(`DNC added: ${clean}`);
      res.status(201).json({ success: true, dnc: d });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
  });

  router.delete('/dnc/:phone', async (req, res) => {
    try {
      const d = await DNC.findOneAndDelete({ phone: req.params.phone });
      if (!d) return res.status(404).json({ success: false, error: 'Not found' });
      logger.info(`DNC removed: ${req.params.phone}`);
      res.json({ success: true, message: 'Removed from DNC' });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
  });

  router.get('/dnc/check/:phone', async (req, res) => {
    try {
      const d = await DNC.findOne({ phone: req.params.phone.replace(/[^\d]/g, '') });
      res.json({ success: true, isDnc: !!d, details: d || null });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
  });

  // DNC CSV import
  router.post('/dnc/import', csvUpload.single('file'), async (req, res) => {
    try {
      if (!req.file) return res.status(400).json({ success: false, error: 'CSV file required' });
      const lines = req.file.buffer.toString('utf-8').split(/\r?\n/).filter(l => l.trim());
      let imported = 0, duplicates = 0, invalid = 0;
      for (let i = 1; i < lines.length; i++) {
        const phone = lines[i].split(',')[0].trim().replace(/[^\d]/g, '');
        if (!phone || phone.length < 7) { invalid++; continue; }
        try {
          await DNC.create({ phone, reason: 'CSV import', source: 'import' });
          imported++;
        } catch (e) { duplicates++; }
      }
      res.json({ success: true, imported, duplicates, invalid, total: lines.length - 1 });
    } catch (err) { res.status(400).json({ success: false, error: err.message }); }
  });

  // ============================================================
  // CRM Integration API
  // ============================================================
  const { CrmConfig } = require('../models');
  const crmManager = require('../services/crm-manager');
  const crmCrypto = require('../services/crm/crypto');
  const FieldMapper = require('../services/crm/field-mapper');

  // List all CRM connections
  router.get('/crm', async (req, res) => {
    try {
      const configs = await CrmConfig.find().sort({ createdAt: -1 });
      // Strip encrypted credentials for the response
      const safe = configs.map(c => {
        const obj = c.toObject();
        obj.credentials = c.credentials ? '(encrypted)' : '';
        obj.oauthTokens = c.oauthTokens ? '(encrypted)' : '';
        return obj;
      });
      res.json(safe);
    } catch (err) { res.status(500).json({ error: err.message }); }
  });

  // Get CRM adapter statuses (live from manager)
  router.get('/crm/status', async (req, res) => {
    try {
      res.json(crmManager.getStatus());
    } catch (err) { res.status(500).json({ error: err.message }); }
  });

  // Get available providers and default field mappings
  router.get('/crm/providers', (req, res) => {
    const providers = FieldMapper.getProviders().map(p => ({
      id: p,
      name: p.charAt(0).toUpperCase() + p.slice(1),
      defaultMapping: FieldMapper.getDefaults(p),
    }));
    res.json(providers);
  });

  // Add new CRM connection
  router.post('/crm', async (req, res) => {
    try {
      const { provider, name, authType, credentials, instanceUrl, webhookUrl,
              fieldMapping, syncOptions, scope } = req.body;

      if (!provider || !name || !authType) {
        return res.status(400).json({ error: 'provider, name, and authType are required' });
      }

      // Encrypt credentials
      let encryptedCreds = '';
      if (credentials && typeof credentials === 'object' && Object.keys(credentials).length > 0) {
        encryptedCreds = crmCrypto.encryptObject(credentials);
      }

      const config = new CrmConfig({
        provider, name, authType,
        credentials: encryptedCreds,
        instanceUrl: instanceUrl || '',
        webhookUrl: webhookUrl || '',
        fieldMapping: fieldMapping || {},
        syncOptions: syncOptions || {},
        scope: scope || { allExtensions: true },
      });

      await config.save();

      // Load the adapter immediately if enabled
      if (config.enabled) {
        try {
          await crmManager.addConnection(config._id.toString());
        } catch (e) {
          logger.warn(`CRM add: adapter load failed: ${e.message}`);
        }
      }

      res.json({ success: true, id: config._id });
    } catch (err) { res.status(500).json({ error: err.message }); }
  });

  // Update CRM connection
  router.put('/crm/:id', async (req, res) => {
    try {
      const config = await CrmConfig.findById(req.params.id);
      if (!config) return res.status(404).json({ error: 'CRM config not found' });

      const { name, enabled, authType, credentials, instanceUrl, webhookUrl,
              fieldMapping, syncOptions, scope } = req.body;

      if (name !== undefined) config.name = name;
      if (enabled !== undefined) config.enabled = enabled;
      if (authType !== undefined) config.authType = authType;
      if (instanceUrl !== undefined) config.instanceUrl = instanceUrl;
      if (webhookUrl !== undefined) config.webhookUrl = webhookUrl;
      if (fieldMapping !== undefined) config.fieldMapping = fieldMapping;
      if (syncOptions !== undefined) config.syncOptions = syncOptions;
      if (scope !== undefined) config.scope = scope;

      // Re-encrypt credentials if provided
      if (credentials && typeof credentials === 'object' && Object.keys(credentials).length > 0) {
        config.credentials = crmCrypto.encryptObject(credentials);
      }

      config.updatedAt = new Date();
      await config.save();

      // Reload the adapter
      try {
        if (config.enabled) {
          await crmManager.reloadConnection(config._id.toString());
        } else {
          await crmManager.removeConnection(config._id.toString());
        }
      } catch (e) {
        logger.warn(`CRM update: adapter reload failed: ${e.message}`);
      }

      res.json({ success: true });
    } catch (err) { res.status(500).json({ error: err.message }); }
  });

  // Delete CRM connection
  router.delete('/crm/:id', async (req, res) => {
    try {
      await crmManager.removeConnection(req.params.id);
      await CrmConfig.findByIdAndDelete(req.params.id);
      res.json({ success: true });
    } catch (err) { res.status(500).json({ error: err.message }); }
  });

  // Test CRM connection
  router.post('/crm/:id/test', async (req, res) => {
    try {
      const entry = crmManager.adapters.get(req.params.id);
      if (!entry) {
        return res.status(400).json({ ok: false, message: 'Adapter not loaded — enable the connection first' });
      }
      const result = await entry.adapter.testConnection();
      res.json(result);
    } catch (err) { res.status(500).json({ ok: false, message: err.message }); }
  });

  // Search contact across all CRMs (for testing / manual screen pop)
  router.get('/crm/search/:phone', async (req, res) => {
    try {
      const results = await crmManager.searchContactAll(req.params.phone);
      res.json(results);
    } catch (err) { res.status(500).json({ error: err.message }); }
  });

  // Get active screen pops
  router.get('/crm/screenpops', (req, res) => {
    try {
      if (callHandler.screenPopHandler) {
        res.json(callHandler.screenPopHandler.getActiveScreenPops());
      } else {
        res.json([]);
      }
    } catch (err) { res.status(500).json({ error: err.message }); }
  });

  // ── OAuth 2.0 Endpoints ──
  const oauthManager = require('../services/crm/oauth');

  // Generate OAuth authorize URL (admin clicks "Connect [CRM]")
  router.post('/crm/:id/oauth/authorize', async (req, res) => {
    try {
      const config = await CrmConfig.findById(req.params.id);
      if (!config) return res.status(404).json({ error: 'CRM config not found' });

      if (config.authType !== 'oauth2') {
        return res.status(400).json({ error: 'This CRM does not use OAuth 2.0' });
      }

      // Decrypt credentials to get clientId
      let credentials = {};
      if (config.credentials) {
        credentials = crmCrypto.decryptObject(config.credentials);
      }

      const options = req.body || {};  // { scopes, zohoRegion }
      const authorizeUrl = oauthManager.generateAuthorizeUrl(
        config._id.toString(), config.provider, credentials, options
      );

      res.json({ success: true, authorizeUrl });
    } catch (err) { res.status(500).json({ error: err.message }); }
  });

  // Get OAuth token status for a CRM connection
  router.get('/crm/:id/oauth/status', async (req, res) => {
    try {
      const status = await oauthManager.getTokenStatus(req.params.id);
      res.json(status);
    } catch (err) { res.status(500).json({ error: err.message }); }
  });

  // Force token refresh
  router.post('/crm/:id/oauth/refresh', async (req, res) => {
    try {
      await oauthManager.refreshToken(req.params.id);
      res.json({ success: true, message: 'Token refreshed successfully' });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
  });

  // Revoke OAuth tokens (disconnect)
  router.post('/crm/:id/oauth/revoke', async (req, res) => {
    try {
      await oauthManager.revokeTokens(req.params.id);

      // Disconnect the adapter
      await crmManager.removeConnection(req.params.id);

      res.json({ success: true, message: 'OAuth tokens revoked' });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
  });

  // Get OAuth provider configs (for admin UI dropdown)
  router.get('/crm/oauth/providers', (req, res) => {
    const providers = oauthManager.getOAuthProviders().map(p => ({
      id: p,
      name: p.charAt(0).toUpperCase() + p.slice(1),
      config: oauthManager.getProviderConfig(p),
    }));
    res.json(providers);
  });

  // ============================================================
  // Settings, Backup & Maintenance routes
  // ============================================================
  const registerSettingsRoutes = require('./settings-api');
  registerSettingsRoutes(router);

  // ============================================================
  // Security — attack tracking and IP blocking
  // ============================================================
  router.get('/security/attackers', async (req, res) => {
    if (!securityTracker) return res.json({ success: true, attackers: [], stats: {} });
    const attackers = securityTracker.getAttackers(parseInt(req.query.limit) || 100);
    // Enrich with proxy/VPN/datacenter/geo intel (cached, fail-open). If the
    // service is unavailable or a lookup fails, the IP lists without an `intel`
    // field and the page still renders.
    try {
      const ipIntel = require('../services/ip-intel');
      if (ipIntel.available && attackers.length) {
        const map = await ipIntel.lookupMany(attackers.map(a => a.ip));
        for (const a of attackers) if (map[a.ip]) a.intel = map[a.ip];
      }
    } catch (e) { /* best-effort */ }
    let intelSummary = { available: false };
    try { intelSummary = require('../services/ip-intel').summary(); } catch (e) {}
    res.json({
      success: true,
      attackers,
      stats: securityTracker.getStats(),
      intel: intelSummary
    });
  });

  router.post('/security/block', async (req, res) => {
    if (!securityTracker) return res.status(503).json({ success: false, error: 'Security tracker not available' });
    const { ip } = req.body;
    if (!ip) return res.status(400).json({ success: false, error: 'IP required' });
    const result = await securityTracker.blockIp(ip);
    res.json(result);
  });

  router.post('/security/unblock', async (req, res) => {
    if (!securityTracker) return res.status(503).json({ success: false, error: 'Security tracker not available' });
    const { ip } = req.body;
    if (!ip) return res.status(400).json({ success: false, error: 'IP required' });
    const result = await securityTracker.unblockIp(ip);
    res.json(result);
  });

  router.post('/security/clear', (req, res) => {
    if (securityTracker) securityTracker.clearTracking();
    res.json({ success: true, message: 'Tracking cleared' });
  });

  return router;
}

module.exports = createApiRouter;
